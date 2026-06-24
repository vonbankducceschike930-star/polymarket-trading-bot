/**
 * copy-trader.js
 * 监视目标钱包的新买单并实时进行镜像跟单。
 *
 * 策略：
 *  在每次轮询时，我们将每个仓位的 `totalBought` (累计花费的 USDC，单调递增) 与上次记录的值进行比较。
 *
 *  • 新资产  → 复制完整的 totalBought 金额 (乘以 COPY_TRADE_BUY_PERCENT)。
 *  • 现有资产，且 totalBought 增加 → 复制增加的增量 (即对方买入了更多)。
 *  • 现有资产，且 totalBought 未变 → 不执行操作。
 *
 * 这能正确处理以下情况：
 *  - 目标钱包增加现有仓位的持仓 (最常见情况)。
 *  - 从未持有的市场中的全新仓位。
 *  - 启动快照：记录已有的持仓，以便我们只跟单未来的买单，而不是复制整个已有的投资组合。
 *
 * 实时循环：
 *  • 首次轮询在调用 start() 时立即触发。
 *  • 如果触发了任何跟单 → 立即重新轮询 (以捕获连续的爆发性买单)。
 *  • 否则 → 休眠 COPY_TRADE_POLL_MS，然后进行下一次轮询。
 */
import {
  COPY_TRADE_BUY_PERCENT,
  COPY_TRADE_POLL_MS,
  TARGET_WALLET,
} from './config.js';
import { fetchTargetWalletPositions } from './market.js';
import { ClobClient } from './clob.js';
import { getUsdcBalance } from './onchain.js';
import logger from './logger.js';

export class CopyTrader {
  /**
   * @param {ethers.Wallet} wallet  用于发布跟单订单的签名者钱包
   */
  constructor(wallet) {
    this.wallet = wallet;
    // Map<asset, { totalBought: number, meta: object }>
    // 记录我们见过的每个资产的最新已知 totalBought。
    this._positions = new Map();
    this._stopped   = false;
  }

  /**
   * 对目标钱包的当前持仓进行快照。
   * 记录每个资产当前的 totalBought，这样我们只对未来的买单进行跟单。
   * 在 start() 之前调用一次。
   */
  async snapshot() {
    const positions = await fetchTargetWalletPositions();
    for (const p of positions) {
      if (p.asset) {
        this._positions.set(p.asset, { totalBought: p.totalBought, meta: p });
      }
    }
    logger.info('CopyTrader: startup snapshot complete — only future buys will be copied', {
      targetWallet:  TARGET_WALLET,
      snapshotCount: this._positions.size,
    });
  }

  /** 启动实时后台轮询循环 (非阻塞)。 */
  start() {
    logger.info('CopyTrader: real-time polling started', {
      targetWallet: TARGET_WALLET,
      idlePollMs:   COPY_TRADE_POLL_MS,
    });
    this._loop().catch((err) =>
      logger.error('CopyTrader: loop crashed unexpectedly', { err: err.message }),
    );
  }

  /** 优雅地停止轮询循环。 */
  stop() {
    this._stopped = true;
    logger.info('CopyTrader: polling stopped');
  }

  // ── 内部方法 ────────────────────────────────────────────────────────────────

  async _loop() {
    while (!this._stopped) {
      let triggered = 0;
      try {
        triggered = await this._poll();
      } catch (err) {
        logger.warn('CopyTrader: poll error, retrying after idle interval', { err: err.message });
      }

      if (this._stopped) break;

      if (triggered > 0) {
        // 连续爆发买单保护：立即重新轮询，以防目标钱包连续迅速开启多个仓位。
        logger.debug('CopyTrader: buy(s) triggered, re-polling immediately');
      } else {
        await new Promise(r => setTimeout(r, COPY_TRADE_POLL_MS));
      }
    }
  }

  /**
   * 获取目标持仓，检测任何 totalBought 增加，并进行跟单。
   * @returns {number} 本次轮询触发的跟单买单数量
   */
  async _poll() {
    const positions = await fetchTargetWalletPositions();
    let triggered = 0;

    for (const position of positions) {
      if (!position.asset) continue;

      const prev = this._positions.get(position.asset);

      if (!prev) {
        // 全新资产 — 复制对方目前投入的完整金额。
        this._positions.set(position.asset, { totalBought: position.totalBought, meta: position });
        logger.info('CopyTrader: new position detected on target wallet', {
          slug: position.slug, outcome: position.outcome,
          targetTotalBought: position.totalBought,
        });
        const copied = await this._copyBuy(position, position.totalBought);
        if (copied) triggered++;

      } else if (position.totalBought > prev.totalBought + 0.005) {
        // 目标钱包增加了该仓位。
        const delta = position.totalBought - prev.totalBought;
        this._positions.set(position.asset, { totalBought: position.totalBought, meta: position });
        logger.info('CopyTrader: existing position increased — target bought more', {
          slug: position.slug, outcome: position.outcome,
          prevTotalBought:    prev.totalBought,
          newTotalBought:     position.totalBought,
          delta:              delta.toFixed(4),
        });
        const copied = await this._copyBuy(position, delta);
        if (copied) triggered++;

      } else {
        // 无变化 — 静默更新元数据。
        this._positions.set(position.asset, { totalBought: position.totalBought, meta: position });
      }
    }

    return triggered;
  }

  /**
   * 针对来自目标钱包的 `buyUsdc` (缩放前) 执行跟单买入。
   * 应用 COPY_TRADE_BUY_PERCENT 以及所有验证检查。
   * @param {object} position  来自 Data API 的完整仓位对象
   * @param {number} buyUsdc   来自目标钱包的原始 USDC 金额 (将被缩放)
   * @returns {boolean} 如果提交了订单则返回 true
   */
  async _copyBuy(position, buyUsdc) {
    const { asset, outcome, slug, conditionId, negativeRisk } = position;

    // ── 在计算金额前，获取最新的最佳卖价 (best ask) 以及变动单位 (tick size) ──
    let bestAsk;
    try {
      bestAsk = await ClobClient.getBestAsk(asset);
    } catch (err) {
      logger.warn('CopyTrader: skipping — could not fetch order book', { slug, outcome, err: err.message });
      return false;
    }

    if (!bestAsk || !bestAsk.price) {
      logger.warn('CopyTrader: skipping — no liquidity on ask side', { slug, outcome, asset });
      return false;
    }

    const { tickSize, minOrderSize } = bestAsk;

    // ── 缩放我们的买入金额 ───────────────────────────────────────────────────
    // 即使是非常小的交易，也要按比例跟随目标钱包。
    // 唯一会触发硬停止的情况是缩放后的金额在市价单载荷中四舍五入为 0.00 USDC。
    let ourBuyUsdc = buyUsdc * (COPY_TRADE_BUY_PERCENT / 100);
    const roundedScaledUsdc = Math.floor(ourBuyUsdc * 100) / 100;
    const minMarketBuyUsdc = 1;
    if (roundedScaledUsdc < minMarketBuyUsdc) {
      logger.info('CopyTrader: skipping — scaled buy below market BUY minimum', {
        slug,
        outcome,
        targetBuyUsdc: buyUsdc.toFixed(4),
        scaledUsdc:    ourBuyUsdc.toFixed(4),
        roundedScaledUsdc: roundedScaledUsdc.toFixed(2),
        minOrderSize,
        minMarketBuyUsdc: minMarketBuyUsdc.toFixed(2),
        pct:           `${COPY_TRADE_BUY_PERCENT}%`,
        explanation:   `${buyUsdc.toFixed(4)} * ${COPY_TRADE_BUY_PERCENT}% = ${ourBuyUsdc.toFixed(4)} -> ${roundedScaledUsdc.toFixed(2)}`,
      });
      return false;
    }

    const availableUsdc = await getUsdcBalance();
    if (availableUsdc <= 0) {
      logger.info('CopyTrader: skipping — wallet has no available USDC', {
        slug,
        outcome,
        availableUsdc: availableUsdc.toFixed(4),
      });
      return false;
    }

    if (ourBuyUsdc > availableUsdc) {
      ourBuyUsdc = Math.floor(availableUsdc * 100) / 100;
    } else {
      ourBuyUsdc = roundedScaledUsdc;
    }
    if (ourBuyUsdc <= 0) {
      logger.info('CopyTrader: skipping — available balance rounds to zero', {
        slug,
        outcome,
        availableUsdc: availableUsdc.toFixed(4),
        requestedUsdc: ourBuyUsdc.toFixed(2),
      });
      return false;
    }

    // 将价格对齐到市场的变动单位 (tick size) (否则 CLOB 会以 INVALID_ORDER_MIN_TICK_SIZE 拒绝订单)。
    const decimals = Math.round(-Math.log10(tickSize));
    const factor   = 10 ** decimals;
    const price    = Math.round(bestAsk.price * factor) / factor;

    const shares = ourBuyUsdc / price;

    logger.info('CopyTrader: submitting copy buy NOW', {
      slug,
      outcome,
      asset,
      conditionId,
      negativeRisk,
      targetBuyUsdc: buyUsdc.toFixed(4),
      ourBuyUsdc:    ourBuyUsdc.toFixed(4),
      price:         price.toFixed(decimals),
      tickSize,
      shares:        shares.toFixed(4),
      pct:           `${COPY_TRADE_BUY_PERCENT}%`,
    });

    try {
      await ClobClient.postIOCBuy(this.wallet, asset, price, ourBuyUsdc, negativeRisk);
      logger.info('CopyTrader: copy buy submitted ✓', { slug, outcome, asset });
      return true;
    } catch (err) {
      logger.error('CopyTrader: copy buy failed', { slug, outcome, asset, err: err.message });
      return false;
    }
  }
}

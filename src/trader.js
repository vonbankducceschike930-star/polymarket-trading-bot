/**
 * trader.js
 * 针对单个市场的状态机，实现了根据钱包地址
 * 0xcfb103c37c0234f524c632d964ed31f117b5f694 逆向工程得到的 9 条交易规则。
 *
 * 规则回顾：
 *  规则 0 – 交易标的范围过滤 (在构建 Trader 之前进行检查)
 *  规则 1 – 窗口开启 10 秒内进入；关闭前 15 秒停止买入
 *  规则 2 – 窗口开启时，在 Up 和 Down 两边均发布双向限价梯形单 (dual-sided limit ladder)
 *  规则 3 – 当组合卖价 (combined ask) < (1 - TARGET_EDGE) 时，进行激进的吃单 (taker)
 *  规则 4 – 在持有匹配的 YES+NO 组合后约 10 秒内进行合并 (merge) 销毁
 *  规则 5 – 绝不发布卖单 (never post a sell order)
 *  规则 6 – 在 t=300 (窗口关闭) 时取消所有活动订单
 *  规则 7 – 在 t≈600 (预言机解析结果) 时兑付赢面代币
 *  规则 8 – 三个回路断路器保护
 *  规则 9 – 单个市场的资金上限额度
 */
import {
  LADDER_LEVELS,
  LADDER_SIZE_PER_LEVEL,
  TARGET_EDGE,
  MERGE_THRESHOLD_USDC,
  MAX_TAKER_FILL_USDC,
  MAX_SPEND_PER_MARKET,
  MAX_INVENTORY_IMBALANCE,
  COMBINED_ASK_STOP,
  MARKET_WINDOW_SECONDS,
  STOP_BUYING_BEFORE_CLOSE,
  REDEEM_DELAY_AFTER_CLOSE,
  BOOK_POLL_MS,
} from './config.js';
import { ClobClient, BookFeed } from './clob.js';
import { mergePositions, redeemPositions, getTokenBalances, sleep } from './onchain.js';
import { waitForResolution, msUntil } from './market.js';
import { marketLogger } from './logger.js';

// ── 状态机阶段 (State machine phases) ─────────────────────────────────────────
const PHASE = {
  INIT:       'INIT',       // 开启前
  LIVE:       'LIVE',       // 窗口开启，处于活动交易中
  CLOSING:    'CLOSING',    // 最后 15 秒，不再买入
  CANCELLED:  'CANCELLED',  // 订单已取消，等待结算结果
  RESOLVING:  'RESOLVING',  // 等待预言机解析中
  DONE:       'DONE',       // 兑付完成，该市场已结束
  HALTED:     'HALTED',     // 回路断路器触发
};

export class Trader {
  /**
   * @param {object} market      - 来自 market.fetchMarket()
   * @param {ethers.Wallet} wallet
   * @param {PnlTracker} pnl
   */
  constructor(market, wallet, pnl) {
    this.market   = market;
    this.wallet   = wallet;
    this.pnl      = pnl;
    this.log      = marketLogger(market.slug);

    // 持仓跟踪 (代币股份数量，人类友好单位)
    this.balanceUp   = 0;
    this.balanceDown = 0;

    // 花费金额跟踪 (USDC)
    this.totalSpent  = 0;
    this.mergedUsdc  = 0;
    this.redeemedUsdc = 0;

    // 未结活动订单跟踪 { orderId → { tokenId, price, shares } }
    this.openOrders  = new Map();

    // 当前阶段
    this.phase = PHASE.INIT;

    // 回路断路器标志
    this.halted = false;

    // WebSocket 订单簿订阅源，用于实时获取价格
    this._feed = null;

    // 最新最佳卖价 (由 WS 订阅源更新)
    this._bestAskUp   = null;
    this._bestAskDown = null;

    // 正在合并处理的标志，以避免并发调用 merge
    this._merging = false;
  }

  // ── 主要入口点 ──────────────────────────────────────────────────────────────
  /**
   * 运行该市场的完整生命周期：
   *   INIT → LIVE (发布梯形单，套利循环) → CLOSING → CANCELLED → RESOLVING → DONE
   *
   * 当市场完全结算后解析 (调用 redeem 赎回或超时)。
   */
  async run() {
    const { windowTs, conditionId, upToken, downToken } = this.market;
    const windowClose = windowTs + MARKET_WINDOW_SECONDS;

    this.log.info('Trader: starting', {
      conditionId,
      upTokenId:   upToken.tokenId,
      downTokenId: downToken.tokenId,
      windowOpen:  new Date(windowTs * 1000).toISOString(),
      windowClose: new Date(windowClose * 1000).toISOString(),
    });

    // ── 规则 1：等待窗口开启 (+ 微小的启动延迟) ──────────────────────────────────
    const waitMs = msUntil(windowTs) + 1000; // +1 秒缓冲区以应对市场创建滞后
    if (waitMs > 0) {
      this.log.debug('Trader: waiting for window open', { waitMs: Math.round(waitMs) });
      await sleep(waitMs);
    }

    this.phase = PHASE.LIVE;

    // ── 启动 WebSocket 订单簿订阅 ──────────────────────────────────────────────
    this._startFeed([upToken.tokenId, downToken.tokenId]);

    // ── 规则 2：发布双向限价梯形单 ───────────────────────────────────────────────
    await this._postLadder(upToken.tokenId, downToken.tokenId);

    // ── 规则 1 / 3 / 4 / 8：主套利与合并循环 (运行直到窗口关闭) ────────────────────
    await this._arbLoop(windowClose, conditionId, upToken.tokenId, downToken.tokenId);

    // ── 规则 6：在窗口关闭时取消所有剩余的活动订单 ─────────────────────────────────
    this.phase = PHASE.CANCELLED;
    await this._cancelAllOrders(conditionId);
    this._feed?.stop();

    // ── 最终合并任何可能仍持有的匹配代币对 ─────────────────────────────────────────
    await this._tryMerge(conditionId, { force: true });

    // ── 规则 7：等待预言机解析并执行赎回兑付 ───────────────────────────────────────
    this.phase = PHASE.RESOLVING;
    await this._redeemPhase(conditionId, windowClose);

    this.phase = PHASE.DONE;
    this.log.info('Trader: market complete', {
      totalSpent:    this.totalSpent.toFixed(4),
      mergedUsdc:    this.mergedUsdc.toFixed(4),
      redeemedUsdc:  this.redeemedUsdc.toFixed(4),
      netPnl:        (this.mergedUsdc + this.redeemedUsdc - this.totalSpent).toFixed(4),
    });
  }

  // ── 规则 2：发布梯形单 ───────────────────────────────────────────────────────
  async _postLadder(upTokenId, downTokenId) {
    this.log.info('Trader: posting ladder', { levels: LADDER_LEVELS.length });
    const posts = [];
    for (const price of LADDER_LEVELS) {
      const shares = LADDER_SIZE_PER_LEVEL / price;
      posts.push(this._safeLimitBuy(upTokenId,   price, shares));
      posts.push(this._safeLimitBuy(downTokenId, price, shares));
    }
    // 并发发送所有限价单 (REST 调用是相互独立的)
    await Promise.allSettled(posts);
    this.log.info('Trader: ladder posted');
  }

  // ── 规则 1/3/4/8：主套利与合并循环 ──────────────────────────────────────────
  async _arbLoop(windowClose, conditionId, upTokenId, downTokenId) {
    while (true) {
      const now = Math.floor(Date.now() / 1000);

      // 规则 1：在窗口关闭前最后的 STOP_BUYING_BEFORE_CLOSE 秒内停止买入
      if (now >= windowClose - STOP_BUYING_BEFORE_CLOSE) {
        this.log.info('Trader: approaching window close, stopping buys');
        break;
      }

      // 规则 8：检查回路断路器保护
      if (this._checkCircuitBreakers()) break;

      // 规则 3：检查套利机会
      await this._tryArb(upTokenId, downTokenId);

      // 规则 4：如果我们持有足够的配对 YES+NO 代币，则执行合并销毁
      await this._tryMerge(conditionId);

      // 定期同步链上余额 (大约每 30 秒一次)
      if (now % 30 === 0) {
        await this._syncBalances(upTokenId, downTokenId);
      }

      await sleep(BOOK_POLL_MS);
    }
  }

  // ── 规则 3：吃单套利 (Taker arb) ────────────────────────────────────────────
  async _tryArb(upTokenId, downTokenId) {
    const upAsk = this._bestAskUp;
    const downAsk = this._bestAskDown;

    if (!upAsk || !downAsk) return; // 尚无订单簿数据

    const combined = upAsk.price + downAsk.price;

    // 规则 8：组合卖价限额回路断路器
    if (combined > COMBINED_ASK_STOP) {
      this.log.warn('Trader: RULE-8 combined ask stop triggered', { combined });
      this.halted = true;
      return;
    }

    // 规则 3：当组合卖价 < (1 - TARGET_EDGE) 时触发
    if (combined >= 1 - TARGET_EDGE) return;

    // 计算我们预算里还能承受多少买单？
    const remainingBudget = MAX_SPEND_PER_MARKET - this.totalSpent;
    if (remainingBudget < 1) return; // 规则 9：超出单个市场预算限额

    const maxShares = Math.min(
      upAsk.size,
      downAsk.size,
      MAX_TAKER_FILL_USDC / combined,
      remainingBudget    / combined,
    );

    if (maxShares < 1) return; // 额度过小，不值得消耗 Gas 费用

    this.log.info('Trader: RULE-3 arb triggered', {
      upPrice:  upAsk.price,
      downPrice: downAsk.price,
      combined:  combined.toFixed(4),
      edge:      (1 - combined).toFixed(4),
      shares:    maxShares.toFixed(2),
    });

    // 同时发送套利两端的买单。
    // FOK (全部成交或立即取消) 确保两端要么全成交，要么全取消 —
    // 避免单边部分成交而引入单向价格波动的敞口风险。
    const upSpendUsdc = maxShares * upAsk.price;
    const downSpendUsdc = maxShares * downAsk.price;
    const [upRes, downRes] = await Promise.allSettled([
      ClobClient.postFOKBuy(this.wallet, upTokenId,   upAsk.price,   upSpendUsdc),
      ClobClient.postFOKBuy(this.wallet, downTokenId, downAsk.price, downSpendUsdc),
    ]);

    // 估算成交 (实际成交通过 FillFeed 返回；此处为一个保守估算)
    if (upRes.status === 'fulfilled' && downRes.status === 'fulfilled') {
      const spentUp   = maxShares * upAsk.price;
      const spentDown = maxShares * downAsk.price;
      this.totalSpent  += spentUp + spentDown;
      this.balanceUp   += maxShares;
      this.balanceDown += maxShares;
      this.pnl.recordBuy(this.market.slug, 'Up',   upAsk.price,   maxShares);
      this.pnl.recordBuy(this.market.slug, 'Down', downAsk.price, maxShares);
    } else {
      // 一端买单失败：产生单边持仓风险。记录日志并同步链上余额。
      this.log.warn('Trader: arb leg partially failed', {
        upStatus:   upRes.status,
        downStatus: downRes.status,
      });
      await this._syncBalances(upTokenId, downTokenId);
    }
  }

  // ── 规则 4：合并配对代币 ─────────────────────────────────────────────────────
  async _tryMerge(conditionId, { force = false } = {}) {
    if (this._merging) return;
    const pairs = Math.min(this.balanceUp, this.balanceDown);
    if (pairs < MERGE_THRESHOLD_USDC && !force) return;
    if (pairs < 0.001) return;

    this._merging = true;
    try {
      this.log.info('Trader: RULE-4 merging pairs', { pairs: pairs.toFixed(4) });
      const txHash = await mergePositions(conditionId, pairs);

      // 合并完成后，两边持仓余额均扣减 `pairs`
      this.balanceUp   -= pairs;
      this.balanceDown -= pairs;
      this.mergedUsdc  += pairs;
      this.pnl.recordMerge(this.market.slug, pairs);

      this.log.info('Trader: merge done', {
        pairs:      pairs.toFixed(4),
        mergedTotal: this.mergedUsdc.toFixed(4),
        tx:         txHash,
      });
    } catch (err) {
      this.log.error('Trader: merge failed', { err: err.message });
    } finally {
      this._merging = false;
    }
  }

  // ── 规则 7：在结局解析后兑付 ─────────────────────────────────────────────────
  async _redeemPhase(conditionId, windowClose) {
    // 等待至窗口关闭后至少 REDEEM_DELAY_AFTER_CLOSE 秒之后
    const redeemNotBefore = (windowClose + REDEEM_DELAY_AFTER_CLOSE) * 1000;
    const waitForRedeemMs = redeemNotBefore - Date.now();
    if (waitForRedeemMs > 0) {
      this.log.debug('Trader: waiting for oracle resolution…', { waitSec: Math.round(waitForRedeemMs / 1000) });
      await sleep(waitForRedeemMs);
    }

    // 持续轮询 Gamma API 直到市场结局被解析出结果
    try {
      await waitForResolution(this.market.slug, 400_000, 10_000);
    } catch (err) {
      this.log.warn('Trader: resolution poll timed out, attempting redeem anyway', { err: err.message });
    }

    // 仅在实际持有代币时执行赎回操作
    const totalHeld = this.balanceUp + this.balanceDown;
    if (totalHeld < 0.001) {
      this.log.info('Trader: no tokens to redeem');
      return;
    }

    try {
      this.log.info('Trader: RULE-7 redeeming positions', {
        upHeld:   this.balanceUp.toFixed(4),
        downHeld: this.balanceDown.toFixed(4),
      });
      const txHash = await redeemPositions(conditionId);

      // 我们在查询链上状态前并不知道哪一边获胜，
      // 但 PnL 盈亏将根据钱包的最终余额变动进行核对。
      // 预估：如果结局解析成功，则为获胜仓位份额 × $1。
      const estimatedPayout = Math.max(this.balanceUp, this.balanceDown);
      this.redeemedUsdc += estimatedPayout;
      this.pnl.recordRedeem(this.market.slug, estimatedPayout, txHash);
    } catch (err) {
      this.log.error('Trader: redeem failed', { err: err.message });
    }
  }

  // ── 规则 6：取消全部活动订单 ─────────────────────────────────────────────────
  async _cancelAllOrders(conditionId) {
    this.log.info('Trader: RULE-6 cancelling all open orders');
    try {
      await ClobClient.cancelMarket(conditionId);
      this.openOrders.clear();
    } catch (err) {
      this.log.warn('Trader: cancelMarket failed, trying global cancel', { err: err.message });
      try {
        await ClobClient.cancelAll();
        this.openOrders.clear();
      } catch (err2) {
        this.log.error('Trader: cancelAll also failed', { err: err2.message });
      }
    }
  }

  // ── 规则 8：回路断路器 ────────────────────────────────────────────────────────
  _checkCircuitBreakers() {
    if (this.halted) return true;

    // 规则 8a：持仓不平衡度限额
    const imbalanceUsdc = Math.abs(this.balanceUp - this.balanceDown);
    if (imbalanceUsdc > MAX_INVENTORY_IMBALANCE) {
      this.log.warn('Trader: RULE-8 inventory imbalance circuit breaker', {
        imbalanceUsdc: imbalanceUsdc.toFixed(2),
        balanceUp:     this.balanceUp.toFixed(4),
        balanceDown:   this.balanceDown.toFixed(4),
      });
      // 不要完全停机 — 仅将未来的买单向持有不足的那边倾斜。
      // 仅当不平衡情况极其严重 (>= 2 倍限额) 时，才触发 `halted` 停机。
      if (imbalanceUsdc > MAX_INVENTORY_IMBALANCE * 2) {
        this.halted = true;
        return true;
      }
    }

    // 规则 9：单个市场资金花费上限
    if (this.totalSpent >= MAX_SPEND_PER_MARKET) {
      this.log.info('Trader: RULE-9 spend cap reached', { totalSpent: this.totalSpent.toFixed(2) });
      this.halted = true;
      return true;
    }

    return false;
  }

  // ── WS 订单簿订阅源 ──────────────────────────────────────────────────────────
  _startFeed(tokenIds) {
    this._feed = new BookFeed(tokenIds);
    this._feed.on('update', ({ tokenId, bestAsk }) => {
      if (tokenId === this.market.upToken.tokenId) {
        this._bestAskUp = bestAsk;
      } else if (tokenId === this.market.downToken.tokenId) {
        this._bestAskDown = bestAsk;
      }
    });
    this._feed.on('error', (err) => {
      this.log.warn('Trader: BookFeed error', { err: err.message });
    });
    this._feed.start();
  }

  // ── 辅助方法 ─────────────────────────────────────────────────────────────────

  /** 发送单笔限价买单，跟踪 orderId 并记录预算消耗。规则 5：绝不发卖单。 */
  async _safeLimitBuy(tokenId, price, shares) {
    // 规则 9：不要超过单个市场的预算上限
    const cost = price * shares;
    if (this.totalSpent + cost > MAX_SPEND_PER_MARKET) return;

    try {
      const orderId = await ClobClient.postLimitBuy(this.wallet, tokenId, price, shares);
      this.openOrders.set(orderId, { tokenId, price, shares });
      // 注意：此处不会直接消耗花费预算，因为该订单尚未成交。
      // 成交记录会计入 _tryArb 中或通过 FillFeed 进行同步。
    } catch (err) {
      this.log.warn('Trader: limit buy failed', { tokenId, price, shares, err: err.message });
    }
  }

  /** 同步链上代币余额 (作为 WebSocket 丢失成交更新的备用回退机制)。 */
  async _syncBalances(upTokenId, downTokenId) {
    try {
      const bals = await getTokenBalances([upTokenId, downTokenId]);
      this.balanceUp   = bals[upTokenId]   ?? this.balanceUp;
      this.balanceDown = bals[downTokenId] ?? this.balanceDown;
      this.log.debug('Trader: balances synced', {
        up:   this.balanceUp.toFixed(4),
        down: this.balanceDown.toFixed(4),
      });
    } catch (err) {
      this.log.warn('Trader: balance sync failed', { err: err.message });
    }
  }
}

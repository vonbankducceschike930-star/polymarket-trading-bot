/**
 * copy/copyTrader.js
 * 仅买入 (BUY-only) 跟单交易的执行引擎。
 *
 * 针对 ActivityFeed 的每次 'trade' 事件：
 *   1. 过滤：检查价格区间、滑点、时效性、限额以及白名单/黑名单。
 *   2. 计算跟单仓位大小：根据 MIRROR / FIXED / RATIO 模式计算，并应用各种限额参数。
 *   3. 下单：以 maxPrice = target.price + slippage (最大偏差) 的价格，通过 ClobClient.postIOCBuy 发送一个 IOC (立即成交否则取消) 订单。
 *   4. 记录消费，并触发 'copy' 事件用于外部监控。
 *
 * 在快速执行通道中，除了发送订单的单个 POST 请求外，不存在任何额外的 REST/WS 链上交互。
 */
import { EventEmitter } from 'events';
import { ClobClient } from '../clob.js';
import logger from '../logger.js';
import {
  COPY_SIZE_MODE,
  COPY_FIXED_USDC,
  COPY_RATIO,
  COPY_MAX_USDC_PER_TRADE,
  COPY_MAX_USDC_PER_MARKET,
  COPY_MAX_USDC_PER_HOUR,
  COPY_MAX_USDC_TOTAL,
  COPY_MAX_SLIPPAGE,
  COPY_MAX_PRICE,
  COPY_MIN_PRICE,
  COPY_STALE_MS,
  COPY_DRY_RUN,
  COPY_ALLOWED_CONDITIONS,
  COPY_BLOCKED_CONDITIONS,
} from './config.js';

const HOUR_MS = 60 * 60 * 1000;

export class CopyTrader extends EventEmitter {
  /**
   * @param {ethers.Wallet} wallet
   */
  constructor(wallet) {
    super();
    this.wallet       = wallet;

    // 资金花费记录 (USDC，人类友好单位)。
    this.totalSpent   = 0;
    this.spentByMarket = new Map();  // conditionId → usdc
    this.hourlySpends  = [];         // [{ ts, usdc }, …] 查询时会进行清理过滤

    // 统计指标
    this.copyCount    = 0;
    this.skipCount    = 0;
    this.failCount    = 0;
  }

  /** 处理来自 ActivityFeed 的规范化交易事件。 */
  async onTrade(ev) {
    // ── 预检过滤器 (时间复杂度 O(1)，无任何 I/O 操作) ──────────────────────────
    const reason = this._rejectReason(ev);
    if (reason) {
      this.skipCount++;
      logger.debug('copy.CopyTrader: skipping trade', { reason, ev: this._evSummary(ev) });
      return;
    }

    // ── 计算跟单的 USDC 大小 ───────────────────────────────────────────────
    const ourUsdc = this._ourUsdc(ev);
    if (!ourUsdc || ourUsdc < 1) {
      this.skipCount++;
      logger.debug('copy.CopyTrader: computed size too small', { ourUsdc, ev: this._evSummary(ev) });
      return;
    }

    // ── 我们愿意支付的最大限价 (目标用户的价格 + 滑点，最大不超过 COPY_MAX_PRICE) ──
    const maxPrice = Math.min(
      COPY_MAX_PRICE,
      Number((ev.price + COPY_MAX_SLIPPAGE).toFixed(4)),
    );
    // 以 maxPrice 换算成持仓股份数量 (以此保证实际花费绝不会超出 ourUsdc 金额)。
    const shares = Math.max(1, Math.floor(ourUsdc / maxPrice));

    const fireAt = Date.now();
    const latencyMs = fireAt - ev.timestamp * 1000;

    logger.info('copy.CopyTrader: copying BUY', {
      target:     ev.target,
      tokenId:    ev.tokenId,
      conditionId: ev.conditionId,
      slug:       ev.slug,
      targetPx:   ev.price,
      targetSize: ev.size,
      ourUsdc:    ourUsdc.toFixed(2),
      maxPrice,
      shares,
      latencyMs,
      txHash:     ev.txHash,
    });

    if (COPY_DRY_RUN) {
      this.copyCount++;
      this.emit('copy', { ev, ourUsdc, shares, maxPrice, dryRun: true });
      return;
    }

    // ── 发送跟单交易订单 ───────────────────────────────────────────────────
    try {
      const res = await ClobClient.postIOCBuy(this.wallet, ev.tokenId, maxPrice, shares);
      const elapsedMs = Date.now() - fireAt;

      // 记账时假设我们在限价 maxPrice 下完全成交 (进行保守计算)。
      // 如果 Polymarket 的接口返回了 `makingAmount` / `takingAmount`，我们可以据此修正，
      // 但对于限制消费超标的目的而言，按照最大可能值记录并无不妥。
      const assumedSpent = shares * maxPrice;
      this._recordSpend(ev.conditionId, assumedSpent);
      this.copyCount++;

      logger.info('copy.CopyTrader: order sent', {
        slug:       ev.slug,
        tokenId:    ev.tokenId,
        shares,
        maxPrice,
        assumedSpent: assumedSpent.toFixed(2),
        orderLatencyMs: elapsedMs,
        signalLatencyMs: fireAt - ev.timestamp * 1000,
        res,
      });
      this.emit('copy', { ev, ourUsdc, shares, maxPrice, res });
    } catch (err) {
      this.failCount++;
      logger.warn('copy.CopyTrader: order failed', {
        tokenId: ev.tokenId,
        maxPrice,
        shares,
        err: err.message,
      });
      this.emit('copy-failed', { ev, err });
    }
  }

  // ── 过滤器逻辑 ────────────────────────────────────────────────────────────

  _rejectReason(ev) {
    if (ev.side !== 'BUY')                          return 'not-a-buy';
    if (ev.ageMs > COPY_STALE_MS)                   return `stale(${ev.ageMs}ms)`;
    if (ev.price < COPY_MIN_PRICE)                  return `price-too-low(${ev.price})`;
    if (ev.price > COPY_MAX_PRICE)                  return `price-too-high(${ev.price})`;

    const cid = (ev.conditionId || '').toLowerCase();
    if (COPY_BLOCKED_CONDITIONS.has(cid))           return 'blocked-condition';
    if (COPY_ALLOWED_CONDITIONS.size > 0 && !COPY_ALLOWED_CONDITIONS.has(cid)) {
      return 'not-in-allow-list';
    }

    if (this.totalSpent >= COPY_MAX_USDC_TOTAL)     return 'total-cap';
    if ((this.spentByMarket.get(cid) ?? 0) >= COPY_MAX_USDC_PER_MARKET) {
      return 'per-market-cap';
    }
    if (this._rollingHourSpent() >= COPY_MAX_USDC_PER_HOUR) return 'hourly-cap';

    return null;
  }

  _ourUsdc(ev) {
    let raw;
    switch (COPY_SIZE_MODE) {
      case 'MIRROR': raw = ev.usdc;                 break;
      case 'RATIO':  raw = ev.usdc * COPY_RATIO;    break;
      case 'FIXED':
      default:       raw = COPY_FIXED_USDC;         break;
    }

    // 应用各种花费限制额度。
    const perTradeCap = COPY_MAX_USDC_PER_TRADE;
    const remainingPerMarket =
      COPY_MAX_USDC_PER_MARKET - (this.spentByMarket.get(ev.conditionId) ?? 0);
    const remainingHourly   = COPY_MAX_USDC_PER_HOUR - this._rollingHourSpent();
    const remainingTotal    = COPY_MAX_USDC_TOTAL    - this.totalSpent;

    return Math.max(0, Math.min(
      raw,
      perTradeCap,
      remainingPerMarket,
      remainingHourly,
      remainingTotal,
    ));
  }

  // ── 消费数据记录 ───────────────────────────────────────────────────────────

  _recordSpend(conditionId, usdc) {
    const cid = (conditionId || '').toLowerCase();
    this.totalSpent += usdc;
    this.spentByMarket.set(cid, (this.spentByMarket.get(cid) ?? 0) + usdc);
    this.hourlySpends.push({ ts: Date.now(), usdc });
  }

  _rollingHourSpent() {
    const cutoff = Date.now() - HOUR_MS;
    // 轮询时执行清理 (以使数组条目数量受限)。
    while (this.hourlySpends.length && this.hourlySpends[0].ts < cutoff) {
      this.hourlySpends.shift();
    }
    return this.hourlySpends.reduce((a, b) => a + b.usdc, 0);
  }

  // ── 统计与辅助方法 ─────────────────────────────────────────────────────────

  stats() {
    return {
      copies:   this.copyCount,
      skips:    this.skipCount,
      failures: this.failCount,
      totalSpent:      this.totalSpent.toFixed(2),
      rollingHourUsdc: this._rollingHourSpent().toFixed(2),
      markets:         this.spentByMarket.size,
    };
  }

  _evSummary(ev) {
    return {
      target:     ev.target,
      tokenId:    ev.tokenId,
      slug:       ev.slug,
      price:      ev.price,
      size:       ev.size,
      usdc:       ev.usdc?.toFixed?.(2),
      ageMs:      ev.ageMs,
    };
  }
}

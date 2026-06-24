/**
 * pnl.js
 * 会话级 PnL (盈亏) 追踪器。
 *
 * 记录所有市场中的每次 BUY、MERGE 和 REDEEM 事件，
 * 并提供实时的盈亏数据统计，包括滚动 1 小时亏损检查
 * (供 index.js 中的回路断路器使用)。
 */
import logger from './logger.js';

export class PnlTracker {
  constructor() {
    // 每个市场的累加器：{ slug → { spent, merged, redeemed, buys } }
    this._markets = new Map();

    // 会话级总计金额
    this.sessionSpent    = 0;
    this.sessionMerged   = 0;
    this.sessionRedeemed = 0;

    // 滚动每小时亏损追踪：已实现亏损的 { ts, amount } 事件数组
    this._hourlyEvents = [];

    // 用于回路断路器的每小时汇总报告时间
    this._lastHourlyReport = Date.now();
  }

  // ── 记录事件 ────────────────────────────────────────────────────────────────
  recordBuy(slug, outcome, price, shares) {
    const m = this._get(slug);
    const usdc = price * shares;
    m.spent += usdc;
    m.buys.push({ ts: Date.now(), outcome, price, shares, usdc });
    this.sessionSpent += usdc;
  }

  recordMerge(slug, usdc) {
    const m = this._get(slug);
    m.merged += usdc;
    this.sessionMerged += usdc;
  }

  recordRedeem(slug, usdc, txHash) {
    const m = this._get(slug);
    m.redeemed += usdc;
    m.redeemTx = txHash;
    this.sessionRedeemed += usdc;
    this._logMarketSummary(slug);
  }

  // ── 查询方法 ────────────────────────────────────────────────────────────────
  marketPnl(slug) {
    const m = this._markets.get(slug);
    if (!m) return 0;
    return (m.merged + m.redeemed) - m.spent;
  }

  /** 会话级已实现盈亏 (不含未结算的活动仓位)。 */
  get sessionPnl() {
    return (this.sessionMerged + this.sessionRedeemed) - this.sessionSpent;
  }

  /**
   * 返回过去 60 分钟内的总已实现亏损。
   * 亏损在市场完全结算时被记录为负的 PnL 事件。
   */
  rollingHourlyLoss() {
    const cutoff = Date.now() - 60 * 60 * 1000;
    this._hourlyEvents = this._hourlyEvents.filter(e => e.ts >= cutoff);
    return this._hourlyEvents.filter(e => e.pnl < 0).reduce((s, e) => s - e.pnl, 0);
  }

  printSessionSummary() {
    const n = this._markets.size;
    logger.info('═══ PnL SESSION SUMMARY ═══', {
      markets:        n,
      sessionSpent:   this.sessionSpent.toFixed(2),
      sessionMerged:  this.sessionMerged.toFixed(2),
      sessionRedeemed: this.sessionRedeemed.toFixed(2),
      sessionPnl:     this.sessionPnl.toFixed(2),
    });
    for (const [slug, m] of this._markets) {
      const pnl = (m.merged + m.redeemed) - m.spent;
      logger.info(`  ${slug}`, {
        spent:    m.spent.toFixed(2),
        merged:   m.merged.toFixed(2),
        redeemed: m.redeemed.toFixed(2),
        pnl:      pnl.toFixed(2),
      });
    }
  }

  // ── 内部方法 ────────────────────────────────────────────────────────────────
  _get(slug) {
    if (!this._markets.has(slug)) {
      this._markets.set(slug, { spent: 0, merged: 0, redeemed: 0, buys: [], redeemTx: null });
    }
    return this._markets.get(slug);
  }

  _logMarketSummary(slug) {
    const m   = this._markets.get(slug);
    const pnl = (m.merged + m.redeemed) - m.spent;
    this._hourlyEvents.push({ ts: Date.now(), pnl });
    logger.info('Market settled', {
      slug,
      spent:    m.spent.toFixed(2),
      merged:   m.merged.toFixed(2),
      redeemed: m.redeemed.toFixed(2),
      pnl:      pnl.toFixed(2),
      sessionPnl: this.sessionPnl.toFixed(2),
    });
  }
}

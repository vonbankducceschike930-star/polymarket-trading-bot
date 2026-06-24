/**
 * copy/activityFeed.js
 * 极速轮询 Polymarket 的公共 data-api，以获取目标钱包交易的轮询器。
 *
 * 为什么选择轮询而非 WebSocket 订阅源？
 *   Polymarket 的用户 WebSocket 仅作用于您自己的 API 凭证，因此我们无法在该通道中接收其他钱包的成交事件。
 *   市场 WS 虽然会发布公共 `trade` 事件，但隐去了执行交易的钱包 (maker wallet)，因而无法按目标钱包过滤。
 *   获取特定钱包成交记录中延迟最低的公共源是调用 `GET /trades?user=<addr>`。
 *
 * 设计：
 *   - 使用 Keep-alive HTTP 代理以最大程度减少建立 TLS 连接的握手开销。
 *   - 对每个目标限制每次仅有一个进行中的请求 (如果前一个请求尚未返回，则跳过本次循环 — 避免在 data-api 响应缓慢时导致请求堆积)。
 *   - 通过 transactionHash + asset 进行去重 — 确保每个成交单条目的唯一性。
 *   - 对目标钱包自上次轮询以来的每次新 BUY (买入单) 触发 'trade' 事件。
 *
 * 触发的事件数据结构：
 *   {
 *     target,               // 我们正在跟单的钱包地址 (小写)
 *     tokenId,              // ERC-1155 仓位代币 id (字符串)
 *     conditionId,          // 0x 前缀的 bytes32 编码 (小写)
 *     side,                 // 'BUY' (始终为 BUY — 我们过滤掉了 SELL)
 *     price,                // 0..1 浮点数价格
 *     size,                 // 目标钱包交易的股份数量 (数值)
 *     usdc,                 // 目标钱包花费的 USDC 数量 (price*size)
 *     timestamp,            // unix 时间戳 (秒)
 *     ageMs,                // 事件触发时距离这笔交易发生的时间差 (毫秒)
 *     txHash,               // polygon 交易哈希
 *     slug,                 // 市场 slug (如果存在)
 *     question,             // 市场问题/标题 (如果存在)
 *     raw,                  // 用于调试的原始 trade 对象
 *   }
 */
import { EventEmitter } from 'events';
import http  from 'http';
import https from 'https';
import axios from 'axios';
import { DATA_API_URL } from '../config.js';
import logger from '../logger.js';
import { COPY_DEDUP_CACHE } from './config.js';

// 使用 Keep-alive 套接字能大幅降低每次请求的延迟 (免去 TLS 握手开销)。
const httpAgent  = new http.Agent({  keepAlive: true, maxSockets: 8 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });

const client = axios.create({
  baseURL:     DATA_API_URL,
  httpAgent,
  httpsAgent,
  timeout:     4_000,
  // 启用压缩可以节省网络字节传输，data-api 能够支持 gzip。
  headers:     { 'Accept-Encoding': 'gzip, deflate' },
});

// ── 类似 LRU 的 FIFO 去重集合 ────────────────────────────────────────────────
class FifoSet {
  constructor(cap) { this.cap = cap; this.set = new Set(); this.queue = []; }
  has(k) { return this.set.has(k); }
  add(k) {
    if (this.set.has(k)) return;
    this.set.add(k);
    this.queue.push(k);
    if (this.queue.length > this.cap) {
      const drop = this.queue.shift();
      this.set.delete(drop);
    }
  }
}

// ── 公共 API ─────────────────────────────────────────────────────────────────
export class ActivityFeed extends EventEmitter {
  /**
   * @param {string[]} targets    - 待监控的小写代理钱包地址列表
   * @param {number}   pollMs     - 对每个目标进行轮询的间隔毫秒数
   */
  constructor(targets, pollMs) {
    super();
    this.targets   = targets;
    this.pollMs    = pollMs;
    this._timers   = new Map();
    this._inFlight = new Map();  // target → bool
    this._seen     = new FifoSet(COPY_DEDUP_CACHE);
    this._bootTs   = Math.floor(Date.now() / 1000);
    // 在首次对各个目标轮询时，我们仅标记历史订单为 seen (不触发跟单事件)，以防止在启动时触发大量过期的跟单交易。
    this._warmedUp = new Set();
    this._stopped  = false;
  }

  start() {
    logger.info('copy.ActivityFeed: starting', {
      targets: this.targets,
      pollMs:  this.pollMs,
    });
    for (const t of this.targets) this._schedule(t, 0);
  }

  stop() {
    this._stopped = true;
    for (const t of this._timers.values()) clearTimeout(t);
    this._timers.clear();
  }

  _schedule(target, delayMs) {
    if (this._stopped) return;
    const t = setTimeout(() => this._tick(target), delayMs);
    // 调用 unref，以防进程在触发停机信号后被定时器拖延而无法退出。
    t.unref?.();
    this._timers.set(target, t);
  }

  async _tick(target) {
    if (this._stopped) return;
    if (this._inFlight.get(target)) {
      // 上一个请求仍未完成 — 在下一个 tick 再次尝试。
      this._schedule(target, this.pollMs);
      return;
    }
    this._inFlight.set(target, true);
    const startedAt = Date.now();

    try {
      // limit=25 足够：在 250 毫秒的轮询间隔下，目标用户需要达到 >100 笔交易/秒才会溢出。默认排序为从新到旧。
      const res = await client.get('/trades', {
        params: { user: target, limit: 25, takerOnly: false },
      });
      const trades = Array.isArray(res.data) ? res.data : [];
      this._process(target, trades);
    } catch (err) {
      // 网络抖动很常见 — 记录为 debug 级别，而不是 error 级别。
      logger.debug('copy.ActivityFeed: poll error', {
        target,
        err: err.message,
        status: err.response?.status,
      });
    } finally {
      this._inFlight.set(target, false);
      const elapsed = Date.now() - startedAt;
      // 安排下一个轮询周期，最小设为 50 毫秒，以避免死循环。
      const next = Math.max(50, this.pollMs - elapsed);
      this._schedule(target, next);
    }
  }

  _process(target, trades) {
    // data-api 返回最新的排在最前。我们逆序处理 (旧 → 新)，
    // 以便下游事件按时间顺序被处理。对于目标的首次轮询，
    // 我们仅将 id 标记为 seen (不触发 emit)，以跳过未启动前的旧数据。
    const firstPoll = !this._warmedUp.has(target);
    const ordered = [...trades].reverse();

    for (const t of ordered) {
      const id = this._tradeKey(t);
      if (!id) continue;
      if (this._seen.has(id)) continue;
      this._seen.add(id);

      if (firstPoll) continue; // 不处理启动前的旧数据

      const norm = this._normalize(target, t);
      if (!norm) continue;
      if (norm.side !== 'BUY') continue; // 仅跟买单

      this.emit('trade', norm);
    }

    if (firstPoll) this._warmedUp.add(target);
  }

  _tradeKey(t) {
    // 首选使用 transactionHash + asset (能确保每条成交的唯一性)
    const tx    = (t.transactionHash ?? t.transaction_hash ?? '').toLowerCase();
    const asset = (t.asset ?? t.asset_id ?? t.tokenId ?? '').toString();
    if (tx && asset) return `${tx}:${asset}`;
    // 备用方案：timestamp+asset+size+price (也能提供足够的碰撞抗性)
    const ts = t.timestamp ?? t.match_time ?? t.created_at ?? '';
    return `${ts}:${asset}:${t.size}:${t.price}`;
  }

  _normalize(target, t) {
    const side    = (t.side ?? '').toString().toUpperCase();
    const tokenId = (t.asset ?? t.asset_id ?? t.tokenId ?? '').toString();
    const price   = Number(t.price);
    const size    = Number(t.size);
    if (!tokenId || !side || !Number.isFinite(price) || !Number.isFinite(size)) return null;

    // data-api 通常以 unix 秒数 (SECONDS) 返回 `timestamp`。
    const tsRaw = Number(t.timestamp ?? t.match_time ?? t.created_at ?? 0);
    const timestamp = tsRaw > 1e12 ? Math.floor(tsRaw / 1000) : tsRaw; // 如果是毫秒则转换为秒
    const ageMs = Date.now() - timestamp * 1000;

    return {
      target,
      tokenId,
      conditionId: (t.conditionId ?? t.condition_id ?? '').toString().toLowerCase(),
      side,
      price,
      size,
      usdc: price * size,
      timestamp,
      ageMs,
      txHash: (t.transactionHash ?? t.transaction_hash ?? '').toLowerCase(),
      slug:     t.slug     ?? t.eventSlug ?? null,
      question: t.question ?? t.title     ?? null,
      outcome:  t.outcome  ?? null,
      raw:      t,
    };
  }
}

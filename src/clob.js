/**
 * clob.js
 * Polymarket CLOB (限价订单簿) 客户端：REST + WebSocket。
 *
 * 职责：
 *  - L1 授权：通过使用外部账户 (EOA) 私钥对 EIP-712 消息进行签名，从而派生出 API 凭证 (apiKey, secret, passphrase)。
 *  - HMAC 授权：对每个 REST 请求进行签名。
 *  - 对买入限价单 (BUY limit) 和市价单 (market) 进行 EIP-712 订单签名。
 *  - REST 辅助函数：postOrder、cancelOrder、cancelAll、getOpenOrders、getBook。
 *  - WebSocket：订阅一对 tokenId 的订单簿快照 + 价格变化差异 (diffs)；为 Trader 提供 EventEmitter 接口以供消费。
 */
import crypto from 'crypto';
import { EventEmitter } from 'events';
import axios from 'axios';
import WebSocket from 'ws';
import { ethers } from 'ethers';
import {
  CLOB_API_URL,
  CLOB_WS_URL,
  GAMMA_API_URL,
  PROXY_WALLET,
  ORDER_DOMAIN,
  ORDER_DOMAIN_BINARY,
  ORDER_TYPES,
  AUTH_DOMAIN,
  AUTH_TYPES,
  USDC_SCALE,
  TOKEN_DECIMALS,
  SIGNATURE_TYPE,
} from './config.js';
import logger from './logger.js';

// ── 买卖方向常量 (必须是字符串 "BUY"/"SELL"，而不能是整数) ──────────────────────
const SIDE_BUY  = 'BUY';
const SIDE_SELL = 'SELL';

const ROUNDING_CONFIG = {
  '0.1':    { price: 1, size: 2, amount: 3 },
  '0.01':   { price: 2, size: 2, amount: 4 },
  '0.001':  { price: 3, size: 2, amount: 5 },
  '0.0001': { price: 4, size: 2, amount: 6 },
};

function roundDown(x, digits) {
  const f = 10 ** digits;
  return Math.floor(x * f) / f;
}

function roundUp(x, digits) {
  const f = 10 ** digits;
  return Math.ceil(x * f) / f;
}

function roundNormal(x, digits) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function decimalPlaces(x) {
  const s = x.toString();
  if (s.includes('e-')) {
    const [, exp] = s.split('e-');
    return parseInt(exp, 10);
  }
  const parts = s.split('.');
  return parts[1]?.length ?? 0;
}

function toTokenDecimals(x) {
  const scaled = x * USDC_SCALE;
  return BigInt(Math.round(scaled)).toString();
}

function getRoundConfig(tickSize) {
  return ROUNDING_CONFIG[String(tickSize)] ?? ROUNDING_CONFIG['0.01'];
}

// ── HMAC 授权请求头 (适用于所有交易终结点) ─────────────────────────────────────
function buildHeaders(method, path, body = '') {
  if (!ClobClient._creds) throw new Error('CLOB credentials not initialised — call ClobClient.init() first');
  if (!ClobClient._signerAddress) throw new Error('CLOB signer address not initialised — call ClobClient.init() first');
  const { apiKey, secret, passphrase } = ClobClient._creds;
  const ts  = Math.floor(Date.now() / 1000).toString();
  const msg = ts + method.toUpperCase() + path + body;
  // 将 base64 密钥解码为原始字节（如官方 SDK 所做），然后将 HMAC 输出编码为 URL 安全的 base64。
  const secretBytes = Buffer.from(secret.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const rawSig = crypto.createHmac('sha256', secretBytes).update(msg).digest('base64');
  const sig = rawSig.replace(/\+/g, '-').replace(/\//g, '_');
  return {
    // Polymarket L2 授权需要与 API 密钥绑定的 EOA 签名者地址，而不是代理钱包/出资者地址。
    'POLY_ADDRESS':    ClobClient._signerAddress,
    'POLY_SIGNATURE':  sig,
    'POLY_TIMESTAMP':  ts,
    'POLY_NONCE':      '0',
    'POLY_API_KEY':    apiKey,
    'POLY_PASSPHRASE': passphrase,
    'Content-Type':    'application/json',
  };
}

// ── REST 基础调用 ─────────────────────────────────────────────────────────────
async function restCall(method, path, data = null, auth = true) {
  const url    = CLOB_API_URL + path;
  const body   = data ? JSON.stringify(data) : '';
  const config = {
    method,
    url,
    headers: auth ? buildHeaders(method, path, body) : { 'Content-Type': 'application/json' },
  };
  if (data) config.data = data;
  try {
    const res = await axios(config);
    return res.data;
  } catch (err) {
    const status = err.response?.status;
    const detail = err.response?.data;
    if (
      auth &&
      status === 401 &&
      !config._retriedAfterRefresh &&
      /invalid api key/i.test(detail?.error ?? '')
    ) {
      logger.warn('CLOB: cached API credentials rejected, deriving fresh credentials and retrying');
      await ClobClient.refreshCredentials();
      const retryConfig = {
        ...config,
        headers: buildHeaders(method, path, body),
        _retriedAfterRefresh: true,
      };
      const retryRes = await axios(retryConfig);
      return retryRes.data;
    }
    logger.error('CLOB REST error', { method, path, status, detail });
    throw err;
  }
}

// ── EIP-712 订单签名 ──────────────────────────────────────────────────────────
/**
 * 构建并签署买入限价单 (BUY limit order) 结构体。
 *
 * @param {ethers.Wallet} wallet    - 签名者钱包 (EOA)
 * @param {string}        tokenId   - ERC-1155 代币 ID (作为十进制字符串)
 * @param {number}        price     - 例如 0.50 (人类友好单位，0–1)
 * @param {number}        shares    - 例如 100 (人类友好单位)
 * @param {number}        expiry    - unix 时间戳 (0 = GTC 永久有效)
 * @param {boolean}       negRisk   - true  → 负风险 CTF 交易 (Neg Risk CTF Exchange) (互补代币/多选市场)
 *                                    false → 标准 CTF 交易 (standard CTF Exchange) (二元 YES/NO 市场)
 * @returns {{ orderData, signature }}
 */
async function buildLimitBuyOrder(wallet, tokenId, price, shares, expiry = 0, negRisk = true, feeRateBps = '0', tickSize = '0.01') {
  const roundConfig = getRoundConfig(tickSize);
  const rawPrice = roundNormal(price, roundConfig.price);
  const rawTakerAmt = roundDown(shares, roundConfig.size);

  let rawMakerAmt = rawTakerAmt * rawPrice;
  if (decimalPlaces(rawMakerAmt) > roundConfig.amount) {
    rawMakerAmt = roundUp(rawMakerAmt, roundConfig.amount + 4);
    if (decimalPlaces(rawMakerAmt) > roundConfig.amount) {
      rawMakerAmt = roundDown(rawMakerAmt, roundConfig.amount);
    }
  }

  const makerAmt = toTokenDecimals(rawMakerAmt);
  const takerAmt = toTokenDecimals(rawTakerAmt);
  const saltInt  = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

  const signData = {
    salt:          saltInt,
    maker:         PROXY_WALLET,
    signer:        wallet.address,
    taker:         ethers.ZeroAddress,
    tokenId:       tokenId,
    makerAmount:   makerAmt,
    takerAmount:   takerAmt,
    expiration:    expiry.toString(),
    nonce:         '0',
    feeRateBps:    feeRateBps.toString(),
    side:          0,
    signatureType: SIGNATURE_TYPE,
  };

  const domain = negRisk ? ORDER_DOMAIN : ORDER_DOMAIN_BINARY;
  const signature = await wallet.signTypedData(domain, ORDER_TYPES, signData);

  const orderData = {
    ...signData,
    side: SIDE_BUY,
    salt: saltInt,
  };

  return { orderData, signature };
}

async function buildMarketBuyOrder(wallet, tokenId, maxPrice, amountUsdc, expiry = 0, negRisk = true, feeRateBps = '0', tickSize = '0.01') {
  const roundConfig = getRoundConfig(tickSize);
  const rawPrice = roundDown(maxPrice, roundConfig.price);
  const rawMakerAmt = roundDown(amountUsdc, roundConfig.size);

  let rawTakerAmt = rawMakerAmt / rawPrice;
  if (decimalPlaces(rawTakerAmt) > roundConfig.amount) {
    rawTakerAmt = roundUp(rawTakerAmt, roundConfig.amount + 4);
    if (decimalPlaces(rawTakerAmt) > roundConfig.amount) {
      rawTakerAmt = roundDown(rawTakerAmt, roundConfig.amount);
    }
  }

  const makerAmt = toTokenDecimals(rawMakerAmt);
  const takerAmt = toTokenDecimals(rawTakerAmt);
  const saltInt  = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

  const signData = {
    salt:          saltInt,
    maker:         PROXY_WALLET,
    signer:        wallet.address,
    taker:         ethers.ZeroAddress,
    tokenId:       tokenId,
    makerAmount:   makerAmt,
    takerAmount:   takerAmt,
    expiration:    expiry.toString(),
    nonce:         '0',
    feeRateBps:    feeRateBps.toString(),
    side:          0,
    signatureType: SIGNATURE_TYPE,
  };

  const domain = negRisk ? ORDER_DOMAIN : ORDER_DOMAIN_BINARY;
  const signature = await wallet.signTypedData(domain, ORDER_TYPES, signData);

  const orderData = {
    ...signData,
    side: SIDE_BUY,
    salt: saltInt,
  };

  return { orderData, signature };
}

// ── 公共 API ──────────────────────────────────────────────────────────────────
export class ClobClient {
  static _creds = null;
  static _signerAddress = null;
  static _wallet = null;
  static _takerFeeCache = new Map();

  /**
   * 初始化客户端。
   * 首选 Polymarket 记载 of L1 -> L2 授权流程，并在启动时从签名者派生凭证。
   * 如果派生失败且提供了显式凭证，则作为最后的备用手段。
   */
  static async init(wallet, { apiKey, secret, passphrase } = {}) {
    ClobClient._wallet = wallet;
    ClobClient._signerAddress = wallet.address;
    try {
      logger.info('CLOB: deriving API credentials via L1 auth…');
      ClobClient._creds = await ClobClient._deriveCredentials(wallet);
      logger.info('CLOB: credentials derived', { apiKey: ClobClient._creds.apiKey });
      return;
    } catch (err) {
      if (apiKey && secret && passphrase) {
        ClobClient._creds = { apiKey, secret, passphrase };
        logger.warn('CLOB: credential derivation failed, falling back to provided credentials', {
          err: err.message,
        });
        return;
      }
      throw err;
    }
  }

  static async refreshCredentials() {
    if (!ClobClient._wallet) {
      throw new Error('CLOB wallet not initialised — cannot refresh API credentials');
    }
    ClobClient._creds = await ClobClient._deriveCredentials(ClobClient._wallet);
    logger.info('CLOB: refreshed API credentials', { apiKey: ClobClient._creds.apiKey });
    return ClobClient._creds;
  }

  /** L1 授权：签署 EIP-712 授权消息并 POST 到 /auth/api-key */
  static async _deriveCredentials(wallet) {
    const ts    = Math.floor(Date.now() / 1000).toString();
    const nonce = 0;
    const authMsg = {
      address:   wallet.address,
      timestamp: ts,
      nonce,
      message:   'This message attests that I control the given wallet',
    };
    const sig = await wallet.signTypedData(AUTH_DOMAIN, AUTH_TYPES, authMsg);

    const headers = {
      // L1 授权也需要 EOA 签名者地址，而非代理钱包。
      'POLY_ADDRESS':   wallet.address,
      'POLY_SIGNATURE': sig,
      'POLY_TIMESTAMP': ts,
      'POLY_NONCE':     nonce.toString(),
      'Content-Type':   'application/json',
    };
    // 优先派生 nonce=0 的现有密钥。对于已经拥有凭证的钱包，创建新密钥会失败，而这是最常见的情况。
    try {
      const res = await axios.get(`${CLOB_API_URL}/auth/derive-api-key`, { headers });
      const { apiKey, secret, passphrase } = res.data;
      return { apiKey, secret, passphrase };
    } catch (err) {
      logger.warn('CLOB: derive-api-key failed, trying create-api-key', {
        status: err.response?.status,
        detail: err.response?.data,
      });
      const res = await axios.post(`${CLOB_API_URL}/auth/api-key`, {}, { headers });
      const { apiKey, secret, passphrase } = res.data;
      return { apiKey, secret, passphrase };
    }
  }

  /** 返回当前的 API 凭证 (用于 WS 授权)。 */
  static get creds() {
    return ClobClient._creds;
  }

  static async getTakerFeeBps(tokenId) {
    const cached = ClobClient._takerFeeCache.get(tokenId);
    if (cached !== undefined) return cached;

    const res = await axios.get(`${GAMMA_API_URL}/markets?clob_token_ids=${tokenId}`, {
      timeout: 10_000,
    });
    const market = res.data?.[0];
    const fee = String(market?.takerBaseFee ?? 0);
    ClobClient._takerFeeCache.set(tokenId, fee);
    return fee;
  }

  // ── 订单簿 (Order book) ──────────────────────────────────────────────────────

  /**
   * 获取代币的完整订单簿。
   * 返回：
   *   { bids, asks, tickSize, minOrderSize }
   *
   * tickSize    – 最小价格变动单位（例如 0.01）。价格必须符合该要求，否则 CLOB 会拒绝订单并返回 INVALID_ORDER_MIN_TICK_SIZE。
   * minOrderSize – 以 USDC 计的最小订单大小（通常为 5）。
   */
  static async getBook(tokenId) {
    const raw = await restCall('GET', `/book?token_id=${tokenId}`, null, false);
    return {
      bids:         (raw.bids ?? []).map(b => ({ price: parseFloat(b.price), size: parseFloat(b.size) })),
      asks:         (raw.asks ?? []).map(a => ({ price: parseFloat(a.price), size: parseFloat(a.size) })),
      tickSize:     parseFloat(raw.tick_size    ?? '0.01'),
      minOrderSize: parseFloat(raw.min_order_size ?? '5'),
    };
  }

  /**
   * 返回代币的最佳卖价 (best ask) 以及市场的最小变动单位 (tick size)。
   * { price, size, tickSize, minOrderSize } ，若无流动性则返回 null。
   */
  static async getBestAsk(tokenId) {
    const book = await ClobClient.getBook(tokenId);
    const best = book.asks.length
      ? book.asks.reduce((a, b) => (a.price <= b.price ? a : b))
      : null;
    if (!best) return null;
    return { ...best, tickSize: book.tickSize, minOrderSize: book.minOrderSize };
  }

  // ── 订单管理 ────────────────────────────────────────────────────────────────

  /**
   * 向 CLOB 发送一个 GTC (一直有效) 买入限价单 (limit BUY)。
   * @param {boolean} negRisk - 负风险市场为 true，标准二元市场为 false
   * 返回 orderId 字符串，如果被拒绝则抛出异常。
   */
  static async postLimitBuy(wallet, tokenId, price, shares, negRisk = true) {
    const feeRateBps = await ClobClient.getTakerFeeBps(tokenId);
    const { tickSize } = await ClobClient.getBook(tokenId);
    const { orderData, signature } = await buildLimitBuyOrder(
      wallet, tokenId, price, shares, 0, negRisk, feeRateBps, tickSize,
    );
    const body = {
      order: { ...orderData, signature },
      owner:     ClobClient._creds.apiKey,  // API 密钥 UUID，而非代理钱包
      orderType: 'GTC',
    };
    const path = '/order';
    const res  = await restCall('POST', path, body);
    if (!res.success) throw new Error(`Order rejected: ${res.errorMsg ?? JSON.stringify(res)}`);
    logger.debug('CLOB: limit buy posted', { tokenId, price, shares, orderId: res.orderId });
    return res.orderId;
  }

  /**
   * 发送一个 FAK (立即成交否则取消) 买入单。
   *
   * FAK 是 Polymarket 上正确的 "IOC" 类型：
   *   – 立即以等于或低于 maxPrice 的价格尽可能多地撮合股份。
   *   – 任何未成交的剩余部分将被取消（绝不在订单簿上挂单）。
   *
   * 适用于跟单买入，以及任何可以接受部分成交的吃单 (taker) 订单。
   *
   * @param {boolean} negRisk - 负风险市场为 true，标准二元市场为 false
   */
  static async postIOCBuy(wallet, tokenId, maxPrice, amountUsdc, negRisk = true) {
    const feeRateBps = await ClobClient.getTakerFeeBps(tokenId);
    const { tickSize } = await ClobClient.getBook(tokenId);
    const { orderData, signature } = await buildMarketBuyOrder(
      wallet, tokenId, maxPrice, amountUsdc, 0, negRisk, feeRateBps, tickSize,
    );
    const body = {
      order: { ...orderData, signature },
      owner:     ClobClient._creds.apiKey,  // API 密钥 UUID，而非代理钱包
      orderType: 'FAK',
    };
    const path = '/order';
    const res  = await restCall('POST', path, body);
    if (res.success === false) {
      logger.warn('CLOB: FAK buy rejected', { tokenId, errorMsg: res.errorMsg, status: res.status });
    } else {
      logger.debug('CLOB: FAK buy posted', { tokenId, maxPrice, amountUsdc, status: res.status });
    }
    return res;
  }

  /**
   * 发送一个 FOK (全部成交或立即取消) 买入单。
   *
   * 整个订单必须立即完全成交，否则整笔订单将被取消。在需要“要么全部成交，要么完全不成交”时使用
   * （例如，套利机器人需要两边仓位同时同等成交，以保持 delta 中性）。
   *
   * @param {boolean} negRisk - 负风险市场为 true，标准二元市场为 false
   */
  static async postFOKBuy(wallet, tokenId, maxPrice, amountUsdc, negRisk = true) {
    const feeRateBps = await ClobClient.getTakerFeeBps(tokenId);
    const { tickSize } = await ClobClient.getBook(tokenId);
    const { orderData, signature } = await buildMarketBuyOrder(
      wallet, tokenId, maxPrice, amountUsdc, 0, negRisk, feeRateBps, tickSize,
    );
    const body = {
      order: { ...orderData, signature },
      owner:     ClobClient._creds.apiKey,  // API 密钥 UUID，而非代理钱包
      orderType: 'FOK',
    };
    const path = '/order';
    const res  = await restCall('POST', path, body);
    if (res.success === false) {
      logger.warn('CLOB: FOK buy rejected', { tokenId, errorMsg: res.errorMsg, status: res.status });
    } else {
      logger.debug('CLOB: FOK buy posted', { tokenId, maxPrice, amountUsdc, status: res.status });
    }
    return res;
  }

  /**
   * 通过 orderId 取消单个订单。
   */
  static async cancelOrder(orderId) {
    const path = `/order/${orderId}`;
    const res  = await restCall('DELETE', path);
    logger.debug('CLOB: order cancelled', { orderId });
    return res;
  }

  /**
   * 取消该钱包的所有活动订单。
   */
  static async cancelAll() {
    const path = '/orders';
    const res  = await restCall('DELETE', path);
    logger.info('CLOB: all orders cancelled');
    return res;
  }

  /**
   * 取消特定市场 (conditionId) 的所有活动订单。
   */
  static async cancelMarket(conditionId) {
    const path = `/orders/cancel/market`;
    const res  = await restCall('DELETE', path, { market: conditionId });
    logger.debug('CLOB: market orders cancelled', { conditionId });
    return res;
  }

  /**
   * 获取该钱包在某个市场上的所有活动订单。
   * 返回订单对象数组，格式为 { id, tokenId, price, size, side }。
   */
  static async getOpenOrders(conditionId) {
    const path = `/orders?market=${conditionId}&maker_address=${PROXY_WALLET}`;
    const res  = await restCall('GET', path);
    return res ?? [];
  }
}

// ── WebSocket 订单簿订阅源 (Book feed) ─────────────────────────────────────────
/**
 * BookFeed 订阅一对 tokenId 的实时订单簿更新。
 * 在内存中维护每个代币的最佳卖价 (best-ask)。
 * 触发事件：
 *   'snapshot'   ({tokenId, bids, asks})  – 初始完整订单簿
 *   'update'     ({tokenId, bestAsk})     – 最佳卖价发生变化时
 *   'fill'       ({tokenId, price, size}) – 我们的订单成交时
 *   'error'      (err)
 *   'close'      ()
 */
export class BookFeed extends EventEmitter {
  constructor(tokenIds) {
    super();
    this.tokenIds = tokenIds;
    this.bestAsks = {};   // tokenId → { price, size }
    this._ws = null;
    this._reconnectDelay = 1000;
    this._closed = false;
  }

  start() {
    this._connect();
  }

  stop() {
    this._closed = true;
    this._ws?.close();
  }

  getBestAsk(tokenId) {
    return this.bestAsks[tokenId] ?? null;
  }

  _connect() {
    if (this._closed) return;
    const ws = new WebSocket(CLOB_WS_URL + 'market');
    this._ws = ws;

    ws.on('open', () => {
      logger.debug('BookFeed: WS connected, subscribing', { tokenIds: this.tokenIds });
      ws.send(JSON.stringify({
        type:                   'market',
        assets_ids:             this.tokenIds,
        custom_feature_enabled: true, // 启用 best_bid_ask, new_market, market_resolved 事件
      }));
      this._reconnectDelay = 1000; // 成功连接时重置退避时间
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        this._handleMessage(msg);
      } catch (e) {
        logger.warn('BookFeed: parse error', { err: e.message });
      }
    });

    ws.on('error', (err) => {
      logger.error('BookFeed: WS error', { err: err.message });
      this.emit('error', err);
    });

    ws.on('close', () => {
      if (!this._closed) {
        logger.warn(`BookFeed: WS closed, reconnecting in ${this._reconnectDelay}ms`);
        setTimeout(() => {
          this._reconnectDelay = Math.min(this._reconnectDelay * 2, 30_000);
          this._connect();
        }, this._reconnectDelay);
      } else {
        this.emit('close');
      }
    });
  }

  _handleMessage(msg) {
    const { event_type, asset_id } = msg;

    if (event_type === 'book') {
      // 完整快照
      const asks = (msg.asks ?? []).map(a => ({ price: parseFloat(a.price), size: parseFloat(a.size) }));
      const bids = (msg.bids ?? []).map(b => ({ price: parseFloat(b.price), size: parseFloat(b.size) }));
      this.emit('snapshot', { tokenId: asset_id, bids, asks });
      const best = this._bestAsk(asks);
      if (best) {
        this.bestAsks[asset_id] = best;
        this.emit('update', { tokenId: asset_id, bestAsk: best });
      }
      return;
    }

    if (event_type === 'price_change') {
      // 增量差异 (diff)
      const changes = msg.changes ?? [];
      for (const c of changes) {
        if (c.side !== 'SELL') continue; // 仅卖方 (asks)
        const price = parseFloat(c.price);
        const size  = parseFloat(c.size);
        const cur   = this.bestAsks[asset_id];

        if (size === 0 && cur && Math.abs(cur.price - price) < 1e-9) {
          // 最佳档位被移除 — 需要回退到 REST API 以寻找新的最佳卖价
          this._refreshBestAsk(asset_id);
        } else if (!cur || price < cur.price || (Math.abs(price - cur.price) < 1e-9 && size !== cur.size)) {
          this.bestAsks[asset_id] = { price, size };
          this.emit('update', { tokenId: asset_id, bestAsk: { price, size } });
        }
      }
      return;
    }

    if (event_type === 'best_bid_ask') {
      // 快速盘口更新 (需要 custom_feature_enabled: true)。
      // 直接更新最佳卖价，而无需重新解析完整的 price_change 差异。
      const bestAsk = parseFloat(msg.best_ask);
      if (!isNaN(bestAsk) && bestAsk > 0) {
        const cur = this.bestAsks[asset_id];
        if (!cur || Math.abs(cur.price - bestAsk) > 1e-9) {
          this.bestAsks[asset_id] = { price: bestAsk, size: cur?.size ?? 0 };
          this.emit('update', { tokenId: asset_id, bestAsk: this.bestAsks[asset_id] });
        }
      }
      return;
    }

    if (event_type === 'trade') {
      // 发生了一笔交易 (有人在订单簿上撮合成功)
      this.emit('trade', { tokenId: asset_id, price: parseFloat(msg.price), size: parseFloat(msg.size) });
      return;
    }
  }

  _bestAsk(asks) {
    if (!asks.length) return null;
    return asks.reduce((a, b) => (a.price <= b.price ? a : b));
  }

  async _refreshBestAsk(tokenId) {
    try {
      const best = await ClobClient.getBestAsk(tokenId);
      if (best) {
        this.bestAsks[tokenId] = best;
        this.emit('update', { tokenId, bestAsk: best });
      }
    } catch (e) {
      logger.warn('BookFeed: refresh best ask failed', { tokenId, err: e.message });
    }
  }
}

// ── 用户成交 WebSocket ────────────────────────────────────────────────────────
/**
 * FillFeed 订阅用户级别的成交事件。
 * 触发 'fill' 事件: { tokenId, price, size, side, orderId, matchedAt }
 */
export class FillFeed extends EventEmitter {
  constructor() {
    super();
    this._ws = null;
    this._closed = false;
  }

  start() {
    this._connect();
  }

  stop() {
    this._closed = true;
    this._ws?.close();
  }

  _connect() {
    if (this._closed) return;
    const creds = ClobClient.creds;
    if (!creds) throw new Error('FillFeed: CLOB not initialised');

    const ws = new WebSocket(CLOB_WS_URL + 'user');
    this._ws = ws;

    ws.on('open', () => {
      ws.send(JSON.stringify({
        auth: {
          apiKey:    creds.apiKey,
          secret:    creds.secret,
          passphrase: creds.passphrase,
        },
        assets_ids: [],
      }));
      logger.debug('FillFeed: user WS connected');
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.event_type === 'trade' || msg.type === 'TRADE') {
          this.emit('fill', {
            tokenId:   msg.asset_id,
            price:     parseFloat(msg.price),
            size:      parseFloat(msg.size),
            side:      msg.side,
            orderId:   msg.id ?? msg.orderId,
            matchedAt: msg.timestamp,
          });
        }
      } catch { /* ignore */ }
    });

    ws.on('error', (err) => logger.error('FillFeed: error', { err: err.message }));
    ws.on('close', () => {
      if (!this._closed) {
        setTimeout(() => this._connect(), 2000);
      }
    });
  }
}

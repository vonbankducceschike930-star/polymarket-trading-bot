/**
 * market.js
 * 通过 Polymarket Gamma API 进行市场发现。
 *
 * btc-updown-5m 市场遵循以下命名方案：
 *   slug = "btc-updown-5m-<unix_ts>"，其中 unix_ts 是窗口开启时间
 *   (300 秒的整数倍)。
 *
 * 职责：
 *  - 计算下一个市场窗口的时间戳。
 *  - 从 Gamma API 获取市场的 conditionId 以及 Up/Down 的 tokenId。
 *  - 持续轮询直到市场被解析 (用于计算赎回时间)。
 */
import axios from 'axios';
import { DATA_API_URL, GAMMA_API_URL, MARKET_WINDOW_SECONDS, TARGET_WALLET } from './config.js';
import logger from './logger.js';

// ── Slug 与时间戳辅助函数 ──────────────────────────────────────────────────────
/**
 * 返回当前 5 分钟窗口开启的 unix 时间戳。
 * 例如：如果当前时间为 06:42:30，窗口开启时间为 06:40:00 (5 分钟网格上以 :00 结尾的时间戳)。
 */
export function currentWindowTs() {
  return Math.floor(Date.now() / 1000 / MARKET_WINDOW_SECONDS) * MARKET_WINDOW_SECONDS;
}

/**
 * 返回下一个 5 分钟窗口开启的 unix 时间戳。
 */
export function nextWindowTs() {
  return currentWindowTs() + MARKET_WINDOW_SECONDS;
}

/**
 * 构建给定窗口开启时间戳的 slug。
 */
export function slugFor(ts) {
  return `btc-updown-5m-${ts}`;
}

/**
 * 距离目标 unix 时间戳剩余的毫秒数。
 */
export function msUntil(unixTs) {
  return unixTs * 1000 - Date.now();
}

function normaliseWalletAddress(address) {
  return typeof address === 'string' ? address.toLowerCase() : '';
}

// ── Gamma API ─────────────────────────────────────────────────────────────────
/**
 * 获取给定 slug 的市场元数据。
 *
 * 返回：
 * {
 *   conditionId: '0x…',
 *   slug: 'btc-updown-5m-…',
 *   windowTs: <unix_ts>,     // 窗口开启 unix 时间戳
 *   upToken:   { tokenId: '123…', outcome: 'Up',   outcomeIndex: 0 },
 *   downToken: { tokenId: '456…', outcome: 'Down',  outcomeIndex: 1 },
 *   active: true|false,
 *   resolved: true|false,
 * }
 *
 * 如果市场尚未创建，则抛出异常 (Polymarket 尚未创建该市场)。
 */
export async function fetchMarket(slug) {
  const url = `${GAMMA_API_URL}/markets?slug=${encodeURIComponent(slug)}`;
  const res = await axios.get(url, { timeout: 10_000 });
  const markets = res.data;

  if (!markets || !markets.length) {
    throw new Error(`Market not found: ${slug}`);
  }

  const m = markets[0];
  const tokens = m.tokens ?? m.clobTokenIds ?? [];

  // 规范化代币结构 (Gamma API 会返回对象或扁平的代币 ID 字符串)
  const normTokens = tokens.map((t, i) => {
    if (typeof t === 'string') {
      return { tokenId: t, outcome: i === 0 ? 'Up' : 'Down', outcomeIndex: i };
    }
    return {
      tokenId:      t.token_id ?? t.tokenId,
      outcome:      t.outcome ?? (i === 0 ? 'Up' : 'Down'),
      outcomeIndex: t.outcome_index ?? i,
    };
  });

  const upToken   = normTokens.find(t => t.outcome === 'Up'   || t.outcomeIndex === 0);
  const downToken = normTokens.find(t => t.outcome === 'Down'  || t.outcomeIndex === 1);

  if (!upToken || !downToken) {
    throw new Error(`Cannot find Up/Down tokens for market: ${slug} → ${JSON.stringify(tokens)}`);
  }

  const ts = parseInt(slug.split('-').at(-1), 10);

  return {
    conditionId:  m.condition_id ?? m.conditionId,
    slug,
    windowTs:     ts,
    upToken,
    downToken,
    active:       m.active ?? !m.closed,
    resolved:     !!(m.resolved ?? m.is_resolved),
    question:     m.question ?? m.title,
  };
}

/**
 * 从 Data API 获取 Polymarket 代理钱包的详细仓位数据。
 *
 * 适用于需要检查目标钱包的实时持仓、大小、均价和市场元数据的跟单交易逻辑。
 */
export async function fetchWalletPositions(proxyWallet, {
  sizeThreshold = 1,
  limit = 100,
  offset = 0,
  sortBy = 'TOKENS',
  sortDirection = 'DESC',
} = {}) {
  const wallet = normaliseWalletAddress(proxyWallet);
  if (!wallet) throw new Error('fetchWalletPositions: proxyWallet is required');

  const res = await axios.get(`${DATA_API_URL}/positions`, {
    timeout: 10_000,
    params: {
      user: wallet,
      sizeThreshold,
      limit,
      offset,
      sortBy,
      sortDirection,
    },
  });

  return (res.data ?? []).map((position) => ({
    proxyWallet: normaliseWalletAddress(position.proxyWallet ?? wallet),
    asset: position.asset ?? '',
    conditionId: position.conditionId ?? '',
    size: Number(position.size ?? 0),
    avgPrice: Number(position.avgPrice ?? 0),
    initialValue: Number(position.initialValue ?? 0),
    currentValue: Number(position.currentValue ?? 0),
    cashPnl: Number(position.cashPnl ?? 0),
    percentPnl: Number(position.percentPnl ?? 0),
    totalBought: Number(position.totalBought ?? 0),
    realizedPnl: Number(position.realizedPnl ?? 0),
    percentRealizedPnl: Number(position.percentRealizedPnl ?? 0),
    curPrice: Number(position.curPrice ?? 0),
    redeemable: Boolean(position.redeemable),
    mergeable: Boolean(position.mergeable),
    title: position.title ?? '',
    slug: position.slug ?? '',
    icon: position.icon ?? '',
    eventSlug: position.eventSlug ?? '',
    outcome: position.outcome ?? '',
    outcomeIndex: Number(position.outcomeIndex ?? 0),
    oppositeOutcome: position.oppositeOutcome ?? '',
    oppositeAsset: position.oppositeAsset ?? '',
    endDate: position.endDate ?? '',
    negativeRisk: Boolean(position.negativeRisk),
  }));
}

/**
 * 配置的跟单目标钱包的便利包装函数。
 */
export async function fetchTargetWalletPositions(options = {}) {
  if (!TARGET_WALLET) {
    throw new Error('TARGET_WALLET is not configured');
  }
  return fetchWalletPositions(TARGET_WALLET, options);
}

/**
 * 带有重试机制的 fetchMarket。最多重试 `maxAttempts` 次，
 * 每次尝试间隔 `delayMs`。用于等待市场创建
 * （Polymarket 会在窗口开启前几秒创建下一个市场）。
 */
export async function fetchMarketWithRetry(slug, maxAttempts = 20, delayMs = 3_000) {
  let last;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const market = await fetchMarket(slug);
      return market;
    } catch (err) {
      last = err;
      logger.debug('market.js: market not ready yet, retrying…', {
        slug, attempt, err: err.message,
      });
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw new Error(`Market ${slug} not found after ${maxAttempts} attempts: ${last?.message}`);
}

/**
 * 持续轮询直到市场被解析，然后返回。
 * 由 Trader 在窗口关闭后使用，以确定何时调用 redeemPositions。
 */
export async function waitForResolution(slug, timeoutMs = 400_000, pollMs = 10_000) {
  const start = Date.now();
  logger.info('market.js: waiting for resolution…', { slug });
  while (Date.now() - start < timeoutMs) {
    try {
      const m = await fetchMarket(slug);
      if (m.resolved) {
        logger.info('market.js: market resolved', { slug });
        return m;
      }
    } catch (err) {
      logger.warn('market.js: poll error', { slug, err: err.message });
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  throw new Error(`Market ${slug} did not resolve within ${timeoutMs / 1000}s`);
}

/**
 * 从实时市场中间价获取当前的 BTC 隐含概率。
 * 适用于可选的方向性叠加 (directional overlay) (扩展功能)。
 * 返回 { upMid, downMid }，其中 upMid + downMid 应 ≈ 1。
 */
export async function fetchMidPrices(market, clob) {
  const [upBook, downBook] = await Promise.all([
    clob.getBook(market.upToken.tokenId),
    clob.getBook(market.downToken.tokenId),
  ]);

  const mid = (book) => {
    if (!book.bids.length || !book.asks.length) return null;
    const bestBid = Math.max(...book.bids.map(b => b.price));
    const bestAsk = Math.min(...book.asks.map(a => a.price));
    return (bestBid + bestAsk) / 2;
  };

  return { upMid: mid(upBook), downMid: mid(downBook) };
}

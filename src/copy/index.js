/**
 * copy/index.js
 * 仅买入 (BUY-only) 跟单交易机器人的主入口点。
 *
 * 运行方式： node src/copy/index.js
 *
 * 启动序列：
 *   1. 加载钱包 & CLOB 凭证 (与套利机器人共享配置)。
 *   2. 确保链上 USDC 授权 (每个钱包仅需进行一次)。
 *   3. 启动 ActivityFeed (轮询 data-api 获取目标钱包的成交记录)。
 *   4. 将每次 'trade' 事件连接到 CopyTrader.onTrade 进行异步跟单处理 (非阻塞)。
 *   5. 每 60 秒打印一次统计数据；并能够对 SIGINT/SIGTERM 信号执行优雅停机。
 */
import 'dotenv/config';
import {
  API_KEY,
  API_SECRET,
  API_PASSPHRASE,
} from '../config.js';
import logger from '../logger.js';
import { ClobClient } from '../clob.js';
import { getSigner, ensureApprovals } from '../onchain.js';
import { ActivityFeed } from './activityFeed.js';
import { CopyTrader }   from './copyTrader.js';
import {
  COPY_TARGETS,
  COPY_POLL_MS,
  COPY_DRY_RUN,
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
} from './config.js';

async function main() {
  const wallet = getSigner();

  logger.info('copy.main: starting BUY-only copy trader', {
    wallet:     wallet.address,
    dryRun:     COPY_DRY_RUN,
    targets:    COPY_TARGETS,
    pollMs:     COPY_POLL_MS,
    sizing:     COPY_SIZE_MODE,
    fixedUsdc:  COPY_FIXED_USDC,
    ratio:      COPY_RATIO,
    caps: {
      perTrade:  COPY_MAX_USDC_PER_TRADE,
      perMarket: COPY_MAX_USDC_PER_MARKET,
      perHour:   COPY_MAX_USDC_PER_HOUR,
      total:     COPY_MAX_USDC_TOTAL,
    },
    filters: {
      priceRange: [COPY_MIN_PRICE, COPY_MAX_PRICE],
      slippage:   COPY_MAX_SLIPPAGE,
      staleMs:    COPY_STALE_MS,
    },
  });

  // ── 链上授权 (如果是 Dry Run 则跳过以避免产生 Gas 消耗) ──────────────────────
  if (!COPY_DRY_RUN) {
    await ensureApprovals();
  } else {
    logger.info('copy.main: DRY RUN — skipping approvals and order submission');
  }

  // ── 初始化 CLOB 凭证 ───────────────────────────────────────────────────
  await ClobClient.init(wallet, {
    apiKey:     API_KEY,
    secret:     API_SECRET,
    passphrase: API_PASSPHRASE,
  });

  // ── 连通数据源 → 交易执行器 ───────────────────────────────────────────────
  const trader = new CopyTrader(wallet);
  const feed   = new ActivityFeed(COPY_TARGETS, COPY_POLL_MS);

  feed.on('trade', (ev) => {
    // 采用发射后不管 (Fire-and-forget) 的模式，以使轮询器在执行订单网络往返时不会产生阻塞。
    trader.onTrade(ev).catch((err) => {
      logger.error('copy.main: unexpected error in onTrade', { err: err.message, stack: err.stack });
    });
  });

  feed.start();

  // ── 定期输出统计数据 ─────────────────────────────────────────────────────
  const statsTimer = setInterval(() => {
    logger.info('copy.main: stats', trader.stats());
  }, 60_000);

  // ── 优雅停机 ────────────────────────────────────────────────────────────
  const shutdown = (sig) => {
    logger.info(`copy.main: ${sig} received, shutting down…`, trader.stats());
    clearInterval(statsTimer);
    feed.stop();
    // 预留一些时间以使未完成的订单请求得以刷新。
    setTimeout(() => process.exit(0), 1_000);
  };
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  logger.info('copy.main: running — Ctrl+C to stop');
}

main().catch((err) => {
  logger.error('copy.main: fatal error', { err: err.message, stack: err.stack });
  process.exit(1);
});

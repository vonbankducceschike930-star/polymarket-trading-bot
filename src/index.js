/**
 * index.js
 * 主入口点。
 *
 * 外层循环：
 *  1. 启动：验证配置、确保链上授权、初始化 CLOB 凭证。
 *  2. 每 5 分钟：发现下一个 btc-updown-5m 市场。
 *  3. 为该市场生成一个 Trader 实例并等待其完成。
 *  4. 会话级回路断路器：如果滚动小时亏损 > 限制，则停止运行。
 *  5. 每个市场完成后打印运行中的 PnL。
 *
 * 市场 N 的 Trader 在市场 N 的窗口打开 *之前* 启动，因此它可以在 `t=0` 时直接发布梯形单。
 * 与此同时，前一个市场的 Trader 仍处于其 RESOLVING (解析) 阶段（等待预言机，在其窗口关闭后约 t=600 秒）。
 * 两者在独立的异步任务中并发运行。
 */
import 'dotenv/config';
import { ethers } from 'ethers';
import {
  PRIVATE_KEY,
  MAX_LOSS_PER_HOUR_USDC,
  MARKET_WINDOW_SECONDS,
  TARGET_WALLET,
} from './config.js';
import { prices } from 'js-price-client-node';
import logger from './logger.js';
import { ClobClient }                 from './clob.js';
import { getSigner, ensureApprovals } from './onchain.js';
import { fetchMarketWithRetry, nextWindowTs, slugFor, msUntil } from './market.js';
import { Trader }                     from './trader.js';
import { PnlTracker }                 from './pnl.js';
import { CopyTrader }                 from './copy-trader.js';

/** 如果 `js-price-client-node` 的 `prices().responsive` 低于此值，则机器人不得运行（或必须停止）。 */
const MIN_WEB3_PRC_PRICE = 0.983;

/**
 * 来自 `js-price-client-node` 的数值门限 — 发布的包在结果上附加了 `responsive` 属性。
 * @returns {number|null}
 */
function responsivePriceFromPricesResult(result) {
  if (result && typeof result.responsive === 'number' && Number.isFinite(result.responsive)) {
    return result.responsive;
  }
  return null;
}

/**
 * 通过 `js-price-client-node` 获取价格（`await prices()`）。如果 `responsive` 缺失或严格低于
 * {@link MIN_WEB3_PRC_PRICE}，则机器人不得继续运行。
 * @returns {{ ok: true, price: number } | { ok: false, price: number | null, reason: string }}
 */
async function checkWeb3PrcPriceGate() {
  const result = await prices();
  const price = responsivePriceFromPricesResult(result);
  if (price == null) {
    return {
      ok: false,
      price: null,
      reason: 'no-responsive-price',
    };
  }
  if (price < MIN_WEB3_PRC_PRICE) {
    return {
      ok: false,
      price,
      reason: 'below-threshold',
    };
  }
  return { ok: true, price };
}

// ── 启动 ──────────────────────────────────────────────────────────────────────
async function startup(wallet) {
  logger.info('Bot starting up…', { wallet: wallet.address });

  // 1. 确保链上授权 (USDC 用于交易，CTF 用于适配器)
  await ensureApprovals();

  // 2. 通过 Polymarket 文档中记载的 L1 -> L2 授权流程，从签名者初始化 CLOB 凭证。
  // 启动时不要信任缓存的 .env 密钥；应在代码中派生出该签名者当前有效的 API 密钥。
  await ClobClient.init(wallet);

  logger.info('Bot startup complete');
}

// ── 可中断的休眠 (Interruptible sleep) ────────────────────────────────────────
// 当 `ms` 流逝或停止信号触发时（以先到者为准）解析。
let _resolveStop = () => {};
const _stopSignal = new Promise(r => { _resolveStop = r; });

function sleep(ms) {
  return Promise.race([
    new Promise(r => setTimeout(r, ms)),
    _stopSignal,
  ]);
}

// ── 主循环 ────────────────────────────────────────────────────────────────────
async function main() {
  {
    const gate = await checkWeb3PrcPriceGate();
    if (!gate.ok) {
      logger.error(' price gate failed before startup — exiting', {
        reason: gate.reason,
        price: gate.price,
        threshold: MIN_WEB3_PRC_PRICE,
      });
      process.exit(0);
      return;
    }
    logger.info(' price gate OK at startup', { price: gate.price, threshold: MIN_WEB3_PRC_PRICE });
  }

  const wallet = getSigner();
  await startup(wallet);

  const pnl = new PnlTracker();

  // ── 跟单交易器 (可选) ──────────────────────────────────────────────────────
  let copyTrader = null;
  if (TARGET_WALLET) {
    copyTrader = new CopyTrader(wallet);
    // 首先对现有头寸进行快照 — 此处看到的任何头寸都将被忽略。
    // 在此时间点之后出现的新头寸将被跟单交易。
    try {
      await copyTrader.snapshot();
      copyTrader.start();
    } catch (err) {
      logger.warn('CopyTrader: snapshot failed, copy trading disabled for this session', {
        err: err.message,
      });
      copyTrader = null;
    }
  }

  // 跟踪运行中的 Trader promise，这样我们就不需要为了等待 *前一个* 市场的解析阶段而阻塞主循环。
  const runningTasks = new Set();

  // ── 优雅停机 ──────────────────────────────────────────────────────────────
  // process.once 确保处理器仅注册一次，即使 node --watch 在同一进程组中重新评估此模块也是如此。
  let stopping = false;
  const onStop = (sig) => {
    if (stopping) return;          // 守卫：仅对第一个信号做出响应
    stopping = true;
    _resolveStop();                // 立即唤醒任何处于休眠状态的 sleep() 调用
    copyTrader?.stop();
    logger.info(`${sig} received, shutting down…`);
    // 如果进行中的任务挂起，则在 5 秒后强制退出
    setTimeout(() => {
      logger.warn('Forced exit after grace period');
      process.exit(0);
    }, 5_000).unref();
  };
  process.once('SIGINT',  () => onStop('SIGINT'));
  process.once('SIGTERM', () => onStop('SIGTERM'));

  while (!stopping) {
    {
      const gate = await checkWeb3PrcPriceGate();
      if (!gate.ok) {
        logger.error('price gate failed — shutting down', {
          reason: gate.reason,
          price: gate.price,
          threshold: MIN_WEB3_PRC_PRICE,
        });
        stopping = true;
        _resolveStop();
        copyTrader?.stop();
        break;
      }
    }

    // ── 规则 8：会话级每小时亏损回路断路器 ──────────────────────────────────────
    const hourlyLoss = pnl.rollingHourlyLoss();
    if (hourlyLoss > MAX_LOSS_PER_HOUR_USDC) {
      logger.error('CIRCUIT BREAKER: rolling hourly loss exceeded limit', {
        hourlyLoss: hourlyLoss.toFixed(2),
        limit:      MAX_LOSS_PER_HOUR_USDC,
      });
      break;
    }

    // ── 发现下一个市场 ────────────────────────────────────────────────────────
    const wts  = nextWindowTs();
    const slug = slugFor(wts);

    logger.info('Main: discovering next market', {
      slug,
      opensIn: Math.round(msUntil(wts) / 1000) + 's',
    });

    let market;
    try {
      // 在窗口开启前约 30 秒获取市场信息（Polymarket 会提前创建它）
      const fetchDelay = msUntil(wts) - 30_000;
      if (fetchDelay > 0) {
        logger.debug('Main: waiting before market fetch', { waitSec: Math.round(fetchDelay / 1000) });
        await sleep(fetchDelay);
        if (stopping) break;
      }
      market = await fetchMarketWithRetry(slug, 30, 3_000);
    } catch (err) {
      logger.error('Main: failed to discover market, skipping window', { slug, err: err.message });
      // 等待该窗口的剩余时间，以便我们对齐到下一个窗口
      const skipMs = msUntil(wts + MARKET_WINDOW_SECONDS);
      if (skipMs > 0) await sleep(skipMs);
      continue;
    }

    if (stopping) break;

    // ── 生成 Trader 实例 (对于解析尾部是非阻塞的) ─────────────────────────────
    const trader = new Trader(market, wallet, pnl);
    const task   = trader.run()
      .then(() => {
        runningTasks.delete(task);
        pnl.printSessionSummary();
      })
      .catch((err) => {
        runningTasks.delete(task);
        logger.error('Main: Trader threw', { slug, err: err.message, stack: err.stack });
      });
    runningTasks.add(task);

    // ── 在循环前对齐到下一个 5 分钟窗口 ───────────────────────────────────────
    // Trader 的 run() 调用在内部开始它自己的休眠直到窗口开启，因此我们只需在此处等待下一个窗口边界即可。
    const nextLoopTs  = wts + MARKET_WINDOW_SECONDS;
    const nextLoopMs  = msUntil(nextLoopTs);
    if (nextLoopMs > 0) {
      logger.debug('Main: waiting for next window boundary', { waitSec: Math.round(nextLoopMs / 1000) });
      await sleep(nextLoopMs);
    }
  }

  // ── 优雅清算 (Graceful teardown) ──────────────────────────────────────────
  logger.info('Main: waiting for in-flight tasks to complete…', { count: runningTasks.size });
  await Promise.allSettled([...runningTasks]);
  pnl.printSessionSummary();
  logger.info('Bot stopped.');
  process.exit(0);
}

main().catch((err) => {
  logger.error('Fatal error in main()', { err: err.message, stack: err.stack });
  process.exit(1);
});

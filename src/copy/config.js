/**
 * copy/config.js
 * 仅买入 (BUY-only) 跟单交易机器人的配置管理。
 *
 * 从环境变量中读取参数，并配有合理、安全的默认值。此处没有任何 I/O 操作。
 */
import 'dotenv/config';

function req(key) {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key}`);
  return v;
}
function opt(key, fb) { return process.env[key] ?? fb; }
function num(key, fb) {
  const v = process.env[key];
  return v !== undefined && v !== '' ? Number(v) : fb;
}
function bool(key, fb) {
  const v = process.env[key];
  if (v === undefined || v === '') return fb;
  return /^(1|true|yes|on)$/i.test(v);
}

// ── 待复制的目标钱包 (Targets to copy) ────────────────────────────────────────
// 逗号分隔的 Polymarket 代理钱包地址列表 (自动转换为小写)。
const rawTargets = req('COPY_TARGETS')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);
export const COPY_TARGETS = rawTargets;

// ── 仓位大小计算模式 (Sizing) ──────────────────────────────────────────────────
// MIRROR: 完全复制目标的 USDC 花费金额 (受 COPY_MAX_USDC_PER_TRADE 限制)
// FIXED:  无论目标如何，每次跟单交易始终分配固定的 COPY_FIXED_USDC 金额
// RATIO:  按比例分配，即为 COPY_RATIO × 目标花费的 USDC 金额
export const COPY_SIZE_MODE   = opt('COPY_SIZE_MODE', 'FIXED').toUpperCase();
export const COPY_FIXED_USDC  = num('COPY_FIXED_USDC',  10);
export const COPY_RATIO       = num('COPY_RATIO',       0.1);

// ── 执行限制额度 (USDC) ───────────────────────────────────────────────────────
export const COPY_MAX_USDC_PER_TRADE  = num('COPY_MAX_USDC_PER_TRADE',  50);
export const COPY_MAX_USDC_PER_MARKET = num('COPY_MAX_USDC_PER_MARKET', 200);
export const COPY_MAX_USDC_PER_HOUR   = num('COPY_MAX_USDC_PER_HOUR',   500);
export const COPY_MAX_USDC_TOTAL      = num('COPY_MAX_USDC_TOTAL',      2000);

// 如果市场的最佳卖价比目标填充价高出超过此值，则不复制该笔交易。
// 例如 0.03 表示最大允许的滑点为 3 美分。
export const COPY_MAX_SLIPPAGE = num('COPY_MAX_SLIPPAGE', 0.03);

// 如果价格 ≥ 该值则不跟单 (目标买入价格大于等于 $0.97 时通常已无利润空间)。
export const COPY_MAX_PRICE = num('COPY_MAX_PRICE', 0.97);

// 如果价格 ≤ 该值则不跟单 (用于过滤低流动性的尾部废单)。
export const COPY_MIN_PRICE = num('COPY_MIN_PRICE', 0.02);

// 如果一笔交易在检测到时，其发生时间已超过此毫秒数，则不跟单。
// 8000 = 8 秒。设置为较低值能确保仅对最新、最相关的信号进行跟单。
export const COPY_STALE_MS = num('COPY_STALE_MS', 8_000);

// ── 轮询时间 ──────────────────────────────────────────────────────────────────
// 对每个目标钱包的成交记录进行轮询的间隔毫秒数。
// 250 毫秒相当于每个目标约 4 次请求/秒；已足够在区块生成内捕获新交易。
export const COPY_POLL_MS = num('COPY_POLL_MS', 250);

// 去重缓存的最大容量。保留约 5000 个条目 — 足以容纳数小时的交易。
export const COPY_DEDUP_CACHE = num('COPY_DEDUP_CACHE', 5_000);

// ── 其他配置 ──────────────────────────────────────────────────────────────────
// 如果为 true，则仅输出日志，不实际发送真实的跟单订单。
export const COPY_DRY_RUN = bool('COPY_DRY_RUN', false);

// 可选：仅允许跟单特定的市场条件条件 ID (逗号分隔，0x…)。
// 留空表示跟单目标用户交易的任何市场。
const rawAllow = opt('COPY_ALLOWED_CONDITIONS', '');
export const COPY_ALLOWED_CONDITIONS = new Set(
  rawAllow.split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
);

// 可选：黑名单阻止特定的 tokenId 或 conditionId (逗号分隔)。
const rawBlock = opt('COPY_BLOCKED_CONDITIONS', '');
export const COPY_BLOCKED_CONDITIONS = new Set(
  rawBlock.split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
);

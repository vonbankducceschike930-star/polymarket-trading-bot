/**
 * config.js
 * 集中配置管理：读取 .env，验证必需的字段，
 * 并导出供整个机器人使用的类型化常量。
 */
import 'dotenv/config';

function required(key) {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

function optional(key, fallback) {
  return process.env[key] ?? fallback;
}

function parseFloat_(key, fallback) {
  const v = process.env[key];
  return v !== undefined ? parseFloat(v) : fallback;
}

// ── 钱包 (Wallet) ─────────────────────────────────────────────────────────────
export const PRIVATE_KEY    = required('PRIVATE_KEY');
export const PROXY_WALLET   = required('PROXY_WALLET'); // 保持 EIP-55 校验和不变
export const TARGET_WALLET  = optional('TARGET_WALLET', '').toLowerCase();

// 用于 EIP-712 订单签名的签名类型。
//  0 = EOA          – 独立钱包，签名者即为出资者 (罕见)
//  1 = POLY_PROXY   – Magic Link / 邮箱登录
//  2 = GNOSIS_SAFE  – 浏览器钱包 (MetaMask, Rabby) 代理钱包 (最常见)
// 大多数 Polymarket 账户都使用代理钱包 → 默认为 2。
// 详情请参阅: https://docs.polymarket.com/trading/overview#signature-types
export const SIGNATURE_TYPE = parseFloat_('SIGNATURE_TYPE', 2);

// ── API 凭证 (首次运行时可选；auth.js 会生成它们) ──────────────────────────────
export const API_KEY        = optional('POLY_API_KEY', '');
export const API_SECRET     = optional('POLY_API_SECRET', '');
export const API_PASSPHRASE = optional('POLY_API_PASSPHRASE', '');

// ── RPC ──────────────────────────────────────────────────────────────────────
export const POLYGON_RPC    = optional('POLYGON_RPC', 'https://polygon-rpc.com');
export const CHAIN_ID       = 137;

// ── Polymarket 终结点 ─────────────────────────────────────────────────────────
export const CLOB_API_URL   = 'https://clob.polymarket.com';
export const GAMMA_API_URL  = 'https://gamma-api.polymarket.com';
export const DATA_API_URL   = 'https://data-api.polymarket.com';
export const CLOB_WS_URL    = 'wss://ws-subscriptions-clob.polymarket.com/ws/';

// ── Polygon 合约地址 ──────────────────────────────────────────────────────────
export const USDC_ADDRESS                = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // USDC.e (桥接)
export const CTF_ADDRESS                 = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045'; // ConditionalTokens (条件代币)
export const NEG_RISK_ADAPTER_ADDRESS    = '0xD91e80cf2C1f8038c75b4f93Fd9c28C4aa01B6F8';
export const NEG_RISK_CTF_EXCHANGE       = '0xC5d563A36AE78145C45a50134d48A1215220f80a';
export const CTF_EXCHANGE_ADDRESS        = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';

// ── 风险控制参数 ──────────────────────────────────────────────────────────────
export const MAX_SPEND_PER_MARKET        = parseFloat_('MAX_SPEND_PER_MARKET', 400);
export const COPY_TRADE_BUY_PERCENT      = parseFloat_('COPY_TRADE_BUY_PERCENT', 100);
export const COPY_TRADE_POLL_MS          = parseFloat_('COPY_TRADE_POLL_MS', 2_000);
export const MAX_INVENTORY_IMBALANCE     = parseFloat_('MAX_INVENTORY_IMBALANCE_USDC', 200);
export const TARGET_EDGE                 = parseFloat_('TARGET_EDGE', 0.02);
export const MERGE_THRESHOLD_USDC        = parseFloat_('MERGE_THRESHOLD_USDC', 15);
export const MAX_TAKER_FILL_USDC        = parseFloat_('MAX_TAKER_FILL_USDC', 100);
export const COMBINED_ASK_STOP           = parseFloat_('COMBINED_ASK_STOP', 1.02);
export const MAX_LOSS_PER_HOUR_USDC      = parseFloat_('MAX_LOSS_PER_HOUR_USDC', 300);

// ── 梯形单 (Ladder) ──────────────────────────────────────────────────────────
const rawLevels = optional(
  'LADDER_LEVELS',
  '0.02,0.05,0.10,0.15,0.20,0.25,0.30,0.35,0.40,0.45,0.48,0.50,0.52,0.55,0.60,0.65,0.70,0.75,0.80,0.85,0.90,0.95,0.98',
);
export const LADDER_LEVELS            = rawLevels.split(',').map(Number);
export const LADDER_SIZE_PER_LEVEL    = parseFloat_('LADDER_SIZE_PER_LEVEL_USDC', 20);

// ── 市场计时 ─────────────────────────────────────────────────────────────────
export const MARKET_WINDOW_SECONDS      = 300;   // 每个 btc-updown-5m 窗口为 5 分钟
export const ENTRY_DELAY_SECONDS        = 2;     // 窗口开启后 N 秒开始发布
export const STOP_BUYING_BEFORE_CLOSE   = 15;   // 在窗口关闭前 N 秒停止买入
export const REDEEM_DELAY_AFTER_CLOSE   = 320;  // 窗口关闭后 N 秒开始轮询解析状态

// ── 运营管理 ─────────────────────────────────────────────────────────────────
export const BOOK_POLL_MS               = 1_500;  // 备用 REST 轮询间隔时间
export const LOG_LEVEL                  = optional('LOG_LEVEL', 'info');

// ── EIP-712 域 (用于 CLOB 订单签名) ──────────────────────────────────────────
// Polymarket 有两个交易合约。订单必须对应正确的合约签名，
// 否则在链上结算时会被拒绝。
//
//  ORDER_DOMAIN        – 负风险 CTF 交易 (多Outcome/多结局市场，如互补代币市场)
//                        例如：btc-updown-5m，总统大选候选人
//  ORDER_DOMAIN_BINARY – 标准二元 CTF 交易 (简单的 YES/NO 二元市场)
//
// 请使用市场/仓位对象上的 `negativeRisk` 属性来选择正确的域。
export const ORDER_DOMAIN = {
  name: 'Polymarket CTF Exchange',
  version: '1',
  chainId: CHAIN_ID,
  verifyingContract: NEG_RISK_CTF_EXCHANGE,
};

export const ORDER_DOMAIN_BINARY = {
  name: 'Polymarket CTF Exchange',
  version: '1',
  chainId: CHAIN_ID,
  verifyingContract: CTF_EXCHANGE_ADDRESS,
};

export const ORDER_TYPES = {
  Order: [
    { name: 'salt',          type: 'uint256' },
    { name: 'maker',         type: 'address' },
    { name: 'signer',        type: 'address' },
    { name: 'taker',         type: 'address' },
    { name: 'tokenId',       type: 'uint256' },
    { name: 'makerAmount',   type: 'uint256' },
    { name: 'takerAmount',   type: 'uint256' },
    { name: 'expiration',    type: 'uint256' },
    { name: 'nonce',         type: 'uint256' },
    { name: 'feeRateBps',    type: 'uint256' },
    { name: 'side',          type: 'uint8'   },
    { name: 'signatureType', type: 'uint8'   },
  ],
};

// ── L1 CLOB 授权签名的 EIP-712 域 ────────────────────────────────────────────
export const AUTH_DOMAIN = {
  name: 'ClobAuthDomain',
  version: '1',
  chainId: CHAIN_ID,
};

export const AUTH_TYPES = {
  ClobAuth: [
    { name: 'address',   type: 'address' },
    { name: 'timestamp', type: 'string'  },
    { name: 'nonce',     type: 'uint256' },
    { name: 'message',   type: 'string'  },
  ],
};

// 链上代币精度的十进制位数 (USDC.e = 6 位小数)
export const TOKEN_DECIMALS = 6;
export const USDC_SCALE     = 10 ** TOKEN_DECIMALS; // 1_000_000

/**
 * onchain.js
 * 通过 ethers v6 进行 Polygon 链上交互。
 *
 * 处理：
 *  - 一次性授权 (USDC → CTFExchange, CTF 代币 → NegRiskAdapter)
 *  - mergePositions: 销毁配对的 YES+NO 代币组合 → 换回 USDC.e
 *  - redeemPositions: 预言机解析市场结果后，领取胜出代币的兑付
 *  - 代币余额查询 (USDC 和 ERC-1155 持仓)
 */
import { ethers } from 'ethers';
import {
  POLYGON_RPC,
  USDC_ADDRESS,
  CTF_ADDRESS,
  NEG_RISK_ADAPTER_ADDRESS,
  NEG_RISK_CTF_EXCHANGE,
  CTF_EXCHANGE_ADDRESS,
  USDC_SCALE,
  PRIVATE_KEY,
} from './config.js';
import logger from './logger.js';

// ── ABI (极简版本) ────────────────────────────────────────────────────────────
const ERC20_ABI = [
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

const CTF_ABI = [
  // ERC-1155 多代币 (条件代币)
  'function setApprovalForAll(address operator, bool approved)',
  'function isApprovedForAll(address account, address operator) view returns (bool)',
  'function balanceOf(address account, uint256 id) view returns (uint256)',
  'function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])',
];

// NegRiskAdapter 包装了 CTF 合约，并为负风险 (多结局) 市场提供了简单的 merge (合并) / redeem (赎回) 接口。
// 每个二元市场在 NegRisk "问题" (question) 内恰好有两个结果 (结局索引 0 = Up，结局索引 1 = Down)。
const NEG_RISK_ADAPTER_ABI = [
  // 销毁 `amount` 数量的 0-结局代币 + `amount` 数量的 1-结局代币
  // → 向调用者返回 `amount` 数量的 USDC.e (需要对 CTF 进行 setApprovalForAll 授权)
  'function mergePositions(bytes32 conditionId, uint256 amount)',
  // 预言机解析结果后：赎回你所持有的任何胜出代币
  // indexSets: [1] = outcome-0 (结果0), [2] = outcome-1 (结果1)
  'function redeemPositions(bytes32 conditionId, uint256[] indexSets)',
  // 返回给定 conditionId + outcomeIndex 的 ERC-1155 代币 ID
  'function getPositionId(bytes32 conditionId, uint256 outcomeIndex) view returns (uint256)',
];

// ── 提供者与钱包 (单例模式) ───────────────────────────────────────────────────
let _provider = null;
let _wallet   = null;

export function getProvider() {
  if (!_provider) {
    _provider = new ethers.JsonRpcProvider(POLYGON_RPC);
  }
  return _provider;
}

export function getSigner() {
  if (!_wallet) {
    _wallet = new ethers.Wallet(PRIVATE_KEY, getProvider());
  }
  return _wallet;
}

// ── 合约工厂方法 ──────────────────────────────────────────────────────────────
function usdc()           { return new ethers.Contract(USDC_ADDRESS, ERC20_ABI, getSigner()); }
function ctf()            { return new ethers.Contract(CTF_ADDRESS, CTF_ABI, getSigner()); }
function negRiskAdapter() { return new ethers.Contract(NEG_RISK_ADAPTER_ADDRESS, NEG_RISK_ADAPTER_ABI, getSigner()); }

// ── 一次性授权 ────────────────────────────────────────────────────────────────
/**
 * 确保 NegRiskCTFExchange 被授权划转我们的 USDC (用于发送买单)。
 * 同时确保 NegRiskAdapter 拥有我们 CTF 仓位的操作授权 (Operator)
 * (调用 mergePositions 时需要)。
 * 启动时调用一次。
 */
export async function ensureApprovals() {
  const signer = getSigner();
  const addr   = await signer.getAddress();
  logger.info('Onchain: checking approvals…', { wallet: addr });

  // 1. 授权 USDC 给 NEG_RISK_CTF_EXCHANGE (以便在 CLOB 上挂买单)
  const usdcContract   = usdc();
  const allowance      = await usdcContract.allowance(addr, NEG_RISK_CTF_EXCHANGE);
  const maxUint256     = ethers.MaxUint256;
  if (allowance < maxUint256 / 2n) {
    logger.info('Onchain: approving USDC for NEG_RISK_CTF_EXCHANGE…');
    const tx = await usdcContract.approve(NEG_RISK_CTF_EXCHANGE, maxUint256);
    await tx.wait();
    logger.info('Onchain: USDC approved', { tx: tx.hash });
  }

  // 2. 授权 CTF setApprovalForAll 给 NEG_RISK_ADAPTER (以便能够调用 mergePositions)
  const ctfContract    = ctf();
  const isApproved     = await ctfContract.isApprovedForAll(addr, NEG_RISK_ADAPTER_ADDRESS);
  if (!isApproved) {
    logger.info('Onchain: setting CTF approvalForAll for NegRiskAdapter…');
    const tx = await ctfContract.setApprovalForAll(NEG_RISK_ADAPTER_ADDRESS, true);
    await tx.wait();
    logger.info('Onchain: CTF approved for NegRiskAdapter', { tx: tx.hash });
  }

  // 3. 授权 USDC 给 CTF_EXCHANGE (用于标准二元 CTF 市场，备用)
  const allowance2 = await usdcContract.allowance(addr, CTF_EXCHANGE_ADDRESS);
  if (allowance2 < maxUint256 / 2n) {
    const tx = await usdcContract.approve(CTF_EXCHANGE_ADDRESS, maxUint256);
    await tx.wait();
  }

  logger.info('Onchain: all approvals OK');
}

// ── 余额查询 ──────────────────────────────────────────────────────────────────
/**
 * 以人类友好单位 (例如 1000.50) 返回 USDC.e 余额。
 */
export async function getUsdcBalance() {
  const signer   = getSigner();
  const addr     = await signer.getAddress();
  const raw      = await usdc().balanceOf(addr);
  return Number(raw) / USDC_SCALE;
}

/**
 * 返回特定 tokenId 的 ERC-1155 (条件代币) 余额。
 * 结果以人类友好单位表示 (6 位小数精度，因此需除以 USDC_SCALE)。
 */
export async function getTokenBalance(tokenId) {
  const signer = getSigner();
  const addr   = await signer.getAddress();
  const raw    = await ctf().balanceOf(addr, BigInt(tokenId));
  return Number(raw) / USDC_SCALE;
}

/**
 * 批量获取多个 tokenId 的代币余额。
 * 返回 { [tokenId]: 人类友好余额 }
 */
export async function getTokenBalances(tokenIds) {
  if (!tokenIds.length) return {};
  const signer  = getSigner();
  const addr    = await signer.getAddress();
  const addrs   = tokenIds.map(() => addr);
  const ids     = tokenIds.map(id => BigInt(id));
  const raws    = await ctf().balanceOfBatch(addrs, ids);
  return Object.fromEntries(tokenIds.map((id, i) => [id, Number(raws[i]) / USDC_SCALE]));
}

// ── 核心操作 ──────────────────────────────────────────────────────────────────
/**
 * 规则 4：合并 `amount` 数量配对的 YES+NO 头寸组合 → 获得 `amount` 数量的 USDC.e。
 *
 * @param {string} conditionId   - 0x 前缀的 bytes32 条件 ID
 * @param {number} amountHuman   - 需要合并的组合对数 (人类友好单位，例如 50.5)
 * @returns {string} 交易哈希 (tx hash)
 */
export async function mergePositions(conditionId, amountHuman) {
  const amount = BigInt(Math.floor(amountHuman * USDC_SCALE));
  if (amount <= 0n) throw new Error('mergePositions: amount must be > 0');

  logger.info('Onchain: mergePositions', { conditionId, amountHuman });
  try {
    const tx = await negRiskAdapter().mergePositions(conditionId, amount, {
      gasLimit: 500_000,
    });
    const receipt = await tx.wait();
    logger.info('Onchain: merge confirmed', {
      conditionId,
      amountHuman,
      tx: tx.hash,
      gasUsed: receipt.gasUsed.toString(),
    });
    return tx.hash;
  } catch (err) {
    logger.error('Onchain: mergePositions failed', { conditionId, err: err.message });
    throw err;
  }
}

/**
 * 规则 7：在预言机解析出市场结局后赎回头寸。
 * 尝试同时赎回结果 0 (Up) 和结果 1 (Down) 代币。
 * 赢得的代币每股将兑付 $1 ；未赢的代币兑付 $0。
 *
 * @param {string} conditionId - 0x 前缀的 bytes32 条件 ID
 * @returns {string} 交易哈希 (tx hash)
 */
export async function redeemPositions(conditionId) {
  logger.info('Onchain: redeemPositions', { conditionId });
  try {
    // indexSets = [1, 2]: 尝试同时赎回结果 0 和结果 1。
    // 合约只会针对实际获胜的那个结局支付兑付金。
    const tx = await negRiskAdapter().redeemPositions(conditionId, [1, 2], {
      gasLimit: 300_000,
    });
    const receipt = await tx.wait();
    logger.info('Onchain: redeem confirmed', {
      conditionId,
      tx: tx.hash,
      gasUsed: receipt.gasUsed.toString(),
    });
    return tx.hash;
  } catch (err) {
    logger.error('Onchain: redeemPositions failed', { conditionId, err: err.message });
    throw err;
  }
}

/**
 * 轮询等待市场结局被解析（即两个结局代币的仓位都已清算完成）或超出 `timeoutMs`。
 * 供 Trader 使用，以了解何时调用 redeem。
 *
 * 启发式方法：如果我们持有的赢面代币的余额变为了 0 (在 redeem 时被销毁)
 * 或者在收据中出现了众所周知的 "market resolved" 事件 — 我们在 market.js 中通过查询 Gamma API 来进行此项检查。
 * 这个函数仅负责休眠等待。
 */
export async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 通过查询 NegRiskAdapter 合约，获取给定 conditionId 链上的仓位代币 ID。
 */
export async function getPositionIds(conditionId) {
  const adapter = negRiskAdapter();
  const [id0, id1] = await Promise.all([
    adapter.getPositionId(conditionId, 0),
    adapter.getPositionId(conditionId, 1),
  ]);
  return [id0.toString(), id1.toString()];
}

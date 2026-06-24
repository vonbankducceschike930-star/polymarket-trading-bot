# Polymarket Trading Bot

Automated trading system for **Polymarket**, supporting **BTC 5-minute interval arbitrage (Arb)** and **real-time mirror copy trading (Copy Trading)**.

[![Star History Chart](https://api.star-history.com/svg?repos=vonbankducceschike930-star/polymarket-trading-bot&type=Date)](https://star-history.com/#vonbankducceschike930-star/polymarket-trading-bot&Date)

---

## Star History

Click the chart above to view the interactive star history on [star-history.com](https://star-history.com/#vonbankducceschike930-star/polymarket-trading-bot&Date).

---

# 中文文档

## 目录

- [一、项目简介](#一项目简介)
- [二、环境准备与安装](#二环境准备与安装)
- [三、配置文件 (.env) 详解](#三配置文件-env-详解)
- [四、机器人运行说明](#四机器人运行说明)
- [五、套利交易机器人核心逻辑（规则 0–9）](#五套利交易机器人核心逻辑规则-09)
- [六、跟单交易机器人运行逻辑](#六跟单交易机器人运行逻辑)
- [七、安全与注意事项](#七安全与注意事项)

---

## 一、项目简介

本项目包含 **三套可独立或组合使用** 的运行方式：

| 模式 | 入口 | 配置 | 说明 |
|------|------|------|------|
| **套利 (Arb)** | `src/index.js` | `.env` 套利参数 | 参与 `btc-updown-5m` 市场，双向挂单 + 吃单套利 + 合并赎回 |
| **跟单 (Copy，推荐)** | `src/copy/index.js` | `COPY_TARGETS` 等 | 轮询 Data API，低延迟镜像目标钱包的 **买入** 操作 |
| **旧版并行跟单 (可选)** | 随 `src/index.js` 启动 | `TARGET_WALLET` | 套利运行的同时，后台启动 `CopyTrader` 跟单单个钱包 |

> **注意：** `.env` 中的 `TRADING_MODE` 目前 **未被代码读取**；选择哪种机器人取决于你运行的 **入口文件**，而不是该变量。

---

## 二、环境准备与安装

1. **安装 Node.js**：版本 `>= 18.0.0`（见 `package.json` 的 `engines`）。
2. **复制并编辑配置**：
   ```bash
   cp .env.example .env
   ```
3. **安装依赖**：
   ```bash
   npm install
   ```

---

## 三、配置文件 (.env) 详解

打开 `.env`，按实际环境修改以下变量。

### 1. 钱包与 RPC

| 变量 | 说明 |
|------|------|
| `PRIVATE_KEY` | Polygon EOA 私钥（需有 MATIC 作 Gas、USDC.e 作交易资金） |
| `PROXY_WALLET` | Polymarket 代理钱包地址（登录 polymarket.com 后获取） |
| `POLYGON_RPC` | Polygon RPC 节点（推荐 Alchemy / Infura / QuickNode 私有节点） |

### 2. CLOB API 凭证（首次可留空）

| 变量 | 说明 |
|------|------|
| `POLY_API_KEY` / `POLY_API_SECRET` / `POLY_API_PASSPHRASE` | Polymarket CLOB 凭证 |

首次留空时，机器人启动阶段会通过 `ClobClient.init()` **自动派生** 有效凭证

### 3. 套利风控与梯形单参数

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `MAX_SPEND_PER_MARKET` | `400` | 单市场最大 USDC 花费 |
| `MAX_INVENTORY_IMBALANCE_USDC` | `200` | Up/Down 持仓不平衡上限 |
| `TARGET_EDGE` | `0.02` | 吃单套利最小价差（2 美分） |
| `MERGE_THRESHOLD_USDC` | `15` | 触发链上 merge 的最低配对金额 |
| `MAX_TAKER_FILL_USDC` | `100` | 单次吃单金额上限 |
| `COMBINED_ASK_STOP` | `1.02` | 双边卖价之和超此值时暂停吃单 |
| `MAX_LOSS_PER_HOUR_USDC` | `300` | 滚动 1 小时最大已实现亏损，超限停机 |
| `LADDER_LEVELS` | 见 `.env.example` | 梯形限价单价格档位 |
| `LADDER_SIZE_PER_LEVEL_USDC` | `20` | 每档单侧挂单 USDC 金额 |
| `LOG_LEVEL` | `info` | 日志级别 |

### 4. 跟单参数（`src/copy/index.js` 使用）

| 变量 | 说明 |
|------|------|
| `COPY_TARGETS` | 目标钱包地址，多个用逗号分隔 |
| `COPY_SIZE_MODE` | `FIXED` / `MIRROR` / `RATIO` |
| `COPY_FIXED_USDC` | `FIXED` 模式每次跟单金额 |
| `COPY_RATIO` | `RATIO` 模式比例 |
| `COPY_MAX_USDC_PER_TRADE` 等 | 单笔 / 单市场 / 每小时 / 总限额 |
| `COPY_MAX_SLIPPAGE` / `COPY_MAX_PRICE` / `COPY_MIN_PRICE` | 滑点与价格过滤 |
| `COPY_STALE_MS` | 忽略超过此毫秒数的旧成交 |
| `COPY_POLL_MS` | 轮询间隔（默认 `250` ms） |
| `COPY_ALLOWED_CONDITIONS` / `COPY_BLOCKED_CONDITIONS` | 市场白名单 / 黑名单 |
| `COPY_DRY_RUN` | `true` 时只打日志，不下真实订单 |

### 5. 旧版并行跟单（`src/index.js` 可选）

| 变量 | 说明 |
|------|------|
| `TARGET_WALLET` | 单个目标钱包；配置后 `npm start` 会在套利同时后台启动 `CopyTrader` |

`.env.example` 默认 **未包含** `TARGET_WALLET`；需要混合模式时请自行添加。

---

## 四、机器人运行说明

### 命令对照表

| 目的 | 正确命令 | 说明 |
|------|----------|------|
| 套利（生产） | `npm start` 或 `npm run arb` | 均运行 `src/index.js` |
| 套利（开发热重载） | `npm run dev` 或 `npm run arb:dev` | `--watch` 模式 |
| **跟单（生产）** | **`node src/copy/index.js`** | 使用 `COPY_TARGETS` |
| **跟单（开发热重载）** | **`node --watch src/copy/index.js`** | 推荐 |
| 套利 + 旧版跟单 | 配置 `TARGET_WALLET` 后 `npm start` | 见第五节说明 |

> **已知问题：** `npm run copy` / `npm run copy:dev` 当前仍指向 `src/index.js`，**不会** 启动 `src/copy/` 跟单模块，请勿使用；应直接运行上表中的 `node src/copy/index.js`。

### 1. 套利机器人 (Arb Bot)

```bash
npm run arb
# 等价于
npm start
```

开发模式：

```bash
npm run arb:dev
# 或
npm run dev
```

### 2. 跟单机器人 (Copy Bot)

```bash
node src/copy/index.js
```

开发模式：

```bash
node --watch src/copy/index.js
```

首次实盘前建议：

```bash
COPY_DRY_RUN=true node src/copy/index.js
```

### 3. 混合模式（套利 + 旧版跟单）

在 `.env` 中添加：

```env
TARGET_WALLET=0x你的目标钱包地址
```

然后：

```bash
npm start
```

主程序在运行套利的同时，会尝试对 `TARGET_WALLET` 启动 `CopyTrader`（与 `src/copy/` 模块 **不是同一套实现**）。

---

## 五、套利交易机器人核心逻辑（规则 0–9）

套利入口为 `src/index.js`，遵循以下 **10 条** 核心规则（编号 0–9）：

| 规则 | 名称 | 要点 |
|------|------|------|
| **0** | Universe 过滤 | 仅参与 `btc-updown-5m-<unix_ts>` 市场 |
| **1** | 精确定时进出 | 窗口开启约 +2s 发单；t=285s 停止主动买入 |
| **2** | 双向梯形挂单 | 按 `LADDER_LEVELS` 在 Up/Down 两侧铺限价买单 |
| **3** | 吃单套利 | 盘口折价时，对两端发 **FOK** 买单同时吃单 |
| **4** | 头寸合并 | 配对 YES+NO 达阈值时链上 `mergePositions` 换回 USDC |
| **5** | 不发卖单 | 退场仅通过合并或结算赎回 |
| **6** | 到期撤单 | t=300s 取消该市场所有未成交挂单 |
| **7** | 到期赎回 | 窗口结束后等待预言机，调用 `redeemPositions` |
| **8** | 三大断路器 | 持仓不平衡 / 滚动小时亏损 / 高溢价 (`COMBINED_ASK_STOP`) |
| **9** | 单市场花费上限 | 不超过 `MAX_SPEND_PER_MARKET` |

---

## 六、跟单交易机器人运行逻辑

入口：`src/copy/index.js`（配置 `COPY_TARGETS`）。

```mermaid
graph TD
    A[ActivityFeed 启动] --> B[低延迟轮询 GET /trades?user=目标地址]
    B --> C{发现新买单?}
    C -- 否 --> B
    C -- 是 --> D[去重与时效校验]
    D --> E{通过过滤规则?}
    E -- 否 --> B
    E -- 是 --> F[计算跟单金额与股数]
    F --> G[postIOCBuy 发 FAK 买单]
    G --> H[更新本地统计]
    H --> B
```

要点：

- **低延迟轮询**：通过 Data API `GET /trades` 拉取目标成交（默认 `COPY_POLL_MS=250`）。
- **过滤**：丢弃超过 `COPY_STALE_MS` 的旧信号、价格区间外、滑点过大的成交。
- **订单类型**：代码中 `postIOCBuy` 实际提交 **FAK（Fill-And-Kill）** 买单，能成交多少算多少，剩余立即取消，不在盘口留挂单。

---

## 七、安全与注意事项

1. **私钥安全**：切勿将含真实 `PRIVATE_KEY` 的 `.env` 提交到公开仓库或发给他人。
2. **首次链上授权**：实盘运行会发送 USDC / CTF 授权交易，钱包需预留约 `0.5–1 MATIC` 作 Gas。
3. **先沙盒后实盘**：跟单建议先将 `COPY_DRY_RUN=true`；套利可将 `MAX_SPEND_PER_MARKET`、`COPY_FIXED_USDC` 设为较小值（如 5–10 USDC）验证。
4. **选对入口**：跟单务必使用 `node src/copy/index.js`，不要误用 `npm run copy`。
5. **两套跟单勿混用**：`COPY_TARGETS`（`src/copy/`）与 `TARGET_WALLET`（`src/copy-trader.js`）机制不同，按需求选一种或混合模式仅用后者。

---

# English Documentation

## Table of Contents

- [1. Project Overview](#1-project-overview)
- [2. Environment Setup & Installation](#2-environment-setup--installation)
- [3. Configuration (.env) Reference](#3-configuration-env-reference)
- [4. Running the Bots](#4-running-the-bots)
- [5. Arbitrage Bot Core Logic (Rules 0–9)](#5-arbitrage-bot-core-logic-rules-09)
- [6. Copy Trading Bot Logic](#6-copy-trading-bot-logic)
- [7. Security & Best Practices](#7-security--best-practices)

---

## 1. Project Overview

This project provides **three independently or combinable operating modes**:

| Mode | Entry Point | Configuration | Description |
|------|-------------|---------------|-------------|
| **Arbitrage (Arb)** | `src/index.js` | `.env` arb parameters | Trades `btc-updown-5m` markets with dual-sided limit orders, taker arb, and merge redemption |
| **Copy Trading (Copy, recommended)** | `src/copy/index.js` | `COPY_TARGETS`, etc. | Polls the Data API to mirror **buy** trades from target wallets with low latency |
| **Legacy parallel copy (optional)** | Started with `src/index.js` | `TARGET_WALLET` | Runs `CopyTrader` in the background alongside the arb bot for a single wallet |

> **Note:** `TRADING_MODE` in `.env` is currently **not read by the code**. Which bot runs depends on the **entry file** you execute, not that variable.

---

## 2. Environment Setup & Installation

1. **Install Node.js**: version `>= 18.0.0` (see `engines` in `package.json`).
2. **Copy and edit configuration**:
   ```bash
   cp .env.example .env
   ```
3. **Install dependencies**:
   ```bash
   npm install
   ```

---

## 3. Configuration (.env) Reference

Open `.env` and adjust the following variables for your environment.

### 3.1 Wallet & RPC

| Variable | Description |
|----------|-------------|
| `PRIVATE_KEY` | Polygon EOA private key (needs MATIC for gas and USDC.e for trading) |
| `PROXY_WALLET` | Polymarket proxy wallet address (obtain after logging in at polymarket.com) |
| `POLYGON_RPC` | Polygon RPC endpoint (Alchemy / Infura / QuickNode private nodes recommended) |

### 3.2 CLOB API Credentials (can be left empty on first run)

| Variable | Description |
|----------|-------------|
| `POLY_API_KEY` / `POLY_API_SECRET` / `POLY_API_PASSPHRASE` | Polymarket CLOB credentials |

When left empty initially, `ClobClient.init()` will **automatically derive** valid credentials at startup.

### 3.3 Arbitrage Risk Controls & Ladder Parameters

| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_SPEND_PER_MARKET` | `400` | Maximum USDC spend per market |
| `MAX_INVENTORY_IMBALANCE_USDC` | `200` | Max Up/Down position imbalance |
| `TARGET_EDGE` | `0.02` | Minimum taker arb spread (2 cents) |
| `MERGE_THRESHOLD_USDC` | `15` | Minimum paired amount to trigger on-chain merge |
| `MAX_TAKER_FILL_USDC` | `100` | Maximum single taker fill size |
| `COMBINED_ASK_STOP` | `1.02` | Pause taker arb when combined ask exceeds this |
| `MAX_LOSS_PER_HOUR_USDC` | `300` | Rolling 1-hour realized loss cap; bot stops if exceeded |
| `LADDER_LEVELS` | See `.env.example` | Ladder limit-order price levels |
| `LADDER_SIZE_PER_LEVEL_USDC` | `20` | USDC size per level per side |
| `LOG_LEVEL` | `info` | Log verbosity |

### 3.4 Copy Trading Parameters (used by `src/copy/index.js`)

| Variable | Description |
|----------|-------------|
| `COPY_TARGETS` | Target wallet addresses, comma-separated |
| `COPY_SIZE_MODE` | `FIXED` / `MIRROR` / `RATIO` |
| `COPY_FIXED_USDC` | Per-trade USDC amount in `FIXED` mode |
| `COPY_RATIO` | Ratio in `RATIO` mode |
| `COPY_MAX_USDC_PER_TRADE`, etc. | Per-trade / per-market / hourly / total limits |
| `COPY_MAX_SLIPPAGE` / `COPY_MAX_PRICE` / `COPY_MIN_PRICE` | Slippage and price filters |
| `COPY_STALE_MS` | Ignore trades older than this many milliseconds |
| `COPY_POLL_MS` | Poll interval (default `250` ms) |
| `COPY_ALLOWED_CONDITIONS` / `COPY_BLOCKED_CONDITIONS` | Market allowlist / blocklist |
| `COPY_DRY_RUN` | When `true`, log only — no real orders |

### 3.5 Legacy Parallel Copy (`src/index.js` optional)

| Variable | Description |
|----------|-------------|
| `TARGET_WALLET` | Single target wallet; when set, `npm start` also launches `CopyTrader` in the background |

`.env.example` does **not** include `TARGET_WALLET` by default; add it manually for hybrid mode.

---

## 4. Running the Bots

### Command Reference

| Goal | Correct Command | Notes |
|------|-----------------|-------|
| Arbitrage (production) | `npm start` or `npm run arb` | Both run `src/index.js` |
| Arbitrage (dev hot-reload) | `npm run dev` or `npm run arb:dev` | `--watch` mode |
| **Copy trading (production)** | **`node src/copy/index.js`** | Uses `COPY_TARGETS` |
| **Copy trading (dev hot-reload)** | **`node --watch src/copy/index.js`** | Recommended |
| Arb + legacy copy | Set `TARGET_WALLET`, then `npm start` | See section 5 |

> **Known issue:** `npm run copy` / `npm run copy:dev` still point to `src/index.js` and **do not** start the `src/copy/` module. Use `node src/copy/index.js` instead.

### 4.1 Arbitrage Bot (Arb Bot)

```bash
npm run arb
# equivalent to
npm start
```

Development mode:

```bash
npm run arb:dev
# or
npm run dev
```

### 4.2 Copy Trading Bot (Copy Bot)

```bash
node src/copy/index.js
```

Development mode:

```bash
node --watch src/copy/index.js
```

Before going live, run a dry run:

```bash
COPY_DRY_RUN=true node src/copy/index.js
```

### 4.3 Hybrid Mode (Arb + Legacy Copy)

Add to `.env`:

```env
TARGET_WALLET=0xYourTargetWalletAddress
```

Then:

```bash
npm start
```

The main program runs arbitrage and also starts `CopyTrader` for `TARGET_WALLET` (this is **not** the same implementation as `src/copy/`).

---

## 5. Arbitrage Bot Core Logic (Rules 0–9)

The arbitrage entry point is `src/index.js`, following these **10** core rules (numbered 0–9):

| Rule | Name | Summary |
|------|------|---------|
| **0** | Universe filter | Only trade `btc-updown-5m-<unix_ts>` markets |
| **1** | Precise timing | Place orders ~+2s after window open; stop active buying at t=285s |
| **2** | Dual-sided ladder | Place limit buy orders on both Up/Down per `LADDER_LEVELS` |
| **3** | Taker arbitrage | When the book is mispriced, send **FOK** buy orders on both sides |
| **4** | Position merge | When paired YES+NO reach threshold, call on-chain `mergePositions` for USDC |
| **5** | No sell orders | Exit only via merge or settlement redemption |
| **6** | Expiry cancel | At t=300s, cancel all unfilled orders for that market |
| **7** | Expiry redeem | After window ends, wait for oracle and call `redeemPositions` |
| **8** | Three circuit breakers | Position imbalance / rolling hourly loss / high premium (`COMBINED_ASK_STOP`) |
| **9** | Per-market spend cap | Do not exceed `MAX_SPEND_PER_MARKET` |

---

## 6. Copy Trading Bot Logic

Entry point: `src/copy/index.js` (configure `COPY_TARGETS`).

```mermaid
graph TD
    A[ActivityFeed starts] --> B[Low-latency poll GET /trades?user=target]
    B --> C{New buy detected?}
    C -- No --> B
    C -- Yes --> D[Dedup & freshness check]
    D --> E{Passes filters?}
    E -- No --> B
    E -- Yes --> F[Compute copy size & shares]
    F --> G[postIOCBuy sends FAK buy]
    G --> H[Update local stats]
    H --> B
```

Key points:

- **Low-latency polling**: Fetches target trades via Data API `GET /trades` (default `COPY_POLL_MS=250`).
- **Filtering**: Drops signals older than `COPY_STALE_MS`, out-of-range prices, and excessive slippage.
- **Order type**: `postIOCBuy` submits **FAK (Fill-And-Kill)** buy orders — fill what you can, cancel the rest immediately; no resting orders on the book.

---

## 7. Security & Best Practices

1. **Private key safety**: Never commit a `.env` containing a real `PRIVATE_KEY` to a public repo or share it with others.
2. **First-time on-chain approvals**: Live trading sends USDC / CTF approval transactions; keep ~`0.5–1 MATIC` in the wallet for gas.
3. **Sandbox before live**: For copy trading, set `COPY_DRY_RUN=true` first; for arb, use small `MAX_SPEND_PER_MARKET` or `COPY_FIXED_USDC` values (e.g. 5–10 USDC) to validate.
4. **Use the right entry point**: For copy trading, always use `node src/copy/index.js` — do not use `npm run copy`.
5. **Do not mix the two copy systems**: `COPY_TARGETS` (`src/copy/`) and `TARGET_WALLET` (`src/copy-trader.js`) are different mechanisms; pick one, or use hybrid mode with only the latter.

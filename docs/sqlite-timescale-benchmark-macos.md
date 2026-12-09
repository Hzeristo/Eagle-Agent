# `node:sqlite`（`DatabaseSync` + WAL）时间尺度与事件循环抖动实测记录（macOS · Apple Silicon MBA / MBP）

测试日期：2026-12-09  
关联设计文档：[core-design.md](./core-design.md) · 跨平台对照报告：[sqlite-timescale-benchmark-windows.md](./sqlite-timescale-benchmark-windows.md)

## 1. 测试目的

在展开运行时生命周期、并发控制与结果交付设计前，通过 MBA 与 MBP 实测客观验证单写者守护进程（Node.js 单线程事件循环 + 内置同步 `node:sqlite` `DatabaseSync` + `WAL` 模式）在真实载荷与近百兆存量数据规模下的延迟分布与事件循环阻塞程度，以确定：
1. 本地持久状态读写与外部慢 I/O（大模型流式推理、网络抓取、沙盒计算）之间真实存在几个数量级的速度差；
2. 同步 SQLite 短事务能否在不引发 SSE 流式卡顿的前提下，直接替代内存状态影子缓存、异步互斥锁以及基于临时文件 `fsync + rename` 的 `inflight.json` 检查点机制。

---

## 2. 测试环境与负载配置

- **运行环境**：`darwin arm64`（macOS APFS 本地 SSD），`Node.js v26.13.0`（内置 `node:sqlite` `DatabaseSync`）。
- **数据库配置**（与现网内核库一致）：
  - `PRAGMA journal_mode = WAL;`
  - `PRAGMA synchronous = NORMAL;`（保证进程崩溃 / `SIGKILL` 数据完整性；另单独对比测试了 `synchronous = FULL` 与 `PRAGMA fullfsync = ON` 硬件断电屏障）
  - `PRAGMA foreign_keys = ON;`
- **存量规模与载荷构造**：
  - **大库压测基线**：预写入 `3,000` 轮历史会话记录（跨 100 条 `Thread`，每条 `Attempt` 载荷约 `24 KB` JSON，数据库主文件实测体积 **`94.2 MiB`**，建库耗时 `257 ms`）；
  - **不同尺寸单步载荷**：`4 KB`、`24~32 KB`（典型多步思考签名 + 工具调用参数/摘要）、`160 KB`（重度长上下文帧快照）；
  - **全文检索载荷**：每次结轮同步写入约 `10.4 KB` 中英混合正文至 `FTS5 (tokenize = 'trigram')` 虚拟表及 `10` 条 `entity_edges` 引用边；
  - **WAL 自动 Checkpoint 穿透**：连续执行 `2,500` 次 `24 KB` 写事务（累计写入约 `60 MiB`，强制在压测期间自然穿越约 `15` 次 SQLite 默认 1000 页 / `4 MiB` 的自动 WAL Checkpoint）；
  - **事件循环阻塞探测**：在后台维持约 `250 次/秒` `24 KB` 写事务 + `250 次/秒` 点查的高压负载下，并行运行 `16 ms`（60Hz）`setInterval` 探针，与完全空载时的 Node 定时器基线抖动对比。

- **MBP 复测环境与负载**
  - **运行环境**为 MacBook Pro（`Mac17,9`，`Apple M5 Pro`，15 核，`24 GiB` RAM），`darwin arm64`（macOS `27.2`，构建号 `26B123`，内置 APFS SSD），`Node.js v26.5.0`（Homebrew，内置 `node:sqlite` `DatabaseSync`，绑定 `SQLite 3.53.3`）。测试于北京时间 `18:02` 开始，接电，使用默认电源模式。
  - **大库压测基线**包含预写的 `3,000` 轮历史会话记录（跨 `100` 条 `Thread`，每条 `Attempt` 载荷 `24 KiB` JSON，每轮另含 `6 KiB` 合成提问文本）。三轮数据库主文件实测体积均为 **`95.289 MiB`**，建库耗时 `446.4~571.7 ms`（含建库后的 `TRUNCATE` Checkpoint）。
  - **全文检索载荷**为 `10,643` 字节中英混合正文及 `10` 条 `entity_edges` 引用边，每次结轮将正文写入 `FTS5 (tokenize = 'trigram')` 虚拟表。
  - **WAL 自动 Checkpoint**在连续 `2,500` 次 `24 KiB` 写事务期间触发。每次写入都更改快照内容，三轮 WAL 头部的 Checkpoint 序号各净增 `17`。
  - **事件循环阻塞探测**在约 `250 次/秒` 的 `24 KiB` 写入和 `250 次/秒` 的点查负载下运行 `16 ms` `setInterval` 探针。每轮空载和负载各采样约 `4 秒`，交替执行两种状态。

> **复测说明** MBA 的完整脚本未入库。MBP 根据负载描述重建测试，每轮重新建库，共三轮。两次测试的脚本和 Node.js 版本存在差异。§4 的最小探针在 MBP 上按原样运行。
>
> **MBP 依赖安装** Codex 环境中的 pnpm `11.25.0` 执行 `pnpm install --frozen-lockfile` 时返回 `ERR_PNPM_IGNORED_BUILDS`。使用仓库锁定的 pnpm `10.32.1` 在干净源码目录中安装成功，类型检查与全量测试均通过（43 个文件、276 个用例）。
>
> ```sh
> npm exec --yes --package=pnpm@10.32.1 -- pnpm install --frozen-lockfile
> ```

---

## 3. 实测结果汇总

### 3.1 各典型操作延迟分布（单位：`ms`）

**MacBook Air（MBA）**

| 测试项 | 样本数 | `mean` | `p50` | `p95` | `p99` | `max` | 折算吞吐 (`ops/s`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **点查 + 条件修改 CAS 事务**（`BEGIN IMMEDIATE` → `SELECT` → `UPDATE` → `COMMIT`） | 2,000 | `0.0124` | **`0.0099`** | `0.0144` | `0.0222` | `0.9420` | `~80,639` |
| **单步快照写事务（`32 KB` JSON，温库）** | 500 | `0.0144` | **`0.0121`** | `0.0130` | `0.0351` | `0.9332` | `~69,610` |
| **单步快照写事务（`160 KB` 大 JSON，温库）** | 300 | `0.0262` | **`0.0248`** | `0.0277` | `0.1279` | `0.1524` | `~38,141` |
| **连续 `2,500` 次 `24 KB` 写事务（`94.2 MiB` 大库，穿越 ~15 次 WAL Checkpoint）** | 2,500 | `0.0802` | **`0.0477`** | `0.0622` | **`2.1116`** | `4.7754` | `~12,468` |
| **完整结轮多表事务**（`32 KB` Attempt + `10.4 KB` 中英 `FTS5 trigram` + `10` 条引用边） | 300 | `0.3168` | **`0.1908`** | `0.4327` | `4.8136` | `6.1572` | `~3,157` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`~360 KB` JSON，温库） | 500 | `0.5999` | **`0.5906`** | `0.6822` | `0.7725` | `0.9594` | `~1,667` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`~720 KB` JSON，`94.2 MiB` 大库） | 300 | `2.7092` | **`2.6533`** | `3.0341` | `4.5335` | `8.2678` | `~369` |

**MacBook Pro（MBP）**

样本数为每轮样本数，`mean` 与各分位数取三轮对应统计量的中位数，`max` 取三轮中的最大值。折算吞吐按 `mean` 换算。§3.2 的 MBP 结果采用相同口径。

| 测试项 | 样本数 | `mean` | `p50` | `p95` | `p99` | `max` | 折算吞吐 (`ops/s`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **点查 + 更新事务**（`BEGIN IMMEDIATE` → `SELECT` → `UPDATE` → `COMMIT`，`4 KiB` JSON） | 2,000 | `0.0288` | **`0.0246`** | `0.0415` | `0.0485` | `0.8398` | `~34,722` |
| **单步快照写事务（`32 KiB` JSON，温库）** | 500 | `0.1179` | **`0.1010`** | `0.1806` | `0.2351` | `2.5028` | `~8,478` |
| **单步快照写事务（`160 KiB` 大 JSON，温库）** | 300 | `0.4297` | **`0.3910`** | `0.5172` | `1.1793` | `1.6863` | `~2,327` |
| **连续 `2,500` 次 `24 KiB` 写事务（`95.289 MiB` 大库）** | 2,500 | `0.0908` | **`0.0629`** | `0.0860` | **`0.1394`** | `11.8070` | `~11,018` |
| **完整结轮多表事务**（`32 KiB` Attempt + `10,643` 字节中英 `FTS5 trigram` + `10` 条引用边） | 300 | `0.5884` | **`0.3762`** | `2.0168` | `3.9657` | `7.6816` | `~1,700` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`360 KiB` JSON，温库） | 500 | `0.2532` | **`0.2363`** | `0.3326` | `0.4992` | `1.2370` | `~3,950` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`720 KiB` JSON，`95.289 MiB` 大库） | 300 | `0.4717` | **`0.4609`** | `0.5295` | `0.6936` | `0.8778` | `~2,120` |

连续 `2,500` 次写事务的三轮 `p99` 分别为 `0.1242 ms`、`0.1394 ms`、`1.3504 ms`。

### 3.2 与文件系统原子写（`inflight.json` 模式）及硬件刷盘屏障对照（单位：`ms`）

**MacBook Air（MBA）**

| 持久化方式（`24~32 KB` 载荷） | `mean` | `p50` | `p95` | `p99` | `max` | 物理机制说明 |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **SQLite WAL（`synchronous = NORMAL`）** | `0.041~0.080` | **`0.012~0.048`** | `0.062` | `2.11` | `4.78` | 追加写 WAL 页缓存；进程崩溃/`SIGKILL` 零丢数据，仅 Checkpoint 时同步刷盘 |
| **SQLite WAL（`synchronous = FULL`，默认 `fullfsync = OFF`）** | `0.0412` | **`0.0327`** | `0.0477` | `0.4737` | `0.4737` | 每次提交对 WAL 执行标准 POSIX `fsync` |
| **文件原子写（无 `fsync`：写 `.tmp` + `close` + `rename`）** | `0.1608` | **`0.1502`** | `0.2000` | `0.3323` | `0.4674` | 每次新建/删除目录项，元数据开销约为 SQLite WAL 的 10 倍 |
| **SQLite WAL（`PRAGMA fullfsync = ON` + `synchronous = FULL`）** | `4.1313` | **`4.0008`** | `5.0260` | `7.5600` | `7.5600` | macOS `F_FULLFSYNC` 强制穿透 SSD 控制器物理刷入闪存（防整机突然断电） |
| **现存 `writeJsonAtomically`（写 `.tmp` + `fh.sync()` + `rename`）** | `4.3820` | **`3.9998`** | `4.1747` | **`32.7597`** | **`32.7597`** | Node/libuv 在 macOS 上 `fh.sync()` 默认调 `F_FULLFSYNC` 再叠加目录 `rename`，尾延迟最高达 `32.8 ms` |

**MacBook Pro（MBP）**

除 `synchronous = NORMAL` 沿用 §3.1 的样本外，其余各项每轮采样 `100` 次。

| 持久化方式（`24~32 KiB` 载荷） | `mean` | `p50` | `p95` | `p99` | `max` | 物理机制说明 |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **SQLite WAL（`synchronous = NORMAL`）** | `0.0908` | **`0.0629`** | `0.0860` | `0.1394` | `11.8070` | 使用 §3.1 的 `24 KiB` 大库连续写入样本，包含自动 Checkpoint |
| **SQLite WAL（`synchronous = FULL`，默认 `fullfsync = OFF`）** | `0.1204` | **`0.1188`** | `0.1438` | `0.1620` | `0.1701` | 在独立温库中提交 `24 KiB` 写事务 |
| **文件原子写（无 `fsync`：写 `.tmp` + `close` + `rename`）** | `0.2658` | **`0.2497`** | `0.3374` | `0.3998` | `0.9341` | 写入 `32 KiB` JSON，计入序列化和临时文件重命名 |
| **SQLite WAL（`PRAGMA fullfsync = ON` + `synchronous = FULL`）** | `3.8351` | **`3.9613`** | `4.1315` | `6.1155` | `11.9967` | 在独立温库中提交 `24 KiB` 写事务，开启 `fullfsync` |
| **现存 `writeJsonAtomically`（写 `.tmp` + `fh.sync()` + `rename`）** | `4.1107` | **`3.9891`** | `5.1327` | `6.2817` | `8.7215` | 写入 `32 KiB` JSON，计入序列化、`fh.sync()` 和临时文件重命名 |

### 3.3 Node.js 事件循环 60Hz（`16 ms`）定时器抖动实测（单位：`ms`）

**MacBook Air（MBA）**

| 负载状态 | `mean` | `p50` | `p95` | `p99` | `max` |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **完全空载基线（0 SQLite 操作）** | `0.4871` | `0.5149` | `1.1496` | `1.4158` | `1.4158` |
| **`94.2 MiB` 库并发 ~250 次/秒 `24 KB` 写 + ~250 次/秒点查** | `0.2943` | `0.1573` | **`1.0181`** | **`1.3538`** | **`1.3538`** |

**MacBook Pro（MBP）**

在 `95.289 MiB` 大库上配对测量空载与负载的定时器偏差 `|dt - 16|`。

| 负载状态 | `mean` | `p50` | `p95` | `p99` | `max` |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **第 1 轮（完全空载，0 SQLite 操作）**，236 个样本 | `0.9315` | `1.0704` | `1.1286` | `1.1507` | `1.1620` |
| **第 1 轮（`249.90 次/秒` 写入 + `249.90 次/秒` 点查）**，242 个样本 | `0.6051` | `0.3610` | `1.3402` | **`8.4663`** | **`10.7189`** |
| **第 2 轮（完全空载，0 SQLite 操作）**，236 个样本 | `0.9382` | `1.0600` | `1.1197` | `1.1552` | `1.2422` |
| **第 2 轮（`249.98 次/秒` 写入 + `249.98 次/秒` 点查）**，244 个样本 | `0.4792` | `0.3632` | `1.0041` | **`2.9775`** | **`6.9067`** |
| **第 3 轮（完全空载，0 SQLite 操作）**，236 个样本 | `0.9152` | `1.0650` | `1.1263` | `1.1440` | `1.2988` |
| **第 3 轮（`249.76 次/秒` 写入 + `249.76 次/秒` 点查）**，245 个样本 | `0.4912` | `0.4378` | `0.9014` | **`2.5739`** | **`7.1335`** |

**结论**：MBA 实测中，负载 `p99 = 1.3538 ms` 与空载 `p99 = 1.4158 ms` 接近。MBP 三轮负载 `p99` 均高于各自的空载值，负载 `p99` 为 **`2.57~8.47 ms`**，最大偏差为 **`10.72 ms`**。两台 macOS 设备的结果反映定时器回调间隔。回环 TCP 流帧的往返延迟见 [Windows 报告 §3.3](./sqlite-timescale-benchmark-windows.md)。

---

## 4. 最小复测方法

后续在任意目标平台（macOS / Linux / Windows，要求 Node.js >= 24）验证该基线时，可直接使用内置 `node:sqlite` 运行如下自包含探针：

```bash
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const dir = mkdtempSync(path.join(os.tmpdir(), "sqlite-probe-"));
const db = new DatabaseSync(path.join(dir, "probe.sqlite"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE t (id TEXT PRIMARY KEY, n INT, body TEXT);");
const blob = "x".repeat(32768);
db.prepare("INSERT INTO t VALUES (?, ?, ?)").run("k1", 0, blob);
const get = db.prepare("SELECT n FROM t WHERE id = ?");
const upd = db.prepare("UPDATE t SET n = ?, body = ? WHERE id = ?");

const samples = [];
for (let i = 0; i < 1000; i++) {
  const t0 = performance.now();
  db.exec("BEGIN IMMEDIATE");
  const r = get.get("k1");
  upd.run(r.n + 1, blob, "k1");
  db.exec("COMMIT");
  samples.push(performance.now() - t0);
}
samples.sort((a, b) => a - b);
console.log({ p50Ms: +samples[500].toFixed(4), p95Ms: +samples[950].toFixed(4), p99Ms: +samples[990].toFixed(4) });
db.close();
rmSync(dir, { recursive: true, force: true });
'
```

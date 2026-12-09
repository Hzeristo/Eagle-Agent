# `node:sqlite`（`DatabaseSync` + WAL）时间尺度与事件循环抖动实测记录（macOS · Apple Silicon MBA）

测试日期：2026-12-09  
关联设计文档：[core-design.md](./core-design.md) · 跨平台对照报告：[sqlite-timescale-benchmark-windows.md](./sqlite-timescale-benchmark-windows.md)

## 1. 测试目的

在展开运行时生命周期、并发控制与结果交付设计前，通过本机实测客观验证单写者守护进程（Node.js 单线程事件循环 + 内置同步 `node:sqlite` `DatabaseSync` + `WAL` 模式）在真实载荷与近百兆存量数据规模下的延迟分布与事件循环阻塞程度，以确定：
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

---

## 3. 实测结果汇总

### 3.1 各典型操作延迟分布（单位：`ms`）

| 测试项 | 样本数 | `mean` | `p50` | `p95` | `p99` | `max` | 折算吞吐 (`ops/s`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **点查 + 条件修改 CAS 事务**（`BEGIN IMMEDIATE` → `SELECT` → `UPDATE` → `COMMIT`） | 2,000 | `0.0124` | **`0.0099`** | `0.0144` | `0.0222` | `0.9420` | `~80,639` |
| **单步快照写事务（`32 KB` JSON，温库）** | 500 | `0.0144` | **`0.0121`** | `0.0130` | `0.0351` | `0.9332` | `~69,610` |
| **单步快照写事务（`160 KB` 大 JSON，温库）** | 300 | `0.0262` | **`0.0248`** | `0.0277` | `0.1279` | `0.1524` | `~38,141` |
| **连续 `2,500` 次 `24 KB` 写事务（`94.2 MiB` 大库，穿越 ~15 次 WAL Checkpoint）** | 2,500 | `0.0802` | **`0.0477`** | `0.0622` | **`2.1116`** | `4.7754` | `~12,468` |
| **完整结轮多表事务**（`32 KB` Attempt + `10.4 KB` 中英 `FTS5 trigram` + `10` 条引用边） | 300 | `0.3168` | **`0.1908`** | `0.4327` | `4.8136` | `6.1572` | `~3,157` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`~360 KB` JSON，温库） | 500 | `0.5999` | **`0.5906`** | `0.6822` | `0.7725` | `0.9594` | `~1,667` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`~720 KB` JSON，`94.2 MiB` 大库） | 300 | `2.7092` | **`2.6533`** | `3.0341` | `4.5335` | `8.2678` | `~369` |

### 3.2 与文件系统原子写（`inflight.json` 模式）及硬件刷盘屏障对照（单位：`ms`）

| 持久化方式（`24~32 KB` 载荷） | `mean` | `p50` | `p95` | `p99` | `max` | 物理机制说明 |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **SQLite WAL（`synchronous = NORMAL`）** | `0.041~0.080` | **`0.012~0.048`** | `0.062` | `2.11` | `4.78` | 追加写 WAL 页缓存；进程崩溃/`SIGKILL` 零丢数据，仅 Checkpoint 时同步刷盘 |
| **SQLite WAL（`synchronous = FULL`，默认 `fullfsync = OFF`）** | `0.0412` | **`0.0327`** | `0.0477` | `0.4737` | `0.4737` | 每次提交对 WAL 执行标准 POSIX `fsync` |
| **文件原子写（无 `fsync`：写 `.tmp` + `close` + `rename`）** | `0.1608` | **`0.1502`** | `0.2000` | `0.3323` | `0.4674` | 每次新建/删除目录项，元数据开销约为 SQLite WAL 的 10 倍 |
| **SQLite WAL（`PRAGMA fullfsync = ON` + `synchronous = FULL`）** | `4.1313` | **`4.0008`** | `5.0260` | `7.5600` | `7.5600` | macOS `F_FULLFSYNC` 强制穿透 SSD 控制器物理刷入闪存（防整机突然断电） |
| **现存 `writeJsonAtomically`（写 `.tmp` + `fh.sync()` + `rename`）** | `4.3820` | **`3.9998`** | `4.1747` | **`32.7597`** | **`32.7597`** | Node/libuv 在 macOS 上 `fh.sync()` 默认调 `F_FULLFSYNC` 再叠加目录 `rename`，尾延迟最高达 `32.8 ms` |

### 3.3 Node.js 事件循环 60Hz（`16 ms`）定时器抖动实测（单位：`ms`）

| 负载状态 | `mean` | `p50` | `p95` | `p99` | `max` |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **完全空载基线（0 SQLite 操作）** | `0.4871` | `0.5149` | `1.1496` | `1.4158` | `1.4158` |
| **`94.2 MiB` 库并发 ~250 次/秒 `24 KB` 写 + ~250 次/秒点查** | `0.2943` | `0.1573` | **`1.0181`** | **`1.3538`** | **`1.3538`** |

**结论**：在远超单个桌面用户真实并发强度（每秒数百次同步事务，比实际 Agent 运行时的步频高出 2～3 个数量级）的压力下，同步 `DatabaseSync` 引起的事件循环抖动完全淹没在操作系统自身 `~1.4 ms` 的定时器调度噪声之内，不会对 HTTP 响应或 SSE 流式逐字推送产生任何可感知的阻塞。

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

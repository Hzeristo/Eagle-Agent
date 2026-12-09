# `node:sqlite`（`DatabaseSync` + WAL）时间尺度与事件循环抖动实测记录（Windows 11 · NTFS 双代际 NVMe 对照）

测试日期：2026-12-09  
关联设计文档：[core-design.md](./core-design.md) · 跨平台对照报告：[sqlite-timescale-benchmark-macos.md](./sqlite-timescale-benchmark-macos.md)

## 1. 测试目的

在 Windows 11 + NTFS 桌面环境下复测并交叉验证单写者守护进程（Node.js 单线程事件循环 + 内置同步 `node:sqlite` `DatabaseSync` + `WAL` 模式）在真实载荷与近百兆存量数据规模下的延迟分布、NTFS 物理刷盘与文件重命名开销，以及事件循环 / IOCP 网络流延迟表现：
1. 验证 [core-design.md](./core-design.md) 建立在 macOS 实测基础上的**微秒级同步事务假设与四项架构减法在 Windows NTFS 平台上是否同等成立**；
2. 利用同机挂载的 **PCIe Gen4 系统盘（`WD_BLACK SN7100 1TB`）** 与 **PCIe Gen5 旗舰独立数据盘（`WD_BLACK SN8100 2000GB`）** 做控制变量对照，剥离“SSD 硬件介质刷盘耗时”与“Windows 内核 NTFS 目录项元数据 / 过滤驱动固定开销”。

---

## 2. 测试环境与负载配置

- **运行环境**：
  - 操作系统：`win32 x64`（`Windows 11 Pro` `10.0.26200`）
  - 处理器与内存：`AMD Ryzen 5 9600X 6-Core Processor`（12 逻辑线程），`46.6 GiB` RAM
  - 同机双 NVMe 存储介质（均为 `NTFS` 文件系统）：
    - **盘 A（PCIe Gen4 系统/临时盘）**：`WD_BLACK SN7100 1TB`（HMB 无独立缓存方案，承载操作系统与默认 `%TEMP%`）
    - **盘 B（PCIe Gen5 旗舰独立数据盘）**：`WD_BLACK SN8100 2000GB`（PCIe 5.0 旗舰独立数据卷，无系统后台盘争用）
  - 运行时：`Node.js v24.11.1`（内置 `node:sqlite` `DatabaseSync`，绑定 `SQLite 3.50.4`，启用 `ENABLE_FTS5` / `DEFAULT_WAL_AUTOCHECKPOINT=1000`）
- **数据库配置**（与现网内核库一致）：
  - `PRAGMA journal_mode = WAL;`
  - `PRAGMA synchronous = NORMAL;`（另单独对比测试 `synchronous = FULL` 与 `PRAGMA fullfsync = ON`）
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA foreign_keys = ON;`
- **存量规模与载荷构造**（与 [macOS 报告](./sqlite-timescale-benchmark-macos.md) 保持 1:1 对齐）：
  - **大库压测基线**：预写入 `3,000` 轮历史会话记录（跨 `100` 条 `Thread` × 每条 `30` 轮链式 DAG，每条 `Attempt` 载荷 `24 KB` JSON + 历史提问文本，数据库主文件 `TRUNCATE` Checkpoint 后实测体积 **`96.1 MiB`**；建库耗时：SN7100 为 `527.7 ms`，SN8100 为 **`385.8 ms`**）；
  - **不同尺寸单步载荷**：`4 KB`、`24~32 KB`（典型多步思考签名 + 工具调用参数/摘要）、`160 KB`（重度长上下文帧快照）；
  - **全文检索载荷**：每次结轮同步写入约 `10.2 KiB` 中英混合正文至 `FTS5 (tokenize = 'trigram')` 虚拟表及 `10` 条 `entity_edges` 引用边；
  - **WAL 自动 Checkpoint 穿透**：在 `96.1 MiB` 大库上连续执行 `2,500` 次 `24 KB` 写事务（累计写入约 `60 MiB`，强制在压测期间自然穿越约 `15` 次 SQLite 默认 1000 页 / `4 MiB` 的自动 WAL Checkpoint）；
  - **事件循环与 IOCP 流式唤醒探测**：在后台维持约 **`~258 次/秒` `24 KB` 写事务 + `~258 次/秒` 点查**的高压负载下，同时对比 `16 ms`（60Hz）`setInterval` 定时器间隔与 `127.0.0.1` 回环 TCP `TCP_NODELAY` 流式帧（走 Windows IOCP 完成端口唤醒）往返延迟（RTT）。

---

## 3. 实测结果汇总（`SN8100` PCIe 5.0 数据盘 vs `SN7100` PCIe 4.0 系统盘）

### 3.1 各典型操作延迟分布（单位：`ms`）

| 测试项 | 介质 | 样本数 | `mean` | `p50` | `p95` | `p99` | `max` | 折算吞吐 (`ops/s`) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **点查 + 条件修改 CAS 事务**（`BEGIN IMMEDIATE` → `SELECT` → `UPDATE` → `COMMIT`） | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 2,000<br>2,000 | `0.0149`<br>`0.0180` | **`0.0124`**<br>`0.0143` | `0.0173`<br>`0.0182` | `0.0415`<br>`0.0332` | `1.6856`<br>`3.8132` | **`~67,113`**<br>`~55,459` |
| **单步快照写事务（`32 KB` JSON，温库）** | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 500<br>500 | `0.0310`<br>`0.0337` | **`0.0276`**<br>`0.0294` | `0.0302`<br>`0.0316` | `0.0512`<br>`0.0555` | `1.2312`<br>`1.7381` | **`~32,310`**<br>`~29,649` |
| **单步快照写事务（`160 KB` 大 JSON，温库）** | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 300<br>300 | `0.1984`<br>`0.2081` | **`0.1978`**<br>`0.2050` | `0.2230`<br>`0.2270` | `0.2625`<br>`0.2460` | `0.3113`<br>`0.3281` | **`~5,041`**<br>`~4,805` |
| **连续 `2,500` 次 `24 KB` 写事务（`96.1 MiB` 大库，穿越 ~15 次 WAL Checkpoint）** | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 2,500<br>2,500 | `0.0420`<br>`0.0488` | **`0.0348`**<br>`0.0377` | `0.0427`<br>`0.0481` | **`0.0608`**<br>`0.0734` | `7.3048`<br>`8.1305` | **`~23,818`**<br>`~20,497` |
| **完整结轮多表事务**（`32 KB` Attempt + `10.2 KiB` 中英 `FTS5 trigram` + `10` 条引用边） | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 300<br>300 | `0.6119`<br>`0.7154` | **`0.3322`**<br>`0.3660` | **`3.6148`**<br>`4.3577` | **`4.4762`**<br>`5.5244` | `4.7624`<br>`6.5437` | **`~1,634`**<br>`~1,398` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`360 KiB` JSON，温库） | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 500<br>500 | `0.6143`<br>`0.6870` | **`0.6044`**<br>`0.6756` | `0.8186`<br>`0.8786` | `0.9810`<br>`1.0241` | `1.1768`<br>`1.2438` | **`~1,628`**<br>`~1,456` |
| **递归 CTE 读取 30 轮完整 DAG 祖先链 + 全量 `JSON.parse`**（`720 KiB` JSON，`96.1 MiB` 大库） | **SN8100 (Gen5)**<br>SN7100 (Gen4) | 300<br>300 | `1.4229`<br>`1.4355` | **`1.3660`**<br>`1.3753` | `1.7744`<br>`1.8066` | `1.9736`<br>`2.0738` | `2.4242`<br>`2.4502` | **`~703`**<br>`~697` |

> 注：原报告 §4 自包含最小复测探针（`32 KB` 点查 + 更新短事务 × 1,000 次）实测结果：
> - **SN8100 (PCIe 5.0)**：`mean = 0.0129 ms`、**`p50 = 0.0103 ms`（`10.3 µs`，与 Apple Silicon MBA 的 `9.9 µs` 基本持平）**、`p95 = 0.0169 ms`、`p99 = 0.0384 ms`（约 **`77,653 ops/s`**）；
> - **SN7100 (PCIe 4.0)**：`mean = 0.0166 ms`、**`p50 = 0.0123 ms`**、`p95 = 0.0234 ms`、`p99 = 0.0506 ms`（约 `60,150 ops/s`）。

### 3.2 与文件系统原子写（`inflight.json` 模式）及 Windows 刷盘屏障对照（单位：`ms`）

| 持久化方式（`24~32 KB` 载荷） | 介质 | `mean` | `p50` | `p95` | `p99` | `max` | Windows NTFS 物理机制说明 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **SQLite WAL（`synchronous = NORMAL`）** | **SN8100**<br>SN7100 | `0.031~0.042`<br>`0.034~0.049` | **`0.028~0.035`**<br>`0.029~0.038` | `0.030~0.043`<br>`0.032~0.048` | `0.051~0.061`<br>`0.056~0.073` | `7.30`<br>`8.13` | 追加写 WAL 页缓存；进程崩溃零丢数据，仅 ~0.6% 触发自动 Checkpoint 的提交调 `FlushFileBuffers` |
| **SQLite WAL（`synchronous = FULL`，`fullfsync = OFF`）** | **SN8100**<br>SN7100 | `0.2220`<br>`0.2196` | **`0.2056`**<br>`0.2014` | `0.2935`<br>`0.3058` | `0.4089`<br>`0.3335` | `0.5003`<br>`0.3476` | Windows VFS（`winSync`）在 `FULL` 下每次提交直接调 Win32 `FlushFileBuffers` 穿透 NVMe 缓存 |
| **SQLite WAL（`PRAGMA fullfsync = ON` + `synchronous = FULL`）** | **SN8100**<br>SN7100 | `0.1968`<br>`0.2180` | **`0.1806`**<br>`0.2033` | `0.2617`<br>`0.2897` | `0.2934`<br>`0.3180` | `0.3178`<br>`0.3506` | `fullfsync` 为 macOS `F_FULLFSYNC` 专属开关；在 Windows 上与 `synchronous = FULL` 等价（~`180–200 µs`） |
| **文件原子写（无 `fsync`：写 `.tmp` + `close` + `rename`）** | **SN8100**<br>SN7100 | `0.6438`<br>`0.8301` | **`0.6128`**<br>`0.8295` | `0.9432`<br>`0.9734` | `1.1828`<br>`1.1402` | `1.4677`<br>`1.3193` | **即便换上顶级 PCIe 5.0 独立盘且完全不刷盘，仍需 `0.61 ms`（比 WAL 慢 22～28 倍）**：纯内核 NTFS `$MFT` 目录项事务 + `FltMgr`/Defender 过滤驱动开销 |
| **现存 `writeJsonAtomically`（写 `.tmp` + `fh.sync()` + `rename`）** | **SN8100**<br>SN7100 | `0.8281`<br>`1.0958` | **`0.8007`**<br>`1.0732` | `1.0001`<br>`1.2868` | `1.5166`<br>`1.3995` | `2.3225`<br>`2.3199` | 叠加 `~0.19 ms` `FlushFileBuffers` 与 `~0.61~0.83 ms` NTFS 元数据/过滤驱动开销，比 SQLite WAL `NORMAL` 慢 **29～36 倍** |

### 3.3 事件循环定时器与 IOCP 流式推送延迟实测（单位：`ms`）

Windows 11（`10.0.26200`）对后台进程实施了**按进程隔离的内核时钟分辨率**（未显式调用 `timeBeginPeriod(1)` 的无 GUI 守护进程默认时钟滴答为 **`15.625 ms` / `64 Hz`**）。因此 `setInterval(..., 16)` 会受系统 `15.625 ms` 滴答分片量化影响（空载常跨两个滴答至 `~31.25 ms`），而真实的 HTTP 响应与 SSE 流式推送由 **Windows IOCP 完成包**直接唤醒 `GetQueuedCompletionStatusEx`，不受 `15.625 ms` 定时器分片限制：

| 探针类型与负载状态 | 介质 | `mean` | `p50` | `p95` | `p99` | `max` | 说明 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **`16 ms` `setInterval` 偏差 `\|dt - 16\|`（完全空载）** | SN8100<br>SN7100 | `9.6206`<br>`10.4730` | `14.6456`<br>`14.6038` | `15.5540`<br>`15.5111` | `16.0349`<br>`15.5465` | `16.0358`<br>`15.5980` | 受 Win11 默认 `15.625 ms` 进程时钟滴答量化（原始间隔 `p50 ≈ 30.6 ms`） |
| **`16 ms` `setInterval` 偏差 `\|dt - 16\|`（`96.1 MiB` 库 ~258 写/秒 + ~258 读/秒）** | **SN8100**<br>SN7100 | `4.9239`<br>`5.8877` | **`0.2823`**<br>`0.3732` | `15.3511`<br>`15.1945` | **`15.7673`**<br>`15.5201` | `22.7688`<br>`15.5854` | 高频活跃使多数周期精准落在单滴答 `~16.1 ms`，`p99` 与空载基线重合 |
| **`127.0.0.1` IOCP TCP 流帧往返 RTT（完全空载，400 帧）** | SN8100<br>SN7100 | `0.0267`<br>`0.0270` | **`0.0229`**<br>`0.0231` | `0.0391`<br>`0.0411` | `0.1216`<br>`0.1151` | `0.4120`<br>`0.3976` | 模拟 SSE `data: {"delta":"token"}\n\n` 实时推送唤醒（`23 µs` 级） |
| **`127.0.0.1` IOCP TCP 流帧往返 RTT（`96.1 MiB` 库 ~258 写/秒 + ~258 读/秒）** | **SN8100**<br>SN7100 | `0.0254`<br>`0.0255` | **`0.0212`**<br>`0.0213` | **`0.0284`**<br>`0.0316` | **`0.2455`**<br>`0.1916` | `0.2884`<br>`0.2987` | 每秒超 500 次同步 SQLite 读写下，网络流唤醒仍稳定在 **`~21 µs`** |

---

## 4. 双盘控制变量与跨平台（Windows NTFS vs macOS APFS）关键结论

1. **核心时间尺度不变量跨平台、跨介质代际完全成立**：
   - 无论是在 PCIe 4.0 系统盘（`SN7100`）还是 PCIe 5.0 旗舰独立盘（`SN8100`）上，SQLite WAL（`synchronous = NORMAL`）的 CAS 短事务（`p50 = 12.4 ~ 14.3 µs`）与 `24~32 KB` 状态快照写入（`p50 = 27.6 ~ 37.7 µs`）稳定处在**十微秒级**，与外部大模型推理/工具慢 I/O（`1,000 ~ 60,000 ms`）保持 **5～6 个数量级的速度差**；
   - `SN8100` 凭借 PCIe 5.0 与独立缓存优势，在**触及物理 I/O 吞吐与 Checkpoint 刷盘**的环节（`96.1 MiB` 建库快 27%、多表 FTS5 结轮事务 `p95`/`p99` 尾延迟降低 17%～20%）表现更优，而在页缓存命中的 30 轮递归 CTE + `JSON.parse`（双盘同为 `p50 ≈ 1.37 ms`）上则完全由 CPU（Ryzen 5 9600X 单核 V8 解析）主导。
2. **双盘对照实锤了 Windows 下 `.tmp + rename` 的瓶颈不在 SSD 硬件，而在 NTFS 内核与过滤驱动**：
   - 从 `SN7100` 换到顶级 PCIe 5.0 旗舰 `SN8100`（且脱离 `C:` 系统盘争用），物理 `FlushFileBuffers` 耗时仅 `~0.18 ms`，但**无 `fsync` 的 `.tmp` 新建 + 关闭 + `MoveFileExW` 重命名依然高达 `0.61 ms`**（仅从 `0.83 ms` 降到 `0.61 ms`，仍比 SQLite WAL `NORMAL` 慢 **22 倍以上**）；
   - 这证明 `~0.6 ms` 是 Windows 内核执行 `CreateFileW` → NTFS `$MFT` 目录项日志 → `FltMgr` / Windows Defender 实时微过滤驱动回调 → `MoveFileExW` 的**纯软件系统调用底噪**，靠升级多快的 NVMe 硬件都无法消除；
   - 淘汰高频 `inflight.json` 临时文件原子重命名、改用常驻单连接 `state.sqlite` WAL 追加写，是绕开 NTFS 目录元数据税与杀毒软件文件锁竞争（`EPERM` / `EACCES`）的唯一治本手段。
3. **Windows 11 默认定时器分片提示（工程注意事项）**：
   - Windows 11 后台进程默认 `setTimeout` / `setInterval` 最小休眠粒度为 `15.625 ms`（64Hz），但这**不影响基于 IOCP 事件唤醒的 HTTP 控制面与 SSE 流式逐字推送（双盘高压下均实测 `p50 ≈ 21 µs`）**；在守护进程内部设计内存门铃（Poke）或微批调度时，应使用 `queueMicrotask` / `setImmediate` 或事件流直接唤醒，避免用短周期 `setTimeout` 充当轮询器。

---

## 5. Windows（PowerShell 7 / `pwsh`）最小复测方法

在 Windows PowerShell 7（`pwsh`，要求 Node.js >= 24）下可直接运行如下自包含探针复核基线（可通过 `$env:BENCH_DIR = "E:\"` 指定目标磁盘卷）：

```powershell
@'
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const root = process.env.BENCH_DIR || os.tmpdir();
const dir = mkdtempSync(path.join(root, "sqlite-probe-"));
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
console.log({ root, p50Ms: +samples[500].toFixed(4), p95Ms: +samples[950].toFixed(4), p99Ms: +samples[990].toFixed(4) });
db.close();
rmSync(dir, { recursive: true, force: true });
'@ | node --input-type=module -
```

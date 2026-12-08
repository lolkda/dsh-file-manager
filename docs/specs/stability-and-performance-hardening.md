# 核心 Bug 修复与性能治理（#1–#7）

## 1. 文档信息

- 文档标识：stability-and-performance-hardening
- 规格状态：已确认
- 最后更新：2026-12-09 06:34 +08:00
- 实现状态：已实现（2026-12-09 06:34 +08:00）
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 当前交接摘要：在开发前本地检查点 `8f2c152` 之上已完成 #1–#7 全部实现与 TDD 回归验证；`npm run check`、9/9 新增专项回归及全量独立回归套件（含非 root uid 1000 权限测试 47/47 与 `verify-v2-boundary` 8/8）全部通过；未执行后续 Git 提交/推送、发布或安装。
- 关联文档：[项目规格](../../SPEC.md)、[协议契约](../CONTRACT.md)、[多选下载与跳过链接规格](download-multi-and-skip-unsupported.md)

## 2. 目标与范围

### 背景

系统代码审查暴露了 7 项直接影响并发边界、磁盘 I/O 效率、长期运行稳定性与交互完整性的缺陷与性能隐患：

1. **#1 流式路由准入过早释放**：`http.ts` 在返回 `Response` 头时就立刻释放路由准入计数，导致 `events`（SSE 长连接）无并发上限、`download` 活跃流未在路由层按 R19 控流。
2. **#2 单文件下载规划冗余双倍读取**：`transfers.ts` 单目标分支规划时未传 `metadataOnly: true`，在 Pass 1 无预算读完整文件算一次 SHA-256，Pass 2 再带预算读第二遍算第二次 SHA-256，下载流读第三遍。
3. **#3 `queued` 下载任务无恢复下载入口**：用户关闭 `DownloadDialog` 后，任务卡片对 `queued` 下载任务仅显示「取消」、既无重新打开下载的入口也禁止「重试」，导致任务变成死任务。
4. **#4 `transfers.ts` 全表克隆与全量 Zod 持久化**：每次单个文件状态推进都通过 `persistTasks(rawSnapshot())` 深拷贝、Zod 校验并序列化全部历史传输任务，形成 $O(H \times M^2)$ 阻塞隐患。
5. **#5 任务历史无限累积 + 任务卡片全量渲染数千条 `items` DOM**：已关闭历史永久留在内存与存储中；前端任务面板把大目录任务的数千条 `items` 一次性渲染成 DOM 节点导致卡顿。
6. **#6 大目录 Watch 每 2 秒全量串行 `lstat`**：即使原生 `fs.watch` 正常，每次轮询仍串行 `lstat` 目录全部条目并算 SHA-256。
7. **#7 `writeText` 每次保存重复全量读取 3 次，且 `list()` 单页 `lstat` 串行**：保存大文本时重复 3 次 `readText` 读/解码/哈希，造成不必要 I/O。

### 目标

- 彻底修复 #1–#4 四项核心 Bug，消除流式准入泄漏、单文件下载双倍哈希、误关下载弹窗卡死与传输全表持久化瓶颈。
- 落地 #5–#7 三项性能与稳定性治理：任务卡片大列表默认折叠（优先展示异常项）并可按需展开、安全修剪超额纯终态已关闭旧历史、优化大目录 Watch 轮询开销与 `lstat` 并发、减少 `writeText` 重复读取。
- 严格守住既有鉴权、固定根 `/`、R15 校验预算、R18 不可寻址拒绝、`DIRECTORY_CHANGED` 强一致翻页与 R13 恢复证明保护。

### 非目标

- 不纳入 #8（本机 `@deepseek-ai/dsh@0.2.2-rc.5` 运行时测试适配）、#9（`panel.tsx` 大规模模块化拆分）与 #10（`delete-tree.ts` 常量与旧测试权限清理）。
- 不放宽 `list()` 的 `DIRECTORY_CHANGED` 强一致翻页契约，不改变 HTTP 路由路径或既有单目标/多目标 wire 契约兼容。
- 不执行后续 Git 提交/推送、npm 发布、插件安装或重启运行中 DSH 服务。

## 3. 参与深度与委托

- 参与深度：架构与设计。
- 局部例外：无。
- 需要用户确认：纳入范围（#1–#7，Q2）、流式路由准入生命周期策略（Q3）、任务历史安全修剪与前端折叠策略（Q4，构成对 R13 永久保留已关闭历史的受控调整）、严守强一致契约的无损性能优化边界（Q5），以及新建规格与开发前本地 Git 检查点（Q6–Q8）均已确认。
- 模型自主决定：模块内辅助函数与流包装实现、`StorageDomain` 单条写入/删除兼容封装、Watch 自适应降频阈值与 `lstat` 并发度、任务卡片折叠交互与 i18n 文案、以及 TDD 自动化回归测试组织。
- 当前执行授权：在本地检查点 `8f2c152` 之上保存并回读本规格，按 TDD 实施 #1–#7 代码改动、更新 [SPEC.md](../../SPEC.md) 关联说明并运行类型检查、构建与自动化测试；本授权不含后续 Git 提交/推送、发布、安装或重启服务。

## 4. 行为要求与约束

### R-001：流式路由准入绑定响应流生命周期（#1）

- 参与者或触发方：Client 或外部调用方请求 `/api/file-manager/v2/events` 或 `/api/file-manager/v2/download`。
- 前置条件与输入：路由器已配置 `limits`（含 `transferConcurrency`）并处理并发 HTTP 请求。
- 必须满足的行为：
  - `events` 路由的并发准入槽位必须在 SSE 响应流关闭、取消或出错后才释放；同一时刻活跃 SSE 连接上限为 `SMALL_BODY_ADMISSION`（8），第 9 个连接立即返回 `TOO_MANY_REQUESTS`（429）并释放请求体。
  - `download` 路由的并发准入槽位必须在下载响应流到达 EOF、取消、中止或报错后才释放；同一时刻活跃下载流上限为 `Math.max(LARGE_BODY_ADMISSION, limits.transferConcurrency)`，超额请求立即返回 `TOO_MANY_REQUESTS`（429）并释放请求体。
  - 若 `events` 或 `download` 在建立流之前即返回错误响应（非 200 流），准入槽位必须在请求结束时立即释放，不得泄漏。
- 输出或状态变化：流结束/取消后新请求可立即获得槽位；无挂起未释放的并发计数。
- 边界与失败行为：消费端未读取完毕就 `reader.cancel()` 或中止 `request.signal` 时，槽位仍能可靠释放且不重复扣减。

### R-002：单文件下载规划仅一次预算内内容哈希（#2）

- 参与者或触发方：用户对单个普通文件发起 `transfers.begin`（`direction: 'download'`）。
- 前置条件与输入：有效的单目标普通文件路径（可选带 `expectedVersion`）。
- 必须满足的行为：
  - Pass 1 必须使用 `metadataOnly: true` 校验条目类型与大小，不得在扣减/检查 `budget` 之前读取文件内容。
  - 超过 `maxVerificationBytes`、`maxFileBytes` 或 `maxTaskBytes` 的文件必须在读取任何文件字节前以 `TOO_LARGE`（413）拒绝。
  - Pass 2 仅对文件执行一次预算内内容读取与 SHA-256 指纹绑定；若传入 `expectedVersion`，必须与内容绑定强版本一致，否则返回 `VERSION_CONFLICT`（409）。
- 输出或状态变化：单文件下载规划期读取次数从 2 次降为 1 次，且严格遵守 R15 预算前拒收规则。
- 边界与失败行为：目录下载与多选下载既有行为完全保持不变。

### R-003：`queued` 下载任务在任务卡片提供恢复下载入口（#3）

- 参与者或触发方：用户关闭 `DownloadDialog` 后，在任务面板查看状态为 `queued` 的下载任务。
- 前置条件与输入：任务列表中存在 `direction === 'download' && status === 'queued'` 的记录。
- 必须满足的行为：
  - 该下载任务卡片必须展示「打开下载 / 开始下载」操作按钮（`data-fm-transfer-action="open-download"`），点击后重新打开 `DownloadDialog` 并保留正确的 `downloadName` 与 `skippedUnsupportedCount`。
  - 仍保留既有「取消」按钮；任务进入 `running`/`completed`/`failed`/`cancelled` 后不再显示该恢复入口。
- 输出或状态变化：误关下载弹窗不再导致已规划下载变成必须先取消再重试的死任务。
- 边界与失败行为：面板忙碌（`busy > 0`）或无传输能力时按既有门禁禁用。

### R-004：传输服务单记录增量持久化（#4）

- 参与者或触发方：`transfers.ts` 创建、推进、取消、重试或关闭单个传输任务时。
- 前置条件与输入：`openOperationState` 提供的持久化接口支持单条记录写入与删除。
- 必须满足的行为：
  - `state.ts` 为传输表提供单条 `persistTransfer(record)` 与删除接口 `deleteTransfer(id)`（同时为 `tasks` 提供 `deleteTask(id)`），并保留旧 `persistTasks(records)` 兼容既有调用方与测试夹具。
  - `transfers.ts` 在传入 `persistTransfer` 时，状态变化仅克隆、校验并持久化发生变更的那一条 `TransferTask`，不得全表克隆或全量遍历历史任务。
- 输出或状态变化：大批量目录传输的持久化复杂度从 $O(H \times M^2)$ 降至单条记录更新。
- 边界与失败行为：持久化失败时仍维持既有原子性（未落盘的写入不得被缓存视为已持久化，状态推进失败回滚/标记保持原语义）。

### R-005：任务卡片大列表折叠与超额纯终态已关闭历史安全修剪（#5）

- 参与者或触发方：① 用户在任务面板查看包含大量条目的复制/移动/上传/下载任务；② 任务或传输被关闭（`dismissed: true`）后，已关闭记录数量超过保留上限。
- 前置条件与输入：单任务 `items` 数量大于 20，或已关闭历史总数超过 200 条。
- 必须满足的行为：
  - **前端折叠**：任务卡片（含 `tasks` 与 `transfers`）默认最多展示 **20 条**明细，并优先展示失败/取消/部分异常项；当总明细数超过 20 时显示展开/收起按钮（如“展开其余 N 项 / 收起明细”），不一次性渲染数千个 DOM 节点。
  - **服务端安全修剪**：每当新任务创建或历史被关闭后，对 `tasks` 与 `transfers` 各自检查：在所有同时满足以下条件的记录中，仅保留按 `updatedAt` 最新的 **200 条**，超出部分按最旧优先从内存与持久化表中移除：
    1. `dismissed === true`；
    2. 状态为 `completed` 或 `cancelled`（不含 `failed`、`partial`、`interrupted`、`queued`、`running`）；
    3. 不含任何未完成的恢复证明（对 `tasks` 而言无 `checkpoint` 且无 `persistenceError`）；
    4. 当前无进行中的控制操作/流/重试。
  - 未关闭的记录，以及任何失败、部分成功、中断或带恢复证明的记录，**永不**被自动修剪。
- 输出或状态变化：大目录任务打开任务面板保持流畅；长期运行的 Host 内存与存储受控有界，且不破坏恢复安全。
- 边界与失败行为：修剪失败（如磁盘删除异常）不得破坏主操作已提交的成功回执，记录错误后留待下次清理。

### R-006：大目录 Watch 自适应对账与有界并发 `lstat`（#6）

- 参与者或触发方：`watch.ts` 监控目录变化，或 `io.ts` 枚举目录条目时。
- 前置条件与输入：用户打开包含数百至上万条目的目录并保持 SSE 监听。
- 必须满足的行为：
  - `io.ts` 的 `lease.listing()` 对目录子项执行 `lstat` 时采用有界并发（例如最大并发 16），而非逐条串行 `await`，结果顺序仍按排序后的名称稳定输出。
  - `watch.ts` 在原生 `fs.watch` 正常工作（`record.watcher !== null`）时：
    - 收到原生 `watch` 事件后仍立即防抖触发完整 `listing()` 签名刷新；
    - 常规 `pollIntervalMs` 心跳始终执行 `lease.verify()` 校验根与目录身份（防止目录/根替换静默失效）；
    - 对大目录的周期全量 `listing()` 对账按上次观测到的条目数自适应拉长间隔（≤ 200 条每次对账；201–1,000 条至少间隔 `max(pollIntervalMs * 5, 10_000ms)`；> 1,000 条至少间隔 `max(pollIntervalMs * 15, 30_000ms)`），若目录自身的 `fstat` 发生变化则立即提前触发全量签名比对。
  - 当降级到 `polling`（无原生 watcher）时，保持按 `pollIntervalMs` 轮询（> 2,000 条大目录时至少间隔 `max(pollIntervalMs * 3, 6_000ms)` 保护事件循环），不破坏现有降级测试。
- 输出或状态变化：空闲大目录的后台 I/O 显著下降，同时保持对创建、删除、重命名、根替换与原生事件的实时感知。
- 边界与失败行为：小目录（含测试夹具中的小目录）行为与延迟不受影响。

### R-007：`writeText` 减少冗余全量读取与 `list()` 单页并发 `lstat`（#7）

- 参与者或触发方：用户保存文本文件（`saveText`）或分页浏览目录（`list`）。
- 前置条件与输入：有效的已打开文件保存请求或目录分页请求。
- 必须满足的行为：
  - `manager.ts` 的 `writeText` 在已有文件保存时：
    - 首次校验仍读取并验证原文件版本与内容（获得换行风格、BOM、mode 与 `expectedVersion` 校验）；
    - 发布前复核优先对比当前文件 `lstat` stamp（`dev:ino:size:mtimeNs:ctimeNs`）是否与首次读取一致，一致时直接跳过第二次全量 `readText`；若不一致再拒绝 `VERSION_CONFLICT`（409）；
    - 原子 `rename` 落盘并同步父目录后，通过持有或重新 `open(FILE_FLAGS)` 校验已落盘文件的字节与本次写入的 `bytes`（及已知 `sha256`）一致，复用已编码文本/元数据组装返回结果，避免再次 UTF-8 解码整份大文件；如落盘后立即被外部改写，仍返回 `VERSION_CONFLICT`（409，`details.committed = true`）。
  - `manager.ts` 的 `list()` 保持既有 `DIRECTORY_CHANGED` 强一致翻页契约与排序规则不变，单页内对 `selected` 条目执行有界并发 `lstat`（并发 16）并保持严格输出顺序。
- 输出或状态变化：保存 5 MiB 文件读取/解码次数由 3 次降至 1 次读取 + 1 次落盘校验；`list()` 单页响应更快且契约不变。
- 边界与失败行为：同时间戳改写、外部替换、set-ID 文件拒绝、BOM/CRLF/混合换行保留和 `committed: true` 错误语义均保持不变。

### 相关约束

- 兼容性：单条持久化接口对旧调用方保持向后兼容；`PublicTransferView` 与 `PublicTaskView` 严格白名单字段不变；所有既有安全边界（`O_NOFOLLOW`、根身份校验、R15 预算、R18 不可寻址拒绝）不得弱化。
- 资源与存储：`StorageDomain` 表删除操作通过已有 `table.delete(key)` 执行（需核实 DSH `storageDomain` table API，若某测试 stub 无 `delete` 方法则安全降级跳过物理修剪，避免破坏 mock 测试）。

## 5. 关键决定

### D-001：本次聚焦高优 Bug 与性能治理包（#1–#7）

- 状态：已确认
- 结论：纳入 #1–#7，暂不纳入 #8（DSH 0.2.2-rc.5 测试适配）、#9（`panel.tsx` 大拆）和 #10（零散杂项）。
- 理由：集中交付最高收益的正确性与性能改进，把高改动面重构和宿主版本适配拆成独立任务，风险可控。
- 考虑过的备选：仅修 #1–#4；全量治理 #1–#10。
- 未采用原因：前者遗留大目录性能瓶颈；后者改动面过大容易扩散风险。
- 影响范围：R-001–R-007。

### D-002：两条流式路由均绑定到流结束/取消再释放准入槽位

- 状态：已确认
- 结论：`events` 限 8 条活跃 SSE 长连接，`download` 限 `Math.max(2, limits.transferConcurrency)` 条活跃下载流，均在响应流结束、取消或出错时释放。
- 理由：落实 R19 并发保护，防止未消费的流式连接耗尽 Host 资源，同时尊重可配置的 `transferConcurrency`。
- 考虑过的备选：仅绑定 `events`，`download` 保持响应头返回即释放并由调度器排队。
- 未采用原因：会让并发挂起下载绕过路由层准入保护。
- 影响范围：R-001、AC-001。

### D-003：任务卡片默认折叠 20 条 + 服务端安全修剪超 200 条纯终态已关闭历史

- 状态：已确认
- 结论：前端默认展示前 20 条明细（失败/异常优先）并支持展开/收起；服务端自动修剪超出最近 200 条的“已关闭 + `completed`/`cancelled` + 无恢复证明”记录。
- 理由：根治前端数千 DOM 卡死和服务端内存/磁盘历史无限膨胀，同时严格不删除任何未关闭记录或需恢复证明的失败记录（对 R13 的受控调整，已获用户明确确认）。
- 考虑过的备选：仅前端折叠，服务端永久保留所有已关闭历史。
- 未采用原因：长期运行后 Host 内存和启动加载时间仍会持续膨胀。
- 影响范围：R-005、AC-005。

### D-004：严守既有强一致契约，做无损性能优化

- 状态：已确认
- 结论：Watch 采用原生监听配合自适应对账降频与并发 `lstat`；`writeText` 复用元数据与已知写入字节/哈希消除冗余读；`list()` 保持 `DIRECTORY_CHANGED` 强一致契约并优化页内并发 `lstat`。
- 理由：收益高且不破坏任何已有强一致契约和既有回归测试。
- 考虑过的备选：同时放宽 `list()` 翻页的 `DIRECTORY_CHANGED` 拒绝改为名称游标继续翻页。
- 未采用原因：属于破坏性契约变更，复杂度与边界行为变化较大。
- 影响范围：R-006、R-007、AC-006、AC-007。

## 6. 验收标准

### AC-001：流式路由准入在流生命周期内持续占用并在结束/取消后释放（#1）

- 对应规则：R-001
- 前置条件：通过 `createFileManagerRouter` 构造路由，分别配置默认与自定义 `transferConcurrency`。
- 操作或输入：
  1. 连续打开 8 条未关闭的 `/api/file-manager/v2/events` SSE 连接，再发起第 9 条；随后取消其中 1 条后再发起新连接；
  2. 打开 `Math.max(2, transferConcurrency)` 条未读完的 `/api/file-manager/v2/download` 流式下载，再发起超出上限的下载请求；随后读完或取消 1 条后再发起新下载。
- 预期结果：
  1. 第 9 条 SSE 立即返回 HTTP 429、`code: 'TOO_MANY_REQUESTS'`；取消 1 条后新连接返回 200；
  2. 超额下载立即返回 HTTP 429、`code: 'TOO_MANY_REQUESTS'`；释放 1 条后新下载返回 200。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（2 项 `AC-001`）与 [tests/verify-v2-boundary.test.mjs](../../tests/verify-v2-boundary.test.mjs) 全部通过。

### AC-002：单文件下载规划仅执行一次内容读取并在超预算时于读内容前拒收（#2）

- 对应规则：R-002
- 前置条件：使用可计数 `openRead` / `stat` 的 `manager` 包装器，构造一个普通文件和一个超过 `maxVerificationBytes` 的大文件。
- 操作或输入：
  1. 对普通文件发起单目标 `transfers.begin`（`direction: 'download'`），统计规划期内容读取（`openRead`）次数；
  2. 对超 `maxVerificationBytes` 的单个普通文件发起 `transfers.begin`。
- 预期结果：
  1. 规划期 `openRead` 恰好调用 **1 次**（而非 2 次），任务携带正确强版本与 sha256，且支持 `expectedVersion` 冲突拒绝；
  2. 超预算文件返回 `TOO_LARGE`（413）且 `openRead` 调用次数为 **0**。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（`AC-002`）与 [tests/transfers.test.mjs](../../tests/transfers.test.mjs) / [tests/download-scheduler.test.mjs](../../tests/download-scheduler.test.mjs) 通过。

### AC-003：关闭下载就绪弹窗后可通过任务卡片恢复打开下载（#3）

- 对应规则：R-003
- 前置条件：在 Client 面板发起一个包含跳过符号链接的下载并弹出 `DownloadDialog`。
- 操作或输入：点击关闭弹窗，打开任务面板找到该 `queued` 下载卡片，点击恢复下载入口按钮。
- 预期结果：卡片渲染 `data-fm-transfer-action="open-download"` 按钮；点击后重新弹出 `DownloadDialog`，下载 URL、文件名与跳过数量提示完整保留且可成功拉取下载流；下载完成后该按钮消失。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-client.test.mjs](../../tests/hardening-client.test.mjs)（`AC-003`）通过。

### AC-004：传输状态推进仅单条增量持久化（#4）

- 对应规则：R-004
- 前置条件：预先存在 10 条历史传输任务，配置带 `persistTransfer` 计数的 `createTransferService` 与真实 `openOperationState`。
- 操作或输入：启动一个新下载/上传任务并推进到完成，统计持久化调用参数与次数。
- 预期结果：每次持久化仅传入当前变更的那 1 条 `TransferTask`（不触碰其余 10 条历史记录），且冷重开后新旧记录状态完整无误。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（`AC-004`）与 [tests/state.test.mjs](../../tests/state.test.mjs) / [tests/transfer-history.test.mjs](../../tests/transfer-history.test.mjs) 通过。

### AC-005：任务卡片大列表折叠展示与服务端安全修剪超额已关闭纯终态历史（#5）

- 对应规则：R-005
- 前置条件：
  1. 构造含 45 个条目的传输任务（其中第 40 条为 `failed`，其余为 `completed`）；
  2. 构造超过 200 条已关闭的已完成/已取消记录、若干未关闭记录以及含 `checkpoint` 的已关闭/失败记录。
- 操作或输入：
  1. 在 Client 任务面板渲染该 45 条目任务，检查初始渲染条数、失败项是否排在首批可见区域，点击展开后再点击收起；
  2. 触发服务端持久化修剪并冷重开服务。
- 预期结果：
  1. 初始最多渲染 20 条明细且第 40 条失败项可见；点击展开后 45 条全部可见；收起后回到 20 条；
  2. 超过 200 条的最旧纯终态已关闭记录被从内存与存储修剪；未关闭记录与含恢复证明/失败记录全部完整保留。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（`AC-005 (Host)`）与 [tests/hardening-client.test.mjs](../../tests/hardening-client.test.mjs)（`AC-005 (Client)`）均通过。

### AC-006：大目录 Watch 自适应降频与有界并发 `lstat` 不丢事件（#6）

- 对应规则：R-006
- 前置条件：构造普通小目录与含 250+ 条目的大目录夹具，记录 `lease.listing()` 调用次数。
- 操作或输入：
  1. 在原生 `fs.watch` 正常的大目录下等待多个 `pollIntervalMs` 周期；
  2. 在大目录中外部创建/重命名文件，验证事件到达；
  3. 替换根目录身份，验证仍及时报 `ROOT_CHANGED`。
- 预期结果：
  1. 空闲大目录在多个心跳周期内不重复执行全量 `listing()`，仅执行轻量身份验证；
  2. 外部修改目录后仍立即触发 `invalidate`；
  3. 根替换仍及时报 `unavailable` + `ROOT_CHANGED`；`listing()` 返回顺序与结果同既有实现完全一致。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（`AC-006`）与 [tests/watch.test.mjs](../../tests/watch.test.mjs)（9/9）全部通过。

### AC-007：`writeText` 减少冗余读取且并发冲突检测与全套回归不退化（#7）

- 对应规则：R-007
- 前置条件：使用可观测 `read` 行为或真实文件系统测试 `saveText` 与 `list`，并运行 `npm run check` 与相关测试套件。
- 操作或输入：
  1. 正常保存一个多行 UTF-8（含 BOM/CRLF）文件，验证版本、字节、换行保留以及并发改写冲突（落盘前改写返回 `VERSION_CONFLICT`、落盘后立即改写返回 `committed: true`）；
  2. 运行 `npm run check` 与全部非 DSH-0.2.2 耦合回归测试（含 `tasks`、`transfers`、`zip`、`watch`、`manager`、`mutations`、`api*`、`contracts`、`client*`、`editor*`、`responsive*`、`verify-views-history`、`verify-scheduler`、`verify-metadata-boundary`）。
- 预期结果：
  1. 正常保存行为与冲突语义 100% 保持，不再做冗余重复 `readText`；
  2. `npm run check` 通过且全部上述测试 0 失败、0 跳过。
- 验证状态：通过（2026-12-09 06:34 +08:00）
- 验证证据：`npm run check`（20 个产物解析无误）、[tests/hardening-host.test.mjs](../../tests/hardening-host.test.mjs)（`AC-007`）、全量 69 个独立测试文件（958/962 + 4 项 root 权限限制用例在非 root uid 1000 下 47/47 全部通过）及 `verify-v2-boundary` 非运行时部分（8/8 通过）全部 0 失败。

## 7. 未决问题与假设

无。

## 8. 技术设计

### 8.1 流式路由准入包装（`src/host/http.ts`）

- 区分普通请求（`control`、`manifest`、`text`、`upload`：等待 handler 完成即释放）与流式响应路由（`download`、`events`）：
  - `download` 路由准入上限改为 `Math.max(LARGE_BODY_ADMISSION, limits.transferConcurrency)`，`events` 保持 `SMALL_BODY_ADMISSION`（8）。
  - 当流式路由返回 `200` 且带有 `response.body`（`ReadableStream`）时，路由层不再在 `finally` 中立即 `release()`，而是用轻量透传 `ReadableStream` 包装 `response.body`：
    - 读取到 `done === true`、读取抛错、或消费端调用 `cancel()` 时调用幂等 `release()`；
    - 同时监听 `request.signal` 的 `abort` 兜底（防止响应对象被调用方丢弃但请求已中止时槽位泄漏）；
    - 若 handler 抛错或返回非 200 错误响应（如 400/404/409/503 JSON），在 `finally` 中立即 `release()`。

### 8.2 单文件下载规划单次读取（`src/host/transfers.ts`）

- 在 `prepareDownload` 的单目标分支（`input.targets === undefined`）：
  - 第 1 步改用 `manager.io.stat({ rootId: input.rootId, path: selected, metadataOnly: true, signal })` 获取元数据。
  - 若 `entry.kind === 'file'`：暂存 `input.expectedVersion` 到 `expectedFileVersions`（与多选分支共用同一套校验逻辑）；若为目录且传入了 `expectedVersion` 则直接比对元数据版本。
  - 若 `!['file', 'directory'].includes(entry.kind)` 则直接抛出 `UNSUPPORTED_ENTRY`（422）。
  - 执行 `measure(entry, base)`（仅元数据统计大小与条目数）→ `chargeVerification(budget, total)`（超 `maxVerificationBytes` 在读任何内容前即拒收）→ Pass 2 统一执行一次 `manager.io.stat({ ..., maxBytes: item.size, signal, budget, expectedVersion: item.version })` 绑定强内容版本并校验 `expectedFileVersions`。

### 8.3 单记录增量持久化与安全历史修剪（`src/host/state.ts`、`src/host/tasks.ts`、`src/host/transfers.ts`）

- **持久化接口扩展**：
  - `OperationState.taskOptions` 新增 `deleteTask?(id: string): Promise<void>`；
  - `OperationState.transferOptions` 新增 `persistTransfer?(record: TransferTask): Promise<void>` 与 `deleteTransfer?(id: string): Promise<void>`，同时保留 `persistTasks(records)` 作为兼容封装。
  - `state.ts` 内部在 `deleteRecord(table, cache, id)` 中检查 `typeof table.delete === 'function'`，若底层表支持则删除键并同步清理内存 `cache`。
- **增量写入**：
  - `transfers.ts` 新增可选选项 `persistTransfer` 和 `deleteTransfer`。当提供 `persistTransfer` 时，`persist(task)` 与 `begin`/`retry`/`dismiss` 仅序列化并持久化当前修改的单条记录；未提供 `persistTransfer`（例如旧单元测试只传 `persistTasks`）时回退调用 `persistTasks(rawSnapshot())`。
- **安全历史修剪**：
  - 新增常量 `DISMISSED_HISTORY_LIMIT = 200`（`src/contracts/limits.ts`）。
  - 在 `tasks.ts` 与 `transfers.ts` 中实现 `pruneHistory()`：筛选满足 `dismissed === true && (status === 'completed' || status === 'cancelled') && 无恢复证明 && 非忙碌` 的记录，按 `updatedAt` 升序排列，超出 200 条的部分从内存 `Map`（及 `runtimes`）移除，并在提供 `deleteTask`/`deleteTransfer` 时异步清理持久化存储（删除异常被捕获不回滚主操作）。

### 8.4 大目录 Watch 自适应对账与有界并发 `lstat`（`src/host/io.ts`、`src/host/watch.ts`、`src/host/manager.ts`）

- **有界并发辅助**：实现轻量的 `mapWithConcurrency(items, concurrency, fn)`（`concurrency = 16`），用于 `io.ts` 的 `lease.listing()` 与 `manager.ts` 的 `list()` 单页 `lstat`，严格按原索引顺序收集结果。
- **Watch 自适应对账**：
  - `WatchRecord` 记录 `lastEntryCount`、`lastDirStamp` 与 `lastFullCheckAt`。
  - 每次 `refresh(record, reason)` 先执行 `lease.verify()` 与目录句柄 `stat({ bigint: true })` 计算 `dirStamp`。
  - 当 `reason === 'reconcile'` 且 `record.watcher !== null`（原生监听健康）且 `record.lastSignature !== null` 且 `dirStamp === record.lastDirStamp` 时，若距上次全量签名对账未达到自适应阈值（≤ 200 条：`0ms`；201–1,000 条：`max(pollIntervalMs * 5, 10_000ms)`；> 1,000 条：`max(pollIntervalMs * 15, 30_000ms)`），直接跳过 `listing()`；
  - 一旦收到原生 `watch` 事件、`dirStamp` 变化、或达到自适应对账周期，立刻执行 `lease.listing()` 并更新 `lastSignature`、`lastEntryCount`、`lastDirStamp`、`lastFullCheckAt`。

### 8.5 `writeText` 减少冗余全量读取（`src/host/manager.ts`）

- 保存已有文件时：
  1. 首次 `readText(ref)` 验证原文件并获取 `previous`（含 `version`、`mode`、`bom`、`text`），从 `previous.version` 记录元数据 stamp 前缀 `previousStamp`（或直接从 `lstat` 取得）。
  2. 写临时文件并 `sync()` 后，发布前先做 `lstat(location.address)` 比对元数据 stamp 与首次一致；仅当需要进一步确认或不一致时抛 `VERSION_CONFLICT`（不再在正常无变更路径重新 `readText` 整份大文件）。
  3. `fs.rename` 落盘并 `parent.sync()` 后，直接以 `FILE_FLAGS` 打开落盘文件，顺序读流比对字节与 `bytes`（或流式计算 sha256 与已知 `writtenSha256` 比对），校验通过后直接复用本次写入的 `normalized` 文本、字节数、`bom`、`newline`、`mode` 与新 `stamp(after):writtenSha256` 返回，避免第二次 UTF-8 解码和额外 `detectLineEndings` 扫描；若落盘后内容/大小不匹配，继续抛 `VERSION_CONFLICT`（`committed: true`）。

### 8.6 Client 恢复下载入口与任务卡片大列表折叠（`src/client/panel.tsx`、`src/client/i18n.ts`）

- **`queued` 下载恢复入口**：在 `panel.tsx` 任务卡片操作栏，当 `record.direction === 'download' && record.status === 'queued'` 时渲染按钮 `openDownload`（`data-fm-transfer-action="open-download"`），点击调用 `setDownload({ id: record.id, downloadName: record.downloadName ?? null, skippedUnsupportedCount: record.skippedUnsupportedCount })`。
- **任务明细折叠**：
  - `panel.tsx` 维护 `expandedActivities: Record<string, boolean>`（按 `task:${id}` / `transfer:${id}` 索引）。
  - 渲染每条任务的 `items` 时，若 `items.length > 20` 且未展开：将非正常项（`status === 'failed' || status === 'cancelled' || Boolean(item.error)`）排在前面优先展示，截取前 20 条，底部显示按钮 `showAllItems`（`data-fm-action="toggle-activity-items"`，文案含剩余数量）；展开后显示全部并提供「收起明细」。

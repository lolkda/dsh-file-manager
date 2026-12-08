# 多选下载与下载跳过符号链接/特殊文件

## 1. 文档信息

- 文档标识：download-multi-and-skip-unsupported
- 规格状态：已确认
- 最后更新：2026-12-09 03:50 +08:00
- 实现状态：已实现（2026-12-09 03:50 +08:00）
- 验证状态：受阻（2026-12-09 03:50 +08:00）
- 当前交接摘要：基线 3efacec；已完成协议/Host/Client 全部实现与 SPEC.md 同步，npm run check 通过，AC-001..AC-006 及全部非 DSH-0.2.2-rc.5 耦合回归通过；仅 AC-007 全量裸 npm test 中 7 项既有 DSH 运行时集成测试因本机已升级至 @deepseek-ai/dsh@0.2.2-rc.5（非本次改动引起）受阻，未执行 Git 提交/推送、安装或重启。
- 关联文档：[项目规格](../../SPEC.md)、[协议契约](../CONTRACT.md)

## 2. 目标与范围

### 背景

用户在下载包含 Python 虚拟环境（`.venv`）或前端依赖（`node_modules`）的目录（如 `/app/project/Avalon`）时，暴露了三个问题：

1. Host 端下载规划遇到目录树内任意符号链接或特殊文件（FIFO/socket/设备文件等）即直接拒绝整个下载，导致常见工程目录几乎无法整目录下载。
2. Client 端将共享错误码 `error.UNSUPPORTED_ENTRY` 写死为「不能将链接或特殊文件作为文本打开。」，导致下载失败时弹出与操作完全无关的误导文案。
3. 文件列表与传输接口只支持单目标下载（勾选超过 1 项即禁用下载按钮），无法同时勾选多个文件或目录打包下载。

### 目标

- 目录下载与多选下载遇到符号链接或特殊文件时，不跟随链接、自动跳过并仅打包普通文件与目录，同时显式提示跳过数量（不静默遗漏）。
- 支持多选下载：勾选 2 项及以上条目时允许点击「下载」，打包为单个流式 ZIP，顶层直接放置所选各项，命名为 `<当前目录名>.zip`（根目录 `/` 时为 `root.zip`）。
- 修复 `UNSUPPORTED_ENTRY` 在非文本预览场景误报「不能将链接或特殊文件作为文本打开」的文案缺陷。

### 非目标

- 不跟随符号链接读取目标文件或目录，不在 ZIP 中写入符号链接条目。
- 不放宽 R18 不可寻址文件名的严格拒绝规则（遇到不可寻址条目名称仍拒绝下载）。
- 不新增自定义忽略列表（例如自动排除 `node_modules` 或 `.venv`），不调整默认 `maxFileBytes`、`maxTaskBytes`、`maxTaskEntries` 等资源上限配置。
- 不改变鉴权、固定根 `/` 权限模型、单文件编辑/预览或上传/复制/移动/删除既有语义。
- 不执行 npm 发布、插件安装、Git 提交/推送或重启运行中 DSH 服务。

## 3. 参与深度与委托

- 参与深度：功能与体验。
- 局部例外：无。
- 需要用户确认：符号链接/特殊文件跳过与提示策略（Q2）、多选下载打包与命名方式（Q3）、顶层直接勾选符号链接的处理方式（Q4）以及文档保存与开发启动（Q5/Q6）均已由用户确认；实现过程中若不改变已确认外部行为，不再重复询问。
- 模型自主决定：`transfers.begin` 协议的多目标兼容扩展、公开任务视图的跳过计数字段命名与持久化兼容、下载规划有界遍历与版本校验细节、前端弹窗/任务卡片/通知/i18n 文案实现，以及 Host/Client/协议测试拆分。
- 当前执行授权：保存并回读本规格文档，随后在已确认行为契约范围内修改协议、Host、Client 实现与自动化测试，更新关联规格索引，并执行类型检查、构建与测试验证；不包含 Git 提交或推送，不包含发布、安装或重启运行中 DSH 服务。

## 4. 行为要求与约束

### R-001：下载自动跳过符号链接与特殊文件

- 参与者或触发方：用户发起当前目录下载、单选目录下载或多选下载时，Host 规划下载任务。
- 前置条件与输入：下载目标指向当前固定根下的有效路径集合，权限和连接鉴权均合法。
- 必须满足的行为：
  - 遍历下载目标及其子目录时，绝不跟随符号链接（保持 `O_NOFOLLOW` 与既有安全边界）。
  - 遇到符号链接（`symlink`）或其他特殊文件（非 `file` 且非 `directory`，如 FIFO、socket、块/字符设备）时，不中断整个下载，而是跳过该条目，仅将普通文件与普通目录纳入打包清单。
  - 精确统计本次下载被跳过的符号链接与特殊文件总数，并随任务记录持久化。
  - 遇到 R18 不可寻址文件名（`unaddressable`）时，保持原有严格拒绝行为（`UNREPRESENTABLE_REFERENCE`），不得归入跳过计数。
- 输出或状态变化：流式 ZIP 仅包含本次收集到的普通文件与目录；任务视图携带非负整数跳过计数。
- 边界与失败行为：
  - 被跳过条目不计入打包字节数；规划阶段仍受既有 `maxFileBytes`、`maxTaskBytes`、`maxTaskEntries` 与校验预算约束，超限时仍返回 `TOO_LARGE`（413）。
  - 规划期间被纳入打包的目录或普通文件发生并发变更时，仍返回 `VERSION_CONFLICT`（409）。

### R-002：跳过条目的显式可见提示

- 参与者或触发方：一次下载任务成功规划并跳过至少 1 个符号链接或特殊文件时，Client 展示下载就绪弹窗、任务历史与通知。
- 前置条件与输入：下载任务返回的跳过计数大于 0。
- 必须满足的行为：
  - 下载就绪弹窗（`DownloadDialog`）必须明确提示已跳过 N 个符号链接或特殊文件、仅打包普通文件与目录，同时不影响用户点击开始浏览器下载。
  - 任务历史卡片必须保留并显示该下载任务的跳过提示，页面刷新或重新拉取任务列表后仍可见。
  - 下载任务进入终态产生的通知中，若有跳过条目，也必须保留该跳过说明。
  - 当跳过计数为 0 时，不展示多余的跳过提示。
- 输出或状态变化：用户在下载前、任务列表中及通知记录里均可清楚识别本次下载跳过了多少个不支持的条目，避免静默遗漏。
- 边界与失败行为：重试同一个下载任务时，跳过提示以重试后的任务状态为准，不丢失或错配旧值。

### R-003：全不可下载目标的明确拒绝

- 参与者或触发方：用户单选 1 个符号链接/特殊文件，或多选的全部条目都是符号链接/特殊文件并点击「下载」。
- 前置条件与输入：下载规划完成后，没有任何可打包的顶层普通文件或目录。
- 必须满足的行为：
  - Host 必须拒绝此次下载请求，返回 `UNSUPPORTED_ENTRY`（422），不创建可下载的空任务，也不生成空 ZIP。
  - 若下载目标本身是一个合法普通目录（例如空目录，或内部仅包含符号链接/特殊文件的目录），该目录本身属于可打包条目，应正常打包包含该目录的 ZIP，并按 R-002 提示其内部跳过的条目数量。
- 输出或状态变化：请求以 422 失败，列表与任务历史不新增无效下载任务，界面给出准确错误提示（见 R-005）。
- 边界与失败行为：单文件查看器若错误地触发对非普通文件的下载，同样按 422 拒绝。

### R-004：多选下载打包与命名

- 参与者或触发方：用户在文件列表勾选条目后点击「更多 → 下载」。
- 前置条件与输入：文件管理器处于可用且允许传输状态（`capabilities.transfers` 为真、无正在进行的互斥导航忙碌态）。
- 必须满足的行为：
  - 当勾选 2 项及以上条目时，「下载」按钮必须处于可用状态（不再因 `selectedEntries.length > 1` 被禁用）。
  - 勾选 2 项及以上点击「下载」时，将所有可打包的选中项打包为单个流式 ZIP，压缩包顶层直接放置所选各项（各自保留原名称与子目录层级，不额外套一层父目录）。
  - 多选下载的 ZIP 文件名使用 `<当前目录名>.zip`；若当前位于根目录 `/`，则命名为 `root.zip`。
  - 多选中同时勾选了普通文件/目录和符号链接时，顶层符号链接与子目录内链接同等对待——一并跳过并计入跳过总数，其余可打包条目仍按多选规则输出为 `<当前目录名>.zip`（即使剩余仅 1 个普通文件，也仍输出 ZIP 并携带跳过提示）。
  - 既有单选与零选行为保持不变：未勾选（0 项）下载当前目录为 `<当前目录名>.zip` / `root.zip`；单选 1 个普通文件直接下载原文件；单选 1 个普通目录下载为 `<目录名>.zip`。
- 输出或状态变化：一次多选下载只创建一个下载任务并弹出一次下载就绪弹窗，浏览器只触发一次流式 ZIP 下载。
- 边界与失败行为：
  - 多选请求中的路径若有重复项、非法路径、互为祖先/后代或产生相同 ZIP 顶层成员名，Host 必须以 `INVALID_REQUEST` / `INVALID_MANIFEST` / `INVALID_PATH` 明确拒绝，不得产生重名覆盖或重复成员的损坏 ZIP。
  - 多选下载仍共享既有重 I/O 并发调度器与请求幂等账本（`requestId`）。

### R-005：准确的 `UNSUPPORTED_ENTRY` 错误提示文案

- 参与者或触发方：用户执行文本打开、下载、复制/移动、上传、引用等任一操作，触发 `UNSUPPORTED_ENTRY` 错误时。
- 前置条件与输入：Host 返回 `code: 'UNSUPPORTED_ENTRY'` 的失败响应。
- 必须满足的行为：
  - `error.UNSUPPORTED_ENTRY` 的通用中英文默认文案不得硬编码「作为文本打开 / opened as text」，应准确表达「不支持对符号链接或特殊文件执行此操作 / Links and special files are not supported for this operation.」。
  - 文本预览/打开失败时仍可显示面向文本打开的清晰原因，下载拒绝时显示面向下载/打包的清晰原因，避免跨场景误导文案。
- 输出或状态变化：下载拒绝不再出现「不能将链接或特殊文件作为文本打开。」。
- 边界与失败行为：既有错误码 `UNSUPPORTED_ENTRY` 和 HTTP 状态码 422 保持不变，不破坏既有契约与错误分类测试。

### 相关约束

- 安全边界：维持既有的固定根 `/` 身份校验、`O_NOFOLLOW` 防链接逃逸、鉴权、跨站校验、流式响应（不全量缓存）及共享重 I/O 调度器（R16/R19）。
- 兼容性：Client 与 Host 同步更新；`transfers.begin` 单目标调用格式（仅传 `path`）继续保持向后兼容，新增多目标能力时不得破坏既有单目标协议与历史持久化记录反序列化。
- 持久化兼容：旧版已落盘的下载任务记录不含跳过计数字段，读取时默认视为 `0`，不得因升级导致任务历史加载失败。

## 5. 关键决定

### D-001：下载遇到符号链接或特殊文件时自动跳过并显式提示

- 状态：已确认
- 结论：目录下载与多选下载不跟随符号链接，自动跳过符号链接与特殊文件，并在下载就绪弹窗、任务历史与通知中显式显示跳过数量；无任何可打包项时拒绝。
- 理由：常见开发项目目录（如含 `.venv`、`node_modules`）普遍存在符号链接，保持整批拒绝会使目录下载在真实工程中几乎不可用；跳过并显式报告数量兼顾安全（不越权、不死循环、无跨平台 ZIP symlink 兼容问题）与可感知性（不静默遗漏）。
- 考虑过的备选：保持遇到链接即整批拒绝（仅修文案）；在 ZIP 内写入 Unix symlink 条目。
- 未采用原因：前者使含 `.venv`/`node_modules` 的整目录下载仍不可用；后者在 Windows 默认解压工具中兼容性差且无法覆盖其他特殊文件。
- 影响范围：R-001、R-002、R-003、AC-001、AC-002、AC-003、AC-005、AC-006。

### D-002：多选下载打包为单个平铺顶层 ZIP 并以当前目录命名

- 状态：已确认
- 结论：勾选 2 项及以上条目时打包为单个流式 ZIP，顶层直接放所选各项（不额外套父目录），命名为 `<当前目录名>.zip`（根目录 `/` 时为 `root.zip`）。
- 理由：单次浏览器下载不会被多下载弹窗拦截，解压后直接可见选中内容，符合常见文件管理器直觉，且天然复用现有 `zipSource` 流式打包架构。
- 考虑过的备选：ZIP 内统一套一层 `<当前目录名>/` 目录；逐项分别触发独立浏览器下载。
- 未采用原因：前者多一层目录嵌套；后者易被浏览器拦截且任务分散。
- 影响范围：R-004、AC-004、AC-005、AC-007。

### D-003：顶层直接勾选的符号链接与子目录内链接同等跳过

- 状态：已确认
- 结论：多选中同时勾选普通文件/目录与符号链接时，顶层符号链接一并跳过并计入总跳过数；若所有选中项均不可打包，则以 `UNSUPPORTED_ENTRY`（422）拒绝。
- 理由：用户在包含软链接的目录中批量勾选下载时不会被个别软链接打断，内外规则一致，同时保留空选/全链接保护。
- 考虑过的备选：仅子目录递归时跳过，顶层直接勾选链接则拒绝。
- 未采用原因：用户批量勾选含链接的目录项时需要反复手动排查并取消链接，体验割裂。
- 影响范围：R-003、R-004、AC-002、AC-005。

### D-004：`transfers.begin` 多目标协议与跳过计数字段设计

- 状态：委托范围内决定
- 结论：
  - `transfers.begin`（`direction: 'download'`）保留单目标字段 `path` 与 `expectedVersion`，新增可选数组字段 `targets: Array<{ path: string; expectedVersion?: string }>` 表示多选下载目标集合（长度 ≥ 1 时生效；`path` 表示所在容器目录，用于生成 `<当前目录名>.zip` / `root.zip`）。
  - 下载任务内部状态与公开 DTO（`PublicTransferView`）新增可选非负整数字段 `skippedUnsupportedCount`（仅当跳过数大于 0 时返回或省略为 0，旧持久化记录缺省按 0 处理）。
- 理由：完全向后兼容现有单目标下载请求与历史任务数据，同时在 Zod 契约、幂等账本和任务持久化层面保持结构清晰、可验证。
- 考虑过的备选：把 `path` 改为 `string | string[]` 联合类型；新增独立控制操作 `transfers.begin-batch-download`。
- 未采用原因：联合类型会增加大量既有路由/账本分支复杂度；新增独立 op 会分裂下载任务创建路径和 manifest 路由规则。
- 影响范围：R-001、R-002、R-004。

## 6. 验收标准

### AC-001：目录下载自动跳过符号链接与特殊文件并正确打包

- 对应规则：R-001、R-002
- 前置条件：测试目录内包含普通文件、嵌套子目录、指向目录外或目录内的符号链接（以及如 FIFO 等特殊文件）。
- 操作或输入：对该目录发起 `transfers.begin`（`direction: 'download'`）并拉取 `/api/file-manager/v2/download` ZIP 流。
- 预期结果：任务规划成功（非 422），返回的公开任务视图包含准确的 `skippedUnsupportedCount`；解压得到的 ZIP 仅包含所有普通文件与目录，内容字节与原文件一致，不包含任何符号链接或特殊文件条目。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-001` 用例，覆盖外部/坏链接与 FIFO，并验证冷重开持久化保留 `skippedUnsupportedCount`）及 [tests/zip.test.mjs](../../tests/zip.test.mjs) 通过。

### AC-002：单选或全选符号链接/特殊文件时拒绝下载且文案准确

- 对应规则：R-003、R-005
- 前置条件：目录中存在符号链接条目。
- 操作或输入：分别对单个符号链接以及多选 2 个符号链接发起下载，并检查后端响应与前端错误文案。
- 预期结果：Host 返回 HTTP 422、`code: 'UNSUPPORTED_ENTRY'`，不新增可下载任务，不生成空 ZIP；前端显示的错误提示不包含「作为文本打开 / opened as text」，而准确说明不支持下载/操作符号链接或特殊文件。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-002`）与 [tests/download-multi-skip-client.test.mjs](../../tests/download-multi-skip-client.test.mjs)（`AC-002 & AC-006`）通过。

### AC-003：仅含符号链接的合法目录下载

- 对应规则：R-001、R-002、R-003
- 前置条件：存在一个普通目录 `links-only`，其内部仅有 2 个符号链接，没有普通文件或子目录。
- 操作或输入：下载 `links-only` 目录并解压所得 ZIP。
- 预期结果：下载成功，ZIP 包含 `links-only/` 目录条目，不含符号链接；任务视图报告 `skippedUnsupportedCount === 2`。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-003`）通过。

### AC-004：多选文件与目录打包为单个平铺顶层 ZIP 并正确命名

- 对应规则：R-004
- 前置条件：目录 `workspace` 下有文件 `a.txt`、目录 `sub/`（内含 `b.txt`）以及未勾选文件 `c.txt`；根目录 `/` 下另有可选项。
- 操作或输入：
  1. 在 `workspace` 中勾选 `a.txt` 和 `sub`，点击「下载」并拉取 ZIP 流；
  2. 在根目录 `/` 中勾选 2 项并下载。
- 预期结果：
  1. 下载按钮在多选时可用；下载文件名为 `workspace.zip`；ZIP 顶层直接包含 `a.txt` 和 `sub/`、`sub/b.txt`，不含 `workspace/` 外层目录，也不含未勾选的 `c.txt`；
  2. 根目录多选下载文件名为 `root.zip`，顶层直接包含所选条目。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-004`，含真实 `/` 根输出 `root.zip`）、[tests/download-multi-skip-client.test.mjs](../../tests/download-multi-skip-client.test.mjs)（`AC-004`）及 [tests/responsive-browser.test.mjs](../../tests/responsive-browser.test.mjs) 通过。

### AC-005：多选混合勾选普通条目与符号链接

- 对应规则：R-001、R-002、R-004
- 前置条件：目录 `mix` 中有普通文件 `keep.txt` 和符号链接 `link-a`。
- 操作或输入：同时勾选 `keep.txt` 与 `link-a` 发起多选下载。
- 预期结果：下载规划成功，下载名为 `mix.zip`，ZIP 顶层包含 `keep.txt`、不含 `link-a`，且任务视图 `skippedUnsupportedCount === 1`。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-005`）与 [tests/download-multi-skip-client.test.mjs](../../tests/download-multi-skip-client.test.mjs)（`AC-005 & AC-006`）通过。

### AC-006：前端跳过提示在弹窗、任务卡片与通知中完整可见且错误文案正确

- 对应规则：R-002、R-005
- 前置条件：Client 渲染主面板并加载包含跳过计数的下载任务及 `UNSUPPORTED_ENTRY` 失败场景。
- 操作或输入：
  1. 触发有跳过条目的下载，检查 `DownloadDialog`、任务列表卡片、持久化重开后的任务视图以及终态通知；
  2. 触发跳过数为 0 的下载，确认不出现跳过提示；
  3. 分别对文本预览失败与下载失败的 `UNSUPPORTED_ENTRY` 检查中英文文案。
- 预期结果：
  1. 弹窗、任务卡片（含刷新/重开后）与终态通知均展示包含具体跳过数量的说明；
  2. 跳过数为 0 时三处均不渲染跳过提示；
  3. 下载/通用 `UNSUPPORTED_ENTRY` 不再出现「作为文本打开 / opened as text」，文本打开错误仍清晰准确。
- 验证状态：通过（2026-12-09 03:50 +08:00）
- 验证证据：[tests/download-multi-skip-client.test.mjs](../../tests/download-multi-skip-client.test.mjs)（`AC-006`、`AC-005 & AC-006`、`AC-002 & AC-006`）、[tests/client-i18n.test.mjs](../../tests/client-i18n.test.mjs)、[tests/notifications.test.mjs](../../tests/notifications.test.mjs) 及 [tests/task-panel.test.mjs](../../tests/task-panel.test.mjs) 全部通过。

### AC-007：既有安全边界与下载兼容不退化

- 对应规则：R-001、R-004
- 前置条件：构造含 R18 不可寻址名称的目录、超 `maxTaskEntries` 目录、重复/祖孙重叠/同名冲突多选请求，以及单选文件/单选目录/未勾选下载。
- 操作或输入：依次发起对应下载请求，并运行项目完整类型检查、构建与全量测试套件。
- 预期结果：
  - R18 不可寻址目录仍返回 `UNREPRESENTABLE_REFERENCE`（422）；
  - 超过条数或字节上限仍返回 `TOO_LARGE`（413）；
  - 重复路径、互为祖孙或顶层重名的多选请求被明确拒绝；
  - 单选普通文件仍直下原文件（非 ZIP），单选目录仍为 `<目录名>.zip`，未勾选仍下载当前目录；
  - 全量 `npm run check` 与 `npm test` 全部通过，0 失败、0 跳过。
- 验证状态：受阻（2026-12-09 03:50 +08:00）
- 验证证据：`npm run check`（`typecheck`、`build`、`check:dist`）全部通过；[tests/download-multi-skip.test.mjs](../../tests/download-multi-skip.test.mjs)（`AC-007`）、[tests/verify-views-history.test.mjs](../../tests/verify-views-history.test.mjs)（R18）、[tests/zip.test.mjs](../../tests/zip.test.mjs)、[tests/transfers.test.mjs](../../tests/transfers.test.mjs)、[tests/contracts.test.mjs](../../tests/contracts.test.mjs)、[tests/client.test.mjs](../../tests/client.test.mjs)、[tests/responsive-browser.test.mjs](../../tests/responsive-browser.test.mjs) 以及 uid 1000 下的 [tests/tasks.test.mjs](../../tests/tasks.test.mjs)（33/33）与 [tests/verify-metadata-boundary.test.mjs](../../tests/verify-metadata-boundary.test.mjs)（14/14）均全部通过。受阻原因：宿主机已安装 `@deepseek-ai/dsh@0.2.2-rc.5`（高于原测试基线 `0.2.0-rc.2`），导致全量 `npm test` 中 7 项与本机 DSH 运行时直连的既有测试（[tests/download-navigation.test.mjs](../../tests/download-navigation.test.mjs) 5 项、[tests/verify-v2-boundary.test.mjs](../../tests/verify-v2-boundary.test.mjs) `R19: download stays an authenticated GET with a streamed response` 1 项、[tests/runtime-compatibility.test.mjs](../../tests/runtime-compatibility.test.mjs) `the deployed DSH admits the shipped manifest without version exemptions` 1 项）因新版 DSH web auth / manifest checker 行为差异而失败（非本次改动导致）；此外旧文件 `tests/file-size.test.mjs` 权限为 `0600 root:root`，在 uid 1000 下不可读，在 root 下 3/3 通过。

## 7. 未决问题与假设

无。

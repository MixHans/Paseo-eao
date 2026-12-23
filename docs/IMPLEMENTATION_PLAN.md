# 实施方案

本文说明 `paseo-archive-cleaner` 的运行结构、写入边界与验证方式。独立实现请读第 1–9 节，逐字核验和按文件复原见第 10 节。产品约束见[需求清单](REQUIREMENTS.md)，入口、交互、视觉尺寸和主题色值见[功能清单](FEATURES.md)。

## 1. 工程与生命周期

清单 ID 为 `archive-cleaner`，名称为“拓展功能”，`requirements.paseo` 为 `>=0.22.3`。运行端与 daemon 均需满足下限。项目以 Node 24 开发和测试，锁定 `@getpaseo/client` 与 `@getpaseo/plugin` 0.22.3。类型检查采用 strict、ESNext 模块、Bundler 解析、React JSX 和 noEmit。没有宿主补丁或新增运行时依赖。

- `index.client.tsx` 注册六项贡献，向拓展页注入当前安装实例的布局解析函数，订阅子代理事件，退出时释放订阅、重试计时器与贡献。客户端使用 React Native、插件公开 UI、TanStack Query 和公开客户端 API。浏览器全局对象和桌面桥封装在 `client/web.ts`。
- `index.server.ts` 注册主机设置、工作区 RPC、导入、清理策略、删除、CLI、工作流和隐藏子任务订阅。服务端独占文件、子进程、凭据与网络。两个入口通过 `shared/` 中的 Zod 契约交换数据，禁止跨端引用。
- `server/lifecycle.ts` 以 AbortController 管理任务和定时器，直接持有子进程句柄。进程退出或关闭后解除取消监听。取消时先发送 TERM，500ms 后只对仍在运行的受管子进程尝试强制结束。卸载时移除钩子、停止调度、关闭连接池、取消 CLI 会话和浏览器，清理函数幂等，各生命周期并行收尾，每个生命周期等待上限 1500ms。已交给用户的文件管理器窗口由用户管理。
- `server/host-client.ts` 比对当前上下文的 self.serverId 和调用方预期值。通过 `PASEO_CLI` 或 PATH 上的 paseo 读取指定主目录的 daemon status JSON，要求可达且 serverId 一致，取 ownerEndpoint 或 listen。状态探测限 8 秒，建连限 6 秒。端点缓存 60 秒并合并并发探测。按 serverId、端点和能力组合管理 Lean 连接，合并在途建连，连接成功及取用时核对身份。历史、导入等完整性查询开启 projectless_workspaces。连接空闲 45 秒回收，断线或身份、端点变化时淘汰。所有路径在运行时解析。

## 2. 契约与持久化

### 2.1 RPC 索引

共 24 个 RPC 和 2 个事件订阅。下表是索引，按第 9 节 D23–D31 定义双向字段，对照第 10 节相应共享模块校验。写入方与服务端须一起部署，缺少安全上下文的请求可能被拒绝。所有时间戳以宿主字段为准，展示用短 ID 不参与写入。

|契约|RPC|输入、输出与限制|
|---|---|---|
|archive|list-archived|返回 sessions，每条含 id、title、archivedAt|
|archive|delete-archived|hostId 和长度为 1 的 sessions 数组，条目含完整 id 和 ISO archivedAt。返回 deletedIds、skipped、failed、unknown、warnings|
|import|list-importable|limit 1–200、可选 query 与 refresh，返回 groups、hasMore、errors|
|import|import-session|提交 hostId、providerId、handle、cwd、可空 workspaceId、discoveryToken 及可选 sourceQuery。返回可空 agentId、可选 error、unknown|
|workflow|get-workflow-settings|可用 refresh 强制刷新计数，返回设置、超期计数、可选 expiredCountStatus、上次时间和摘要|
|workflow|update-workflow-settings|hostId 加开关或清理天数补丁。保存后另查计数|
|workflow|inspect-agent-relation|hostId、workspaceId、agentId，返回标题、状态、父身份、子项计数及标题、isRunning 和 relationStamp|
|workflow|archive-agent-safely|原目标携带 relationStamp 与 allowRunning，Schema 可省略，提交授权条件见 D28 和 D33。返回 ok、可选 error、unknown、needsReconfirm 与 relation|
|workflow|list-unarchived-candidates|返回 candidates 和 workspaceIds|
|workflow|batch-archive-agents|hostId 和 1–20 个含 id、workspaceId 的 targets，返回 archivedIds、skipped、failed、unknown|
|sidebar|open-workspace-folder|启动分支收 hostId、workspaceId。只校验分支收 hostId、validateWorkspaceId、expectedDirectory，成功回 ok:true，仅校验分支带 verifiedDirectory|
|sidebar|set-workspace-read-state|工作区目标、unread 与事件预期值。返回 ok 和可选 changed|
|cli|check-cli-versions|返回 checkedAt 和items 数组中的版本、路径、更新判断及诊断|
|cli|start-cli-update、poll-cli-update、cancel-cli-update|按 target 启动，按 jobId 查询或取消。作业返回 running、succeeded、failed 及版本与输出，取消返回 ok|
|cli|get-cli-auth-status|普通查询返回 items、defaultWorkspaceId。显式 prepareCodexReset 配合 hostId 触发预检，改为返回 hostId、codexHome、codexResetToken、空 items 和 null 工作区|
|cli|start-cli-login、poll-cli-login、cancel-cli-login|按 target 启动，按 sessionId 查询或取消。会话携带来源、模式、pending 或终态、可空授权 URL、说明及错误|
|cli|submit-cli-login-code|sessionId、code 和可选 mode。完整回调使用 url，裸码使用 raw。上限 4096 字符|
|cli|logout-cli|Antigravity 普通登出。Codex 必须携带主机、目录、一次性确认凭据。返回 ok、output 与可选 error|
|cli|open-clean-browser|可选 url、proxyUrl。返回 ok 及可选 browserName、proxyUrl、fingerprintSummary、error|
|cli|get-cli-usage|可选 refresh、target。返回 fetchedAt、rows 与可选 error。fetchedAt 与每行 primaryPct 均允许 null|

`subagent-created` 订阅使用空输入，事件包含 hostId、workspaceId、agentId、parentAgentId、parentServerId 和 title。主机 ID 需要与当前安装实例一致。

`hidden-subagents-changed` 按主机和父会话订阅，事件为当前全部匹配子项的八字段摘要列表。与 `subagent-created` 共用创建通知源，各自过滤，不共用设置或状态。

### 2.2 存储

`mobile-project-pinned-sidebar` 是设备级 v1 设置，保存折叠、筛选、分组、排序、标题、显示字段、检查、行尾、后台开关与按事件记录的已读覆盖。`project-pinned-sidebar-order` 是主机级 v1 设置，保存 projectOrder、workspaceOrderByProject 和 pinnedOrderByProject。缺失字段由 schema 填默认值，保留现有顺序。默认值和选项见功能清单第 2 节。

服务端使用 `PASEO_HOME`，未配置时取当前用户的 `.paseo`。读取 `config.json` 取得提供方命令与环境。以下三个插件文件使用 `server/atomic-json.ts`，按规范化文件路径串行执行读改写。独占创建带 PID 和 UUID 的同目录临时文件，以 0600 权限请求写入，完成同步、关闭、原子替换，异常时清理临时文件。队列作用域为当前插件进程。

|文件|内容与失效处理|
|---|---|
|archive-cleaner-settings.json|两个开关、天数、上次时间与摘要、authorizedHostId 和 policyVersion。缺失使用默认值，损坏或不可读禁止自动删除|
|archive-cleaner-deleted-handles.json|最近 5000 个去重键。每个键为完整 provider 与句柄构成的 JSON 数组字符串。损坏时中止依赖该记录的操作|
|archive-cleaner-pending-deletes.json|删除前登记 hostId、id、archivedAt、来源键。回执未决、异常退出或记录保存未完成时保留。自动清理跳过同次归档，导入同时过滤这些键|

## 3. 导入、归档和清理

### 3.1 历史与来源归属

`agent-history.ts` 通过 fetchAgentHistory 分页查历史，每页 200，含后台及不可用提供方。按用途选择完整历史、仅归档或活动项。防止缺失游标、重复记录造成不完整判断。普通列表未出现某个 ID 不能作为删除成功或允许恢复归档的证据。

`import.ts` 对启用且就绪的来源查询最近会话。以完整 provider 和 persistence.sessionId、persistence.nativeHandle 分别建立已导入索引，与已删及待核实记录合并。过滤缺少目录、重复和标题或首条提示含内部编排消息的记录。按最近活动倒序、归属项目或未注册目录分组。仅对 file URI 和 Windows URI 形式进行解码，普通路径中的百分号保持原样。

- 发现阶段按连接短期复用历史与目录索引，期限 15 秒。来源和目录解析采用最多 6 个并行任务，复用同一路径的解析 Promise。手动刷新、换连接及写入使相关缓存失效。展示分组可以使用解析回退路径。
- 工作区精确目录优先，含无项目的活动工作区，多个候选取创建时间最早者，再按 ID 决胜。项目根与注册工作树路径按最长目录边界匹配。候选附带服务端签发的 discoveryToken，关联主机、来源、句柄、原 cwd、真实目录键、项目、原工作区和搜索词，仅当前插件进程可复核。
- 提交按来源键互斥，与永久删除共用句柄锁。每条实时复查来源就绪、原查询下唯一记录、原目录、项目和工作区归属、签名、已导入历史及两类删除记录。即使原 workspaceId 为空也要匹配。写操作须通过绝对路径、realpath 和 stat.isDirectory 核验。项目子目录没有工作区时先创建，再对新工作区复查。仍无目标时传 newWorkspace=true，避免宿主默认恢复归档工作区。导入提交前的时间预算为 20 秒。核对导入回执的来源、ID、归档状态与目标工作区。未确认写入返回 unknown，保留已创建的工作区。

### 3.2 永久删除

`archive-delete.ts` 是手动、自动共用的唯一永久删除入口。每台主机同时至多一个删除操作，来源句柄另有互斥。先核实连接、精确目标和归档时间，跳过内部记录、不可见项、时间变化、未来时间及非允许状态。允许 closed、idle、error 且没有活动轮次、下一轮、权限、等待或后台工作。手动操作在 15 秒内完成发送前核验。删除前取两次精确快照，比较 provider 及两个真实句柄，中间写入待核实记录。自动路径在最后提交前再次读取策略。

0.22.3 的 Lean deleteAgent 等待与本次 requestId 相符的 agent_deleted。插件在同一连接的原始消息订阅窗口内另外要求恰好一条删除回执、完整目标 ID 一致且 requestId 非空。请求等待上限 10 秒，随后复核主机并用 fetchAgent 核验记录已消失。整个过程无需运行列表或删除 CLI 子进程。

|状态|处理|
|---|---|
|deleted|回执与删后查询确认，写入已删键再移除待核实记录。写入异常单列警告|
|skipped|目标、活动、主机策略或互斥条件不满足，跳过该项|
|failed|提交前的明确失败，提供诊断|
|unknown|已发起删除但无法确认，包括超时、回执缺失、冲突或删后核验失败。立即断批，禁止自动重试|

宿主删除请求没有 archivedAt 条件。最后一次复核与宿主实际执行之间仍可能发生并发撤归档，插件无法消除这一窗口。遇到未知结果需人工核对主机历史和待核实记录。

### 3.3 策略与工作流

`cleanup-policy.ts` 默认自动开子代理、关闭自动清理，天数为 15。开启清理绑定当前真实主机，未绑定主机的配置需重新启用。设置写入递增策略版本。启动或新开启后 60 秒首次检查，轮次完成后 6 小时再查，禁止重入。每轮一次分页发现，最多尝试 20 条，明确失败、未知或成功带记录警告均停批，截止时间含等于当前时间减天数乘 86400000 的记录。逐项比较主机、版本、开关、天数、截止时间和生命周期。摘要保存前在文件队列内重读策略。计数按主机和天数短缓存 15 秒，保存设置与计数解耦，区分未返回、ok 和 error。

`workflow.ts` 的单项归档以主机、目标、工作区、父主机与父 ID、按完整 ID 排序的关联子树及 D33 列出的活动字段生成关系戳。宿主可能按父 Agent ID 级联，因此不能丢弃父主机不同的同 ID 风险。提交前重算，关系戳变化或缺少运行授权返回 needsReconfirm 和最新 relation。扫描先保留父子关系标记。批量归档实际执行只允许非后台、非内部、未归档、closed 或 idle、没有活动和父子关系的目标。归档请求的发送前时间预算为 20 秒。逐项复核归属和活动，调用 ref.archive() 后核实回执的归档时间，禁止 force。无法确认时停止。

创建钩子在发布前核对最新快照、开关、生命周期和父主机。客户端复查安装主机、工作区和父标签，已有子标签则去重，否则以 background 意图打开。尝试中和成功记录分开，容量各 500，暂时失败最多额外重试 3 次，间隔 500ms。卸载清除重试。

### 3.4 隐藏子任务的被动订阅

1. `registerHiddenSubagents(server, life)` 使用 `server.handle(hiddenSubagentsChanged, async (input, ctx) => …)`。先检查取消，等 `ctx.paseo.hosts.list()` 返回后再检查一次。若 hostId 与 self.serverId 不同则结束订阅，不查 Agent、不推送。匹配才登记观察者并立即读一次快照。异步处理器须返回清理函数以保持订阅。
2. 每轮通过 `ctx.paseo.agents.list` 读取，filter 为 `{includeBackground:true,includeArchived:false}`，page 为 `{limit:200,cursor}`，首轮 cursor 为 undefined。传取消信号，单页超时 8000ms。遍历 entries 中的 agent，hasMore 为真时使用 nextCursor。游标缺失或重复、任一页失败都丢弃本轮，保留上一次完整摘要并等待新事件。0.22.3 单次读可能仍返回，取消后不得续页或推送。
3. 仅保留 `background === true && !archivedAt && !internal` 且标签 `paseo.parent-agent-id` 严格等于输入 agentId 的项。`paseo.parent-server-id` 只允许缺省或严格等于已验证主机，空串也不匹配。按完整 ID 去重，按 createdAt 的时间值升序、同刻按 ID 的 localeCompare 排序。按 D28 投影，排除更新时间、权限内容和元数据。首次发送完整列表（可为空），随后与本订阅上次成功推送的 JSON.stringify(items) 比较，不同才 `await ctx.push({items})`。
4. 在插件注册时按 D22 绑定七个异步观察钩子。仅后台事件可触发所属父会话的刷新。已知子 ID 即使在关闭或归档时丢失父标签也触发原父项重读。每个订阅重置一个 150ms 尾沿定时器。若到期时仍有读取或推送在途，合并为一次后续读取，丢弃尚未发布的过时快照。没有事件时不设周期任务，无 CLI 或额外客户端请求。
5. 通过主 Lifecycle 的 track 和 later 管理工作。ctx.signal 中止、退订和推送失败均取消该观察者的请求与定时器，解除监听并移出集合。生命周期中止时还要移除全部钩子、清空观察者。客户端只用 `useSubscription`，按 `[host.id,workspaceId,agentId]` 的 JSON 键重建。空数组、订阅关闭或报错返回 null。跨端 Modal 只在点击 EyeOff 后挂载，列表和交互见功能清单第 5.2 节。整个功能不注册 `agent.open.before`，不写提示词。

## 4. 侧栏工程实现

### 4.1 查询和增量详情

`sidebar-context.tsx` 分离稳定的 UI 数据、选择和菜单等交互状态与拖拽状态。`sidebar-row.tsx` 按引用渲染，`sidebar-dialogs.tsx` 持有弹窗草稿。缓存分组、可见主机、排序和列表投影，输入时只修改编辑组件的局部状态。touch = Platform.OS !== "web" 或 layout.compact 或 matchMedia("(hover: none) and (pointer: coarse)")。Web 细节经 web.ts 判平台和 ref 能力，使用局部接口描述浏览器对象。原生绝不执行 DOM 方法。用 useProjects({orderBy:"displayName"}) 取得稳定引用。useProject 读项目名称，useWorkspace 按行取快照，memo 行组件，使用 ref.key（含主机维度）作为存储键。useHosts 给出 serverId、label 和连接状态。主机选择先与可用主机目录取交集，项目选择再与该范围项目交集，空集合含义为不限。不要把这个临时交集写回。

用 useWorkspaces 分别建立三组 {where,orderBy,groupBy} 查询。共用可见条件为无 archivingAt、允许后台或非后台、主机和项目均匹配。pins 按 pinnedAt 非空筛，时间降序再按 ref.key。rows 只取普通。项目模式以 project.key 分组，缺失或项目引用不在目录的合入 __ungrouped__。其他模式置顶全局一组，普通按显示状态或统一一组。activity 仅普通且显示状态非 done，另按状态建索引，避免主查询引用未换时遗漏状态变化。创建时间与手动底序按 createdAt 倒序，lastPrompt 按 lastPromptAt ?? createdAt，时间相等按 key。status 先比较功能清单状态顺序，随后与 statusChange、状态组内共用 statusEnteredAt 倒序、项目显示名、工作区名、key 决胜。无效时间按 0。

截断函数接收已排序引用、活动索引、activeKey、collapsed、expanded、pinned。折叠时只返回匹配当前行、hidden=0 及最高优先角标。其他情况 baseline 收前 7 或全局置顶前 20，普通额外收所有活动项。落在外面的当前项记 peek。hidden=总数−baseline 长度−是否有 peek。expanded 或 hidden=0 返回原序全量，否则 leading=peek，items=baseline。项目内置顶不经过此函数。分区折叠键 workspaces、pinned 和各状态名存 collapsedSections，项目键存 collapsedProjectKeys。时间标签共享对齐时钟，距今不足 1h/24h/7d 分别订阅分钟/半小时/小时边界，更早静态。最后一个订阅者离开清 timer。

增强详情按需建流。仅当可见、在线且需要等待数、心跳、服务、请求、检查或非项目分组的项目名时才创建 HostFeed。仅需分支时按可见主机查找 branch 为空值、未在归档且满足后台开关的工作区，不再二次筛选项目。以实际 showBackground 作为 includeBackground。调用 getPaseoClient(serverId).workspaces.list，首屏订阅传 subscribe={}，每页 200。直接使用返回的 subscription.subscribe 处理 snapshot、update 和 error，卸载时取消监听并 release。每个重连快照重建分页代数，忽略旧代迟到响应，分页期间的变更优先于旧页，清除失效项。目录按主机和工作区保存稳定的展示数据，内容相同复用原引用，useSyncExternalStore 仅通知对应行。gitRuntime.currentBranch 未定义时可回退 branch，服务取 scripts，等待取 waitingOn，心跳取 heartbeatCount，负值归零。拉取请求来自 githubRuntime.pullRequest，仅接受 HTTP(S) 且路径对应数字编号的 pull、pulls 或 merge_requests。

### 4.2 顺序与并发保存

按下述伪代码实现三组独立排序。在线集合代表本次传给该算法的自然底序。projectOrder 接项目目录。工作区两字段分别接同项目同区的原始查询结果。隐藏项和断开连接项不能用删除过期数据的方式处理。

```text
composeOrder(stored, online)
  saved = 依 stored 顺序去重并仅留 online 中存在的键
  扫描 online，属于 saved 的槽依序填入 saved 的下一个键，其他原位
moveProjects(stored, online, {visible,key,anchor,after})
  current = composeOrder(stored,online)
  full = 去重 stored，在线槽依序填 current，离线槽原位，末尾接 current 剩余
  v = 从 full 按 visible 成员筛出，保留 full 中次序
  key 与 anchor 必须不同且均在 v
  从 v 移除 key，重新找 anchor，在其前或后插入 key
  只将 v 写回 full 中允许移动的槽
```

例如存 [B,离线,隐藏,A]，在线 [A,隐藏,B,新]，可拖 [B,A]，把 A 放 B 前得到 [A,离线,隐藏,B,新]。相同移动再次重放结果不变。reorderWorkspaces 先将 visible 与本区 keys 取交集，拒绝外来源或锚，复制 state、目标字段和该项目数组。新置顶按 pinnedAt 插在自然槽，setPinned(false) 确认或已保存键重新观测到 pinnedAt===null 才清其置顶槽，清空的项目条目可删。用已确认设置及上次清理键签名防回滚反复触发。

每份 useSettings 独立包装 useEdits。队列存 (prev)=>next，界面显示 saved 上归约未确认操作的结果。浅层 patch 只替换所选字段，rowItems 再展开一层，集合按本次点击目标做增删，read/unread 仅改受影响键。拖拽存相对锚点。禁止拿旧完整文档覆盖并发修改。

1. loading、saving 或 inFlight 时等待，invalid/error 清未保存队列并警告。ready 后截取当前队首批次数 N，若与 saved 序列化相同则去掉该批。
2. 锁定写入，await save(batchValues,revision)。成功记录本批 revision 与 count，仅在确认状态或 reload 回调变化时重置计时器。宿主发布新 revision 前保留乐观效果。看到 revision 不同立即跳过对应前 N 个编辑，再实际出队。3 秒未变化按已确认批出队并 reload，失败提示。
3. save 返回 false 则 reload，以最新文档只重放失败批。异常计入失败。三次失败只撤销本批并告警，后续排队编辑继续。finally 解锁，卸载后忽略返回并清等待计时器。设备和主机失败均提供同时 reload 入口。

### 4.3 Web 拖放

每个列表一份 useProjectDrag。根节点挂捕获，sections 保存带底间距的整块，handles 只指标题或行。只考虑两者都已挂载的 key，排除内部链接、按钮、输入及复选角色。监听 pointerdown/mousedown/touchstart/keydown，单会话互斥，忽略兼容重复事件。键盘仅手柄本身。为 WebKit 预先绑定 capture、passive:false 的 touchmove。拾起前不阻止正常滚动。触发阈值及按键见功能清单。

- 起点保存各块未变换的矩形、中心、offsetHeight、最近 overflowY auto/scroll 祖先及初始滚动范围。激活后捕获对应 pointerId、关闭预览、挂 ResizeObserver。**判断布局变高必须比较 offsetHeight**。getBoundingClientRect().height 含 transform，128 在 scale(1.02) 后变 130.56，首个观察回调会误判并自取消。矩形仍用于算视觉中心和落位，真实布局变高如 176 必须取消。
- requestAnimationFrame 合帧。delta = 当前 clientY − 起始 clientY + 当前 scrollTop − 初始 scrollTop。工作区预览限制在首项顶与末项底之间，命中用源中心 + 未裁切 delta 与各初始中心的最近距离，保证高行能到短行。跨过的兄弟按相反方向移动源高度加相邻间距。滚动边缘深度比夹到 ±1，乘 min(32,帧间毫秒)×2，首帧 16。上界基于初始 scrollHeight，工作区另按来源列表首尾限幅，防 transform 无限撑高。
- Esc、窗口 blur、文档隐藏、resize、失捕获、取消、多触点、键序变化均放弃。只有放下且索引变化才提交一次 {visible,key,anchor,after:target>from}。结束移除监听、观察器、帧和捕获，只抑制对应指针与拖动源产生的合成点击，保留键盘、菜单及宿主区域事件。仍按住取消时等同指针抬起，最长 2500ms。提交前记预览中心，React 提交后 useLayoutEffect 恢复样式，再从前后中心差动画回零，100ms 兜底。小于 .5 或减少动画跳过。按 keys 内容、颜色和 scope 签名复用绑定，move 走最新 ref，避免同序新数组造成中断。

### 4.4 原生手势

在 ScrollView 外共享一个 PanResponder，内层列表分别维护有序键及 Slot{key,y,height,offset:Animated.Value}。Animated.View 设 collapsable=false，onLayout 记本列表局部坐标及含底边距高度。禁用时继续测量，切回手动可能没有第二次 layout。

1. 捕获开始返回 false，单指重置 blocked。只从手柄 Pressable.onPressIn 启动，至少两个已测量项。250ms 内 hypot(dx,dy)>8、开始滑动、滚动差>8 或多指取消。恰好 8 可拾起。onPressOut 只撤销未激活等待，不能取消父级接管后的拖动。
2. 到点 active=true、blocked=true、外层 scrollEnabled=false、removeClippedSubviews=false。measureInWindow 取滚动区。移动时才在捕获阶段接管，grant 也处理首个移动。PanResponder grant 会重置 dy，所以从原 pageY 算手指位移并加程序滚动差。
3. 将位移裁到 [首 y−源 y, 末 y+末高−源 y−源高]，向下用移动底边超过下一行中点，向上用顶边小于上一行中点。兄弟用 Animated.timing 和 useNativeDriver:true 移动 ±源高，反向经过归零。边缘带 min(56,视口高/5)，位移大于 8 后按深入比例每帧最多 10，受列表余量和内容边界限制，变化不足 .5 停止，scrollTo({y,animated:false})。
4. release 与原始 onTouchEnd 共用一次性 finish，覆盖静止长按无 grant。先清 gesture、hold 与帧，解锁滚动，各 offset.setValue(0) 停动画，确认且目标不同才提交。terminate、reject、touchCancel、第二指、AppState 非 active、键序或坐标改变、卸载均取消。blocked 保持到下一次单指开始，防误开或折叠。

### 4.5 操作与竞态

**已读**。设备戳为 JSON.stringify([indicator,statusEnteredAt,lastPromptAt])。只在完全相符时把 done+unread 映射为 attention，attention/failed+read 映射为 done。下一次编辑清过期键与相反覆盖，撤销同戳未读直接 clear。手动必同步，访问或切到活动行触发本机清读，无前序任务且非本机未读时让宿主负责自动处理。每键保存 pending Promise 与 settled={sourceStamp,changed}。先 await 前序，同戳优先用刚返回的 changed，再用同戳缓存，最后取原始 status 与 statusEnteredAt。不能用映射后的 indicator 代替 status。

服务端复用已验证的 Lean 连接调用 fetchWorkspace，写前先比对 expectedLastUserMessageAt。比 expectedStatus 和显式传入的 expectedStatusEnteredAt（含 null），状态不符但已达目标可幂等返回，否则拒绝。仅 done 且 features.workspaceMarkUnread 时 markWorkspaceUnread(id)，仅 attention/failed 时 clearWorkspaceAttention(id)。再取快照，目标须为 attention 或 done 且 lastUserMessageAt 未变，才回 changed={expectedStatus,expectedStatusEnteredAt,expectedLastUserMessageAt}。例如 done@A → attention@B → done@C，第二次必须带 B，不能清 attention@D。RPC 失败保留本机覆盖并警告。不要模拟宿主私有焦点切换。

**目录**。Web 探测 window.paseoDesktop.editor 的 listTargets 与 openTarget，desktop.invoke("desktop_daemon_status") 确认本机 serverId。桥存在却无法确定本机时隐藏。无桌面能力则用 SDK self，只有 invoke 时要求 self 等于本机。菜单还需在线且所属 hostId 匹配。菜单呈现可复用 30 秒的探测结果。实际执行重新核实本机身份，刷新工作区并检查 ID、internal、archivingAt 与目录。向 open-workspace-folder 发送仅校验分支，服务端复查后 realpath 和 stat.isDirectory，返回 verifiedDirectory。桌面桥用该路径及 file-manager 目标调用 openTarget。桥失败不重复启动。无完整桥时使用启动分支，按平台以参数数组无 shell 交接 Explorer、Finder 或 xdg-open。

**归档和编辑**。选择用 Map<ref.key,Target>，从查询结果生成 availableRef，过滤变化后剔除旧键。弹窗冻结目标，按序检查最新可见键、refresh 的 id 和 archivingAt。workspaces.ref(reference).archive() 无参数。error != null、warnings 非空、无 archivedAt、workspaceId 不符均当失败。失败项回填弹窗与选择，finally 解互斥。setTitle 用按键锁，输入框用 hasFocused 和 done 防止初次失焦或回车后 blur 双提交。setPinned 以独立键锁等待 pins/rows 对应查询出现目标键，超时、失败或卸载清锁。菜单动作、显示及视觉按功能清单第 2 节。

## 5. 客户端任务与错误恢复

- `query-keys.ts` 以插件、host.id、功能名组成查询键。拓展页、登录、更新、额度和批量操作随主机重建，胶囊还按 workspaceId 和 agentId 重建。布局来自当前安装实例，无全局可变解析器。订阅和轮询卸载后停止，禁止用原主机的 ID 请求新主机。
- `batch.ts` 串行处理导入、可恢复归档和删除。写 RPC 禁止自动重试。每个请求前检查页面是否仍挂载，通信异常、unknown 或缺少可信回执时停止，记录待核实项和未提交数量。按主机和操作类型登记在途批次，重入时禁止重复提交。页面通过 useSyncExternalStore 订阅等待状态。离开后最后一项返回时只保留数量摘要及是否存在未知结果，并让原主机的相关查询失效。导入搜索防抖 200ms，范围为 15、45、90、200。选择键由提供方和句柄组成。
- `workspace-tabs-helper.ts` 对每次扫描读取一份工作区标签快照。打开、关闭、布局未知分开，快捷选择只含已关闭标签且状态为 closed 的候选。每条归档前重查布局，重新打开与未知都写入跳过明细。归档页两个区域按 50 行展开，全选与确认框覆盖全部选中项。日期格式化与勾选复用 ISO 时间校验，非法值显示未知并禁选。删除选择绑定完整 ID 和原归档时间。
- `agent-archive-pill.tsx` 在首次操作锁定原标签，先检查关系，无风险直接提交，有风险展示确认框。仅当确认中明确展示中断风险才提交 allowRunning=true。收到 needsReconfirm 更新确认内容。仅关闭标签和成功后补关都要再次匹配原标签 ID、paseo/agent 和 agentId。
- `cli-task.ts` 按主机、操作类型和来源在内存记录活动 ID，切回即查，收到响应后间隔 1500ms 再发起。登录连续失败 5 次、更新连续失败 3 次则暂停并显示状态未知，可以恢复查询。授权提交、取消后唤醒串行查询，终态由服务端确认，失效 ID 明确提示。验证码输入随 sessionId 和模式重建，切页不保存。

## 6. CLI 与浏览器

### 6.1 命令、互斥和版本

`server/cli.ts` 负责装配。由 `cli/runtime.ts` 读取当前主机的提供方命令和环境，默认使用 codex、agy。Windows 直接运行可执行文件或定位 Codex 的 JS 入口，绕开批处理包装器。npm 使用可信 Node 与对应 npm-cli.js、常量参数及 shell=false。安装优先使用显式 NPM_CONFIG_PREFIX、NPM_CONFIG_CACHE，必要时从 Codex 的实际 npm 安装位置推断前缀和已存在的配套缓存。目录经校验后仅放入子进程环境。无法安全解析时报错。

`cli/update.ts` 并发探测两种工具。Codex 同时运行本地版本与 npm 远程查询，命令分别限 15 和 18 秒，退出码为零才解析。比较主版本、次版本、修订号和预发布段。Antigravity 使用本地版本及原生 update。更新作业限 5 分钟，输出保留约 256 KiB 尾部并过滤敏感字段。更新与登录终态保留 2 分钟。来源互斥在第一次异步操作前登记，同来源重新登录、登出或重置先取消先前登录，更新与认证写入互斥。旧登录进程仍在退出时，后续操作最多等待 1500ms，超时拒绝继续。

### 6.2 登录与重置

`cli/auth.ts` 的会话依次进入 starting、pending、exchanging 和终态，等待上限 10 分钟。终态清空 PKCE、链接、用户码和进程引用。Antigravity 启动 login --no-browser，最多等待 8 秒获取初始链接，增量匹配授权链接，限制未完成行长度。提交前检查输入长度、控制字符和 stdin 可写状态，写入平台换行并确认写回调。退出码决定最终结果。

`cli/oauth.ts` 生成 Codex PKCE S256 和随机 state，回调监听 127.0.0.1:1455。仅接受 GET、指定回环 Host、/auth/callback、受限长度和无重复参数。成功与拒绝两类完整回调均要求唯一非空 state，按字节长度及 timingSafeEqual 核验。授权码与错误参数互斥。裸码须显式选择 raw 并匹配字符限制。自动和手动入口共用一次性换票状态。响应为固定 HTML，设置禁止缓存、禁止来源泄露、禁止内容嗅探和 CSP，禁止反射请求和换票响应。正常请求先结束响应再有序关闭，取消、超时或卸载强制关闭残余连接。

换票请求限 20 秒。换票后检查活动会话、账号目录和生命周期。目录缺失时递归创建并请求 0700 权限。凭据临时文件以独占、0600 权限创建，同目录写入并同步，复核目录身份及会话后同步原子替换 auth.json。失败清理临时文件。明确配置 CODEX_HOME 时不用其他目录的账号兜底。

`cli/reset.ts` 仅在显式预检时签发 60 秒有效的一次性随机凭据。要求本地绝对路径、真实目录和无链接祖先，专用目录名为 .codex、codex 或其 home 子目录时，要求至少一个 Codex 状态标志。其他目录要求根 config.toml 加可识别的账号、全局状态或状态数据库。排除卷根、主目录、工作目录、临时根、系统、Paseo、项目和工作区等保护范围及可能覆盖这些路径的祖先。提交核对 hostId、目录、根与直属条目身份和有效期，再执行 logout。登出后新增或被替换的直属条目不清理并计入异常。清理前重新检查配置、保护范围和身份，逐项 lstat，只保留根下 config.toml，遇到链接或异常不得越界。退出命令未能确认完成时不清理，已返回非零退出码仍可进入清理阶段，分别记录退出和清理结果。

### 6.3 代理与隔离窗口

`cli/https.ts` 的 httpsRequestViaProxy 服务于 Codex 额度 GET 和 OAuth POST。按 `cli/runtime.ts` 合并后的提供方环境，先取 HTTPS_PROXY，再取 HTTP_PROXY。未配置时直连 HTTPS，配置后仅经 HTTP(S) 代理 CONNECT。一次性 HTTPS Agent 在原始隧道套接字上进行 TLS 握手，见 D38。由 Node HTTP 解析器处理响应分块，按字节限 1 MiB，收齐再解码 UTF-8。请求超时、取消和卸载都销毁相关请求、响应、隧道和 TLS socket。

`clean-browser.ts` 在 Windows 主机查找受支持的 Chromium 或 Edge，检查可执行文件，拒绝不支持加载扩展的浏览器。使用显式 proxyUrl 或 Codex 环境的 HTTPS_PROXY、HTTP_PROXY。窗口代理支持 HTTP、HTTPS 和带端口的 SOCKS5，标准 HTTP、HTTPS 端口分别为 80、443。拒绝用户名密码、路径、查询和片段，TCP 探测限 1500ms，失败禁止直连。空网址打开 about:blank，其他仅允许 HTTP(S)。

每次使用临时目录下的 `paseo-clean-sessions/<UUID>`，分离 profile 和 ext，写入并读回校验 Manifest V3 与注入脚本。使用进程级代理、解析和 WebRTC 参数，尝试随机化浏览器指纹，不启用远程调试。启动立即绑定退出监听，写入并校验 .paseo-session.json，等待启动稳定。每个异步阶段复核生命周期。关窗异步回收，启动时扫描遗留目录。必须验证根与实际目录、UUID、非链接、标记内容、PID、创建时间及进程已退出。状态不明时保留，卸载未完成的回收留给下次安全扫描。

## 7. 额度

`cli/usage.ts` 缓存两个来源，默认只读。手动刷新并发提交两条按来源的请求，同来源复用在途工作。服务端按 Promise 身份拒绝失效写回，登录或登出使对应来源失效。客户端同步锁防连点，按主机和认证代数检查迟到响应，先返回的来源先更新。初次失败和局部失败分别展示。

Codex 使用当前目录 auth.json 中的账户凭据请求额度，限 8 秒。读取有效已用比例并按窗口时长排序。Antigravity 调用 CLI 的 /usage JSON 输出，限 12 秒，不写外部更新检查文件。过滤无效剩余额度，按标识和窗口去重，将剩余换算为已用，优先显示 Gemini 及已用第三方桶，按窗口排序取最多三项。主百分比取截取后 bars 的最大值。无窗口时 primaryPct 为 null，真实零值保留。每行最多画两条 7px 槽，详情逐行列出窗口、比例与可用的重置时间。

## 8. 验证与发布边界

在项目根目录使用以下命令。浏览器套件另需可解析的 Playwright、Chromium 及本地 0.22.3 桌面 Web 主包，必要时通过 NODE_PATH 与 CHROMIUM_PATH 指定外部测试环境。

```powershell
npm.cmd run typecheck
node --test tests/*.test.mjs
npm.cmd run test:browser -- "<PASEO_WEB_BUNDLE>"
```

- Node 测试按 `tests/*.test.mjs` 独立发现。覆盖 24 个 RPC 和两个订阅的契约、布局和批次、侧栏排序与交互、文件管理器、原生拖拽模拟、CLI 安全与工作流。高风险操作只用隔离样本。`cli-security.test.mjs` 另以回环 TCP 代理、测试专用证书及真实 TLS 验证隧道、断连、重试、响应收尾和禁止直连。`open-folder.test.mjs` 校验 Windows 等价路径、目录身份与原生路径传参，真实目录只读。`hidden-subagents.test.mjs` 用模拟时钟和 SDK 覆盖七个钩子、竞态、清理、文案与打开标签。
- `tests/sidebar-browser.mjs` 只读取本地 Web 包的模块定义，隔离加载 React 和 RN Web 等渲染依赖，阻断页面网络。独立汇总样式、额度、拓展页和侧栏场景。检查隐藏任务订阅换主机退订、标签聚焦、目录别名与桥错误原文、主机切换与导入停批、输入清空、重置确认、非法归档时间禁选、未知删除结果停批、标签重开跳过、风险重确认、菜单、拖拽、设置冲突、错误回滚与浅深主题等。
- 模拟平台分支不能代替 iOS、Android 真机验证。真实桌面桥、CLI 安装与授权、代理出口、跨设备联动和定时任务上线验收需另行安排。测试不要求修改宿主、重启 daemon、重载插件或操作真实历史。

## 9. 从空目录实现 1.1.0

本节补全前文的工程与数据定义。D21–D40 逐项对应可独立核验的差异。第一次盲写可在第 9 节结束处停下。文中的文件名均相对新插件根目录，代码中的运行时目录由环境解析。每个 RPC 必须有一个 `defineRpc({name,input,output})` 和一个 `server.handle`，事件用 `defineSubscription({name,input,event})`。不要将同名的界面字段直接当作协议字段。

### D21　工程文件与版本

清单仅有 id、name、requirements.paseo 三项，值见第 1 节。包名 `paseo-archive-cleaner`，private 为 true，type 为 module，version 为 1.1.0。scripts 分别为 `typecheck` → `tsc --noEmit`、`test` → `node --test "tests/*.test.mjs"`、`test:browser` → `node tests/sidebar-browser.mjs`。唯一 dependencies 为 `@getpaseo/client` 0.22.3。devDependencies 为 `@getpaseo/plugin` 0.22.3、`@tanstack/react-query` ^5.90.11、`@types/node` ^24.0.0、`@types/react` ~19.2.0、react 19.1.0、react-native 0.81.5、typescript ^5.9.3、zod ^4.4.3。

tsconfig 取 target ES2020、module ESNext、moduleResolution Bundler、lib 仅 ES2023、types 为 react 与 node，jsx 为 react-jsx。strict、skipLibCheck、noEmit、esModuleInterop 均为 true。include 依次为 `index.*.ts`、`index.*.tsx`、`client/**/*`、`server/**/*`、`shared/**/*`。目录如下，括号处为文件数量。

```text
根目录 (5)
  paseo-plugin.json
  package.json
  tsconfig.json
  index.client.tsx
  index.server.ts

shared (6)
  shared/archive.ts
  shared/cli.ts
  shared/hidden-subagents.ts
  shared/import.ts
  shared/sidebar.ts
  shared/workflow.ts

server (20)
  server/agent-history.ts
  server/archive-delete.ts
  server/atomic-json.ts
  server/clean-browser.ts
  server/cleanup-policy.ts
  server/cli.ts
  server/cli/auth.ts
  server/cli/https.ts
  server/cli/oauth.ts
  server/cli/reset.ts
  server/cli/runtime.ts
  server/cli/update.ts
  server/cli/usage.ts
  server/deleted-handles.ts
  server/hidden-subagents.ts
  server/host-client.ts
  server/import.ts
  server/lifecycle.ts
  server/open-workspace-folder.ts
  server/workflow.ts

client (25)
  client/agent-archive-pill.tsx
  client/archive-screen.tsx
  client/batch.ts
  client/cli-login-view.tsx
  client/cli-task.ts
  client/cli-update-view.tsx
  client/extensions-screen.tsx
  client/hidden-subagents-pill.tsx
  client/import-screen.tsx
  client/project-pinned-sidebar-view.tsx
  client/query-keys.ts
  client/selection-row.tsx
  client/sidebar-context.tsx
  client/sidebar-dialogs.tsx
  client/sidebar-menu.tsx
  client/sidebar-meta.tsx
  client/sidebar-model.ts
  client/sidebar-native-drag.ts
  client/sidebar-row.tsx
  client/sidebar-settings.ts
  client/sidebar-status.tsx
  client/sidebar-usage-card.tsx
  client/use-live.ts
  client/web.ts
  client/workspace-tabs-helper.ts
```

### D22　装配与事件生命周期

- 客户端默认导出 `contribute(client: PluginClientContext)`。按功能清单第 1 节顺序依次调用六个 add 方法，每个入参为 `{id,title,Component}`。ExtensionsItem 取 currentScreen、openScreen，SidebarRow 传 icon、active、onPress。仅 screen 的 Component 包装并注入 `resolveLayout = id => client.workspaceLayout(id)`。最后调用 `client.subscribe(subagentCreated, {}, callback)`。卸载先置 disposed，清 pending 定时器、pending 与 opened，然后退订、倒序移除贡献。
- 服务端默认导出 `register(server: PluginServerContext)`。主生命周期持有 registerSettings(sidebarHostSettings)、openWorkspaceFolder 和 setWorkspaceReadState 处理器。先由 registerImports 取得失效函数，传给 registerPolicy，后者返回联合失效函数，供 registerArchiveDeletion、registerWorkflowTools 及卸载使用。删除、归档送出后即失效，导入送出或已创建工作区也失效。registerCliTools 内部独立管理 Lifecycle、Operations 与 CleanBrowserManager，顺序为额度、更新、授权、窗口。卸载先清工作流钩子与订阅者、联合失效、跟踪 hostPool.dispose()，主生命周期与 CLI 清理并行，重复调用返回同一个 closing Promise。
- 服务端在 registerWorkflowTools 之后调用 registerHiddenSubagents。用 `server.addHook` 绑定 6 个无副作用钩子（`agent.create.after`、`agent.turn.before`、`agent.turn.after`、`agent.permission.after`、`agent.close.after`、`agent.archive.after`，故意不注册 `agent.permission.before` 以避免 Paseo 0.22.3 的 20 秒审批通知延迟），均从事件取 agent，具体流程见第 3.4 节。多个创建钩子独立注册与移除。
- 普通子代理的 `agent.create.after` 接收 `{agent},context`，没有订阅者则退出。并发取 self 和 `context.paseo.agents.ref(agent.id).refresh()` 的 agent，要求 ID、工作区、父 ID 同创建事件，排除内部、后台、已归档和异机父项。最后读设置并核对两个 signal。订阅用 ctx.push，推送失败移除该订阅者。
- 客户端忽略自指及父主机不匹配。去重键为 JSON 数组字符串 `[hostId,workspaceId,agentId]`，pending 满 500 拒绝新增，opened 满 500 先淘汰最早键。每次重试重新取 self、校验 layout.workspaceId，查 `layout.get().tabs` 中 panelId 为 `paseo/agent`、params.agentId 相符的标签。已有子标签直接记成功，否则父标签存在才 `layout.open({panelId:"paseo/agent",params:{agentId}},{intent:"background"})`，须返回 tabId。明确身份不符直接退出。找不到父项、未取得 tabId 或临时异常才走 500ms 重试。

### 协议记法

`s` 表示 z.string()，`b` 为布尔，`n` 为数字，`s+` 至少 1 字符，`s1…N` 长度 1 到 N，`s≤N` 允许空串。`I` 为 s1…512，`J` 为 s1…128。字段后问号表示可省略，类型含 `null` 表示可显式传空值。数组不隐含非空。默认 Zod object 在解析时剥离未声明键，只有标明 strict 的对象拒绝多余键。RPC 名称用第 2 节连字符形式，导出符号为其小驼峰形式，如 `getCliAuthStatus`。事件导出 `subagentCreated` 和 `hiddenSubagentsChanged`。没有统一数值错误码，区分抛错、ok、error、unknown、needsReconfirm 和逐项 message，不能只看 Promise 是否 resolve。

### D23　两份 v1 设置

以下 JSON 即各自 schema.parse({}) 的内容。id、scope、version 在 defineSettings 外层，不写入 values。数组均为字符串数组。设备 read、unread 是字符串到字符串的记录，主机两个 ByProject 是字符串到字符串数组的记录，键、值均保留完整 ref.key。

```json
{
  "collapsedProjectKeys": [], "collapsedSections": [],
  "selectedProjectKeys": [], "selectedHostIds": [],
  "groupMode": "project", "workspaceSort": "manual", "titleSource": "title",
  "rowItems": {
    "branch": false, "project": false, "host": true, "changeRequest": true,
    "services": true, "waitingCount": true, "heartbeats": true
  },
  "checksDisplay": "iconAndText", "trailing": "timestamp",
  "showBackground": false, "unread": {}, "read": {}
}
```

```json
{"projectOrder":[],"workspaceOrderByProject":{},"pinnedOrderByProject":{}}
```

导出 sidebarDeviceSettings、sidebarHostSettings 和推导类型 SidebarDevice、SidebarHost。groupMode 允许 project/status/none，workspaceSort 允许 manual/created/lastPrompt/status/statusChange，titleSource 允许 title/branch，checksDisplay 允许 iconAndText/icon/none，trailing 允许 timestamp/diff/none。rowItems 整体缺失时用自身 schema.parse({})，字段缺失时逐项默认。主机顺序未就绪禁拖，不能拿设备偏好填充主机数组。

### D24　侧栏请求及回执

`open-workspace-folder` 用严格联合，先判 `{hostId:s+,validateWorkspaceId:s+,expectedDirectory:s+}` 再判 `{hostId:s+,workspaceId:s+}`。混合两分支必须校验失败。返回 `{ok:true,verifiedDirectory?:s+}`，错误走异常。

`set-workspace-read-state` 收 `{hostId:s+,workspaceId:s+,unread:b}` 及平铺的三个可选事件字段。返回 `{ok:true,changed?:ReadEvent}`。ReadEvent 含 expectedStatus（needs_input/failed/running/waiting/attention/done）、expectedStatusEnteredAt（s 或 null）、可省略的 expectedLastUserMessageAt（s 或 null）。客户端首发用原 status、statusEnteredAt、lastPromptAt。服务端按消息时间、状态、进入时间顺序核对，只比较已传字段。仅状态不符但已达目标可提前幂等返回。同状态但进入时间已变仍拒绝。未写返回不带 changed，实际变更后二读校验再回传新事件。

### D25　归档记录和时间

`list-archived` 输入 {}，输出 `{sessions:[{id:I,title:s,archivedAt:s1…64}]}`。列表允许非空的无效时间，以便展示异常。`archiveInstant` 是 `z.iso.datetime({offset:true}).refine(value => Date.parse(value)>0)`，删除输入 sessions 用它替换列表时间约束，hostId、id 均用 I。服务端 validTimestamp 再要求不晚于当前时刻。输出 deletedIds 为 s[]，skipped、failed、unknown、warnings 四个必填数组的每个元素都为 `{id:s,message:s}`。列表无标题用“未命名会话”。

### D26　来源候选

发现输入 limit 为 1–200 整数，query 可选 s≤4096、refresh 可选 b。响应 `{groups:ImportProject[],hasMore:b,errors:s[]}`。ImportProject 为 `{id:s,title:s,directory:s|null,sessions:ImportCandidate[]}`。每个 ImportCandidate 在下列 Target 上增加 providerLabel、title、updatedAt 三个必填 s。提交只在 Target 上加 hostId:I，回 `{agentId:s|null,error?:s,unknown?:b}`。

```text
Target = { providerId:I, sourceQuery?:s≤4096, discoveryToken:J,
           handle:s1…4096, cwd:s1…32768, workspaceId:s+|null }
```

### D27　体验设置和策略文件

读取输入 `{refresh?:b}`。写入 hostId:I 必填，其余为可选的 autoOpenSubagentTab:b、autoCleanArchivedEnabled:b、autoCleanArchivedDays:整数 1–365。两个响应都直接返回 workflowSettingsSchema，含上述三个必填设置、expiredArchivedCount 非负整数、可选 expiredCountStatus 为 ok/error、lastAutoCleanAt 与 lastAutoCleanSummary 各为 s 或 null。无 settings 包装。写响应计数置 0 且省略状态，计数失败返回 0 和 error。计数期间缓存被替换或天数改变也按 error 返回最新设置。

文件用严格对象，去掉两个计数字段，增加 authorizedHostId（s+ 或 null，默认 null）和 policyVersion（非负整数默认 0）。两个 last 字段默认 null。文件不存在才整体补 true、false、15。无授权的旧开启记录在读取时按关闭呈现。异机授权读时呈现关闭并附说明，未明确传 true 不能把开启中的授权转给其他主机。禁用清空授权。每次成功写补丁版本加一，摘要更新不增加版本。

### D28　关系、候选和订阅

目标为 `{hostId:I,workspaceId:I,agentId:I}`。检查输入仅目标，响应 agentRelationSchema 如下。安全归档的输入在目标上增加两个可选字段 relationStamp:J、allowRunning:b。客户端总传当前戳，服务端缺戳也须重确认。返回 `{ok:b,error?:s,needsReconfirm?:b,relation?:AgentRelation,unknown?:b}`。

```text
AgentRelation = { agentId:I, title:s, status:s, hasParent:b,
  parentAgentId:I|null, parentServerId:I|null, childCount:非负整数,
  childTitles:s[], isRunning:b, relationStamp:J }
UnarchivedCandidate = { id:I, workspaceId:I|null, title:s, status:s,
  updatedAt:s, hasParent:b, hasChildren:b }
```

扫描输入 {}，回 `{candidates:UnarchivedCandidate[],workspaceIds:I[]}`。候选按 updatedAt 字符串降序，缺时间用空串，workspaceIds 仅候选内非空去重值。批量归档收 hostId:I 和 1–20 个 `{id:I,workspaceId:I|null}`，空工作区跳过。响应 archivedIds 为 I[]，skipped、failed、unknown 均为 `{id:I,message:s}[]`。创建订阅输入 {}，事件在目标上加 parentAgentId:I、parentServerId:I|null、title:s|null。

隐藏子任务订阅输入 `{hostId:I,agentId:I}`，事件 `{items:HiddenSubagentItem[]}`。每项固定为 `{id:I,workspaceId:I|null,title:s|null,status:initializing|running|idle|closed|error,provider:s,model:s|null,createdAt:s,pendingPermissionsCount:非负整数}`。workspaceId 缺省转 null，model 优先读 runtimeInfo.model，回退 agent.model，审批数取 pendingPermissions.length。跨工作区也计数，只允许同工作区打开。

客户端注册 `hidden-subagents-pill`。用 `SettingsCard` 包裹每项一个 `SettingsAction`，label 取 `title || id.slice(0,8)`。运行、初始化或有待审批的会话均计为活跃，审批数累加。按功能清单第 5.2 节组装 label、title 和 hint。点击先核 child.workspaceId 和 layout.workspaceId 均匹配当前工作区，调用 `useWorkspaceLayout(workspaceId)` 返回对象的 `open({panelId:"paseo/agent",params:{agentId:child.id}},{intent:"reveal"})`，同步取得 tabId 后关窗，异常、无 tabId 或目标不匹配使用 `useToast().show` 的 warning 提示。

### D29　版本与更新作业

cliTargetSchema 为 codex/antigravity，下文用 T 表示。检查输入 {}，返回 `{checkedAt:s,items:CliVersionItem[]}`。启动收 `{target:T}`，查询和取消收 `{jobId:J}`。启动与查询返回同一作业结构，取消只回 `{ok:b}`。

```text
CliVersionItem = { target:T, label:s, commandPath:s, currentVersion:s|null,
  latestVersion:s|null, hasUpdate:b|null, supportsRemoteCheck:b, note?:s, error?:s }
CliUpdateJob = { jobId:J, target:T, status:running/succeeded/failed,
  beforeVersion:s|null, afterVersion:s|null, output:s, error?:s }
```

### D30　认证、登出和独立窗口

```text
CliAuthItem = {target:T,label:s,loggedIn:b,detail:s,error?:s}
CliLoginSession = {sessionId:J,target:T,mode:browser/device-code/auth-code,
  status:pending/succeeded/failed/cancelled,url:s|null,userCode:s|null,output:s,error?:s}
```

- 查询收 `{prepareCodexReset?:b,hostId?:s1…256}`，回 `{hostId?:s,codexHome?:s,codexResetToken?:s,items:CliAuthItem[],defaultWorkspaceId:s|null}`。显式预检须给主机，返回三项授权上下文及空 items、null 工作区。普通查询并行探测登录态和每页 50 条的工作区，取首个非后台、非内部、未在归档的 ID，异常或游标重复则 null。
- 登录启动收 `{target:T}`，轮询和取消收 `{sessionId:J}`，启动与轮询回 CliLoginSession，取消回 `{ok:b}`。两种工具实际会话 mode 均为 auth-code。提交收 `{sessionId:J,code:s1…4096,mode?:raw/url}`，回 `{ok:b,error?:s}`。不传 mode 时 Codex 仍解析完整 URL，Antigravity 禁止 url。
- 登出收 `{target:T,hostId?:s1…256,codexHome?:s1…32767,codexResetToken?:J}`。Codex 在运行时强制三项全部匹配。响应 `{ok:b,output:s,error?:s}`。窗口收 `{url?:s≤4096,proxyUrl?:s≤2048}`，回 `{ok:b,browserName?:s,proxyUrl?:s,fingerprintSummary?:s,error?:s}`。

### D31　额度通信

`get-cli-usage` 收 `{refresh?:b,target?:T}`，回 `{fetchedAt:s|null,rows:CliUsageRow[],error?:s}`。目标限定刷新范围，返回始终按 Codex、Antigravity 顺序提供两行。缓存全空时 fetchedAt 为 null。CLI 类型的 schema 导出用类型首字母小写再加 Schema，如 cliUsageRowSchema。

```text
CliUsageBar = {label:s,pct:n,resetText?:s|null}
CliUsageRow = {target:T,label:s,status:available/not_logged_in/not_fetched/error,
  summaryText:s,primaryPct:n|null,bars?:CliUsageBar[],resetLines?:s[],error?:s}
```

### D32　主机连接与打开目录

通过插件 server 入口的 execCommand 运行 `PASEO_CLI || "paseo"`，argv 为 `["--home",paseoHome(),"daemon","status","--json"]`，shell=false，maxBuffer 256 KiB。要求 stdout JSON 中 connectedDaemon 恰为 reachable、serverId 匹配、ownerEndpoint 或 listen 为非空白字符串。从 `@getpaseo/client/node/lean` 导入 createLeanHostClient。连接键为 JSON 数组 `[serverId,endpoint,projectless]`，projectless 默认 true。clientId 分别为 archive-cleaner-history 和 archive-cleaner-workspaces，clientType 为 cli，connectTimeoutMs 6000，reconnect.enabled=false，capabilities 设 projectless_workspaces 等于该布尔值、all_providers=true。每次检查 connected 及 getLastServerInfoMessage().serverId。断线清探测缓存，使用计数归零才启动空闲计时。

目录校验服务端用 `context.paseo.workspaces.ref(id).refresh()`，核实存在、id 匹配、archivingAt 为空且非 internal。客户端用 `paseo.workspaces.ref(reference).refresh()` 直接读 workspaceDirectory，与菜单行的 directory 核对。将菜单原值作 expectedDirectory 传至校验分支。服务端只用自身刷新的绝对 workspaceDirectory 打开，含 worktree 时不用项目根目录。客户端与服务端复用 shared/sidebar.ts 的 sameWorkspaceDirectory。非空原文相同直接通过。对 Windows 绝对盘符和 UNC 路径，仅为比较而统一斜杠、折叠重复分隔符、去尾分隔符、识别扩展路径前缀并转小写。非 Windows 主机保持精确比较。Windows 上原值拼写不同还要对 win32.normalize(expectedDirectory) 与真实目录分别 bigint stat，比对 dev 和 ino，避免误开区分大小写的同名目录。

服务端 realpath 后确认 isDirectory，校验分支要求无首尾空白并返回 verifiedDirectory。桌面拿到该值才调用 `editor.listTargets({})` 找首个 kind=file-manager，复核本机 ID 和 editor 对象身份，再 `openTarget({editorId:target.id,workspacePath:verifiedDirectory})`。路径原样传入，不加 filePath、引号或 URI 转义。缺少验证回执时提示检查版本，失败 Toast 展示最后取得的路径和错误原文，不再启动第二个窗口。启动分支 Windows 为 SystemRoot 下 explorer.exe，macOS 为 `/usr/bin/open` 传 `["-a","Finder",folder]`，Linux 用 xdg-open，其余系统拒绝。detached、忽略 stdio。spawn 后观察 1500ms，提前退出仅 0 或 Windows 1 算成功。

### D33　历史、活动字段与关系戳

`fetchAgentHistory({filter,page:{limit:200,cursor}})` 逐条取 entries[].agent。includeBackground 恒 true，includeInternal 仅 active，includeArchived 仅 all/archived，archivedOnly 仅 archived。缺 ID 或重复 ID、hasMore 非布尔、宣称还有页却无 nextCursor、重复游标一律拒绝。以 nextCursor 是否存在继续。hasActivity 逐项取真值，包括 activeTurn、nextTurnPending、pendingPermissions 非数组或非空、waitingOn、localWaitingOn、backgroundWork 下 count/runningCount/heartbeatCount 中任一。running 为状态在 closed、idle、error 之外或有活动。

检查时先查 active 历史，再 fetchAgent({agentId,timeout:4000})。目标必须匹配原工作区，排除内部项、后台项和已归档项。父身份来自 labels 的 paseo.parent-agent-id 与 paseo.parent-server-id，trim 后空则 null。按父 ID 索引未归档后代，含内部、后台和父主机不同的后代，从当前目标用 Map 按 ID 去重遍历以防循环。连目标一起按 ID 的 JS 字符串小于比较升序排列。每行生成下列数组，对 `JSON.stringify([hostId,agent.id,全部行数组])` 取 SHA-256 小写十六进制。仅改标题不改变戳。

```text
[id, workspaceId ?? null, parentServerId, parentAgentId, status, running,
 activeTurn?.turnId ?? null, nextTurnPending ?? false,
 pendingPermissions?.length ?? null, waitingOn ?? 0, localWaitingOn ?? 0,
 backgroundWork?.count ?? 0]
```

子项为有序列表去掉目标，缺标题用 ID 前八位。归档锁键为 `JSON.stringify([hostId,agentId])`，单项和批量共用。20 秒从 RPC 入口开始，同一 targets 数组共用截止点。送出 `context.paseo.agents.ref(agentId).archive()` 后校验回执 archivedAt，不以二次列表查询代替。送出后异常返回 unknown，提交前复核失败在批量路径归入 skipped。

### D34　发现索引和导入票据

- `getProvidersSnapshot().entries` 取 enabled 且 status 为 ready 的项。逐来源 `fetchRecentProviderSessions({providers:[p.provider],query,limit})`。来源页原始条数 ≥ limit 即置 hasMore，先判后过滤。providerErrors 按来源加前缀。缺 cwd 或 providerHandleId、providerId 不匹配、title 或 firstPromptPreview 含不区分大小写的 `<paseo-message` 加单词边界即排除。按返回顺序去重后按 lastActivityAt 字符串降序。标题依次取 trim 后的 title、firstPromptPreview、“未命名会话”。
- `file://` 用 fileURLToPath。仅 Windows 下斜杠加盘符和路径分隔符时移除前导斜杠，连续 %HH 序列逐段尝试 decodeURIComponent，异常保留原段，正斜杠转反斜杠。写路径禁 NUL，Windows 限盘符绝对路径或通常 UNC，拒绝设备前缀。真实键只有 Windows 转小写。展示允许 path.resolve 回退，严格模式仅忽略 ENOENT 的索引项，来源不存在仍拒绝。
- `listProjects().projects` 以 projectRootPath 建根表。fetchWorkspaces 每页 200，剔除 background、internal、archivingAt。相同真实键比 createdAt 字符串，缺值按空串，平局按 ID。把胜出的有项目工作区路径也写入根表。最长边界根决定 nested，精确工作区的 projectId 即使为 null 也覆盖根匹配。分组 id 为项目 ID 或 `"directory:"+key`，标题优先 projectCustomName、projectDisplayName，回退“未注册目录 · 末段”，directory 为项目根或行 cwd。
- 模块初始化生成 32 随机字节，HMAC-SHA256 的输入为 `JSON.stringify([hostId,e.providerId,e.providerHandleId,e.cwd,place.key,place.owner?.projectId??null,workspaceId,query??""])`，输出 hex。签入来源的原字符串 e.cwd，行 cwd 为转换后的值。提交用原 sourceQuery、limit 200 查唯一匹配，任何 providerErrors 均拒绝。先复核再写。仅无工作区且有 owner 且 nested 时 `createWorkspace({source:{kind:"directory",projectId,path:真实目录}})`。明确有 error 无 workspace 算失败。回执不清算未知。成功后全量再复核，比较时采用新工作区 ID，重算签名仍用原 workspaceId。根目录无目标时也走 newWorkspace 分支。importAgent 传 providerId、providerHandleId、真实 cwd，附 workspaceId 或 newWorkspace:true 二选一，回执看 id、provider、archivedAt 和已指定的 workspaceId。

### D35　删除记录、四态与自动停批

serialFile 以 resolve 后路径为键，Windows 转小写。JSON 用两空格缩进和末尾 LF。已删文件顶层为字符串数组，每个字符串须解析成两个非空白字符串的数组。键用原 provider 和 sessionId、nativeHandle 分别生成，按此顺序去重。追加已有键时先移除再加到尾部，截取末 5000。待核实文件为 `[{hostId,id,archivedAt,keys}]`，keys 同已删键数组。同次归档用三个字符串严格相等。先读待核实再读已删并集，缺文件视空，格式损坏拒绝操作。

1. 先占主机锁，校验时间及待核实记录。仅自动路径遇同次待核实直接跳过。精确读取均用 `fetchAgent({agentId:id,timeout:3000})`。第一快照还要求 provider 非空。占用所有来源键并确认证据文件可读，预登记替换同目标条目，再取第二快照，比对 provider 与有序 keys。
2. 未发送且本次首次登记且未中止，退出时尝试撤销预登记。已送出要保留到确认成功且来源记录落盘。`subscribeRawMessages` 只累计 agent_deleted，取 payload.agentId 和 trim 后非空的 payload.requestId。10 秒或 abort 立即结束等待，finally 清定时器、监听和订阅。删后必须精确返回 null。已确认后记账异常仍为 deleted，另返 warnings 并保留待核实。无论结果，已发送均使计数及导入索引失效。
3. 自动轮次按历史返回次序遍历，不用界面排序。未过期和内部项忽略，活动保护或已有待核实计 skipped，均不占 20 次实际尝试。策略不匹配直接退出。failed、unknown、deleted 带警告均停止，摘要含删除、跳过、失败、未知四项计数和首个停批说明。运行中再次安排首查只置 restart，结束后按 60 秒代替 6 小时安排。

### D36　客户端查询与并发键

TanStack Query 键前缀为 `["paseo-archive-cleaner",host.id,name]`，name 取 importable、archived、workflow-settings、cli-versions、cli-auth、sidebar-cli-usage。导入再追加 trim 后查询词与 limit，失效用三段前缀。批次键为 host.id 加 /import、/archive 或 /delete。选择键用 `JSON.stringify([providerId,handle])`。写入 networkMode 为 always、retry 为 false，挂载存活性由 useLive 维护。归档或删除的单项响应必须 unknown 为空，成功 ID 数加 skipped、failed 的条数恰好为 1，且该项 ID 匹配。warnings 只作成功附注。导入响应无 agentId 且无 error 或显式 unknown 均停批。挂载结束后只发布计数和未知标志。

标签快照按一次扫描内的 workspaceId 缓存。无工作区、解析异常、layout.workspaceId 不一致或任一 paseo/agent 标签缺有效字符串 agentId，即判布局未知。提交每行新建一次快照。任务键 `JSON.stringify([hostId,kind,target])`，kind 为 login/update。starts 用 Symbol 排除同时启动，轮询复核任务 ID 和 target。查询途中唤醒仅置 rerun，当前查询结束后延迟 0 再查。失效凭错误信息子串“不存在或已过期”识别。额度身份代数按 hostId 增加，并 resetQueries 到 sidebar-cli-usage。

### D37　命令、环境和作业

配置从 `config.json` 的 agents.providers[target] 取。command 仅取数组首项，提供但无有效首项时报错。环境从 process.env 开始，叠加 LANG、LC_ALL 为 en_US.UTF-8，再覆盖 provider.env。每值须为无 NUL 的字符串。Windows 键名均大写，其他平台将 HTTP_PROXY、HTTPS_PROXY、NPM_CONFIG_PREFIX、NPM_CONFIG_CACHE 统一大写。强制 NO_COLOR=1，Antigravity 还设 AGY_CLI_DISABLE_AUTO_UPDATE=true。Codex 取 CODEX_HOME，未定义才用用户主目录下 .codex。

|动作|Codex|Antigravity|
|---|---|---|
|本地探测|`--version`|`--version`|
|远端与安装|Node 执行 npm-cli.js，固定 `view @openai/codex version` 或 `install -g @openai/codex@latest`|仅 `update`|
|登录态|`login status`|`login --status`|
|授权与退出|OAuth，退出用 `logout`|`login --no-browser`，退出用 `logout`|
|额度|HTTPS GET|`-p /usage --output-format json`|

优先用当前正名 node 或 node.exe，再搜进程 PATH 绝对目录。npm 脚本依次查 Node 同目录下 node_modules/npm/bin/npm-cli.js、上级 lib/node_modules/npm/bin/npm-cli.js、同目录 npm 解析后的 npm-cli.js。Codex JS 可在命令目录或其 cli 子目录的 node_modules/@openai/codex/bin/codex.js。显式前缀优先，推断前缀末段为 cli 才尝试相邻已存在的 npm-cache。禁把卷根设为安装或缓存目录。

本地版本合并 stdout、stderr，远端只用 stdout。取首个可选 v 加三段数字及可选连字符预发布段，忽略构建元数据。数字段按数值，数字先于文本，文本按 JS 字符串次序，等前缀短预发布段在前，正式版在后。登录探测要求退出码 0 且两路输出不匹配 not logged in 或 not signed in，忽略大小写。更新重复启动同一 running 来源返回已有快照，取消更新终态 failed，取消已终止任务回 ok=false。输出保留末 256 KiB，去 ANSI，遮盖 URL、Bearer、Authorization、token/password/secret/api_key 所在凭据片段以及 sk-、npm_ 形式值。

### D38　授权与网络协议

- 授权端为 `https://auth.openai.com/oauth/authorize`，换票端为 `https://auth.openai.com/oauth/token`。公开 client_id 为 `app_EMoamEEZ73f0CkXaXp7hrann`，redirect_uri 为 `http://127.0.0.1:1455/auth/callback`。verifier 和 state 分别用 32、24 随机字节转 base64url。response_type=code，code_challenge 为 verifier 的 SHA-256 转 base64url，code_challenge_method=S256。scope 为 `openid profile email offline_access api.connectors.read api.connectors.invoke`，id_token_add_organizations 与 codex_cli_simplified_flow 均为 true，originator 为 codex_cli_rs。
- 手动完整 URL 限 HTTP、127.0.0.1 或 localhost、端口 1455、精确 /auth/callback 路径加查询，无片段。整体至多 4096，拒绝 ASCII 0–32 和 127。所有参数名唯一，state 按第 6 节核验。code 只允许英数、下划线、点、波浪号和连字符。拒绝回调须有非空 error 且完全没有 code。自动入口还要求唯一 Host、无 transfer-encoding、正文长度零。监听 headersTimeout 5 秒、requestTimeout 10 秒、socket 25 秒，有序关闭 1500ms 后强关。固定 HTML 成功 200、失败 400。
- 换票 POST 表单 grant_type=authorization_code、code、redirect_uri、client_id、code_verifier，须 2xx 且非空字符串 access_token。auth.json 根写 auth_mode=chatgpt、OPENAI_API_KEY=null、tokens、last_refresh ISO。tokens 写 id_token、access_token、refresh_token、oauth_provenance（issuer 为授权站根地址，client_id 同上）。缺失的 ID 与刷新令牌用空串。依次从 ID 和访问令牌的 `https://api.openai.com/auth` 声明取 chatgpt_account_id、chatgpt_user_id，用户 ID 可再回退 ID 令牌 sub。有值才写 account_id、login_owner_id。重读配置、复核目录身份和会话后同目录同步 rename。
- HTTPS 代理仅 http/https、根路径、无查询或片段。环境代理可将解码后的用户名密码组成 Basic Proxy-Authorization，仅发给代理。CONNECT 使用 agent:false，要求 200 且 head 为空。交接原始 socket 后释放 connectReq 引用。直连和隧道的 https.request 均传 `agent: false as const`、目标 servername、`ALPNProtocols: ["http/1.1"]` 和 rejectUnauthorized:true，隧道另传 socket。Node 24 的一次性 Agent 不走请求选项里的 createConnection，不要组合使用。仅在代理 GET 的首次连接或 TLS 握手超过 4000ms，或 secureConnect 前发生 ECONNRESET、ETIMEDOUT 时，以剩余预算重建一次隧道。代理拒绝、证书错误、取消、已完成握手、POST 都不重试。收到完整 end 且 complete 为真才成功。统一清定时器和取消监听、销毁响应、请求、TLS 与代理连接。错误详情只用固定脱敏文案或 HTTP 状态码。独立窗口另按第 6.3 节拒绝带凭据的代理。
- Antigravity 的 stdout 和 stderr 各保留去 ANSI 后最多 8192 字符的未完成行，提取不超过 8192 字符且无空白、引号或尖括号的 HTTPS 链接。检测到链接后的分隔符或等待满 8 秒就结束初始等待。提交禁 ASCII 0–31、127 和纯空白，trim 后加系统 EOL。进入 exchanging 就清 url，写成功后仍以进程 close 退出码为准。两来源终态统一清会话敏感字段。

### D39　重置与临时浏览器目录

目录身份取 bigint 的 dev、ino、birthtimeNs 以冒号连接，根和所有非卷根祖先均查 lstat、realpath。路径不允许首尾空白、控制字符、点路径段，Windows 只接受本地盘符绝对路径。Paseo 主目录、Node 可执行目录、SystemRoot、ProgramFiles 两种目录、ProgramData 及非 Windows 的 /etc、/usr、/bin、/sbin、/System、/var/lib 双向禁止包含。用户主目录、临时根、cwd、项目和全部工作区路径禁止等于清理目录或被清理目录包含。原值与规范路径均查。工作区含内部、后台，每页 200，分页异常拒绝。

弱标志为 sessions 或 archived_sessions 目录、history.jsonl 或 installation_id 文件。强标志为 state_数字.sqlite、.codex-global-state.json 或有效 auth.json。后者须普通文件、单硬链接、≤1 MiB、JSON 可读，含 tokens.access_token、OPENAI_API_KEY 或 auth_mode=chatgpt 之一才算强标志。标志文件名忽略大小写。专用目录命名规则见第 6.2 节。直属链接和特殊文件预检即拒绝。

只有一个有效 grant，用 32 字节随机值的 base64url，过期判定为 expires ≤ now。匹配后在获取登出操作锁前消耗。登出前逐个检查**当前仍存在**的直属条目是否同预检身份，不要求旧集合等长，新增和替换均拒绝。登出后以执行前复核结果为基线，每个条目检查根身份、条目身份、非链接与真实路径，目录才递归，force=false。单项异常累加，可继续下一项。主机或根校验失败停止。仅退出码 0 且清理无失败时整体 ok=true。

浏览器查找依次为本地应用数据下 Chromium、ProgramFiles(x86) 和 ProgramFiles 下 Edge。仅找到 Chrome 时报告不支持。代理端口范围 1–65535，扩展目录含逗号拒绝。MV3 扩展名 Session Isolation、版本 1.0.0，content_scripts 在所有 URL、所有 frame 的 document_start 以 MAIN 执行 fingerprint.js。启动观察 300ms。标记文件为 `{sessionId,pid,createdAt}`，目录名须 UUID v4，文件非链接、单硬链接、≤1024 字节，pid 为 1 至 2147483647 的整数，createdAt 为正且非未来的安全整数毫秒。目录 UID 可取时须匹配。仅探测 PID 返回 ESRCH 才确认已退出，关窗后延迟 1 秒清理，抛错后分别延迟 2、3、4、5 秒重试，归属不明不删。

### D40　窗口计算与缓存

Codex 从 auth.json 的 tokens 取 access_token 和可选 account_id，请求 `https://chatgpt.com/backend-api/wham/usage`，传 Bearer 和可选 ChatGPT-Account-Id。文件缺失或缺访问令牌算未登录，其他读错算错误，401/403 算登录过期。取 rate_limit.primary_window 与 secondary_window，筛有限且在 0–100 的 used_percent，四舍五入。按 limit_window_seconds 升序，缺值排后。无有效时长标“额度”，≤6 小时标 5h、≤36 小时标 24h、≤10 天标 7d，其他 30d。reset_at 秒乘 1000。

Antigravity 退出码非零且 stderr 匹配未登录提示时直接归为未登录。其他情况从 stdout 首个左花括号到末个右花括号解析 JSON。取 command.data.groups[].buckets[]，remaining_fraction 须为 0–1 有限数字。小写 id 依次回退 name、组名、空串。以 `JSON.stringify([id,小写window或空串])` 去重。用 id 加窗口识别 3p 与时长，按 5h、day/24h、week/wk/7d、month/30d、其他稳定排序，未知标签取窗口或名称或“额度”的前八字符。第三方加“3P ”前缀。已用为 round((1−remaining_fraction)×100)。存在 Gemini（ID 或组名包含 gemini）才筛至 Gemini 或已用大于 0 的第三方，否则保留所有有效桶。取前三项后再求 primaryPct 最大值，reset_time 用 Date.parse。

重置时间按 daemon 本地时区输出“今天 HH:mm”或“MM-DD HH:mm”。差值 ≤60 秒省略倒计时，否则总分钟四舍五入，依次输出天和可选小时、小时和可选分、仅分，末尾加“后”并包中文括号。无有效窗口仍是 available，bars 和 resetLines 为空数组。缓存写入更新 fetchedAt，失效某来源同时移除其 pending 与缓存，仅全部为空才清时间。

## 10. 复原与核验

**从零盲测读到这里为止。** 第 1–9 节和另两份文档用于独立实现。核验业务行为时先锁定实现，再查下方附录。若任务要求原样交付 1.1.0，可以直接按相对路径还原附录。两种方式的结果分开报告。文件摘要不能证明界面效果、第三方服务或权限环境可用。

### 基准范围

下方按文件折叠列出 56 个 UTF-8 无 BOM 的文本文件，含 5 个根文件、6 个共享模块、20 个服务端模块、25 个客户端模块。除用户可见行为外，保留完整 Zod 声明、回调 HTML、SVG、样式、作业输出、扩展脚本及各端错误分支，方便精确核验。未纳入安装产物、锁文件、测试套件、运行时数据或凭据。第 8 节测试命令只适用于另备相应测试资产的环境。

每段 `file` 注释按顺序给出相对路径、原换行、字节数和 SHA-256。五个波浪号围栏之间的内容包括最后一个换行。逐字复原时先按 LF 读取本文，再按标注还原。LF 表示全部换行用 LF，LF-finalCRLF 表示仅最后一个换行用 CRLF，禁止额外 trim、格式化或替换占位符。整组摘要为按附录顺序逐行拼接 `摘要 + 两个空格 + 相对路径 + LF` 后对 UTF-8 字节取 SHA-256，值为 `2df0efc88c8d5340258cb4f137c0e217aa5168cb24ce58fe3c21dc956be7a6f1`。更新版本时需同步正文、基准和摘要。

在三份文档所在目录用 Node 24 的 ES 模块模式运行下段，可在内存生成相对路径到 Buffer 的 files 映射并检查完整性。只解析文本，不执行其中的插件。需要落盘时只写入另建的空目录，保留相对层次。

```js
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const sha = bytes => createHash("sha256").update(bytes).digest("hex")
const doc = readFileSync("IMPLEMENTATION_PLAN.md", "utf8").replace(/\r\n/g, "\n")
const pattern = /^<!-- file ([\w./-]+) (LF|LF-finalCRLF) (\d+) ([a-f0-9]{64}) -->\n~~~~~(?:json|ts|tsx)\n([\s\S]*?\n)~~~~~$/gm
const files = new Map()
let inventory = ""
for (const [, path, eol, size, digest, body] of doc.matchAll(pattern)) {
  if (files.has(path) || path.split("/").some(p => !p || p === "." || p === "..")) throw Error(path)
  const bytes = Buffer.from(eol === "LF" ? body : body.slice(0, -1) + "\r\n")
  if (bytes.length !== Number(size) || sha(bytes) !== digest) throw Error(path)
  files.set(path, bytes)
  inventory += digest + "  " + path + "\n"
}
if (files.size !== 56 || sha(inventory) !== "2df0efc88c8d5340258cb4f137c0e217aa5168cb24ce58fe3c21dc956be7a6f1") throw Error("文件集不匹配")
console.log(files.size, sha(inventory))
```

### 附录 · 1.1.0 各文件基准

#### 根目录（5）

<details>
<summary><code>paseo-plugin.json</code> · 100 B · LF-finalCRLF</summary>

<!-- file paseo-plugin.json LF-finalCRLF 100 761f588721b6be6ae9a15ec7e85e1b2250234ae0d6b322893a781509540e61bd -->
~~~~~json
{
  "id": "archive-cleaner",
  "name": "拓展功能",
  "requirements": { "paseo": ">=0.22.3" }
}
~~~~~

</details>

<details>
<summary><code>package.json</code> · 577 B · LF-finalCRLF</summary>

<!-- file package.json LF-finalCRLF 577 607a2f79d122b6417a4b1775c440a3360041819cb3c41f216decca06c0b09807 -->
~~~~~json
{
  "name": "paseo-archive-cleaner",
  "private": true,
  "type": "module",
  "version": "1.1.0",
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "node --test \"tests/*.test.mjs\"",
    "test:browser": "node tests/sidebar-browser.mjs"
  },
  "dependencies": {
    "@getpaseo/client": "0.22.3"
  },
  "devDependencies": {
    "@getpaseo/plugin": "0.22.3",
    "@tanstack/react-query": "^5.90.11",
    "@types/node": "^24.0.0",
    "@types/react": "~19.2.0",
    "react": "19.1.0",
    "react-native": "0.81.5",
    "typescript": "^5.9.3",
    "zod": "^4.4.3"
  }
}
~~~~~

</details>

<details>
<summary><code>tsconfig.json</code> · 376 B · LF</summary>

<!-- file tsconfig.json LF 376 e5c1772f1a6e53721c4d859dcf2e65ca3955e10f6853366896fc3ab58e21dc92 -->
~~~~~json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023"],
    "types": ["react", "node"],
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "esModuleInterop": true
  },
  "include": ["index.*.ts", "index.*.tsx", "client/**/*", "server/**/*", "shared/**/*"]
}
~~~~~

</details>

<details>
<summary><code>index.client.tsx</code> · 3997 B · LF</summary>

<!-- file index.client.tsx LF 3997 985473e3b74679a90be20883b2518d37bdffc7e82307137e07c591bbcba6af24 -->
~~~~~tsx
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AgentArchivePill } from "./client/agent-archive-pill";
import { ExtensionsScreen } from "./client/extensions-screen";
import { HiddenSubagentsPill } from "./client/hidden-subagents-pill";
import { ProjectPinnedSidebarView } from "./client/project-pinned-sidebar-view";
import { SidebarUsageCard } from "./client/sidebar-usage-card";
import { subagentCreated } from "./shared/workflow";

function ExtensionsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Blocks"
      active={currentScreen?.screenId === "extensions"}
      onPress={() => openScreen({ screenId: "extensions" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const resolveLayout = (id: string) => client.workspaceLayout(id);

  const removeScreen = client.addScreen({
    id: "extensions",
    title: "拓展功能",
    Component: props => <ExtensionsScreen {...props} resolveLayout={resolveLayout} />,
  });
  const removeItem = client.addSidebarHeaderItem({
    id: "extensions",
    title: "拓展功能",
    Component: ExtensionsItem,
  });
  const removeUsageCard = client.addSidebarFooterItem({
    id: "cli-usage",
    title: "额度已用",
    Component: SidebarUsageCard,
  });
  const removeArchivePill = client.addComposerPillItem({
    id: "agent-archive-pill",
    title: "关闭并归档",
    Component: AgentArchivePill,
  });
  const removeHiddenPill = client.addComposerPillItem({
    id: "hidden-subagents-pill",
    title: "隐藏子任务",
    Component: HiddenSubagentsPill,
  });
  const removeProjectPinnedView = client.addSidebarView({
    id: "project-pinned-mobile",
    title: "项目内置顶",
    Component: ProjectPinnedSidebarView,
  });

  // Auto-open interactive Paseo subagents as a new background tab in the window
  // where the parent agent tab is currently open.
  const limit = 500;
  const opened = new Set<string>();
  const pending = new Map<string, ReturnType<typeof setTimeout> | null>();
  let disposed = false;
  const unsubscribeSubagents = client.subscribe(subagentCreated, {}, event => {
    const { hostId, workspaceId, agentId, parentAgentId, parentServerId } = event;
    if (disposed || parentServerId && parentServerId !== hostId || agentId === parentAgentId) return;
    const key = JSON.stringify([hostId, workspaceId, agentId]);
    if (opened.has(key) || pending.has(key) || pending.size >= limit) return;
    const tryOpen = async (attempt: number) => {
      pending.set(key, null);
      try {
        const { self } = await client.paseo.hosts.list();
        if (disposed || self.serverId !== hostId) return;
        const layout = resolveLayout(workspaceId);
        if (layout.workspaceId !== workspaceId) return;
        const tabs = layout.get().tabs;
        const hasAgent = (id: string) => tabs.some(t => t.panelId === "paseo/agent" && t.params.agentId === id);
        if (hasAgent(agentId) || (hasAgent(parentAgentId) &&
            layout.open({ panelId: "paseo/agent", params: { agentId } }, { intent: "background" }).tabId)) {
          if (opened.size >= limit) opened.delete(opened.values().next().value!);
          opened.add(key);
          return;
        }
      } catch {
        // Layout and host discovery can be temporarily unavailable at creation.
      } finally {
        pending.delete(key);
      }
      if (!disposed && attempt < 3) {
        pending.set(key, setTimeout(() => void tryOpen(attempt + 1), 500));
      }
    };
    void tryOpen(0);
  });

  return () => {
    disposed = true;
    for (const timer of pending.values()) if (timer) clearTimeout(timer);
    pending.clear();
    opened.clear();
    unsubscribeSubagents();
    removeProjectPinnedView();
    removeHiddenPill();
    removeArchivePill();
    removeUsageCard();
    removeItem();
    removeScreen();
  };
}
~~~~~

</details>

<details>
<summary><code>index.server.ts</code> · 1903 B · LF-finalCRLF</summary>

<!-- file index.server.ts LF-finalCRLF 1903 61a2d3946698fff2e1eede1b627d63be510a86004a8eb1a1b1448b7a8d0c2730 -->
~~~~~ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openWorkspaceFolder, setWorkspaceReadState, sidebarHostSettings } from "./shared/sidebar";
import { registerArchiveDeletion } from "./server/archive-delete";
import { registerPolicy } from "./server/cleanup-policy";
import { registerCliTools } from "./server/cli";
import { registerHiddenSubagents } from "./server/hidden-subagents";
import { applyWorkspaceReadState, hostPool, withHostClient } from "./server/host-client";
import { registerImports } from "./server/import";
import { Lifecycle } from "./server/lifecycle";
import { showWorkspaceFolder } from "./server/open-workspace-folder";
import { registerWorkflowTools } from "./server/workflow";

export default function register(server: PluginServerContext) {
  const life = new Lifecycle();
  server.registerSettings(sidebarHostSettings);
  server.handle(openWorkspaceFolder, (input, context) => life.track(showWorkspaceFolder(input, context, life.signal)));
  server.handle(setWorkspaceReadState, async (input, context) => {
    const changed = await withHostClient(context, client => applyWorkspaceReadState(client, input, life.signal), input.hostId);
    return changed ? { ok: true, changed } as const : { ok: true } as const;
  });
  const invalidateImports = registerImports(server, life.signal);
  const invalidate = registerPolicy(server, life, invalidateImports);
  registerArchiveDeletion(server, life.signal, invalidate);
  const cleanupCli = registerCliTools(server);
  const cleanupWorkflow = registerWorkflowTools(server, life, invalidate);
  registerHiddenSubagents(server, life);
  let closing: Promise<void> | undefined;
  return () => {
    if (!closing) {
      cleanupWorkflow();
      invalidate();
      life.track(hostPool.dispose());
      closing = Promise.all([life.dispose(), cleanupCli()]).then(() => {});
    }
    return closing;
  };
}
~~~~~

</details>

#### shared（6）

<details>
<summary><code>shared/archive.ts</code> · 983 B · LF-finalCRLF</summary>

<!-- file shared/archive.ts LF-finalCRLF 983 83c855612198b54e69afc695bb250dadff29b5704655cfb3c1b20499b88a7bda -->
~~~~~ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const archiveInstant = z.iso.datetime({ offset: true }).refine(value => Date.parse(value) > 0);
const archiveKey = z.object({ id: z.string().min(1).max(512), archivedAt: z.string().min(1).max(64) });
const archiveRow = archiveKey.extend({ title: z.string() });
const itemNotice = z.object({ id: z.string(), message: z.string() });

export const listArchived = defineRpc({
  name: "list-archived",
  input: z.object({}),
  output: z.object({ sessions: z.array(archiveRow) }),
});

export const deleteArchived = defineRpc({
  name: "delete-archived",
  input: z.object({
    hostId: z.string().min(1).max(512),
    sessions: z.array(archiveKey.extend({ archivedAt: archiveInstant })).length(1),
  }),
  output: z.object({
    deletedIds: z.array(z.string()),
    skipped: z.array(itemNotice),
    failed: z.array(itemNotice),
    unknown: z.array(itemNotice),
    warnings: z.array(itemNotice),
  }),
});
~~~~~

</details>

<details>
<summary><code>shared/cli.ts</code> · 5354 B · LF-finalCRLF</summary>

<!-- file shared/cli.ts LF-finalCRLF 5354 e9de547b9fe2f3f6b0bacf916f2b3376c22ceec8e182f307ac41dc1cf94004c1 -->
~~~~~ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const cliTargetSchema = z.enum(["codex", "antigravity"]);
export type CliTarget = z.infer<typeof cliTargetSchema>;

export const cliVersionItemSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  commandPath: z.string(),
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  hasUpdate: z.boolean().nullable(),
  supportsRemoteCheck: z.boolean(),
  note: z.string().optional(),
  error: z.string().optional(),
});
export type CliVersionItem = z.infer<typeof cliVersionItemSchema>;

export const checkCliVersions = defineRpc({
  name: "check-cli-versions",
  input: z.object({}),
  output: z.object({
    checkedAt: z.string(),
    items: z.array(cliVersionItemSchema),
  }),
});

export const cliUpdateJobSchema = z.object({
  jobId: z.string().min(1).max(128),
  target: cliTargetSchema,
  status: z.enum(["running", "succeeded", "failed"]),
  beforeVersion: z.string().nullable(),
  afterVersion: z.string().nullable(),
  output: z.string(),
  error: z.string().optional(),
});
export type CliUpdateJob = z.infer<typeof cliUpdateJobSchema>;

export const startCliUpdate = defineRpc({
  name: "start-cli-update",
  input: z.object({
    target: cliTargetSchema,
  }),
  output: cliUpdateJobSchema,
});

export const pollCliUpdate = defineRpc({
  name: "poll-cli-update",
  input: z.object({
    jobId: z.string().min(1).max(128),
  }),
  output: cliUpdateJobSchema,
});

export const cancelCliUpdate = defineRpc({
  name: "cancel-cli-update",
  input: z.object({
    jobId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const cliAuthItemSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  loggedIn: z.boolean(),
  detail: z.string(),
  error: z.string().optional(),
});
export type CliAuthItem = z.infer<typeof cliAuthItemSchema>;

export const getCliAuthStatus = defineRpc({
  name: "get-cli-auth-status",
  input: z.object({
    prepareCodexReset: z.boolean().optional(),
    hostId: z.string().min(1).max(256).optional(),
  }),
  output: z.object({
    hostId: z.string().optional(),
    codexHome: z.string().optional(),
    codexResetToken: z.string().optional(),
    items: z.array(cliAuthItemSchema),
    defaultWorkspaceId: z.string().nullable(),
  }),
});

export const cliLoginSessionSchema = z.object({
  sessionId: z.string().min(1).max(128),
  target: cliTargetSchema,
  mode: z.enum(["browser", "device-code", "auth-code"]),
  status: z.enum(["pending", "succeeded", "failed", "cancelled"]),
  url: z.string().nullable(),
  userCode: z.string().nullable(),
  output: z.string(),
  error: z.string().optional(),
});
export type CliLoginSession = z.infer<typeof cliLoginSessionSchema>;

export const startCliLogin = defineRpc({
  name: "start-cli-login",
  input: z.object({
    target: cliTargetSchema,
  }),
  output: cliLoginSessionSchema,
});

export const pollCliLogin = defineRpc({
  name: "poll-cli-login",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: cliLoginSessionSchema,
});

export const submitCliLoginCode = defineRpc({
  name: "submit-cli-login-code",
  input: z.object({
    sessionId: z.string().min(1).max(128),
    code: z.string().min(1).max(4096),
    mode: z.enum(["raw", "url"]).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const cancelCliLogin = defineRpc({
  name: "cancel-cli-login",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const logoutCli = defineRpc({
  name: "logout-cli",
  input: z.object({
    hostId: z.string().min(1).max(256).optional(),
    codexHome: z.string().min(1).max(32767).optional(),
    codexResetToken: z.string().min(1).max(128).optional(),
    target: cliTargetSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    output: z.string(),
    error: z.string().optional(),
  }),
});

export const openCleanBrowser = defineRpc({
  name: "open-clean-browser",
  input: z.object({
    url: z.string().max(4096).optional(),
    proxyUrl: z.string().max(2048).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    browserName: z.string().optional(),
    proxyUrl: z.string().optional(),
    fingerprintSummary: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const cliUsageBarSchema = z.object({
  label: z.string(),
  pct: z.number(),
  resetText: z.string().nullable().optional(),
});
export type CliUsageBar = z.infer<typeof cliUsageBarSchema>;

export const cliUsageRowSchema = z.object({
  target: cliTargetSchema,
  label: z.string(),
  status: z.enum(["available", "not_logged_in", "not_fetched", "error"]),
  summaryText: z.string(),
  primaryPct: z.number().nullable(),
  bars: z.array(cliUsageBarSchema).optional(),
  resetLines: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type CliUsageRow = z.infer<typeof cliUsageRowSchema>;

export const getCliUsage = defineRpc({
  name: "get-cli-usage",
  input: z.object({
    refresh: z.boolean().optional(),
    target: cliTargetSchema.optional(),
  }),
  output: z.object({
    fetchedAt: z.string().nullable(),
    rows: z.array(cliUsageRowSchema),
    error: z.string().optional(),
  }),
});
~~~~~

</details>

<details>
<summary><code>shared/hidden-subagents.ts</code> · 678 B · LF</summary>

<!-- file shared/hidden-subagents.ts LF 678 029ec0f7523fd70a90e2af32b120b31004004382e711ef69df189c8c08a05b2a -->
~~~~~ts
import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(512);
const item = z.object({
  id,
  workspaceId: id.nullable(),
  title: z.string().nullable(),
  status: z.enum(["initializing", "running", "idle", "closed", "error"]),
  provider: z.string(),
  model: z.string().nullable(),
  createdAt: z.string(),
  pendingPermissionsCount: z.number().int().nonnegative(),
});
export type HiddenSubagentItem = z.infer<typeof item>;

export const hiddenSubagentsChanged = defineSubscription({
  name: "hidden-subagents-changed",
  input: z.object({ hostId: id, agentId: id }),
  event: z.object({ items: z.array(item) }),
});
~~~~~

</details>

<details>
<summary><code>shared/import.ts</code> · 1288 B · LF-finalCRLF</summary>

<!-- file shared/import.ts LF-finalCRLF 1288 825ddf6744b3fe4db3475be06c60e9c2c4d2a8d3e992505140cc02c3671fa945 -->
~~~~~ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const target = z.object({
  providerId: z.string().min(1).max(512),
  sourceQuery: z.string().max(4096).optional(),
  discoveryToken: z.string().min(1).max(128),
  handle: z.string().min(1).max(4096),
  cwd: z.string().min(1).max(32768),
  workspaceId: z.string().min(1).nullable(),
});
const candidate = target.extend({
  providerLabel: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});
const project = z.object({
  id: z.string(),
  title: z.string(),
  directory: z.string().nullable(),
  sessions: z.array(candidate),
});
export type ImportCandidate = z.infer<typeof candidate>;
export type ImportProject = z.infer<typeof project>;

export const listImportable = defineRpc({
  name: "list-importable",
  input: z.object({ limit: z.number().int().min(1).max(200), query: z.string().max(4096).optional(), refresh: z.boolean().optional() }),
  output: z.object({ groups: z.array(project), hasMore: z.boolean(), errors: z.array(z.string()) }),
});

export const importSession = defineRpc({
  name: "import-session",
  input: target.extend({ hostId: z.string().min(1).max(512) }),
  output: z.object({ agentId: z.string().nullable(), error: z.string().optional(), unknown: z.boolean().optional() }),
});
~~~~~

</details>

<details>
<summary><code>shared/sidebar.ts</code> · 4116 B · LF</summary>

<!-- file shared/sidebar.ts LF 4116 92be287b2a357f2a7f708ff4b5ae145b047230542514bba1c79bb4a23fb04728 -->
~~~~~ts
import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const workspace = z.object({ hostId: z.string().min(1), workspaceId: z.string().min(1) });
const success = z.object({ ok: z.literal(true) });

// Only for comparing the sidebar snapshot with the daemon's directory.
// Never send this key to the file manager or use it as a filesystem path.
function windowsDirectoryKey(value: string) {
  const path = value.replace(/\\/g, "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  if (!/^(?:[a-z]:\/|\/\/[^./?][^/]*\/[^/])/i.test(path)) return;
  return path.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "");
}

export function sameWorkspaceDirectory(current: string, expected: string, allowWindows = true) {
  if (!current || !expected) return false;
  if (current === expected) return true;
  if (!allowWindows) return false;
  const key = windowsDirectoryKey(current);
  return key !== undefined && key === windowsDirectoryKey(expected);
}

export const openWorkspaceFolder = defineRpc({
  name: "open-workspace-folder",
  // An older launcher must reject a validation-only request, never open a window.
  input: z.union([
    z.object({ hostId: workspace.shape.hostId, validateWorkspaceId: workspace.shape.workspaceId,
      expectedDirectory: z.string().min(1) }).strict(),
    workspace.strict(),
  ]),
  output: success.extend({ verifiedDirectory: z.string().min(1).optional() }),
});

const readEvent = z.object({
  expectedStatus: z.enum(["needs_input", "failed", "running", "waiting", "attention", "done"]),
  expectedStatusEnteredAt: z.string().nullable(),
  expectedLastUserMessageAt: z.string().nullable().optional(),
});

export const setWorkspaceReadState = defineRpc({
  name: "set-workspace-read-state",
  input: workspace.extend({
    unread: z.boolean(),
    ...readEvent.partial().shape,
  }),
  // A second click may precede the workspace subscription's update.
  output: success.extend({ changed: readEvent.optional() }),
});

const keys = z.array(z.string());
const rowItems = z.object({
  branch: z.boolean().default(false),
  project: z.boolean().default(false),
  host: z.boolean().default(true),
  changeRequest: z.boolean().default(true),
  services: z.boolean().default(true),
  waitingCount: z.boolean().default(true),
  heartbeats: z.boolean().default(true),
});

// Keep the original ids and version. Reading a v1 document fills only missing
// fields, including a partially stored set of row preferences.
export const sidebarDeviceSettings = defineSettings({
  id: "mobile-project-pinned-sidebar",
  scope: "device",
  version: 1,
  schema: z.object({
    collapsedProjectKeys: keys.default([]),
    collapsedSections: keys.default([]),
    selectedProjectKeys: keys.default([]),
    selectedHostIds: keys.default([]),
    groupMode: z.enum(["project", "status", "none"]).default("project"),
    // Start this view in the requested manual mode, using creation time until the first drop.
    workspaceSort: z.enum(["manual", "created", "lastPrompt", "status", "statusChange"]).default("manual"),
    titleSource: z.enum(["title", "branch"]).default("title"),
    rowItems: rowItems.default(rowItems.parse({})),
    checksDisplay: z.enum(["iconAndText", "icon", "none"]).default("iconAndText"),
    trailing: z.enum(["timestamp", "diff", "none"]).default("timestamp"),
    showBackground: z.boolean().default(false),
    // Match overrides to the status transition, so a later turn is never marked read by an old click.
    unread: z.record(z.string(), z.string()).default({}),
    read: z.record(z.string(), z.string()).default({}),
  }),
});
export type SidebarDevice = z.infer<typeof sidebarDeviceSettings.schema>;

export const sidebarHostSettings = defineSettings({
  id: "project-pinned-sidebar-order",
  scope: "host",
  version: 1,
  schema: z.object({
    projectOrder: keys.default([]),
    workspaceOrderByProject: z.record(z.string(), keys).default({}),
    pinnedOrderByProject: z.record(z.string(), keys).default({}),
  }),
});
export type SidebarHost = z.infer<typeof sidebarHostSettings.schema>;
~~~~~

</details>

<details>
<summary><code>shared/workflow.ts</code> · 3318 B · LF-finalCRLF</summary>

<!-- file shared/workflow.ts LF-finalCRLF 3318 5340246341b06f0d0fffa671f0285944dc2357b6584df337cb0c9f1477d8fbc7 -->
~~~~~ts
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(512);
const target = z.object({ hostId: id, workspaceId: id, agentId: id });
const notice = z.object({ id, message: z.string() });

export const workflowSettingsSchema = z.object({
  autoOpenSubagentTab: z.boolean(),
  autoCleanArchivedEnabled: z.boolean(),
  autoCleanArchivedDays: z.number().int().min(1).max(365),
  expiredArchivedCount: z.number().int().min(0),
  expiredCountStatus: z.enum(["ok", "error"]).optional(),
  lastAutoCleanAt: z.string().nullable(),
  lastAutoCleanSummary: z.string().nullable(),
});
export type WorkflowSettings = z.infer<typeof workflowSettingsSchema>;

export const getWorkflowSettings = defineRpc({
  name: "get-workflow-settings",
  input: z.object({ refresh: z.boolean().optional() }),
  output: workflowSettingsSchema,
});

export const updateWorkflowSettings = defineRpc({
  name: "update-workflow-settings",
  input: z.object({
    hostId: id,
    autoOpenSubagentTab: z.boolean().optional(),
    autoCleanArchivedEnabled: z.boolean().optional(),
    autoCleanArchivedDays: z.number().int().min(1).max(365).optional(),
  }),
  output: workflowSettingsSchema,
});

export const agentRelationSchema = z.object({
  agentId: id,
  title: z.string(),
  status: z.string(),
  hasParent: z.boolean(),
  parentAgentId: id.nullable(),
  parentServerId: id.nullable(),
  childCount: z.number().int().min(0),
  childTitles: z.array(z.string()),
  isRunning: z.boolean(),
  relationStamp: z.string().min(1).max(128),
});
export type AgentRelation = z.infer<typeof agentRelationSchema>;

export const inspectAgentRelation = defineRpc({
  name: "inspect-agent-relation",
  input: target,
  output: agentRelationSchema,
});

export const archiveAgentSafely = defineRpc({
  name: "archive-agent-safely",
  input: target.extend({
    allowRunning: z.boolean().optional(),
    relationStamp: agentRelationSchema.shape.relationStamp.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    needsReconfirm: z.boolean().optional(),
    relation: agentRelationSchema.optional(),
    unknown: z.boolean().optional(),
  }),
});

export const unarchivedCandidateSchema = z.object({
  id,
  workspaceId: id.nullable(),
  title: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  hasParent: z.boolean(),
  hasChildren: z.boolean(),
});
export type UnarchivedCandidate = z.infer<typeof unarchivedCandidateSchema>;

export const listUnarchivedCandidates = defineRpc({
  name: "list-unarchived-candidates",
  input: z.object({}),
  output: z.object({
    candidates: z.array(unarchivedCandidateSchema),
    workspaceIds: z.array(id),
  }),
});

export const batchArchiveAgents = defineRpc({
  name: "batch-archive-agents",
  input: z.object({
    hostId: id,
    targets: z.array(z.object({ id, workspaceId: id.nullable() })).min(1).max(20),
  }),
  output: z.object({
    archivedIds: z.array(id),
    skipped: z.array(notice),
    failed: z.array(notice),
    unknown: z.array(notice),
  }),
});

export const subagentCreated = defineSubscription({
  name: "subagent-created",
  input: z.object({}),
  event: target.extend({
    parentAgentId: id,
    parentServerId: id.nullable(),
    title: z.string().nullable(),
  }),
});
~~~~~

</details>

#### server（20）

<details>
<summary><code>server/agent-history.ts</code> · 2066 B · LF-finalCRLF</summary>

<!-- file server/agent-history.ts LF-finalCRLF 2066 ba7a1b7ac16e0321f5c644c75ed21a99c690047c6867ae49882daed517a2d59a -->
~~~~~ts
import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import { assertActive } from "./host-client";
import { archiveInstant } from "../shared/archive";

export function validTimestamp(t: unknown): t is string {
  return typeof t === "string" && archiveInstant.safeParse(t).success && Date.parse(t) <= Date.now();
}

export function hasActivity(agent: PaseoAgent) {
  const work = agent.backgroundWork;
  return !!(agent.activeTurn || agent.nextTurnPending ||
    !Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length ||
    agent.waitingOn || agent.localWaitingOn || work?.count || work?.runningCount || work?.heartbeatCount);
}

// The regular directory omits unavailable providers. Do not use it to prove
// that a provider handle or a child no longer exists.
export async function history(
  client: DaemonClientCore,
  scope: "all" | "archived" | "active",
  signal: AbortSignal,
): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    assertActive(signal);
    const page = await client.fetchAgentHistory({
      filter: {
        includeBackground: true, includeInternal: scope === "active",
        includeArchived: scope !== "active", archivedOnly: scope === "archived",
      },
      page: { limit: 200, cursor },
    });
    assertActive(signal);
    for (const { agent } of page.entries) {
      if (!agent.id || seen.has(agent.id)) throw new Error("历史分页已变化，请刷新。");
      seen.add(agent.id);
      if (scope === "active" ? !agent.archivedAt : scope === "all" || !!agent.archivedAt) agents.push(agent);
    }
    const next = page.pageInfo.nextCursor;
    if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !next) || (next && cursors.has(next))) throw new Error("历史分页不完整。");
    if (next) cursors.add(next);
    cursor = next ?? undefined;
  } while (cursor);
  return agents;
}
~~~~~

</details>

<details>
<summary><code>server/archive-delete.ts</code> · 7065 B · LF-finalCRLF</summary>

<!-- file server/archive-delete.ts LF-finalCRLF 7065 bbae8886850c2f667e421bd87513fb058ceec74bf300ed2e435771dadb0dbbc2 -->
~~~~~ts
import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { deleteArchived, listArchived } from "../shared/archive";
import { hasActivity, history, validTimestamp } from "./agent-history";
import {
  agentHandleKeys, claimHandles, loadDeletedHandles, loadPendingDeletes, markPending,
  recordDeletedHandles, sameTarget, type PendingDelete,
} from "./deleted-handles";
import { assertActive, assertHost, withHostClient } from "./host-client";

type Target = Omit<PendingDelete, "keys">;
type Outcome = {
  state: "deleted" | "skipped" | "failed" | "unknown";
  message: string;
};
const skip = (message: string): Outcome => ({ state: "skipped", message });
const busyHosts = new Set<string>();

export function canDelete(agent: PaseoAgent, target: Target) {
  return agent.id === target.id && !agent.internal && !!agent.provider &&
    validTimestamp(agent.archivedAt) && agent.archivedAt === target.archivedAt &&
    ["closed", "idle", "error"].includes(agent.status) && !hasActivity(agent);
}

// 0.22.3 CLI's agentIds are the IDs passed to deleteAgent after it resolves.
// deleteAgent itself awaits an agent_deleted matching its requestId. Check
// that very reply's full ID too. Only one deletion may own this socket.
export async function deleteWithReceipt(client: DaemonClientCore, id: string, signal: AbortSignal) {
  let replies = 0;
  let confirmed = false;
  const unsubscribe = client.subscribeRawMessages(message => {
    if (message.type !== "agent_deleted") return;
    replies++;
    confirmed = message.payload.agentId === id && !!message.payload.requestId?.trim();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  try {
    assertActive(signal);
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("未收到删除回执。"));
      timer = setTimeout(abort, 10_000);
      signal.addEventListener("abort", abort, { once: true });
    });
    await Promise.race([client.deleteAgent(id), interrupted]);
    if (replies !== 1 || !confirmed) throw new Error("删除回执不匹配。");
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    unsubscribe();
  }
}

export async function deleteOne(
  client: DaemonClientCore,
  target: Target,
  signal: AbortSignal,
  invalidate: () => void,
  checkPolicy?: () => Promise<boolean>,
  deadline = Infinity,
): Promise<Outcome> {
  const { hostId, id } = target;
  if (busyHosts.has(hostId)) return skip("本机已有删除任务，已跳过。");
  busyHosts.add(hostId);
  let release: (() => void) | undefined;
  let submitted = false;
  let reserved: PendingDelete | undefined;
  let acknowledged = false;
  try {
    assertActive(signal);
    assertHost(client, hostId);
    if (!validTimestamp(target.archivedAt)) return skip("归档时间无效。");
    const prior = (await loadPendingDeletes()).find(p => sameTarget(p, target));
    if (prior && checkPolicy) return skip("上次删除结果未知，请人工核实。");
    const first = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    if (!first || !canDelete(first.agent, target)) return skip("目标不可见、归档已变化或存在活动任务。");
    const keys = agentHandleKeys(first.agent);
    release = claimHandles(keys);
    if (!release) return skip("同一来源会话正在操作。");
    // Fail closed on unreadable records. Persist intent before sending, so
    // a crash, unload or lost acknowledgement cannot cause an automatic retry.
    await loadDeletedHandles();
    const row = { ...target, keys };
    await markPending(row, true, signal);
    if (!prior) reserved = row;
    const fresh = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    if (!fresh || !canDelete(fresh.agent, target) || first.agent.provider !== fresh.agent.provider ||
        JSON.stringify(keys) !== JSON.stringify(agentHandleKeys(fresh.agent))) {
      return skip("目标或来源已变化，已取消删除。");
    }
    if (checkPolicy && !await checkPolicy()) return skip("自动清理策略已变化。");
    assertActive(signal);
    assertHost(client, hostId);
    if (Date.now() >= deadline) return skip("主机核验耗时过长，请刷新后核实。");
    submitted = true;
    await deleteWithReceipt(client, id, signal);
    assertActive(signal);
    assertHost(client, hostId);
    const after = await client.fetchAgent({ agentId: id, timeout: 3_000 });
    assertHost(client, hostId);
    if (after !== null) throw new Error("删后核验未通过。");
    acknowledged = true;
    await recordDeletedHandles(keys, signal);
    await markPending(row, false, signal);
    return { state: "deleted", message: "" };
  } catch (error) {
    if (acknowledged) return { state: "deleted", message: "已删除，但来源记录未完成保存，已保留待核实记录。" };
    if (submitted) return { state: "unknown", message: "删除结果未知，已停止后续提交。请刷新后人工核实。" };
    return { state: "failed", message: error instanceof Error ? error.message : "删除前核验失败。" };
  } finally {
    if (reserved && !submitted && !signal.aborted) {
      await markPending(reserved, false, signal).catch(() => {
        console.warn("无法撤销删除预登记，将保留记录以阻止自动重试。");
      });
    }
    if (submitted) invalidate();
    release?.();
    busyHosts.delete(hostId);
  }
}

export async function archivedRows(client: DaemonClientCore, signal: AbortSignal) {
  const rows = await history(client, "archived", signal);
  return rows.flatMap(agent => !agent.internal && agent.archivedAt
    ? [{ id: agent.id, title: agent.title || "未命名会话", archivedAt: agent.archivedAt }]
    : []).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
}

export function registerArchiveDeletion(server: PluginServerContext, signal: AbortSignal, invalidate: () => void) {
  server.handle(listArchived, (_, context) => withHostClient(context, async client => ({
    sessions: await archivedRows(client, signal),
  })));
  server.handle(deleteArchived, async ({ hostId, sessions }, context) => {
    const result: RpcOutput<typeof deleteArchived> = { deletedIds: [], skipped: [], failed: [], unknown: [], warnings: [] };
    const { id, archivedAt } = sessions[0];
    const deadline = Date.now() + 15_000;
    try {
      const { state, message } = await withHostClient(context,
        client => deleteOne(client, { hostId, id, archivedAt }, signal, invalidate, undefined, deadline), hostId);
      if (state === "deleted") {
        result.deletedIds.push(id);
        if (message) result.warnings.push({ id, message });
      } else result[state].push({ id, message });
    } catch {
      result.failed.push({ id, message: "未通过主机核验，未提交删除。" });
    }
    return result;
  });
}
~~~~~

</details>

<details>
<summary><code>server/atomic-json.ts</code> · 1629 B · LF-finalCRLF</summary>

<!-- file server/atomic-json.ts LF-finalCRLF 1629 66f0ae156f68d0901c3df77a1c024eaed58d4b2f3f1fc4f78fadc40e9452ebab -->
~~~~~ts
import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";

const queues = new Map<string, Promise<void>>();

// Hold the queue through read, mutation and rename, including error cleanup.
export async function serialFile<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => {}, () => {});
  queues.set(key, tail);
  try {
    return await result;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function replaceJson(file: string, data: unknown, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("插件已停用。");
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      if (signal?.aborted) throw new Error("插件已停用。");
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (signal?.aborted) throw new Error("插件已停用。");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}
~~~~~

</details>

<details>
<summary><code>server/clean-browser.ts</code> · 24177 B · LF-finalCRLF</summary>

<!-- file server/clean-browser.ts LF-finalCRLF 24177 577b6bb0eae9b91751b62fad10c9f41fa07db51bb1e7a22a4ff3884fc0872c19 -->
~~~~~ts
import { spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import * as net from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { assertActive, Lifecycle } from "./lifecycle";

const SESSIONS_ROOT_NAME = "paseo-clean-sessions";
const SESSION_META_FILE = ".paseo-session.json";
const PROXY_CHECK_TIMEOUT_MS = 1_500;
const SPAWN_SETTLE_MS = 300;
const MAX_URL_LENGTH = 4096;

export interface CleanBrowserFingerprint {
  seedHex: string;
  screenWidth: number;
  screenHeight: number;
  windowWidth: number;
  windowHeight: number;
  hardwareConcurrency: number;
  deviceMemory: number;
  webglVendor: string;
  webglRenderer: string;
  gpuShortName: string;
  language: string;
  languages: string[];
  summary: string;
}

const SCREEN_PROFILES: ReadonlyArray<readonly [number, number]> = [
  [1920, 1080],
  [1600, 900],
  [1536, 864],
  [1440, 900],
  [1366, 768],
  [1280, 800],
];

const CPU_CORES = [4, 6, 8, 12, 16] as const;
const DEVICE_MEMORIES = [4, 8] as const;

const GPU_PROFILES: ReadonlyArray<{
  vendor: string;
  renderer: string;
  shortName: string;
}> = [
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 3060",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 4060",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RTX 4070",
  },
  {
    vendor: "Google Inc. (NVIDIA)",
    renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "GTX 1660S",
  },
  {
    vendor: "Google Inc. (AMD)",
    renderer: "ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "RX 6600",
  },
  {
    vendor: "Google Inc. (Intel)",
    renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
    shortName: "Iris Xe",
  },
];

function pick<T>(items: readonly T[]): T {
  return items[randomInt(0, items.length)];
}

export function generateFreshFingerprint(): CleanBrowserFingerprint {
  const seedHex = randomBytes(16).toString("hex");
  const [screenWidth, screenHeight] = pick(SCREEN_PROFILES);
  const windowWidth = Math.max(960, screenWidth - randomInt(70, 170));
  const windowHeight = Math.max(640, screenHeight - randomInt(60, 130));
  const hardwareConcurrency = pick(CPU_CORES);
  const deviceMemory = pick(DEVICE_MEMORIES);
  const gpu = pick(GPU_PROFILES);
  const language = "en-US";
  const languages = ["en-US", "en"];

  return {
    seedHex,
    screenWidth,
    screenHeight,
    windowWidth,
    windowHeight,
    hardwareConcurrency,
    deviceMemory,
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    gpuShortName: gpu.shortName,
    language,
    languages,
    summary: `${screenWidth}×${screenHeight} · ${hardwareConcurrency}核 · ${deviceMemory}GB · ${gpu.shortName} · ${language}`,
  };
}

function buildFingerprintInjectScript(fp: CleanBrowserFingerprint): string {
  const cfg = JSON.stringify({
    seedHex: fp.seedHex,
    screenWidth: fp.screenWidth,
    screenHeight: fp.screenHeight,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    webglVendor: fp.webglVendor,
    webglRenderer: fp.webglRenderer,
    language: fp.language,
    languages: fp.languages,
  });

  return `(() => {
  if (window.__paseoCleanFpApplied) return;
  try {
    Object.defineProperty(window, "__paseoCleanFpApplied", { value: true, enumerable: false });
  } catch {
    return;
  }

  const CFG = ${cfg};

  function xmur3(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return () => {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return (h ^= h >>> 16) >>> 0;
    };
  }
  const seedFn = xmur3(CFG.seedHex);
  const sessionSalt = seedFn();
  const rectJitterX = ((seedFn() % 2001) - 1000) * 1e-7;
  const rectJitterY = ((seedFn() % 2001) - 1000) * 1e-7;

  function defineGetter(target, prop, value) {
    try {
      Object.defineProperty(target, prop, {
        get() { return value; },
        configurable: true,
        enumerable: true,
      });
    } catch {}
  }

  // 1. Navigator hardware & locale properties
  const navProto = Object.getPrototypeOf(navigator) || Navigator.prototype;
  defineGetter(navProto, "hardwareConcurrency", CFG.hardwareConcurrency);
  defineGetter(navProto, "deviceMemory", CFG.deviceMemory);
  defineGetter(navProto, "language", CFG.language);
  defineGetter(navProto, "languages", Object.freeze(CFG.languages.slice()));

  // 2. Screen dimensions (coherent desktop profile)
  const scrProto = Object.getPrototypeOf(screen) || Screen.prototype;
  defineGetter(scrProto, "width", CFG.screenWidth);
  defineGetter(scrProto, "height", CFG.screenHeight);
  defineGetter(scrProto, "availWidth", CFG.screenWidth);
  defineGetter(scrProto, "availHeight", Math.max(600, CFG.screenHeight - 40));
  defineGetter(scrProto, "colorDepth", 24);
  defineGetter(scrProto, "pixelDepth", 24);

  // 3. Canvas 2D deterministic subtle pixel noise (never initializes 2d context on WebGL/blank canvases)
  function applyCanvasNoise(imageData) {
    if (!imageData || !(imageData.data instanceof Uint8ClampedArray)) return;
    const data = imageData.data;
    const len = data.length;
    if (len < 16) return;
    const step = Math.max(4, Math.floor(len / 64) * 4);
    for (let i = 0; i < len; i += step) {
      if (data[i + 3] === 0) continue;
      const delta = ((sessionSalt + i) & 1) === 0 ? 1 : -1;
      const channel = (i >> 2) % 3;
      const v = data[i + channel];
      data[i + channel] = v === 0 ? 1 : v === 255 ? 254 : v + delta;
    }
  }

  try {
    const twoDCanvases = new WeakSet();
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value: function getContext(type) {
        const ctx = origGetContext.apply(this, arguments);
        if (ctx && String(type).toLowerCase() === "2d") {
          twoDCanvases.add(this);
        }
        return ctx;
      },
      writable: true,
      configurable: true,
    });

    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    Object.defineProperty(CanvasRenderingContext2D.prototype, "getImageData", {
      value: function getImageData() {
        const res = origGetImageData.apply(this, arguments);
        try { applyCanvasNoise(res); } catch {}
        return res;
      },
      writable: true,
      configurable: true,
    });

    const cloneNoisy2DCanvas = (canvas) => {
      if (!twoDCanvases.has(canvas)) return null;
      const w = canvas.width;
      const h = canvas.height;
      if (!w || !h || w > 4096 || h > 4096) return null;
      const copy = document.createElement("canvas");
      copy.width = w;
      copy.height = h;
      const cctx = origGetContext.call(copy, "2d");
      if (!cctx) return null;
      cctx.drawImage(canvas, 0, 0);
      const img = origGetImageData.call(cctx, 0, 0, w, h);
      applyCanvasNoise(img);
      cctx.putImageData(img, 0, 0);
      return copy;
    };

    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
      value: function toDataURL() {
        try {
          const copy = cloneNoisy2DCanvas(this);
          if (copy) return origToDataURL.apply(copy, arguments);
        } catch {}
        return origToDataURL.apply(this, arguments);
      },
      writable: true,
      configurable: true,
    });

    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", {
      value: function toBlob() {
        try {
          const copy = cloneNoisy2DCanvas(this);
          if (copy) return origToBlob.apply(copy, arguments);
        } catch {}
        return origToBlob.apply(this, arguments);
      },
      writable: true,
      configurable: true,
    });
  } catch {}

  // 4. WebGL / WebGL2 vendor & renderer strings (read-only metadata only, no pixel buffer mutation)
  function patchWebGL(Ctor) {
    if (!Ctor || !Ctor.prototype) return;
    try {
      const origGetParameter = Ctor.prototype.getParameter;
      Object.defineProperty(Ctor.prototype, "getParameter", {
        value: function getParameter(param) {
          if (param === 37445) return CFG.webglVendor;
          if (param === 37446) return CFG.webglRenderer;
          return origGetParameter.apply(this, arguments);
        },
        writable: true,
        configurable: true,
      });
    } catch {}
  }
  patchWebGL(window.WebGLRenderingContext);
  patchWebGL(window.WebGL2RenderingContext);

  // 5. ClientRects consistent subtle deterministic sub-pixel jitter
  try {
    const jitterRect = (r) => {
      if (!r || (r.width === 0 && r.height === 0)) return r;
      return new DOMRect(r.x + rectJitterX, r.y + rectJitterY, r.width, r.height);
    };
    const origGetRect = Element.prototype.getBoundingClientRect;
    Object.defineProperty(Element.prototype, "getBoundingClientRect", {
      value: function getBoundingClientRect() {
        return jitterRect(origGetRect.call(this));
      },
      writable: true,
      configurable: true,
    });

    const origGetClientRects = Element.prototype.getClientRects;
    Object.defineProperty(Element.prototype, "getClientRects", {
      value: function getClientRects() {
        const list = origGetClientRects.call(this);
        if (!list || list.length === 0) return list;
        const arr = [];
        for (let i = 0; i < list.length; i++) {
          arr.push(jitterRect(list[i]));
        }
        arr.item = (idx) => arr[idx] ?? null;
        return arr;
      },
      writable: true,
      configurable: true,
    });
  } catch {}
})();
`;
}

export function findChromiumBrowser(): {
  path: string;
  name: string;
  supportsLoadExtension: boolean;
} | null {
  const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = [
    {
      path: join(localApp, "Chromium", "Application", "chrome.exe"),
      name: "Chromium",
      supportsLoadExtension: true,
    },
    {
      path: join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      name: "Edge",
      supportsLoadExtension: true,
    },
    {
      path: join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      name: "Edge",
      supportsLoadExtension: true,
    },
    {
      path: join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
    {
      path: join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
    {
      path: join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
      name: "Chrome",
      supportsLoadExtension: false,
    },
  ];
  for (const c of candidates) {
    try {
      if (isAbsolute(c.path) && lstatSync(c.path).isFile() && !relative(c.path, realpathSync(c.path))) return c;
    } catch { /* Try the next known installation. */ }
  }
  return null;
}

export interface ValidatedProxy {
  canonicalUrl: string;
  host: string;
  port: number;
  protocol: "http:" | "https:" | "socks5:";
}

export function validateProxyUrl(raw: string): ValidatedProxy {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:https?|socks5):\/\/(?:\[[\da-f:]+\]|[\w.-]+)(?::\d+)?\/?$/i.test(trimmed)) {
    throw new Error("代理地址包含非法字符。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("代理地址格式无效。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "socks5:") {
    throw new Error("代理仅支持 http://、https://、socks5:// 协议。");
  }
  if (parsed.username || parsed.password) {
    throw new Error("为避免凭据泄露，不支持在代理地址中内嵌用户名或密码。");
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("代理地址不能包含路径、查询参数或锚点。");
  }
  const portNum = Number(parsed.port || (parsed.protocol === "http:" ? 80 : parsed.protocol === "https:" ? 443 : 0));
  if (!parsed.hostname || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("代理地址必须包含有效的主机与端口。");
  }
  const canonicalUrl = `${parsed.protocol}//${parsed.hostname}:${portNum}`;
  return {
    canonicalUrl,
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: portNum,
    protocol: parsed.protocol,
  };
}

export function validateLaunchUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "about:blank";
  if (trimmed.length > MAX_URL_LENGTH || /[\r\n\0]/.test(trimmed)) {
    throw new Error("链接过长或包含非法控制字符。");
  }
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("无效的链接地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持 http/https 链接。");
  }
  if (parsed.username || parsed.password) {
    throw new Error("不支持在网址中内嵌用户名或密码。");
  }
  return parsed.toString();
}

function checkProxyReachable(host: string, port: number, life: Lifecycle): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const stop = () => done(false);
    const cancel = life.later(PROXY_CHECK_TIMEOUT_MS, stop);
    function done(ok: boolean) {
      cancel();
      life.signal.removeEventListener("abort", stop);
      socket.destroy();
      resolve(ok);
    }
    life.signal.addEventListener("abort", stop, { once: true });
    socket.once("connect", () => done(true));
    socket.once("error", stop);
  });
}

const sessionName = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

async function ownedDir(path: string) {
  const info = await lstat(path, { bigint: true });
  const uid = process.getuid?.();
  if (!isAbsolute(path) || !info.isDirectory() || info.isSymbolicLink() ||
      (uid !== undefined && info.uid !== BigInt(uid)) || relative(path, await realpath(path))) {
    throw new Error("临时目录归属不明或包含链接。");
  }
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

function confirmedDead(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
}

interface Marker { pid: number; createdAt: number; sessionId: string }

async function readMarker(directory: string, name: string) {
  const file = join(directory, SESSION_META_FILE);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 || stat.nlink !== 1) return null;
  const meta = JSON.parse(await readFile(file, "utf8")) as Marker;
  if (meta?.sessionId !== name || !Number.isSafeInteger(meta.pid) || meta.pid < 1 || meta.pid > 0x7fffffff ||
      !Number.isSafeInteger(meta.createdAt) || meta.createdAt < 1 || meta.createdAt > Date.now()) return null;
  return meta;
}

async function removeSession(root: string, name: string, life: Lifecycle, expected?: Marker) {
  if (life.disposed || !sessionName.test(name)) return;
  const rootId = await ownedDir(root);
  const path = join(root, name);
  const id = await ownedDir(path);
  const marker = await readMarker(path, name);
  if (!marker || (expected && (marker.createdAt !== expected.createdAt || marker.pid !== expected.pid))) return;
  if (rootId !== await ownedDir(root) || id !== await ownedDir(path) || life.disposed || !confirmedDead(marker.pid)) return;
  await rm(path, { recursive: true, force: false });
}

type LaunchResult = {
  ok: boolean; browserName?: string; proxyUrl?: string; fingerprintSummary?: string; error?: string;
};

export class CleanBrowserManager {
  private readonly sessionsRoot = join(tmpdir(), SESSIONS_ROOT_NAME);
  private readonly life = new Lifecycle();

  constructor() {
    this.life.track(this.sweepDeadSessionDirs());
  }

  private async sweepDeadSessionDirs() {
    try {
      await ownedDir(this.sessionsRoot);
      for (const name of await readdir(this.sessionsRoot)) {
        if (this.life.disposed) return;
        // Malformed, unknown and still-active profiles are left untouched.
        await removeSession(this.sessionsRoot, name, this.life).catch(() => {});
      }
    } catch { /* No trusted sessions directory. */ }
  }

  private scheduleCleanup(marker: Marker, attempt = 1) {
    if (this.life.disposed || attempt > 5) return;
    this.life.later(1000 * attempt, () => {
      this.life.track(removeSession(this.sessionsRoot, marker.sessionId, this.life, marker)
        .catch(() => this.scheduleCleanup(marker, attempt + 1)));
    });
  }

  launch(options: { url?: string; proxyUrl: string }): Promise<LaunchResult> {
    return this.life.track(this.start(options).catch(() => ({
      ok: false, error: this.life.disposed ? "插件已卸载。" : "无法安全启动浏览器。",
    })));
  }

  private async start(options: { url?: string; proxyUrl: string }): Promise<LaunchResult> {
    const check = () => assertActive(this.life.signal);
    check();
    let targetUrl: string;
    let proxy: ValidatedProxy;
    try {
      targetUrl = validateLaunchUrl(options.url);
      proxy = validateProxyUrl(options.proxyUrl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "代理或网址无效。" };
    }
    const browser = findChromiumBrowser();
    if (!browser) {
      return {
        ok: false,
        error: "未在本机找到 Chromium / Edge / Chrome 浏览器，请先安装或手动复制链接打开。",
      };
    }
    if (!browser.supportsLoadExtension) {
      return {
        ok: false,
        error: `检测到 ${browser.name}（新版本已移除 --load-extension），请安装 Chromium 以启用独立指纹隔离。`,
      };
    }

    const reachable = await checkProxyReachable(proxy.host, proxy.port, this.life);
    assertActive(this.life.signal);
    if (!reachable) {
      return {
        ok: false,
        error: `代理 ${proxy.canonicalUrl} 当前不可达，请先启动代理后再打开纯净浏览器（已拒绝直连）。`,
      };
    }

    const fp = generateFreshFingerprint();
    const sessionId = randomUUID();
    const baseDir = join(this.sessionsRoot, sessionId);
    const profileDir = join(baseDir, "profile");
    const extDir = join(baseDir, "ext");
    if (extDir.includes(",")) {
      return {
        ok: false,
        error: "临时目录路径包含逗号，无法安全加载指纹隔离扩展。",
      };
    }

    const controller = new AbortController();
    try {
      await mkdir(this.sessionsRoot, { recursive: true, mode: 0o700 });
      check();
      const rootId = await ownedDir(this.sessionsRoot);
      check();
      await mkdir(baseDir, { mode: 0o700 });
      check();
      const id = await ownedDir(baseDir);
      check();
      await mkdir(profileDir, { mode: 0o700 });
      check();
      await mkdir(extDir, { mode: 0o700 });
      check();
      const manifest = {
        manifest_version: 3,
        name: "Session Isolation",
        version: "1.0.0",
        content_scripts: [
          {
            matches: ["<all_urls>"],
            js: ["fingerprint.js"],
            run_at: "document_start",
            all_frames: true,
            world: "MAIN",
          },
        ],
      };
      for (const [file, data] of [["manifest.json", JSON.stringify(manifest)], ["fingerprint.js", buildFingerprintInjectScript(fp)]]) {
        const path = join(extDir, file);
        await writeFile(path, data, { flag: "wx", mode: 0o600 });
        check();
        if (await readFile(path, "utf8") !== data) throw new Error("扩展文件校验失败。");
        check();
      }
      if (await ownedDir(this.sessionsRoot) !== rootId || await ownedDir(baseDir) !== id) throw new Error("临时目录已变化。");
      await ownedDir(profileDir);
      await ownedDir(extDir);
      check();
      const hostExcludes =
        proxy.host === "127.0.0.1"
          ? "EXCLUDE 127.0.0.1"
          : `EXCLUDE 127.0.0.1 , EXCLUDE ${proxy.host}`;

      const args = [
        `--user-data-dir=${profileDir}`,
        `--load-extension=${extDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--no-pings",
        "--disable-gpu-shader-disk-cache",
        "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,InterestFeedContentSuggestions,Translate",
        `--lang=${fp.language}`,
        `--window-size=${fp.windowWidth},${fp.windowHeight}`,
        `--proxy-server=${proxy.canonicalUrl}`,
        "--proxy-bypass-list=localhost;127.0.0.1;::1",
        `--host-resolver-rules=MAP * ~NOTFOUND , ${hostExcludes}`,
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--enforce-webrtc-ip-permission-check",
        "--new-window",
        targetUrl,
      ];
      const child = spawn(browser.path, args, { stdio: "ignore", windowsHide: false, shell: false });
      const gone = this.life.ownChild(child, controller.signal);
      let exited = false;
      let marker: Marker | undefined;
      const onGone = () => {
        if (exited) return;
        exited = true;
        if (marker) this.scheduleCleanup(marker);
      };
      child.once("exit", onGone);
      child.once("close", onGone);
      child.once("error", onGone);
      check();
      const verifyLive = () => {
        check();
        if (exited || child.exitCode != null || child.signalCode != null || !child.pid) throw new Error("浏览器提前退出。");
      };
      verifyLive();
      const metadata = { sessionId, pid: child.pid!, createdAt: Date.now() };
      await writeFile(join(baseDir, SESSION_META_FILE), JSON.stringify(metadata), { flag: "wx", mode: 0o600 });
      marker = metadata;
      if (exited) this.scheduleCleanup(marker);
      verifyLive();
      const recorded = await readMarker(baseDir, sessionId);
      if (recorded?.pid !== metadata.pid || recorded.createdAt !== metadata.createdAt) throw new Error("标记验证失败。");
      verifyLive();
      await new Promise<void>(resolve => {
        const stop = this.life.later(SPAWN_SETTLE_MS, finish);
        const signal = this.life.signal;
        function finish() { stop(); signal.removeEventListener("abort", finish); resolve(); }
        signal.addEventListener("abort", finish, { once: true });
        void gone.then(finish);
      });
      verifyLive();
      return { ok: true, browserName: browser.name, proxyUrl: proxy.canonicalUrl, fingerprintSummary: fp.summary };
    } catch {
      // Never remove a directory with no trustworthy marker. If metadata was
      // persisted, the next safe sweep can reclaim the profile after unload.
      controller.abort();
      return { ok: false, error: "浏览器启动失败、进程提前退出或隔离目录无法验证。" };
    }
  }

  dispose() { return this.life.dispose(); }
}
~~~~~

</details>

<details>
<summary><code>server/cleanup-policy.ts</code> · 8834 B · LF-finalCRLF</summary>

<!-- file server/cleanup-policy.ts LF-finalCRLF 8834 d75eca6bc439b20edc8cd76da9556697683b437a63213967f7dbe090512ebe0f -->
~~~~~ts
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { join } from "node:path";
import { z } from "zod";
import { getWorkflowSettings, updateWorkflowSettings, workflowSettingsSchema, type WorkflowSettings } from "../shared/workflow";
import { history, validTimestamp } from "./agent-history";
import { canDelete, deleteOne } from "./archive-delete";
import { readJson, replaceJson, serialFile } from "./atomic-json";
import { loadPendingDeletes, sameTarget } from "./deleted-handles";
import { assertActive, assertHost, currentHost, hostPool, paseoHome } from "./host-client";
import type { Lifecycle } from "./lifecycle";

const policySchema = workflowSettingsSchema.omit({ expiredArchivedCount: true, expiredCountStatus: true }).extend({
  lastAutoCleanAt: z.string().nullable().default(null),
  lastAutoCleanSummary: z.string().nullable().default(null),
  policyVersion: z.number().int().min(0).default(0),
  authorizedHostId: z.string().min(1).nullable().default(null),
}).strict();
type Policy = z.infer<typeof policySchema>;
const defaults: Policy = {
  autoOpenSubagentTab: true, autoCleanArchivedEnabled: false, autoCleanArchivedDays: 15,
  authorizedHostId: null, policyVersion: 0, lastAutoCleanAt: null, lastAutoCleanSummary: null,
};
const file = () => join(paseoHome(), "archive-cleaner-settings.json");

async function readPolicy(path: string): Promise<Policy> {
  try {
    const data = await readJson(path);
    if (data === undefined) return { ...defaults };
    const policy = policySchema.parse(data);
    if (policy.autoCleanArchivedEnabled && !policy.authorizedHostId) {
      // Legacy settings lack a verified host. Only explicit opt-in can bind one.
      policy.autoCleanArchivedEnabled = false;
      policy.lastAutoCleanSummary = "请在当前主机上重新启用自动清理以确认授权。";
    }
    return policy;
  } catch {
    throw new Error("自动清理设置损坏或不可读，已停止清理。请检查 archive-cleaner-settings.json。");
  }
}

export function loadPolicy() {
  const path = file();
  return serialFile(path, () => readPolicy(path));
}

export function updatePolicy(patch: RpcInput<typeof updateWorkflowSettings>, signal: AbortSignal) {
  const path = file();
  return serialFile(path, async () => {
    const old = await readPolicy(path);
    const { hostId, ...changes } = patch;
    const enabled = changes.autoCleanArchivedEnabled ?? old.autoCleanArchivedEnabled;
    if (enabled && changes.autoCleanArchivedEnabled !== true && old.authorizedHostId !== hostId) {
      throw new Error("自动清理授权主机已改变，请先重新确认。");
    }
    const next = policySchema.parse({
      ...old, ...changes, authorizedHostId: enabled ? hostId : null,
      policyVersion: old.policyVersion + 1,
    });
    await replaceJson(path, next, signal);
    return next;
  });
}

function matches(a: Policy, b: Policy) {
  return a.autoCleanArchivedEnabled && b.autoCleanArchivedEnabled && !!a.authorizedHostId &&
    a.authorizedHostId === b.authorizedHostId && a.policyVersion === b.policyVersion &&
    a.autoCleanArchivedDays === b.autoCleanArchivedDays;
}

async function summarize(policy: Policy, summary: string, signal: AbortSignal) {
  const path = file();
  await serialFile(path, async () => {
    const fresh = await readPolicy(path);
    if (!matches(policy, fresh)) return;
    await replaceJson(path, { ...fresh, lastAutoCleanAt: new Date().toISOString(), lastAutoCleanSummary: summary }, signal);
  });
}

function expired(at: unknown, days: number): at is string {
  return validTimestamp(at) && Date.parse(at) <= Date.now() - days * 86_400_000;
}

export async function cleanPass(client: DaemonClientCore, policy: Policy, signal: AbortSignal, invalidate: () => void) {
  const hostId = policy.authorizedHostId;
  if (!hostId || !policy.autoCleanArchivedEnabled) return;
  assertHost(client, hostId);
  const [rows, pending] = await Promise.all([history(client, "archived", signal), loadPendingDeletes()]);
  const days = policy.autoCleanArchivedDays;
  const totals = { deleted: 0, skipped: 0, failed: 0, unknown: 0 };
  const notes: string[] = [];
  let attempted = 0;
  for (const agent of rows) {
    assertActive(signal);
    if (attempted === 20) break;
    if (!expired(agent.archivedAt, days) || agent.internal) continue;
    const target = { id: agent.id, archivedAt: agent.archivedAt, hostId };
    if (!canDelete(agent, target) || pending.some(p => sameTarget(p, target))) {
      totals.skipped++;
      continue;
    }
    const check = async () => {
      const latest = await loadPolicy();
      return !signal.aborted && matches(policy, latest) && expired(target.archivedAt, latest.autoCleanArchivedDays);
    };
    if (!await check()) return;
    attempted++;
    const outcome = await deleteOne(client, target, signal, invalidate, check);
    totals[outcome.state]++;
    if (outcome.state === "unknown" || outcome.state === "failed" || (outcome.state === "deleted" && outcome.message)) {
      notes.push(outcome.message);
      break;
    }
  }
  await summarize(policy, [
    `超 ${days} 天归档已删除 ${totals.deleted} 条，跳过 ${totals.skipped} 条，失败 ${totals.failed} 条，未知 ${totals.unknown} 条`,
    ...notes,
  ].join("。"), signal);
}

type Count = Pick<WorkflowSettings, "expiredArchivedCount" | "expiredCountStatus">;

export function registerPolicy(server: PluginServerContext, life: Lifecycle, invalidateImports: () => void) {
  const { signal } = life;
  let count: { key: string; until: number; value: Promise<Count> } | undefined;
  const invalidate = () => { count = undefined; invalidateImports(); };
  let cancel: (() => void) | undefined;
  let running = false;
  let restart = false;
  function schedule(delay = 60_000) {
    if (signal.aborted) return;
    if (running) { restart = true; return; }
    cancel?.();
    cancel = life.later(delay, () => { void life.track(run()); });
  }
  async function run() {
    if (signal.aborted || running) return;
    running = true;
    try {
      const policy = await loadPolicy();
      if (!policy.autoCleanArchivedEnabled || !policy.authorizedHostId || signal.aborted) return;
      try {
        await hostPool.run(policy.authorizedHostId, client => cleanPass(client, policy, signal, invalidate));
      } catch {
        if (!signal.aborted) await summarize(policy, "清理未完成，请核实主机连接、策略及删除记录。", signal);
      }
    } catch (error) {
      if (!signal.aborted) console.warn(error instanceof Error ? error.message : "自动清理失败。");
    } finally {
      running = false;
      if (!signal.aborted) schedule(restart ? 60_000 : 6 * 60 * 60 * 1000);
      restart = false;
    }
  }
  schedule();

  function present(policy: Policy, hostId: string, counts: Count): WorkflowSettings {
    const { policyVersion, authorizedHostId, ...publicSettings } = policy;
    if (authorizedHostId && authorizedHostId !== hostId) {
      publicSettings.autoCleanArchivedEnabled = false;
      publicSettings.lastAutoCleanSummary = "当前主机未获自动清理授权。";
    }
    return { ...publicSettings, ...counts };
  }
  server.handle(getWorkflowSettings, async ({ refresh }, context) => {
    const [policy, hostId] = await Promise.all([loadPolicy(), currentHost(context)]);
    const days = policy.autoCleanArchivedDays;
    const key = JSON.stringify([hostId, days]);
    if (refresh || !count || count.key !== key || count.until < Date.now()) {
      const value = hostPool.run(hostId, async client => {
        const rows = await history(client, "archived", signal);
        const total = rows.filter(a => !a.internal && expired(a.archivedAt, days)).length;
        return { expiredArchivedCount: total, expiredCountStatus: "ok" } as const;
      }).catch(() => ({ expiredArchivedCount: 0, expiredCountStatus: "error" } as const));
      count = { key, until: Date.now() + 15_000, value };
    }
    const current = count;
    const counts = await current.value;
    const latest = await loadPolicy();
    if (current !== count || latest.autoCleanArchivedDays !== days) {
      return present(latest, hostId, { expiredCountStatus: "error", expiredArchivedCount: 0 });
    }
    return present(latest, hostId, counts);
  });
  server.handle(updateWorkflowSettings, async (patch, context) => {
    const hostId = await currentHost(context, patch.hostId);
    const next = await updatePolicy(patch, signal);
    count = undefined;
    if (patch.autoCleanArchivedEnabled) schedule();
    // The client refetches the count independently after a settings write.
    return present(next, hostId, { expiredArchivedCount: 0 });
  });
  return invalidate;
}
~~~~~

</details>

<details>
<summary><code>server/cli.ts</code> · 1293 B · LF-finalCRLF</summary>

<!-- file server/cli.ts LF-finalCRLF 1293 b77f8275a7bdc57c77225fc99fcdafd700fb3dd190935ecf5b5acaeb165d802f -->
~~~~~ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { openCleanBrowser } from "../shared/cli";
import { CleanBrowserManager } from "./clean-browser";
import { registerAuth } from "./cli/auth";
import { loadProviderConfig, Operations } from "./cli/runtime";
import { registerUpdates } from "./cli/update";
import { registerUsage } from "./cli/usage";
import { assertActive, Lifecycle } from "./lifecycle";

export function registerCliTools(server: PluginServerContext) {
  const life = new Lifecycle();
  const operations = new Operations();
  const browser = new CleanBrowserManager();
  const invalidate = registerUsage(server, life);
  registerUpdates(server, life, operations);
  registerAuth(server, life, operations, invalidate);

  server.handle(openCleanBrowser, ({ url, proxyUrl }) => life.track((async () => {
    assertActive(life.signal);
    const { env } = await loadProviderConfig("codex");
    assertActive(life.signal);
    const proxy = proxyUrl?.trim() || env.HTTPS_PROXY || env.HTTP_PROXY;
    if (!proxy) return { ok: false, error: "未配置代理，请先设置有效代理。已拒绝直连。" };
    return browser.launch({ url, proxyUrl: proxy });
  })()));

  return async () => { await Promise.all([life.dispose(), browser.dispose()]); };
}
~~~~~

</details>

<details>
<summary><code>server/cli/auth.ts</code> · 12520 B · LF-finalCRLF</summary>

<!-- file server/cli/auth.ts LF-finalCRLF 12520 e20637384c75ac9dc19dc6a3d71da91ceb80a7e23d8e0111c5baa950100f103e -->
~~~~~ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { EOL } from "node:os";
import {
  cancelCliLogin, getCliAuthStatus, logoutCli, pollCliLogin, startCliLogin, submitCliLoginCode,
  type CliAuthItem, type CliLoginSession, type CliTarget,
} from "../../shared/cli";
import { assertActive, type Lifecycle } from "../lifecycle";
import { createOAuth, exchangeOAuth, listenCallback, parseAuthorization, parseCallback, respond } from "./oauth";
import { CodexReset } from "./reset";
import { launch, loadProviderConfig, providerCommand, runCommand, stripAnsi, type Operations } from "./runtime";

type Invalidate = (target: CliTarget) => void;
type Authorization = ReturnType<typeof parseAuthorization>;
const invalid = { ok: false, error: "登录已结束、正在处理或授权输入无效，请检查后重试。" };

export function validStdinCode(code: string) {
  return code.length <= 4096 && !!code.trim() && !/[\x00-\x1f\x7f]/.test(code);
}

async function checkSingleAuth(life: Lifecycle, target: CliTarget): Promise<CliAuthItem> {
  const codex = target === "codex";
  const label = codex ? "Codex CLI" : "Antigravity CLI";
  try {
    const { commandPath, env } = await loadProviderConfig(target);
    const args = codex ? ["login", "status"] : ["login", "--status"];
    const res = await runCommand(life, providerCommand(commandPath, args, env), env);
    const loggedIn = res.code === 0 && !/not logged in|not signed in/i.test(res.stdout + res.stderr);
    return { target, label, loggedIn, detail: loggedIn ? "已登录" : "未登录" };
  } catch { return { target, label, loggedIn: false, detail: "登录状态未知", error: "请检查 CLI 配置。" }; }
}

class Login {
  private phase: "starting" | "pending" | "exchanging" | "terminal" = "starting";
  private readonly controller = new AbortController();
  private readonly stopTimer: () => void;
  private readonly release: () => void;
  private pkce?: ReturnType<typeof createOAuth>;
  private listener?: ReturnType<typeof listenCallback>;
  private child?: ChildProcess;
  private readonly info: CliLoginSession;

  constructor(
    private readonly target: CliTarget,
    private readonly life: Lifecycle,
    private readonly sessions: Map<string, Login>,
    private readonly invalidate: Invalidate,
    private readonly operations: Operations,
  ) {
    assertActive(life.signal);
    this.release = operations.begin(target, "login", () => this.cancel());
    this.info = {
      target, sessionId: randomUUID(), mode: "auth-code", status: "pending",
      url: null, userCode: null, output: "正在获取登录链接…",
    };
    sessions.set(this.info.sessionId, this);
    this.stopTimer = life.later(600_000, () => this.finish("failed", "登录已超时，请重新获取链接。", true));
  }

  snapshot() { return { ...this.info }; }
  private current() {
    return !this.life.disposed && this.phase !== "terminal" &&
      !this.controller.signal.aborted && this.sessions.get(this.info.sessionId) === this;
  }

  private finish(status: "succeeded" | "failed" | "cancelled", error?: string, force = false) {
    if (this.phase === "terminal") return;
    this.phase = "terminal";
    this.info.status = status;
    this.info.url = this.info.userCode = null;
    this.info.output = status === "succeeded" ? "授权成功。" : status === "cancelled" ? "已取消登录。" : "";
    this.info.error = error;
    this.pkce = undefined;
    this.stopTimer();
    this.controller.abort();
    this.listener?.close(force);
    this.listener = undefined;
    this.child = undefined;
    if (status === "succeeded") this.invalidate(this.target);
    this.release();
    if (!this.life.disposed) this.life.later(120_000, () => this.sessions.delete(this.info.sessionId));
  }

  cancel() {
    if (this.phase === "terminal") return false;
    this.finish("cancelled", undefined, true);
    return true;
  }

  private async authorize(input: Authorization, res?: ServerResponse) {
    if (!this.current() || this.phase !== "pending" || !this.pkce || !input) {
      if (res) respond(res, false);
      return invalid;
    }
    this.phase = "exchanging";
    this.info.url = null;
    this.info.output = "正在完成授权…";
    const isCurrent = () => this.current() && this.phase === "exchanging";
    let ok = false;
    if ("code" in input) {
      try { ok = await exchangeOAuth(this.pkce, input.code, this.controller.signal, isCurrent); }
      catch { /* Never expose the authorization response, request or raw network errors. */ }
    }
    if (!isCurrent()) return invalid;
    const error = ok ? undefined : "denied" in input ? "授权被拒绝。" : "授权换票或凭据保存失败，请重新登录。";
    if (res && !res.destroyed) respond(res, ok);
    this.finish(ok ? "succeeded" : "failed", error);
    return { ok, error };
  }

  async start() {
    try {
      await this.operations.awaitLoginExit(this.target, this.life);
      if (!this.current()) return this.snapshot();
      const { commandPath, env } = await loadProviderConfig(this.target);
      if (!this.current()) return this.snapshot();
      if (this.target === "codex") {
        this.pkce = createOAuth(env);
        this.info.url = this.pkce.url;
        this.phase = "pending";
        this.listener = listenCallback(this.life, (req, res) => {
          const input = this.pkce ? parseCallback(req, this.pkce.state) : null;
          this.life.track(this.authorize(input, res));
        });
        const ready = await this.listener.ready;
        if (this.current() && this.phase === "pending") this.info.output = ready
          ? "已启动本地 1455 回调。异机授权可手动提交完整回调 URL。"
          : "本地 1455 端口不可用，请检查端口占用或手动提交完整回调 URL。";
      } else {
        const spec = await providerCommand(commandPath, ["login", "--no-browser"], env);
        if (!this.current()) return this.snapshot();
        const child = launch(spec, env, true);
        this.child = child;
        this.phase = "pending";
        this.operations.trackLoginChild(this.target, this.life.ownChild(child, this.controller.signal));
        const onError = () => {
          this.child = undefined;
          this.finish("failed", "登录进程启动或写入失败。");
        };
        child.on("error", onError);
        child.stdin?.on("error", onError);
        child.once("exit", () => { this.child = undefined; });
        child.once("close", code => {
          this.child = undefined;
          if (!this.current()) return;
          if (code === 0) this.finish("succeeded");
          else this.finish("failed", "登录进程未成功完成。");
        });
        let ready!: () => void;
        const started = new Promise<void>(resolve => {
          const stop = this.life.later(8_000, () => ready());
          ready = () => {
            stop();
            this.controller.signal.removeEventListener("abort", ready);
            resolve();
          };
          this.controller.signal.addEventListener("abort", ready, { once: true });
        });
        // Retain only a bounded partial line. Raw CLI stdout/stderr never enters RPC results.
        for (const stream of [child.stdout, child.stderr]) {
          let partial = "";
          stream?.on("data", (chunk: Buffer) => {
            if (!this.current() || this.phase !== "pending") return;
            const line = partial + stripAnsi(chunk.toString("utf8"));
            const url = line.match(/https:\/\/[^\s"'<>]+/i)?.[0];
            if (url && url.length <= 8192) {
              this.info.url = url;
              this.info.output = "请打开链接并提交授权码。";
              if (line.indexOf(url) + url.length < line.length) ready();
            }
            partial = line.slice(Math.max(line.lastIndexOf("\n") + 1, line.length - 8192));
          });
          stream?.once("close", () => { partial = ""; });
        }
        await started;
      }
    } catch { this.finish("failed", "无法启动登录，请检查 CLI 配置。", true); }
    return this.snapshot();
  }

  async submit(value: string, mode?: "url" | "raw") {
    if (!this.current() || this.phase !== "pending") return invalid;
    if (this.pkce) return this.authorize(parseAuthorization(value, this.pkce.state, mode === "raw"));
    const stdin = this.child?.stdin;
    if (mode === "url" || !validStdinCode(value) || !stdin?.writable || stdin.destroyed) return invalid;
    this.phase = "exchanging";
    this.info.url = null;
    this.info.output = "授权码已提交，正在等待登录结果。";
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new Error("登录已结束。"));
        this.controller.signal.addEventListener("abort", abort, { once: true });
        stdin.write(value.trim() + EOL, err => {
          this.controller.signal.removeEventListener("abort", abort);
          if (err) reject(err); else resolve();
        });
      });
      return this.current() || this.info.status === "succeeded" ? { ok: true } : invalid;
    } catch {
      if (this.info.status === "succeeded") return { ok: true };
      this.finish("failed", "授权码写入失败。");
      return { ok: false, error: "授权码写入失败。" };
    }
  }
}

export function registerAuth(server: PluginServerContext, life: Lifecycle, operations: Operations, invalidate: Invalidate) {
  const sessions = new Map<string, Login>();
  const reset = new CodexReset();
  function session(id: string) {
    const login = sessions.get(id);
    if (!login) throw new Error("登录会话不存在或已过期");
    return login;
  }
  life.signal.addEventListener("abort", () => {
    for (const login of sessions.values()) login.cancel();
    sessions.clear();
  }, { once: true });

  server.handle(getCliAuthStatus, (input, context) => life.track((async () => {
    assertActive(life.signal);
    if (input.prepareCodexReset) {
      const grant = await reset.prepare(context, input.hostId, life.signal);
      return { ...grant, items: [], defaultWorkspaceId: null };
    }
    async function browserWorkspace() {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        assertActive(life.signal);
        const page = await context.paseo.workspaces.list({ page: { limit: 50, cursor } });
        const workspace = page.entries.find(w => !w.background && !w.archivingAt && !w.internal);
        if (workspace) return workspace.id;
        cursor = page.pageInfo.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) return null;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return null;
    }
    const [items, defaultWorkspaceId] = await Promise.all([
      Promise.all([checkSingleAuth(life, "codex"), checkSingleAuth(life, "antigravity")]),
      browserWorkspace().catch(() => null),
    ]);
    return { items, defaultWorkspaceId };
  })()));
  server.handle(startCliLogin, ({ target }) => {
    const login = new Login(target, life, sessions, invalidate, operations);
    return life.track(login.start());
  });
  server.handle(pollCliLogin, ({ sessionId }) => session(sessionId).snapshot());
  server.handle(cancelCliLogin, ({ sessionId }) => ({ ok: session(sessionId).cancel() }));
  server.handle(submitCliLoginCode, ({ sessionId, code, mode }) => life.track(session(sessionId).submit(code, mode)));

  server.handle(logoutCli, (input, context) => life.track((async () => {
    assertActive(life.signal);
    const grant = input.target === "codex" ? reset.consume(input) : null;
    const release = operations.begin(input.target, "logout");
    try {
      await operations.awaitLoginExit(input.target, life);
      if (grant) return await reset.perform(context, grant, life);
      const { commandPath, env } = await loadProviderConfig(input.target);
      const result = await runCommand(life, providerCommand(commandPath, ["logout"], env), env);
      return result.code === 0 ? { ok: true, output: "已退出登录。" }
        : { ok: false, output: "", error: "退出登录失败，请检查 CLI 状态。" };
    } catch {
      return { ok: false, output: "", error: "操作未完成，请检查主机、目录与 CLI 配置后重新确认。" };
    } finally { invalidate(input.target); release(); }
  })()));
}
~~~~~

</details>

<details>
<summary><code>server/cli/https.ts</code> · 6575 B · LF-finalCRLF</summary>

<!-- file server/cli/https.ts LF-finalCRLF 6575 18a319eea26bb95cc4665b3a2c68e0974182815f53574f93be86ca66e2faaafb -->
~~~~~ts
import { assertActive } from "../lifecycle";
import { URL } from "node:url";
import * as http from "node:http";
import * as https from "node:https";
import type { ConnectionOptions } from "node:tls";
import type { Duplex } from "node:stream";

interface RequestOptions {
  proxyUrl?: string;
  headers?: Record<string, string>;
  form?: string;
  signal: AbortSignal;
  timeoutMs: number;
}

const MAX_BODY = 1024 * 1024;

// Only fixed, credential-free messages from this helper may reach the UI.
export class HttpsRequestError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export async function httpsRequestViaProxy(url: string, options: RequestOptions) {
  // A proxy can accept CONNECT and then stall or reset during TLS negotiation.
  // Reserve time for one fresh tunnel on GET only. Never replay OAuth POST.
  if (!options.proxyUrl || options.form != null) return requestOnce(url, options);
  const deadline = Date.now() + options.timeoutMs;
  try {
    return await requestOnce(url, options, options.timeoutMs / 2);
  } catch (err) {
    const remaining = deadline - Date.now();
    if (!(err instanceof HttpsRequestError) || !err.retryable || options.signal.aborted || remaining <= 0) throw err;
    return requestOnce(url, { ...options, timeoutMs: remaining });
  }
}

function requestOnce(
  url: string, { proxyUrl, headers, form, signal, timeoutMs }: RequestOptions,
  handshakeMs?: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    assertActive(signal);
    const target = new URL(url);
    if (target.protocol !== "https:") throw new Error("只允许 HTTPS 请求。");
    const proxy = proxyUrl ? new URL(proxyUrl) : null;
    if (proxy && (!["http:", "https:"].includes(proxy.protocol) ||
        proxy.pathname !== "/" || proxy.search || proxy.hash)) throw new Error("仅支持 HTTP / HTTPS 代理。");

    let connectReq: http.ClientRequest | undefined;
    let tunnel: Duplex | undefined;
    let request: http.ClientRequest | undefined;
    let response: http.IncomingMessage | undefined;
    let done = false;
    let connected = false;
    const handshakeTimer = handshakeMs == null ? undefined :
      setTimeout(() => finish("代理连接或 TLS 握手超时。", undefined, true), handshakeMs);
    const timer = setTimeout(() => finish("HTTPS 请求超时。"), timeoutMs);
    const abort = () => finish("请求已取消。");
    const fail = (err?: NodeJS.ErrnoException) => {
      const reset = err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT";
      if (proxy && !connected && reset) finish("代理连接或 TLS 握手中断。", undefined, true);
      else finish("HTTPS 连接或响应异常。");
    };
    signal.addEventListener("abort", abort, { once: true });

    function finish(error?: string, body?: Buffer, retryable = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(handshakeTimer);
      signal.removeEventListener("abort", abort);
      const status = response?.statusCode;
      const tlsSocket = request?.socket;
      response?.destroy();
      request?.destroy();
      tlsSocket?.destroy();
      tunnel?.destroy();
      connectReq?.destroy();
      if (error || !body || !status) reject(new HttpsRequestError(error ?? "响应异常。", retryable));
      else resolve({ status, body: body.toString("utf8") });
    }

    function send() {
      if (done) return;
      try {
        // With agent:false Node creates a one-shot HTTPS agent. Give TLS the
        // raw CONNECT socket directly: this agent ignores createConnection.
        const transport: ConnectionOptions = {
          ...(tunnel ? { socket: tunnel } : {}),
          servername: target.hostname,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: true,
        };
        request = https.request(target, {
          ...transport,
          agent: false as const,
          method: form == null ? "GET" : "POST",
          headers: {
            ...headers,
            ...(form == null ? {} : {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": Buffer.byteLength(form),
            }),
            Connection: "close",
          },
        }, res => {
          if (done) { res.destroy(); return; }
          response = res;
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.once("error", fail);
          res.once("aborted", () => fail());
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_BODY) finish("HTTPS 响应过大。");
            else chunks.push(chunk);
          });
          // The HTTP parser handles framing. Decode UTF-8 once, across chunk boundaries.
          res.once("end", () => res.complete ? finish(undefined, Buffer.concat(chunks)) : fail());
        });
        request.once("socket", socket => socket.once("secureConnect", () => {
          connected = true;
          clearTimeout(handshakeTimer);
        }));
        request.once("error", fail);
        request.once("close", () => { if (!response?.complete) fail(); });
        request.end(form);
      } catch { fail(); }
    }

    if (!proxy) return send();
    try {
      const httpClient = proxy.protocol === "https:" ? https : http;
      const destination = target.hostname + ":" + (target.port || 443);
      const credentials = proxy.username || proxy.password
        ? Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64")
        : null;
      connectReq = httpClient.request({
        hostname: proxy.hostname.replace(/^\[|\]$/g, ""),
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT", path: destination, agent: false, rejectUnauthorized: true,
        headers: { Host: destination, ...(credentials ? { "Proxy-Authorization": "Basic " + credentials } : {}) },
      });
      connectReq.once("error", fail);
      connectReq.once("close", () => { if (!tunnel) fail(); });
      connectReq.once("connect", (res, socket, head) => {
        if (done) { socket.destroy(); return; }
        // Node detaches the socket and closes the CONNECT request here.
        connectReq = undefined;
        tunnel = socket;
        socket.once("error", fail);
        if (res.statusCode !== 200 || head.length) return finish("代理拒绝建立安全连接。");
        send();
      });
      connectReq.end();
    } catch { fail(); }
  });
}
~~~~~

</details>

<details>
<summary><code>server/cli/oauth.ts</code> · 8447 B · LF-finalCRLF</summary>

<!-- file server/cli/oauth.ts LF-finalCRLF 8447 ef70b2e838c353febf58336ed7462c804c3aec83ac949f70164eae2e98e6ad93 -->
~~~~~ts
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, open, unlink } from "node:fs/promises";
import * as http from "node:http";
import { join } from "node:path";
import type { Lifecycle } from "../lifecycle";
import { httpsRequestViaProxy } from "./https";
import { verifyDirectory } from "./reset";
import { codexHome, loadProviderConfig, type Environment } from "./runtime";

const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";
const redirectUri = "http://127.0.0.1:1455/auth/callback";
const validHost = /^(?:127\.0\.0\.1|localhost):1455$/i;
const callbackPattern = /^http:\/\/(?:127\.0\.0\.1|localhost):1455\/auth\/callback\?[^#]*$/i;

export function createOAuth(env: Environment) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state,
    scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
    id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "codex_cli_rs",
  });
  return {
    url: "https://auth.openai.com/oauth/authorize?" + params,
    verifier, state, home: codexHome(env), proxyUrl: env.HTTPS_PROXY || env.HTTP_PROXY,
  };
}

type OAuth = ReturnType<typeof createOAuth>;
type Authorization = { code: string } | { denied: true };
export function parseAuthorization(value: string, state: string, raw = false): Authorization | null {
  if (!value || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) return null;
  const validCode = (code: string | null): code is string => !!code && /^[\w.~-]+$/.test(code);
  if (raw) return validCode(value) ? { code: value } : null;
  if (!state || !callbackPattern.test(value)) return null;
  const url = new URL(value);
  if (url.pathname !== "/auth/callback") return null;
  const params = url.searchParams;
  if (new Set(params.keys()).size !== params.size) return null;
  const actual = Buffer.from(params.get("state") || "");
  const expected = Buffer.from(state);
  if (actual.length !== expected.length || !actual.length || !timingSafeEqual(expected, actual)) return null;
  if (params.has("error")) return !params.has("code") && params.get("error") ? { denied: true } : null;
  const code = params.get("code");
  return validCode(code) ? { code } : null;
}

export function parseCallback(req: http.IncomingMessage, state: string): Authorization | null {
  const path = req.url;
  if (req.method !== "GET" || !validHost.test(req.headers.host || "") ||
      req.headersDistinct.host?.length !== 1 || !path?.startsWith("/auth/callback?") ||
      path.length > 4096 || req.headers["transfer-encoding"] || Number(req.headers["content-length"] || "0") !== 0) return null;
  return parseAuthorization("http://" + req.headers.host + path, state);
}

export function respond(res: http.ServerResponse, ok: boolean) {
  res.writeHead(ok ? 200 : 400, {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", Connection: "close",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(ok ? "<!doctype html><meta charset=utf-8><h2>授权成功，可以关闭此页并返回 Paseo。</h2>"
    : "<!doctype html><meta charset=utf-8><h2>授权失败，请返回 Paseo 查看状态。</h2>");
}

export function listenCallback(
  life: Lifecycle, handle: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const server = http.createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, handle);
  server.maxConnections = 8;
  server.setTimeout(25_000, socket => socket.destroy());
  let closing = false;
  let clearDeadline: (() => void) | undefined;
  const force = () => close(true);
  function close(immediate = false) {
    if (!closing) {
      closing = true;
      server.close();
      if (!immediate && !life.disposed) clearDeadline = life.later(1500, force);
    }
    if (immediate) server.closeAllConnections();
  }
  life.signal.addEventListener("abort", force, { once: true });
  const ready = new Promise<boolean>(resolve => {
    server.once("close", () => {
      clearDeadline?.();
      life.signal.removeEventListener("abort", force);
      resolve(false);
    });
    server.on("error", () => { close(true); resolve(false); });
    server.listen(1455, "127.0.0.1", () => {
      if (closing || life.disposed) { server.close(); server.closeAllConnections(); return resolve(false); }
      resolve(true);
    });
  });
  return { close, ready };
}

function decodeJwtPayload(token?: string): Record<string, unknown> | null {
  if (!token) return null;
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
export async function writeAuth(home: string, data: unknown, isCurrent: () => boolean) {
  const check = () => { if (!isCurrent()) throw new Error("授权已取消。"); };
  check();
  await mkdir(home, { recursive: true, mode: 0o700 });
  check();
  const original = await verifyDirectory(home);
  check();
  const temp = join(home, ".auth-" + randomUUID() + ".tmp");
  const handle = await open(temp, "wx", 0o600);
  let committed = false;
  try {
    try {
      check();
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
      check();
      await handle.sync();
    } finally { await handle.close(); }
    check();
    if ((await verifyDirectory(home)).identity !== original.identity) throw new Error("凭据目录已变化。");
    // Cancellation cannot interleave between this last guard and the atomic commit.
    check();
    renameSync(temp, join(home, "auth.json"));
    committed = true;
  } finally {
    if (!committed && (await verifyDirectory(home)).identity === original.identity) await unlink(temp).catch(() => {});
  }
}

export async function exchangeOAuth(
  pkce: OAuth, code: string, signal: AbortSignal, isCurrent: () => boolean,
) {
  const form = new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: redirectUri,
    client_id: clientId, code_verifier: pkce.verifier,
  }).toString();
  const resp = await httpsRequestViaProxy("https://auth.openai.com/oauth/token", {
    form, signal, proxyUrl: pkce.proxyUrl, timeoutMs: 20_000,
  });
  if (!isCurrent()) return false;
  if (resp.status < 200 || resp.status >= 300) return false;
  const tokenJson = JSON.parse(resp.body);
  if (typeof tokenJson?.access_token !== "string" || !tokenJson.access_token) return false;
  const idClaims = decodeJwtPayload(tokenJson.id_token);
  const accessClaims = decodeJwtPayload(tokenJson.access_token);
  const idAuth = (idClaims?.["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const accessAuth = (accessClaims?.["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const accountId =
    (typeof idAuth["chatgpt_account_id"] === "string" && idAuth["chatgpt_account_id"]) ||
    (typeof accessAuth["chatgpt_account_id"] === "string" && accessAuth["chatgpt_account_id"]) ||
    undefined;
  const loginOwnerId =
    (typeof idAuth["chatgpt_user_id"] === "string" && idAuth["chatgpt_user_id"]) ||
    (typeof accessAuth["chatgpt_user_id"] === "string" && accessAuth["chatgpt_user_id"]) ||
    (typeof idClaims?.["sub"] === "string" && idClaims["sub"]) ||
    undefined;

  const authPayload = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokenJson.id_token ?? "",
      access_token: tokenJson.access_token,
      refresh_token: tokenJson.refresh_token ?? "",
      oauth_provenance: {
        issuer: "https://auth.openai.com",
        client_id: clientId,
      },
      ...(loginOwnerId ? { login_owner_id: loginOwnerId } : {}),
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: new Date().toISOString(),
  };
  const { env } = await loadProviderConfig("codex");
  if (!isCurrent() || codexHome(env) !== pkce.home) return false;
  await writeAuth(pkce.home, authPayload, isCurrent);
  return isCurrent();
}
~~~~~

</details>

<details>
<summary><code>server/cli/reset.ts</code> · 9722 B · LF-finalCRLF</summary>

<!-- file server/cli/reset.ts LF-finalCRLF 9722 b14fb30fc44617aaadf3ddce3d248065cb8ef5263125d6712ebdbd69cb9506a0 -->
~~~~~ts
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { withHostClient } from "../host-client";
import { assertActive, type Lifecycle } from "../lifecycle";
import { absolutePath, codexHome, loadProviderConfig, paseoHome, providerCommand, runCommand } from "./runtime";

function contains(parent: string, child: string) {
  const rest = relative(parent, child);
  return !rest || (rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest));
}

async function sameDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory() || relative(path, await realpath(path))) {
    throw new Error("目录无效或包含链接，拒绝重置。");
  }
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

export async function verifyDirectory(raw: string) {
  const path = absolutePath(raw, "CODEX_HOME");
  const root = parse(path).root;
  if (root === path) throw new Error("不能重置卷根目录。");
  for (let current = dirname(path); current !== root; current = dirname(current)) await sameDirectory(current);
  return { path, identity: await sameDirectory(path) };
}

async function protectedRoots(context: PluginHandlerContext, hostId: string, signal: AbortSignal) {
  return withHostClient(context, async client => {
    assertActive(signal);
    const { projects } = await client.listProjects();
    const roots = new Set(projects.map(p => p.projectRootPath));
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      assertActive(signal);
      const page = await client.fetchWorkspaces({
        filter: { includeBackground: true, includeInternal: true }, page: { limit: 200, cursor },
      });
      for (const workspace of page.entries) roots.add(workspace.workspaceDirectory);
      cursor = page.pageInfo.nextCursor ?? undefined;
      if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !cursor) ||
          (cursor && cursors.has(cursor))) throw new Error("工作区分页不完整，拒绝重置。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if ([...roots].some(root => typeof root !== "string" || !isAbsolute(root))) {
      throw new Error("工作区路径不完整，拒绝重置。");
    }
    return [...roots];
  }, hostId, true);
}

async function checkProtected(path: string, roots: string[]) {
  const protectedTrees = [paseoHome(), dirname(process.execPath), process.env.SystemRoot,
    process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData,
    ...(process.platform === "win32" ? [] : ["/etc", "/usr", "/bin", "/sbin", "/System", "/var/lib"])];
  for (const root of [...protectedTrees, homedir(), tmpdir(), process.cwd(), ...roots]) {
    if (root === undefined) continue;
    if (!isAbsolute(root)) throw new Error("受保护目录信息不完整，拒绝重置。");
    let canonical = root;
    try { canonical = await realpath(root); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    for (const location of [root, canonical]) {
      if (contains(path, location) || (protectedTrees.includes(root) && contains(location, path))) {
        throw new Error("该目录可能涉及受保护数据、项目或工作区，拒绝重置。");
      }
    }
  }
}

async function checkDedicated(path: string) {
  const name = basename(path);
  const named = /^\.?codex$/i.test(name) || (/^home$/i.test(name) && /^\.?codex$/i.test(basename(dirname(path))));
  const entries = await readdir(path, { withFileTypes: true });
  const children = new Map<string, string>();
  let marker = false;
  let strongMarker = false;
  let config = false;
  for (const entry of entries) {
    const info = await lstat(join(path, entry.name), { bigint: true });
    if (entry.isSymbolicLink() || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      throw new Error("Codex 目录包含链接或特殊文件，拒绝重置。");
    }
    children.set(entry.name, [info.dev, info.ino, info.birthtimeNs].join(":"));
    if (entry.isDirectory() && /^(sessions|archived_sessions)$/i.test(entry.name)) marker = true;
    if (!entry.isFile()) continue;
    if (/^config\.toml$/i.test(entry.name)) config = true;
    if (/^(?:state_\d+\.sqlite|\.codex-global-state\.json)$/i.test(entry.name)) strongMarker = true;
    if (/^(?:history\.jsonl|installation_id)$/i.test(entry.name)) marker = true;
    if (/^auth\.json$/i.test(entry.name)) {
      const file = join(path, entry.name);
      if (!info.isFile() || info.nlink !== 1n || info.size > 1024n * 1024n) throw new Error("无法安全验证 Codex 凭据。");
      try {
        const auth = JSON.parse(await readFile(file, "utf8"));
        strongMarker ||= !!(auth?.tokens?.access_token || auth?.OPENAI_API_KEY || auth?.auth_mode === "chatgpt");
      } catch { throw new Error("Codex 凭据文件无法验证。"); }
    }
  }
  if (named ? !marker && !strongMarker : !config || !strongMarker) {
    throw new Error("未能核实 Codex 专用目录归属，拒绝重置。");
  }
  return children;
}

export async function verifyCodexHome(raw: string, roots: string[]) {
  const verified = await verifyDirectory(raw);
  await checkProtected(verified.path, roots);
  const children = await checkDedicated(verified.path);
  if (await sameDirectory(verified.path) !== verified.identity) throw new Error("目录已变化。");
  return { ...verified, children };
}

interface ResetInput { hostId?: string; codexHome?: string; codexResetToken?: string }

export class CodexReset {
  private grant?: Awaited<ReturnType<typeof verifyCodexHome>> & { token: string; hostId: string; expires: number };

  async prepare(context: PluginHandlerContext, hostId: string | undefined, signal: AbortSignal) {
    if (!hostId) throw new Error("重置前必须明确当前主机。");
    const { env } = await loadProviderConfig("codex");
    assertActive(signal);
    const verified = await verifyCodexHome(codexHome(env), await protectedRoots(context, hostId, signal));
    assertActive(signal);
    const token = randomBytes(32).toString("base64url");
    this.grant = { ...verified, hostId, token, expires: Date.now() + 60_000 };
    return { hostId, codexHome: verified.path, codexResetToken: token };
  }

  consume(input: ResetInput) {
    const grant = this.grant;
    if (!grant || input.codexResetToken !== grant.token || input.hostId !== grant.hostId ||
        input.codexHome !== grant.path || grant.expires <= Date.now()) {
      throw new Error("重置确认无效或已过期，请重新预检。");
    }
    this.grant = undefined;
    return grant;
  }

  async perform(context: PluginHandlerContext, grant: ReturnType<CodexReset["consume"]>, life: Lifecycle) {
    const { path, identity, hostId } = grant;
    const { commandPath, env } = await loadProviderConfig("codex");
    assertActive(life.signal);
    const command = await providerCommand(commandPath, ["logout"], env);
    const verified = await verifyCodexHome(codexHome(env), await protectedRoots(context, hostId, life.signal));
    if (path !== verified.path || identity !== verified.identity || grant.expires <= Date.now() ||
        [...verified.children].some(([name, id]) => grant.children.get(name) !== id)) {
      throw new Error("确认已过期或目录已变化，请重新预检。");
    }
    assertActive(life.signal);
    const logout = await runCommand(life, Promise.resolve(command), env).catch(() => null);
    const signedOut = logout?.code === 0;
    const summary = signedOut ? "退出登录成功。" : "退出登录失败。";
    if (!logout || life.disposed) {
      return { ok: false, output: summary, error: "无法确认退出命令是否完成，未执行清理。" };
    }
    let failed = 0;
    let removed = 0;
    try {
      const latest = await loadProviderConfig("codex");
      if (codexHome(latest.env) !== path) throw new Error("目录已变化。");
      await checkProtected(path, await protectedRoots(context, hostId, life.signal));
      if ((await verifyDirectory(path)).identity !== identity) throw new Error("目录已变化。");
      for (const name of await readdir(path)) {
        if (name.toLowerCase() === "config.toml") continue;
        if (life.disposed || (await verifyDirectory(path)).identity !== identity) throw new Error("目录已变化。");
        const child = join(path, name);
        try {
          const info = await lstat(child, { bigint: true });
          const id = [info.dev, info.ino, info.birthtimeNs].join(":");
          if (verified.children.get(name) !== id || info.isSymbolicLink() || relative(child, await realpath(child))) {
            throw new Error("拒绝删除链接或身份已变化的条目。");
          }
          assertActive(life.signal);
          await rm(child, { recursive: info.isDirectory(), force: false });
          removed++;
        } catch { failed++; }
      }
    } catch {
      return { ok: false, output: summary + "已清理 " + removed + " 项。", error: "目录或主机验证失败，已停止清理。" };
    }
    const error = [!signedOut && summary, failed && (failed + " 项清理失败，请检查文件占用、新增或替换的条目、链接与权限。")].filter(Boolean).join(" ");
    return { ok: signedOut && !failed, output: summary + "已清理 " + removed + " 项，保留根 config.toml。", error: error || undefined };
  }
}
~~~~~

</details>

<details>
<summary><code>server/cli/runtime.ts</code> · 11041 B · LF-finalCRLF</summary>

<!-- file server/cli/runtime.ts LF-finalCRLF 11041 4a7e62a8728877e5a8d9eb41abe259a06389e0118127a46ef3d1d18fedae09d7 -->
~~~~~ts
import { spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { CliTarget } from "../../shared/cli";
import { assertActive, anySignal, type Lifecycle } from "../lifecycle";

export type Environment = Record<string, string>;
export type Command = { executable: string; args: string[] };
export const paseoHome = () => process.env.PASEO_HOME || join(homedir(), ".paseo");

export function absolutePath(path: string, label: string) {
  if (!path || path !== path.trim() || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path) ||
      /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(path) ||
      (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(path) || /[:*?"<>|]|[. ](?:[\\/]|$)/.test(path.slice(2))))) {
    throw new Error(label + " 必须是有效的本地绝对路径。");
  }
  return resolve(path);
}

export function codexHome(env: Environment) {
  return absolutePath(env.CODEX_HOME ?? join(homedir(), ".codex"), "CODEX_HOME");
}

export async function loadProviderConfig(target: CliTarget) {
  let provider: {command?: unknown; env?: Record<string, unknown>} | undefined;
  try {
    const text = await readFile(join(paseoHome(), "config.json"), "utf8");
    provider = JSON.parse(text).agents?.providers?.[target];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("无法读取主机 CLI 配置，已停止操作。");
    }
  }
  if (provider?.env && (typeof provider.env !== "object" || Array.isArray(provider.env))) {
    throw new Error("CLI 环境配置无效。");
  }
  const env: Environment = Object.create(null);
  for (const entries of [process.env, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, provider?.env ?? {}]) {
    for (const [name, value] of Object.entries(entries)) {
      if (typeof value !== "string" || value.includes("\0")) throw new Error("CLI 环境变量无效。");
      const key = process.platform === "win32" || /^(https?_proxy|npm_config_(prefix|cache))$/i.test(name)
        ? name.toUpperCase() : name;
      env[key] = value;
    }
  }
  env.NO_COLOR = "1";
  if (target === "antigravity") env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (target === "codex") env.CODEX_HOME = codexHome(env);
  const commandPath = Array.isArray(provider?.command) ? provider.command[0] : undefined;
  if (provider?.command != null && (typeof commandPath !== "string" || !commandPath.trim())) {
    throw new Error("CLI 命令配置无效。");
  }
  return { commandPath: (commandPath as string | undefined) ?? (target === "codex" ? "codex" : "agy"), env };
}

async function fileAt(path: string) {
  try { return (await stat(path)).isFile() ? await realpath(path) : null; }
  catch { return null; }
}

function pathEntries() {
  return (process.env.PATH || "").split(delimiter).filter(isAbsolute);
}

async function nodeBinary() {
  const name = process.platform === "win32" ? "node.exe" : "node";
  if (basename(process.execPath).toLowerCase() === name) return process.execPath;
  // Do not trust a provider PATH, the current directory or the Electron binary.
  for (const dir of pathEntries()) {
    const bin = await fileAt(join(dir, name));
    if (bin) return bin;
  }
  throw new Error("未找到可用的 Node.js，请将 Node.js 加入主机 PATH。");
}

async function codexInstallation(command: string, env: Environment) {
  const dirs = isAbsolute(command) ? [dirname(command)] : (env.PATH || "").split(delimiter).filter(isAbsolute);
  for (const dir of dirs) {
    const native = await fileAt(isAbsolute(command) ? command : join(dir, process.platform === "win32" ? "codex.exe" : "codex"));
    if (native) {
      const normalized = native.replace(/\\/g, "/");
      const packagePath = /^(.*)\/node_modules\/@openai\/codex\//i.exec(normalized);
      if (packagePath) {
        const parent = resolve(packagePath[1]);
        const prefix = process.platform !== "win32" && basename(parent) === "lib" ? dirname(parent) : parent;
        return { prefix, native };
      }
    }
    // A custom codex.cmd may be next to a dedicated "cli" npm prefix.
    // Never execute the shim or extract executable commands from its text.
    for (const prefix of [dir, join(dir, "cli")]) {
      const script = await fileAt(join(prefix, "node_modules/@openai/codex/bin/codex.js"));
      if (script) return { prefix, script };
    }
    if (native) return { native };
  }
  return {};
}

export async function npmCommand(env: Environment, install: boolean, command = "codex"): Promise<Command> {
  if (install && !env.NPM_CONFIG_PREFIX) {
    const { prefix } = await codexInstallation(command, env);
    if (prefix) {
      env.NPM_CONFIG_PREFIX = prefix;
      if (!env.NPM_CONFIG_CACHE && basename(prefix).toLowerCase() === "cli") {
        const cache = join(dirname(prefix), "npm-cache");
        if ((await stat(cache).catch(() => null))?.isDirectory()) env.NPM_CONFIG_CACHE = cache;
      }
    }
  }
  for (const key of ["NPM_CONFIG_PREFIX", "NPM_CONFIG_CACHE"]) {
    if (env[key] === undefined) continue;
    const path = absolutePath(env[key], key);
    if (parse(path).root === path) throw new Error(key + " 不能使用卷根目录。");
    env[key] = path;
  }
  const node = await nodeBinary();
  const dir = dirname(node);
  const candidates = [
    join(dir, "node_modules/npm/bin/npm-cli.js"),
    join(dir, "../lib/node_modules/npm/bin/npm-cli.js"),
    join(dir, "npm"),
  ];
  for (const path of candidates) {
    const script = await fileAt(path);
    if (script && basename(script) === "npm-cli.js") {
      return { executable: node, args: [script, ...(install
        ? ["install", "-g", "@openai/codex@latest"]
        : ["view", "@openai/codex", "version"])] };
    }
  }
  throw new Error("未找到与 Node.js 同一安装目录的 npm-cli.js。");
}

export async function providerCommand(command: string, args: string[], env: Environment): Promise<Command> {
  if (process.platform !== "win32") return { executable: command, args };
  const dirs = isAbsolute(command) ? [dirname(command)] : (env.PATH || "").split(delimiter).filter(isAbsolute);
  if (!isAbsolute(command) && basename(command) !== command) throw new Error("CLI 相对路径无效。");
  const name = basename(command);
  for (const dir of dirs) {
    const native = await fileAt(join(dir, /\.exe$/i.test(name) ? name : name + ".exe"));
    if (native && /\.exe$/i.test(native)) return { executable: native, args };
    if (/^codex(?:\.cmd|\.bat)?$/i.test(name)) {
      // Bypass npm's shell wrapper completely.
      const { script } = await codexInstallation(join(dir, name), env);
      if (script) return { executable: await nodeBinary(), args: [script, ...args] };
    }
  }
  throw new Error("未找到可直接运行的 CLI，请配置可执行文件或 npm 安装目录。");
}

export function launch(command: Command, env: Environment, interactive = false) {
  return spawn(command.executable, command.args, {
    shell: false, windowsHide: true, env,
    stdio: [interactive ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

export function stripAnsi(value: string) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r\n/g, "\n");
}

export class OutputTail {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly limit = 256 * 1024) {}
  append(chunk: Buffer) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit) {
      const first = this.chunks[0];
      const excess = this.size - this.limit;
      if (first.length > excess) {
        this.chunks[0] = Buffer.from(first.subarray(excess));
        this.size = this.limit;
      } else {
        this.chunks.shift();
        this.size -= first.length;
      }
    }
    if (this.chunks.length > 1024) this.chunks = [Buffer.concat(this.chunks)];
  }
  text() { return stripAnsi(Buffer.concat(this.chunks).toString("utf8")).trim(); }
}

export async function runCommand(
  life: Lifecycle, command: Promise<Command>, env: Environment,
  timeoutMs = 15_000, signal = life.signal, log?: OutputTail,
) {
  const [stdout, stderr] = [new OutputTail(), new OutputTail()];
  const controller = new AbortController();
  const cancellation = anySignal([life.signal, signal, controller.signal]);
  const spec = await command;
  assertActive(cancellation);
  const stopTimer = life.later(timeoutMs, () => controller.abort());
  try {
    const child = launch(spec, env);
    life.ownChild(child, cancellation);
    const code = await life.track(new Promise<number | null>((resolve, reject) => {
      const abort = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(new Error("命令取消或超时。"));
      };
      cancellation.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", (b: Buffer) => (log ?? stdout).append(b));
      child.stderr?.on("data", (b: Buffer) => (log ?? stderr).append(b));
      child.once("error", () => reject(new Error("CLI 启动失败。")));
      child.once("close", code => {
        cancellation.removeEventListener("abort", abort);
        resolve(code);
      });
    }));
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally { stopTimer(); }
}

type TargetAction = "login" | "logout" | "update";
export class Operations {
  private readonly children = new Map<CliTarget, Promise<void>>();

  trackLoginChild(target: CliTarget, exited: Promise<void>) {
    this.children.set(target, exited);
    void exited.then(() => { if (this.children.get(target) === exited) this.children.delete(target); });
  }

  // An invalidated login may still be exiting. Don't wait for a lock owned
  // by the new operation, only for the old process handle to close.
  async awaitLoginExit(target: CliTarget, life: Lifecycle) {
    const child = this.children.get(target);
    if (!child) return;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        cleanup();
        reject(new Error("原登录进程尚未退出，请稍后重试。"));
      };
      const cancel = life.later(1500, abort);
      const cleanup = () => { cancel(); life.signal.removeEventListener("abort", abort); };
      life.signal.addEventListener("abort", abort, { once: true });
      void child.then(() => { cleanup(); resolve(); });
    });
  }

  private readonly active = new Map<CliTarget, { action: TargetAction; cancel: () => void }>();

  begin(target: CliTarget, action: TargetAction, cancel = () => {}) {
    const previous = this.active.get(target);
    if (previous?.action === "login" && action !== "update") previous.cancel();
    if (this.active.has(target)) throw new Error("此来源正在执行其他操作，请稍后重试。");
    const entry = { action, cancel };
    this.active.set(target, entry);
    return () => { if (this.active.get(target) === entry) this.active.delete(target); };
  }
}
~~~~~

</details>

<details>
<summary><code>server/cli/update.ts</code> · 6865 B · LF-finalCRLF</summary>

<!-- file server/cli/update.ts LF-finalCRLF 6865 5bbfb88d9843f5a8132d4a38954c7a15341697afda1477abe25cd2fa1618cf71 -->
~~~~~ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import {
  cancelCliUpdate, checkCliVersions, pollCliUpdate, startCliUpdate,
  type CliTarget, type CliUpdateJob, type CliVersionItem,
} from "../../shared/cli";
import { assertActive, anySignal, type Lifecycle } from "../lifecycle";
import { loadProviderConfig, npmCommand, OutputTail, providerCommand, runCommand, type Operations } from "./runtime";

const UPDATE_TIMEOUT = 5 * 60_000;

function parseSemver(text: string) {
  return text.match(/(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

export function compareSemver(a: string, b: string) {
  const split = (v: string) => v.split("+", 1)[0].split(/-(.*)/, 2);
  const [mainA, preA] = split(a);
  const [mainB, preB] = split(b);
  const compare = (left: string, right: string) => {
    const nums = [/^\d+$/.test(left), /^\d+$/.test(right)];
    if (nums[0] && nums[1]) return Math.sign(Number(left) - Number(right));
    if (nums[0] !== nums[1]) return nums[0] ? -1 : 1;
    return left === right ? 0 : left < right ? -1 : 1;
  };
  const left = mainA.split(".");
  const right = mainB.split(".");
  for (let i = 0; i < 3; i++) {
    const diff = compare(left[i], right[i]);
    if (diff) return diff;
  }
  if (!preA || !preB) return preA === preB ? 0 : preA ? -1 : 1;
  const l = preA.split(".");
  const r = preB.split(".");
  for (let i = 0; i < Math.min(l.length, r.length); i++) {
    const diff = compare(l[i], r[i]);
    if (diff) return diff;
  }
  return l.length - r.length;
}

type Config = Awaited<ReturnType<typeof loadProviderConfig>>;
async function probe(life: Lifecycle, { commandPath, env }: Config, remote: boolean, signal = life.signal) {
  try {
    const command = remote ? npmCommand({ ...env }, false) : providerCommand(commandPath, ["--version"], env);
    const result = await runCommand(life, command, env, remote ? 18_000 : 15_000, signal);
    return result.code === 0 ? parseSemver(remote ? result.stdout : result.stdout + "\n" + result.stderr) : null;
  } catch { return null; }
}

async function checkSingleVersion(life: Lifecycle, target: CliTarget): Promise<CliVersionItem> {
  const codex = target === "codex";
  const item: CliVersionItem = {
    target, label: codex ? "Codex CLI" : "Antigravity CLI", commandPath: "",
    currentVersion: null, latestVersion: null, hasUpdate: null, supportsRemoteCheck: codex,
    note: codex ? "使用主机 npm 全局安装目录或配置的 NPM_CONFIG_PREFIX。"
      : "Antigravity CLI 通过原生 update 命令直接检测并升级。",
  };
  try {
    const config = await loadProviderConfig(target);
    item.commandPath = config.commandPath;
    const [local, latest] = await Promise.all([probe(life, config, false), codex ? probe(life, config, true) : null]);
    item.currentVersion = local;
    item.latestVersion = latest;
    if (local && latest) item.hasUpdate = compareSemver(local, latest) < 0;
    const errors = [!local && "无法读取本地版本，请检查 CLI 配置。", codex && !latest && "无法查询最新版本，请检查 npm 与网络。"];
    item.error = errors.filter(Boolean).join(" ") || undefined;
  } catch { item.error = "无法读取 CLI 配置。"; }
  return item;
}

function cleanLog(value: string) {
  return value.replace(/https?:\/\/\S+/gi, "[链接已隐藏]")
    .replace(/\b(?:bearer|authorization|\w*(?:token|password|secret|api_key))\b[^\n]*/gi, "[凭据已隐藏]")
    .replace(/\b(?:sk-|npm_)[\w-]+/g, "[凭据已隐藏]");
}

export function registerUpdates(server: PluginServerContext, life: Lifecycle, operations: Operations) {
  const jobs = new Map<string, { job: CliUpdateJob; log: OutputTail; cancel: () => void }>();
  const get = (id: string) => {
    const entry = jobs.get(id);
    if (!entry) throw new Error("更新任务不存在或已过期");
    return entry;
  };
  function snapshot(id: string) {
    const { job, log } = get(id);
    return { ...job, output: cleanLog(log.text()) || job.output };
  }
  server.handle(checkCliVersions, async () => ({
    items: await life.track(Promise.all([checkSingleVersion(life, "codex"), checkSingleVersion(life, "antigravity")])),
    checkedAt: new Date().toISOString(),
  }));
  server.handle(startCliUpdate, async ({ target }) => {
    assertActive(life.signal);
    for (const { job } of jobs.values()) {
      if (job.target === target && job.status === "running") return snapshot(job.jobId);
    }
    const release = operations.begin(target, "update");
    const jobId = randomUUID();
    const job: CliUpdateJob = {
      jobId, target, status: "running", beforeVersion: null, afterVersion: null, output: "正在准备更新环境…",
    };
    const log = new OutputTail();
    const controller = new AbortController();
    const signal = anySignal([controller.signal, life.signal]);
    const stopTimer = life.later(UPDATE_TIMEOUT, () => finish("更新已超过 5 分钟，已中止。"));
    function finish(error?: string) {
      if (job.status !== "running") return;
      job.status = error ? "failed" : "succeeded";
      job.output = error || "更新命令已执行完成。";
      job.error = error;
      stopTimer();
      controller.abort();
      if (!life.disposed) life.later(120_000, () => jobs.delete(jobId));
    }
    jobs.set(jobId, { job, log, cancel: () => finish("已取消更新。") });
    life.track((async () => {
      try {
        await operations.awaitLoginExit(target, life);
        assertActive(signal);
        const config = await loadProviderConfig(target);
        assertActive(signal);
        const { commandPath, env } = config;
        job.beforeVersion = await probe(life, config, false, signal);
        assertActive(signal);
        const cmd = target === "codex" ? npmCommand(env, true, commandPath) : providerCommand(commandPath, ["update"], env);
        const result = await runCommand(life, cmd, env, UPDATE_TIMEOUT, signal, log);
        assertActive(signal);
        job.afterVersion = await probe(life, config, false, signal);
        assertActive(signal);
        finish(result.code === 0 ? undefined : "更新失败，退出码 " + (result.code ?? "未知") + "。如文件被占用，请先关闭相关外部会话。");
      } catch (err) {
        finish(err instanceof Error ? cleanLog(err.message) : "更新失败。");
      } finally { release(); }
    })());
    return snapshot(jobId);
  });
  server.handle(pollCliUpdate, async ({ jobId }) => snapshot(jobId));
  server.handle(cancelCliUpdate, async ({ jobId }) => {
    const entry = get(jobId);
    if (entry.job.status !== "running") return { ok: false };
    entry.cancel();
    return { ok: true };
  });
  life.signal.addEventListener("abort", () => {
    for (const job of jobs.values()) job.cancel();
    jobs.clear();
  }, { once: true });
}
~~~~~

</details>

<details>
<summary><code>server/cli/usage.ts</code> · 8500 B · LF-finalCRLF</summary>

<!-- file server/cli/usage.ts LF-finalCRLF 8500 c63d8b6065efbdf0c82dd0e973eb1e3f0e6970bae6875f94ba4f3557a50fa56f -->
~~~~~ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getCliUsage, type CliTarget, type CliUsageBar, type CliUsageRow } from "../../shared/cli";
import { assertActive, type Lifecycle } from "../lifecycle";
import { HttpsRequestError, httpsRequestViaProxy } from "./https";
import { codexHome, loadProviderConfig, providerCommand, runCommand } from "./runtime";

function formatDurationLabel(seconds?: number | null): string {
  if (!seconds || !Number.isFinite(seconds)) return "";
  if (seconds <= 6 * 3600) return "5h";
  if (seconds <= 36 * 3600) return "24h";
  if (seconds <= 10 * 86400) return "7d";
  return "30d";
}

function formatResetAtMs(ms: number | null | undefined): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null;
  const target = new Date(ms);
  if (Number.isNaN(target.getTime())) return null;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  const datePart = sameDay
    ? `今天 ${pad(target.getHours())}:${pad(target.getMinutes())}`
    : `${pad(target.getMonth() + 1)}-${pad(target.getDate())} ${pad(target.getHours())}:${pad(target.getMinutes())}`;
  const diffMs = ms - now.getTime();
  if (diffMs <= 60_000) return datePart;
  const totalMins = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  const rel =
    days > 0
      ? `${days}d${hours > 0 ? `${hours}h` : ""}`
      : hours > 0
        ? `${hours}h${mins > 0 ? `${mins}m` : ""}`
        : `${mins}m`;
  return `${datePart}（${rel}后）`;
}

function row(target: CliTarget, status: CliUsageRow["status"], summaryText: string, error?: string): CliUsageRow {
  return { target, status, label: target === "codex" ? "Codex" : "Antigravity", summaryText, primaryPct: null, error };
}

function available(target: CliTarget, bars: CliUsageBar[]): CliUsageRow {
  const parts = bars.map(b => b.label + " " + b.pct + "%");
  return {
    ...row(target, "available", parts.join(" · ") || "无可用数据"),
    bars, primaryPct: bars.length ? Math.max(...bars.map(b => b.pct)) : null,
    resetLines: bars.map((b, i) => parts[i] + (b.resetText ? " · 重置 " + b.resetText : "")),
  };
}

type Window = { used_percent?: number; limit_window_seconds?: number; reset_at?: number };
export function codexUsage(data: { rate_limit?: { primary_window?: Window; secondary_window?: Window } }) {
  const windows = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]
    .filter((w): w is Window => !!w && Number.isFinite(w.used_percent) && w.used_percent! >= 0 && w.used_percent! <= 100)
    .sort((a, b) => (a.limit_window_seconds ?? Infinity) - (b.limit_window_seconds ?? Infinity));
  return available("codex", windows.map(w => ({
    label: formatDurationLabel(w.limit_window_seconds) || "额度",
    pct: Math.round(w.used_percent!), resetText: formatResetAtMs(w.reset_at ? w.reset_at * 1000 : null),
  })));
}

async function fetchCodexUsageDirect(life: Lifecycle) {
  const { env } = await loadProviderConfig("codex");
  const notLoggedIn = row("codex", "not_logged_in", "未登录");
  let auth;
  try {
    const text = await readFile(join(codexHome(env), "auth.json"), { encoding: "utf8", signal: life.signal });
    auth = JSON.parse(text)?.tokens;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return notLoggedIn;
    return row("codex", "error", "获取失败", "当前 Codex 凭据不可读。");
  }
  if (!auth || typeof auth.access_token !== "string" || !auth.access_token) return notLoggedIn;
  const headers: Record<string, string> = {
    Authorization: "Bearer " + auth.access_token, Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  };
  if (typeof auth.account_id === "string" && auth.account_id) headers["ChatGPT-Account-Id"] = auth.account_id;
  const result = await httpsRequestViaProxy("https://chatgpt.com/backend-api/wham/usage", {
    headers, proxyUrl: env.HTTPS_PROXY || env.HTTP_PROXY, signal: life.signal, timeoutMs: 8_000,
  });
  if (result.status === 401 || result.status === 403) return row("codex", "not_logged_in", "登录已过期");
  if (result.status < 200 || result.status >= 300) return row("codex", "error", "获取失败", "HTTP " + result.status);
  return codexUsage(JSON.parse(result.body));
}

type Bucket = { id?: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string };
export function antigravityUsage(data: {
  error?: string; command?: { data?: { groups?: Array<{name?: string; buckets?: Bucket[]}> } };
}) {
  if (data.error) {
    return /not (logged|signed) in|unauthenticated|login required/i.test(data.error)
      ? row("antigravity", "not_logged_in", "未登录")
      : row("antigravity", "error", "获取失败", "CLI 未能返回额度。");
  }
  const seen = new Set<string>();
  const groups = data.command?.data?.groups ?? [];
  const buckets = groups.flatMap(group => (group.buckets ?? []).flatMap(b => {
    const value = b?.remaining_fraction;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return [];
    const id = (b.id || b.name || group.name || "").toLowerCase();
    const key = JSON.stringify([id, b.window?.toLowerCase() ?? ""]);
    if (seen.has(key)) return [];
    seen.add(key);
    const raw = id + " " + (b.window ?? "").toLowerCase();
    const third = raw.includes("3p");
    const order = /5h/.test(raw) ? 0 : /day|24h/.test(raw) ? 1 : /week|wk|7d/.test(raw) ? 2 : /month|30d/.test(raw) ? 3 : 4;
    const label = (third ? "3P " : "") + (["5h", "24h", "7d", "30d"][order] || (b.window || b.name || "额度").slice(0, 8));
    const bar = { label, pct: Math.round((1 - value) * 100), resetText: formatResetAtMs(Date.parse(b.reset_time || "")) };
    return [{ bar, order, third, gemini: /gemini/i.test(id + " " + group.name) }];
  }));
  const hasGemini = buckets.some(b => b.gemini);
  return available("antigravity", buckets.filter(b => !hasGemini || b.gemini || (b.third && b.bar.pct > 0))
    .sort((a, b) => a.order - b.order).slice(0, 3).map(b => b.bar));
}

async function fetchAntigravityUsageDirect(life: Lifecycle) {
  const { commandPath, env } = await loadProviderConfig("antigravity");
  const command = providerCommand(commandPath, ["-p", "/usage", "--output-format", "json"], env);
  const result = await runCommand(life, command, env, 12_000);
  if (result.code !== 0 && /not (logged|signed) in|unauthenticated|login required/i.test(result.stderr)) {
    return row("antigravity", "not_logged_in", "未登录");
  }
  const text = result.stdout;
  return antigravityUsage(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
}

export function registerUsage(server: PluginServerContext, life: Lifecycle) {
  const pending = new Map<CliTarget, Promise<void>>();
  const cache = new Map<CliTarget, CliUsageRow>();
  const targets: CliTarget[] = ["codex", "antigravity"];
  let fetchedAt: string | null = null;

  function refreshOne(target: CliTarget) {
    const existing = pending.get(target);
    if (existing) return existing;
    const task = life.track((target === "codex" ? fetchCodexUsageDirect(life) : fetchAntigravityUsageDirect(life))
      .catch(err => row(target, "error", "获取失败",
        err instanceof HttpsRequestError ? err.message : "请检查登录状态、CLI 配置及网络。"))
      .then(result => {
        // The promise identity is the generation token. Invalidated work cannot commit.
        if (life.disposed || pending.get(target) !== task) return;
        pending.delete(target);
        cache.set(target, result);
        fetchedAt = new Date().toISOString();
      }));
    pending.set(target, task);
    return task;
  }
  server.handle(getCliUsage, async ({ refresh, target }) => {
    assertActive(life.signal);
    if (refresh) await Promise.all((target ? [target] : targets).map(refreshOne));
    return { fetchedAt, rows: targets.map(t => cache.get(t) ?? row(t, "not_fetched", "点击右侧刷新")) };
  });
  return (target: CliTarget) => {
    pending.delete(target);
    cache.delete(target);
    if (!cache.size) fetchedAt = null;
  };
}
~~~~~

</details>

<details>
<summary><code>server/deleted-handles.ts</code> · 3512 B · LF-finalCRLF</summary>

<!-- file server/deleted-handles.ts LF-finalCRLF 3512 161989d82db676ad0afa752a78393e36a82267fc408e2e67312930dd80a2214d -->
~~~~~ts
import type { PaseoAgent } from "@getpaseo/client";
import { join } from "node:path";
import { z } from "zod";
import { readJson, replaceJson, serialFile } from "./atomic-json";
import { paseoHome } from "./host-client";

const MAX_TOMBSTONES = 5000;
const tombstones = () => join(paseoHome(), "archive-cleaner-deleted-handles.json");
const pending = () => join(paseoHome(), "archive-cleaner-pending-deletes.json");
const keySchema = z.string().refine(value => {
  try {
    const pair = JSON.parse(value);
    return Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === "string" && s.trim());
  } catch { return false; }
});
const records = z.array(keySchema);
const journal = z.array(z.object({
  hostId: z.string().min(1), id: z.string().min(1), archivedAt: z.iso.datetime({ offset: true }),
  keys: records,
}));
export type PendingDelete = z.infer<typeof journal>[number];

export function makeHandleKey(providerId: string, handle: string): string {
  return JSON.stringify([providerId, handle]);
}

export function agentHandleKeys({ provider, persistence }: Pick<PaseoAgent, "provider" | "persistence">) {
  const handles = [persistence?.sessionId, persistence?.nativeHandle];
  return [...new Set(handles.filter((h): h is string => typeof h === "string" && !!h.trim())
    .map(h => makeHandleKey(provider, h)))];
}

async function load<T>(file: string, parse: (data: unknown) => T[]) {
  try {
    const input = await readJson(file);
    return input === undefined ? [] : parse(input);
  } catch {
    throw new Error("删除记录损坏或不可读，请先检查记录文件。");
  }
}

export function loadPendingDeletes() {
  const file = pending();
  return serialFile(file, () => load(file, data => journal.parse(data)));
}

export async function loadDeletedHandles() {
  // Read the journal first. A confirmed deletion always reaches the permanent
  // records before its pending entry disappears.
  const unresolved = await loadPendingDeletes();
  const file = tombstones();
  const stored = await serialFile(file, () => load(file, data => records.parse(data)));
  return new Set([...stored, ...unresolved.flatMap(row => row.keys)]);
}

export async function recordDeletedHandles(keys: string[], signal?: AbortSignal) {
  if (!keys.length) return;
  const file = tombstones();
  await serialFile(file, async () => {
    const stored = new Set(await load(file, data => records.parse(data)));
    for (const key of records.parse(keys)) {
      stored.delete(key);
      stored.add(key);
    }
    await replaceJson(file, [...stored].slice(-MAX_TOMBSTONES), signal);
  });
}

export function sameTarget(a: Omit<PendingDelete, "keys">, b: Omit<PendingDelete, "keys">) {
  return a.hostId === b.hostId && a.id === b.id && a.archivedAt === b.archivedAt;
}

export function markPending(row: PendingDelete, reserve: boolean, signal: AbortSignal) {
  const file = pending();
  return serialFile(file, async () => {
    const existing = await load(file, data => journal.parse(data));
    const next = existing.filter(previous => !sameTarget(previous, row));
    if (reserve) next.push(row);
    await replaceJson(file, journal.parse(next), signal);
  });
}

// Import and deletion must also exclude one another across both provider handles.
const writing = new Set<string>();
export function claimHandles(keys: string[]) {
  if (keys.some(key => writing.has(key))) return;
  for (const key of keys) writing.add(key);
  return () => { for (const key of keys) writing.delete(key); };
}
~~~~~

</details>

<details>
<summary><code>server/hidden-subagents.ts</code> · 4733 B · LF</summary>

<!-- file server/hidden-subagents.ts LF 4733 ca7dde66f6840a4ffb22decaa2bfea588913149b96214d5fef917462fe55da68 -->
~~~~~ts
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { hiddenSubagentsChanged, type HiddenSubagentItem } from "../shared/hidden-subagents";
import type { Lifecycle } from "./lifecycle";

async function snapshot(paseo: PaseoApi, hostId: string, agentId: string, signal: AbortSignal) {
  const items = new Map<string, HiddenSubagentItem>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      filter: { includeBackground: true, includeArchived: false },
      page: { limit: 200, cursor }, signal, timeout: 8_000,
    });
    // 0.22.3 may finish an outstanding page even after cancellation.
    if (signal.aborted) return;
    for (const { agent } of entries) {
      const parentServer = agent.labels?.["paseo.parent-server-id"];
      if (agent.background !== true || agent.archivedAt || agent.internal ||
          agent.labels?.["paseo.parent-agent-id"] !== agentId ||
          (parentServer !== undefined && parentServer !== hostId)) continue;
      items.set(agent.id, {
        id: agent.id, workspaceId: agent.workspaceId ?? null, title: agent.title,
        status: agent.status, provider: agent.provider, model: agent.runtimeInfo?.model ?? agent.model,
        createdAt: agent.createdAt, pendingPermissionsCount: agent.pendingPermissions.length,
      });
    }
    if (!pageInfo.hasMore) break;
    cursor = pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor)) throw new Error("隐藏子任务分页游标无效。");
    cursors.add(cursor);
  } while (cursor);
  return [...items.values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
}

const hooks = [
  "agent.create.after", "agent.turn.before", "agent.turn.after", "agent.permission.before",
  "agent.permission.after", "agent.close.after", "agent.archive.after",
] as const;

export function registerHiddenSubagents(server: PluginServerContext, life: Lifecycle) {
  const watchers = new Set<{ notify(agent: PluginHookAgent): void; stop(): void }>();
  const notify = async ({ agent }: { agent: PluginHookAgent }) => {
    if (agent.background) for (const watcher of watchers) watcher.notify(agent);
  };
  const removers = hooks.map(name => server.addHook(name, notify));
  life.signal.addEventListener("abort", () => {
    for (const remove of removers) remove();
    for (const watcher of watchers) watcher.stop();
  }, { once: true });

  server.handle(hiddenSubagentsChanged, async ({ hostId, agentId }, ctx) => {
    if (life.disposed || ctx.signal.aborted) return;
    const { self } = await life.track(ctx.paseo.hosts.list());
    if (life.disposed || ctx.signal.aborted || hostId !== self.serverId) return;

    const controller = new AbortController();
    const { signal } = controller;
    let cancelTimer: (() => void) | undefined;
    let previous: string | undefined;
    let knownIds = new Set<string>();
    let reading = false;
    let queued = false;

    function stop() {
      controller.abort();
      cancelTimer?.();
      watchers.delete(watcher);
      ctx.signal.removeEventListener("abort", stop);
    }
    async function refresh() {
      if (signal.aborted) return;
      if (reading) { queued = true; return; }
      reading = true;
      try {
        const items = await snapshot(ctx.paseo, hostId, agentId, signal);
        if (!items || signal.aborted || queued) return;
        const json = JSON.stringify(items);
        if (previous === json) return;
        knownIds = new Set(items.map(item => item.id));
        try {
          await ctx.push({ items });
          previous = json;
        } catch { stop(); }
      } catch {
        // Keep the last complete snapshot. Only another lifecycle event retries.
        if (!signal.aborted) console.warn("隐藏子任务读取失败，等待下一次事件。");
      } finally {
        reading = false;
        if (queued && !signal.aborted) {
          queued = false;
          void life.track(refresh());
        }
      }
    }
    const watcher = {
      stop,
      notify(agent: PluginHookAgent) {
        // A close/archive event may arrive after the child has lost its parent label.
        if (agent.parentAgentId !== agentId && !knownIds.has(agent.id)) return;
        cancelTimer?.();
        queued = false;
        cancelTimer = life.later(150, () => {
          cancelTimer = undefined;
          void life.track(refresh());
        });
      },
    };
    watchers.add(watcher);
    ctx.signal.addEventListener("abort", stop, { once: true });
    await life.track(refresh());
    return stop;
  });
}
~~~~~

</details>

<details>
<summary><code>server/host-client.ts</code> · 9220 B · LF-finalCRLF</summary>

<!-- file server/host-client.ts LF-finalCRLF 9220 d67153de7069c134f553cb59ec99b829241cd7601ce4d5102fc696d037094653 -->
~~~~~ts
import type { PaseoWorkspace } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import type { setWorkspaceReadState } from "../shared/sidebar";
import { createLeanHostClient, type DaemonClientCore } from "@getpaseo/client/node/lean";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";

// A sidebar can list multiple hosts, while an RPC runs on one installation.
export async function currentHost({ paseo }: PluginHandlerContext, expectedHostId?: string) {
  const { self } = await paseo.hosts.list();
  if (!self.serverId || (expectedHostId !== undefined && self.serverId !== expectedHostId)) {
    throw new Error("该工作区不属于当前主机。");
  }
  return self.serverId;
}

async function fetchActiveWorkspace(client: DaemonClientCore, workspaceId: string) {
  return requireActiveWorkspace(await client.fetchWorkspace(workspaceId), workspaceId);
}

export function requireActiveWorkspace(workspace: PaseoWorkspace | null, workspaceId: string) {
  if (!workspace || workspace.id !== workspaceId || workspace.archivingAt != null || workspace.internal) {
    throw new Error("工作区已不可用。");
  }
  return workspace;
}

export async function applyWorkspaceReadState(
  client: DaemonClientCore,
  { workspaceId, unread, expectedStatus, expectedStatusEnteredAt, expectedLastUserMessageAt }: RpcInput<typeof setWorkspaceReadState>,
  signal?: AbortSignal,
) {
  const workspace = await fetchActiveWorkspace(client, workspaceId);
  if (signal) assertActive(signal);
  const { status, statusEnteredAt } = workspace;
  if (expectedLastUserMessageAt !== undefined &&
      (workspace.lastUserMessageAt ?? null) !== expectedLastUserMessageAt) {
    throw new Error("工作区已有新消息，请重新查看。");
  }
  if (expectedStatus !== undefined && status !== expectedStatus) {
    if (status === (unread ? "attention" : "done")) return;
    throw new Error("工作区状态已改变。");
  }
  if (expectedStatusEnteredAt !== undefined && (statusEnteredAt ?? null) !== expectedStatusEnteredAt) {
    throw new Error("工作区状态已更新。");
  }
  if (unread && status === "done") {
    if (!client.getLastServerInfoMessage()?.features?.workspaceMarkUnread) {
      throw new Error("当前主机不支持标记为未读。");
    }
    await client.markWorkspaceUnread(workspaceId);
  } else if (!unread && (status === "attention" || status === "failed")) {
    await client.clearWorkspaceAttention(workspaceId);
  } else if (status !== (unread ? "attention" : "done")) {
    throw new Error("工作区状态已改变。");
  } else return;
  // Only chain a subsequent action to this specific transition. Never
  // authorize clearing an unrelated attention event using an old click.
  const fresh = await fetchActiveWorkspace(client, workspaceId);
  if (fresh.status !== (unread ? "attention" : "done") ||
      fresh.lastUserMessageAt !== workspace.lastUserMessageAt) {
    throw new Error("主机返回的工作区状态已变化，请重新查看。");
  }
  return {
    expectedStatus: fresh.status, expectedStatusEnteredAt: fresh.statusEnteredAt ?? null,
    expectedLastUserMessageAt: fresh.lastUserMessageAt ?? null,
  };
}

export function paseoHome() {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

async function probeEndpoint(serverId: string, signal: AbortSignal): Promise<string> {
  const status = await execCommand(process.env.PASEO_CLI || "paseo", [
    "--home", paseoHome(), "daemon", "status", "--json",
  ], { timeout: 8_000, maxBuffer: 256 * 1024, signal, shell: false });
  const host = JSON.parse(status.stdout);
  const endpoint = host.ownerEndpoint || host.listen;
  if (host.connectedDaemon !== "reachable" || host.serverId !== serverId ||
      typeof endpoint !== "string" || !endpoint.trim()) {
    throw new Error("命令行与当前 Paseo 主机不一致或主机不可用。");
  }
  return endpoint;
}

export function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error("插件已停用。");
}

export function assertHost(client: DaemonClientCore, serverId: string) {
  if (!serverId || client.getConnectionState().status !== "connected" ||
      client.getLastServerInfoMessage()?.serverId !== serverId) {
    throw new Error("主机连接已断开或主机身份已改变。");
  }
}

type Slot = {
  serverId: string;
  endpoint: string;
  client: DaemonClientCore;
  ready: Promise<void>;
  users: number;
  idle?: ReturnType<typeof setTimeout>;
  release?: () => void;
};

// Each plugin process belongs to one installation. Keep identity checks on
// checkout even when both endpoint discovery and the socket are still warm.
export class HostPool {
  private readonly abort = new AbortController();
  private readonly endpoints = new Map<string, { expires: number; pending: Promise<string> }>();
  private readonly slots = new Map<string, Slot>();
  private readonly closing = new Set<Promise<void>>();
  private readonly active = new Set<Promise<unknown>>();
  private readonly probe: typeof probeEndpoint;
  private readonly create: typeof createLeanHostClient;

  constructor(probe = probeEndpoint, create = createLeanHostClient) {
    this.probe = probe;
    this.create = create;
  }

  private evict(key: string, slot: Slot, disconnected = false) {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    if (disconnected) this.endpoints.delete(slot.serverId);
    clearTimeout(slot.idle);
    slot.release?.();
    const closing = slot.client.close().catch(() => {});
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }

  private async endpoint(serverId: string) {
    assertActive(this.abort.signal);
    const cached = this.endpoints.get(serverId);
    if (cached && cached.expires > Date.now()) return cached.pending;
    const entry = { expires: Date.now() + 60_000, pending: this.probe(serverId, this.abort.signal) };
    this.endpoints.set(serverId, entry);
    try {
      const endpoint = await entry.pending;
      for (const [key, slot] of this.slots) {
        if (slot.serverId === serverId && slot.endpoint !== endpoint) this.evict(key, slot);
      }
      return endpoint;
    } catch (error) {
      if (this.endpoints.get(serverId) === entry) this.endpoints.delete(serverId);
      throw error;
    }
  }

  async run<T>(serverId: string, run: (client: DaemonClientCore) => Promise<T>, projectless = true): Promise<T> {
    if (!serverId) throw new Error("缺少主机身份。");
    const endpoint = await this.endpoint(serverId);
    assertActive(this.abort.signal);
    const key = JSON.stringify([serverId, endpoint, projectless]);
    let slot = this.slots.get(key);
    if (!slot) {
      const client = this.create(endpoint, {
        clientId: projectless ? "archive-cleaner-history" : "archive-cleaner-workspaces",
        clientType: "cli", connectTimeoutMs: 6_000, reconnect: { enabled: false },
        capabilities: { projectless_workspaces: projectless, all_providers: true },
      });
      const next: Slot = { serverId, endpoint, client, users: 0, ready: client.connect() };
      this.slots.set(key, next);
      const removeStatus = client.subscribeRawMessages(message => {
        if (message.type === "status" && client.getConnectionState().status === "connected" &&
            client.getLastServerInfoMessage()?.serverId !== serverId) this.evict(key, next, true);
      });
      const removeConnection = client.subscribeConnectionStatus(state => {
        if (state.status === "disconnected" || state.status === "disposed") this.evict(key, next, true);
      });
      next.release = () => { removeStatus(); removeConnection(); };
      if (this.slots.get(key) !== next) next.release();
      slot = next;
    }
    ++slot.users;
    clearTimeout(slot.idle);
    try {
      try {
        await slot.ready;
        assertActive(this.abort.signal);
        if (this.slots.get(key) !== slot) throw new Error("主机连接已失效。");
        assertHost(slot.client, serverId);
      } catch (error) {
        this.evict(key, slot, true);
        throw error;
      }
      const task = run(slot.client);
      this.active.add(task);
      try { return await task; }
      finally { this.active.delete(task); }
    } finally {
      if (--slot.users === 0 && this.slots.get(key) === slot) {
        const current = slot;
        current.idle = setTimeout(() => this.evict(key, current), 45_000);
        current.idle.unref();
      }
    }
  }

  async dispose() {
    this.abort.abort();
    for (const [key, slot] of this.slots) this.evict(key, slot);
    const probes = [...this.endpoints.values()].map(entry => entry.pending);
    this.endpoints.clear();
    await Promise.allSettled([...this.closing, ...this.active, ...probes]);
  }
}

export const hostPool = new HostPool();

export async function withHostClient<T>(
  context: PluginHandlerContext,
  run: (client: DaemonClientCore) => Promise<T>,
  expectedHostId?: string,
  projectless = true,
): Promise<T> {
  return hostPool.run(await currentHost(context, expectedHostId), run, projectless);
}
~~~~~

</details>

<details>
<summary><code>server/import.ts</code> · 14143 B · LF-finalCRLF</summary>

<!-- file server/import.ts LF-finalCRLF 14143 adce528b9a4922fc29202131b20886cc10152213ae34a8b259deaa566120eb3c -->
~~~~~ts
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHmac, randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { importSession, listImportable, type ImportCandidate, type ImportProject } from "../shared/import";
import { history } from "./agent-history";
import { agentHandleKeys, claimHandles, loadDeletedHandles, makeHandleKey } from "./deleted-handles";
import { assertActive, assertHost, withHostClient } from "./host-client";

type Request = RpcInput<typeof importSession>;
type Source = Awaited<ReturnType<DaemonClientCore["fetchRecentProviderSessions"]>>["entries"][number];
const signingKey = randomBytes(32);

// Decode provider file URIs and Windows URI paths only. An ordinary path
// containing literal percent signs must survive unchanged.
export function normalizeProviderCwd(raw: string) {
  if (/^file:\/\//i.test(raw)) return fileURLToPath(raw);
  if (process.platform === "win32" && /^\/[a-z]:[\\/]/i.test(raw)) {
    return raw.slice(1).replace(/(%[0-9a-f]{2})+/gi, seq => {
      try { return decodeURIComponent(seq); } catch { return seq; }
    }).replace(/\//g, "\\");
  }
  return raw;
}

function keyOf(directory: string) {
  return process.platform === "win32" ? directory.toLowerCase() : directory;
}

export async function verifiedDirectory(input: string) {
  if (!path.isAbsolute(input) || input.includes("\0") ||
      (process.platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2}[^?./\\])/i.test(input))) {
    throw new Error("来源目录必须是完整绝对路径。");
  }
  const actual = await realpath(input);
  if (!(await stat(actual)).isDirectory()) throw new Error("来源路径不是目录。");
  return actual;
}

async function bounded<T, R>(items: T[], run: (item: T) => Promise<R>) {
  const result: R[] = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, 6) }, async () => {
    while (index < items.length) {
      const i = index++;
      result[i] = await run(items[i]);
    }
  }));
  return result;
}

async function knownHandles(client: DaemonClientCore, signal: AbortSignal) {
  const [agents, deleted] = await Promise.all([history(client, "all", signal), loadDeletedHandles()]);
  return new Set([...deleted, ...agents.flatMap(agentHandleKeys)]);
}

async function readPlacements(client: DaemonClientCore, signal: AbortSignal, strict: boolean) {
  const { projects } = await client.listProjects();
  const owners = new Map(projects.map(p => [p.projectId, p]));
  const dirs = new Map<string, Promise<string | undefined>>();
  function directoryKey(directory: string) {
    let entry = dirs.get(directory);
    if (!entry) {
      entry = verifiedDirectory(directory).then(keyOf).catch(error => {
        if (!strict) return keyOf(path.resolve(directory)); // grouping for display only
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      dirs.set(directory, entry);
    }
    return entry;
  }
  const roots = new Map<string, string>();
  const workspaces = new Map<string, { id: string; projectId: string | null; createdAt?: string }>();
  const projectKeys = await bounded(projects, p => directoryKey(p.projectRootPath));
  projects.forEach((p, i) => {
    const key = projectKeys[i];
    if (key) roots.set(key, p.projectId);
  });
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    assertActive(signal);
    const page = await client.fetchWorkspaces({ page: { limit: 200, cursor } });
    const rows = page.entries.filter(w => !w.background && !w.internal && !w.archivingAt);
    const keys = await bounded(rows, w => directoryKey(w.workspaceDirectory));
    rows.forEach((w, i) => {
      const key = keys[i];
      if (!key) return;
      const previous = workspaces.get(key);
      if (!previous || (w.createdAt ?? "") < (previous.createdAt ?? "") ||
          (w.createdAt === previous.createdAt && w.id < previous.id)) {
        workspaces.set(key, { id: w.id, projectId: w.projectId, createdAt: w.createdAt });
      }
    });
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (typeof page.pageInfo.hasMore !== "boolean" || (page.pageInfo.hasMore && !cursor) || (cursor && cursors.has(cursor))) throw new Error("工作区分页不完整。");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  // A worktree can be outside the project root. Prefer the longest ancestor.
  for (const [key, w] of workspaces) if (w.projectId) roots.set(key, w.projectId);
  const parents = [...roots.keys()].sort((a, b) => b.length - a.length);
  return async (cwd: string) => {
    const key = await directoryKey(cwd);
    if (!key) throw new Error("来源目录不存在。");
    const root = parents.find(p => p === key || key.startsWith(p.endsWith(path.sep) ? p : p + path.sep));
    const workspace = workspaces.get(key);
    const projectId = workspace ? workspace.projectId : (root && roots.get(root));
    const owner = projectId ? owners.get(projectId) : undefined;
    if (strict && projectId && !owner) throw new Error("目标工作区的项目已不可用。");
    return { key, owner, workspace, nested: !!root && root !== key };
  };
}
type Placement = Awaited<ReturnType<Awaited<ReturnType<typeof readPlacements>>>>;

function eligible(e: Source) {
  return !!e.cwd && !!e.providerHandleId && !/<paseo-message\b/i.test(`${e.title ?? ""}\n${e.firstPromptPreview ?? ""}`);
}

// The signed discovery proof survives searches and paging, but is valid only
// for the exact provider record, host, real path, project and old workspace.
function token(hostId: string, e: Source, place: Placement, workspaceId: string | null, query?: string) {
  return createHmac("sha256", signingKey).update(JSON.stringify([
    hostId, e.providerId, e.providerHandleId, e.cwd, place.key, place.owner?.projectId ?? null, workspaceId, query ?? "",
  ])).digest("hex");
}

async function indexes(client: DaemonClientCore, signal: AbortSignal) {
  const [known, placement] = await Promise.all([knownHandles(client, signal), readPlacements(client, signal, false)]);
  return { known, placement };
}
type Indexes = Awaited<ReturnType<typeof indexes>>;

export async function discover(
  client: DaemonClientCore, hostId: string, input: RpcInput<typeof listImportable>,
  signal: AbortSignal, index = indexes(client, signal),
) {
  const [snapshot, { known: initial, placement }] = await Promise.all([client.getProvidersSnapshot(), index]);
  const known = new Set(initial);
  const providers = snapshot.entries.filter(p => p.enabled && p.status === "ready");
  const query = input.query?.trim() || undefined;
  const pages = await bounded(providers, async p => {
    assertActive(signal);
    try {
      return await client.fetchRecentProviderSessions({ providers: [p.provider], query, limit: input.limit });
    } catch { return undefined; }
  });
  const errors: string[] = [];
  const sources: Source[] = [];
  let hasMore = false;
  for (const [i, page] of pages.entries()) {
    const provider = providers[i];
    if (!page) { errors.push(provider.label + "：无法读取来源会话。"); continue; }
    for (const error of page.providerErrors ?? []) errors.push(provider.label + "：" + error.message);
    hasMore ||= page.entries.length >= input.limit;
    for (const e of page.entries) {
      const key = makeHandleKey(e.providerId, e.providerHandleId);
      if (!eligible(e) || e.providerId !== provider.provider || known.has(key)) continue;
      sources.push(e);
      known.add(key);
    }
  }
  sources.sort((a,b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const groups = new Map<string, ImportProject>();
  const entries = await bounded(sources, async e => {
    assertActive(signal);
    try {
      const cwd = normalizeProviderCwd(e.cwd);
      const place = await placement(cwd);
      const workspaceId = place.workspace?.id ?? null;
      const row: ImportCandidate = {
        providerId: e.providerId, providerLabel: e.providerLabel, handle: e.providerHandleId,
        cwd, workspaceId, updatedAt: e.lastActivityAt, sourceQuery: query,
        title: e.title?.trim() || e.firstPromptPreview?.trim() || "未命名会话",
        discoveryToken: token(hostId, e, place, workspaceId, query),
      };
      return { row, place };
    } catch { errors.push(e.providerLabel + "：来源目录无效。"); }
  });
  for (const entry of entries) {
    if (!entry) continue;
    const { row, place: { key, owner } } = entry;
    const id = owner ? owner.projectId : "directory:" + key;
    const group: ImportProject = groups.get(id) ?? {
      id, title: owner?.projectCustomName || owner?.projectDisplayName ||
        `未注册目录 · ${path.basename(row.cwd) || row.cwd}`,
      directory: owner?.projectRootPath ?? row.cwd, sessions: [],
    };
    group.sessions.push(row);
    groups.set(id, group);
  }
  return { groups: [...groups.values()], hasMore, errors };
}

async function recheck(client: DaemonClientCore, row: Request, signal: AbortSignal, created?: string) {
  const { providerId, handle, sourceQuery } = row;
  assertActive(signal);
  const snapshot = await client.getProvidersSnapshot();
  if (!snapshot.entries.some(p => p.provider === providerId && p.enabled && p.status === "ready")) {
    throw new Error("来源已不可用。");
  }
  assertActive(signal);
  const [page, placement] = await Promise.all([
    client.fetchRecentProviderSessions({ providers: [providerId], query: sourceQuery, limit: 200 }),
    readPlacements(client, signal, true),
  ]);
  const candidates = page.entries.filter(e => e.providerId === providerId && e.providerHandleId === handle);
  const entry = candidates[0];
  if (page.providerErrors?.length || candidates.length !== 1 || !eligible(entry) || normalizeProviderCwd(entry.cwd) !== row.cwd) {
    throw new Error("来源会话或原始目录已变化，请刷新。");
  }
  const place = await placement(row.cwd);
  if ((place.workspace?.id ?? null) !== (created ?? row.workspaceId) ||
      token(row.hostId, entry, place, row.workspaceId, sourceQuery) !== row.discoveryToken) {
    throw new Error("目录、项目或工作区归属已变化，请重新勾选。");
  }
  // Native import can restore archives. Never use a cached index here.
  if ((await knownHandles(client, signal)).has(makeHandleKey(providerId, handle))) {
    throw new Error("此会话已在 Paseo 中（含归档）或存在删除记录。");
  }
  const cwd = await verifiedDirectory(row.cwd);
  if (keyOf(cwd) !== place.key) throw new Error("来源目录发生变化。");
  assertHost(client, row.hostId);
  assertActive(signal);
  return { ...place, cwd };
}

export async function importOne(
  client: DaemonClientCore, row: Request, signal: AbortSignal, invalidate: () => void, deadline = Infinity,
):
  Promise<RpcOutput<typeof importSession>> {
  const release = claimHandles([makeHandleKey(row.providerId, row.handle)]);
  if (!release) return { agentId: null, error: "同一来源会话正在操作。" };
  let submitted = false;
  let created: string | undefined;
  try {
    let place = await recheck(client, row, signal);
    if (Date.now() >= deadline) throw new Error("来源核验已超时，请重新提交。");
    if (!row.workspaceId && place.owner && place.nested) {
      assertActive(signal);
      submitted = true;
      const result = await client.createWorkspace({
        source: { kind: "directory", projectId: place.owner.projectId, path: place.cwd },
      });
      if (result.error && !result.workspace) return { agentId: null, error: result.error };
      if (!result.workspace?.id || result.error) throw new Error("工作区创建结果未知。");
      created = result.workspace.id;
      submitted = false;
      place = await recheck(client, row, signal, created);
    }
    if (Date.now() >= deadline) throw new Error("工作区核验已超时，请重新提交。");
    const workspaceId = created ?? row.workspaceId;
    assertActive(signal);
    assertHost(client, row.hostId);
    submitted = true;
    const agent = await client.importAgent({
      providerId: row.providerId, providerHandleId: row.handle, cwd: place.cwd,
      // A targetless native import could restore an archived workspace here.
      ...(workspaceId ? { workspaceId } : { newWorkspace: true }),
    });
    if (!agent.id || agent.provider !== row.providerId || agent.archivedAt ||
        (workspaceId && workspaceId !== agent.workspaceId)) throw new Error("导入回执不匹配。");
    return { agentId: agent.id };
  } catch (error) {
    const prefix = created ? "已创建项目工作区。" : "";
    if (submitted) return { agentId: null, unknown: true, error: prefix + "提交结果未知，已停止导入，请人工核实。" };
    return { agentId: null, error: prefix + (error instanceof Error ? error.message : "来源复核失败。") };
  } finally {
    release();
    if (submitted || created) invalidate();
  }
}

export function registerImports(server: PluginServerContext, signal: AbortSignal) {
  let cache: { client: DaemonClientCore; expires: number; value: Promise<Indexes> } | undefined;
  const invalidate = () => { cache = undefined; };
  server.handle(listImportable, (input, context) => withHostClient(context, async client => {
    const hostId = client.getLastServerInfoMessage()!.serverId;
    if (input.refresh || cache?.client !== client || cache.expires <= Date.now()) {
      const entry = { client, expires: Date.now() + 15_000, value: indexes(client, signal) };
      cache = entry;
      void entry.value.catch(() => { if (cache === entry) invalidate(); });
    }
    return discover(client, hostId, input, signal, cache.value);
  }));
  server.handle(importSession, (row, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, client => importOne(client, row, signal, invalidate, deadline), row.hostId);
  });
  return invalidate;
}
~~~~~

</details>

<details>
<summary><code>server/lifecycle.ts</code> · 3162 B · LF-finalCRLF</summary>

<!-- file server/lifecycle.ts LF-finalCRLF 3162 dba48a112e8c406fffae4c684d081d1d32cd39ee99d41f6b4b516ace111239d6 -->
~~~~~ts
import type { ChildProcess } from "node:child_process";

// React Native declares a narrower global AbortSignal in this shared TS project.
// The server runs on Node 24, whose native combinator uses weak dependencies.
export function anySignal(signals: AbortSignal[]) {
  return (AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal }).any(signals);
}

export function assertActive(signal: AbortSignal) {
  if (signal.aborted) throw new Error("操作已取消。");
}

// One scope per registration. Per-operation aborts and unload use the same
// cancellation path, so even operations still starting cannot acquire resources.
export class Lifecycle {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly tasks = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  get disposed() { return this.signal.aborted; }

  track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    const done = () => this.tasks.delete(task);
    task.then(done, done);
    return task;
  }

  later(ms: number, run: () => void) {
    assertActive(this.signal);
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, ms);
    this.timers.add(timer);
    timer.unref();
    return () => { clearTimeout(timer); this.timers.delete(timer); };
  }

  // Only signal a live child handle that we spawned. Never rediscover a PID.
  ownChild(child: ChildProcess, signal: AbortSignal = this.signal): Promise<void> {
    const cancellation = signal === this.signal ? signal : anySignal([this.signal, signal]);
    return this.track(new Promise<void>(resolve => {
      let exited = false;
      let fallback: NodeJS.Timeout | undefined;
      const live = () => !exited && child.exitCode == null && child.signalCode == null && !!child.pid;
      const stop = () => {
        if (!live()) return;
        try { child.kill("SIGTERM"); } catch { /* Try the bounded fallback below. */ }
        if (live()) {
          fallback = setTimeout(() => {
            if (!live()) return;
            try { child.kill("SIGKILL"); } catch { /* Never signal a PID separately. */ }
          }, 500);
          fallback.unref();
        }
      };
      const gone = () => {
        if (exited) return;
        exited = true;
        clearTimeout(fallback);
        cancellation.removeEventListener("abort", stop);
        resolve();
      };
      child.once("exit", gone);
      child.once("close", gone);
      child.on("error", () => { if (!child.pid) gone(); });
      cancellation.addEventListener("abort", stop, { once: true });
      if (cancellation.aborted) stop();
    }));
  }

  dispose() {
    if (this.closing) return this.closing;
    this.controller.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.closing = new Promise<void>(resolve => {
      const deadline = setTimeout(resolve, 1500);
      void Promise.allSettled([...this.tasks]).then(() => {
        clearTimeout(deadline);
        resolve();
      });
    });
    return this.closing;
  }
}
~~~~~

</details>

<details>
<summary><code>server/open-workspace-folder.ts</code> · 3740 B · LF-finalCRLF</summary>

<!-- file server/open-workspace-folder.ts LF-finalCRLF 3740 53635fbd1eeb92ca0bdec10f931b21eee25519431a18ae34ed70b4379fec217d -->
~~~~~ts
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { sameWorkspaceDirectory, type openWorkspaceFolder } from "../shared/sidebar";
import { currentHost, requireActiveWorkspace } from "./host-client";

export async function showWorkspaceFolder(
  input: RpcInput<typeof openWorkspaceFolder>,
  context: PluginHandlerContext,
  signal?: AbortSignal,
): Promise<RpcOutput<typeof openWorkspaceFolder>> {
  const workspaceId = "validateWorkspaceId" in input ? input.validateWorkspaceId : input.workspaceId;
  await currentHost(context, input.hostId);
  const workspace = requireActiveWorkspace(await context.paseo.workspaces.ref(workspaceId).refresh(), workspaceId);
  const path = workspace.workspaceDirectory;
  if (!path || !isAbsolute(path)) throw new Error(`工作区没有可用的绝对目录（${path || "空路径"}）。`);
  const windows = process.platform === "win32";
  const expected = "validateWorkspaceId" in input ? input.expectedDirectory : undefined;
  if (expected !== undefined && !sameWorkspaceDirectory(path, expected, windows)) {
    throw new Error(`工作区目录已改变，原目录「${expected}」，当前目录「${path}」。`);
  }
  const folder = await realpath(path);
  const actual = await stat(folder, { bigint: true });
  if (!actual.isDirectory()) throw new Error(`工作区路径「${folder}」不是目录。`);
  // A Windows directory can opt into case sensitivity. Confirm equivalent
  // spellings identify the same directory before handing the daemon path to Electron.
  if (windows && expected !== undefined && expected !== path) {
    const original = await stat(win32.normalize(expected), { bigint: true });
    if (original.dev !== actual.dev || original.ino !== actual.ino) {
      throw new Error(`工作区目录已改变，原目录「${expected}」，当前真实目录「${folder}」。`);
    }
  }

  if (signal?.aborted) throw new Error("插件已停用。");
  if ("validateWorkspaceId" in input) {
    if (folder.trim() !== folder) throw new Error(`桌面端无法保留目录「${folder}」首尾的空白字符。`);
    return { ok: true, verifiedDirectory: folder };
  }

  const command = windows ? join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
    : process.platform === "darwin" ? "/usr/bin/open"
    : process.platform === "linux" ? "xdg-open" : null;
  if (!command) throw new Error("当前主机不支持打开文件管理器。");
  // Use Finder explicitly so a workspace ending in .app isn't launched.
  const args = process.platform === "darwin" ? ["-a", "Finder", folder] : [folder];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: "ignore", detached: true });
    let startup: ReturnType<typeof setTimeout> | undefined;
    child.once("error", error => {
      clearTimeout(startup);
      reject(error);
    });
    // File managers (Explorer, xdg-open) may stay alive as the window owner,
    // or hand off to the existing shell. Catch immediate launch failures then unref.
    child.once("spawn", () => {
      child.unref();
      startup = setTimeout(resolve, 1500);
    });
    child.once("close", (code, signal) => {
      clearTimeout(startup);
      if (code === 0 || (windows && code === 1)) resolve();
      else reject(new Error(`文件管理器启动失败（${signal ?? code}）。`));
    });
  }).catch(error => {
    throw new Error(`主机打开真实目录「${folder}」失败，${String(error)}`);
  });
  return { ok: true };
}
~~~~~

</details>

<details>
<summary><code>server/workflow.ts</code> · 9055 B · LF-finalCRLF</summary>

<!-- file server/workflow.ts LF-finalCRLF 9055 167aece392f8fe691d6da179946c39ef3b524e6e9f63206c54b4cf6fc7fc975d -->
~~~~~ts
import type { PaseoAgent } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import type { z } from "zod";
import {
  archiveAgentSafely, batchArchiveAgents, inspectAgentRelation, listUnarchivedCandidates,
  subagentCreated, type AgentRelation,
} from "../shared/workflow";
import { hasActivity, history, validTimestamp } from "./agent-history";
import { loadPolicy } from "./cleanup-policy";
import { assertActive, assertHost, currentHost, withHostClient } from "./host-client";
import type { Lifecycle } from "./lifecycle";

type Target = RpcInput<typeof inspectAgentRelation>;
type Event = z.infer<typeof subagentCreated.event>;
const parentId = (a: PaseoAgent) => a.labels?.["paseo.parent-agent-id"]?.trim() || null;
const parentServer = (a: PaseoAgent) => a.labels?.["paseo.parent-server-id"]?.trim() || null;
const running = (a: PaseoAgent) => !["closed", "idle", "error"].includes(a.status) || hasActivity(a);
const safe = (a: PaseoAgent) => !a.background && !a.internal && !a.archivedAt &&
  (a.status === "closed" || a.status === "idle") && !hasActivity(a);

// Host 0.22.3 cascades by parent agent ID alone, including nested children.
// Parent server identity therefore contributes to confirmation, never exclusion.
export function describeRelation(hostId: string, agent: PaseoAgent, active: PaseoAgent[]): AgentRelation {
  const byParent = new Map<string, PaseoAgent[]>();
  for (const a of active) {
    const parent = parentId(a);
    if (!parent || a.archivedAt) continue;
    const children = byParent.get(parent) ?? [];
    children.push(a);
    byParent.set(parent, children);
  }
  const family = new Map([[agent.id, agent]]);
  for (const row of family.values()) {
    for (const child of byParent.get(row.id) ?? []) if (!family.has(child.id)) family.set(child.id, child);
  }
  const all = [...family.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const stamp = all.map(a => [
    a.id, a.workspaceId ?? null, parentServer(a), parentId(a), a.status, running(a),
    a.activeTurn?.turnId ?? null, a.nextTurnPending ?? false, a.pendingPermissions?.length ?? null,
    a.waitingOn ?? 0, a.localWaitingOn ?? 0, a.backgroundWork?.count ?? 0,
  ]);
  const children = all.filter(a => a.id !== agent.id);
  return {
    agentId: agent.id, title: agent.title || "未命名会话", status: agent.status,
    hasParent: !!parentId(agent), parentAgentId: parentId(agent), parentServerId: parentServer(agent),
    childCount: children.length, childTitles: children.slice(0, 10).map(a => a.title || a.id.slice(0, 8)),
    isRunning: all.some(running),
    relationStamp: createHash("sha256").update(JSON.stringify([hostId, agent.id, stamp])).digest("hex"),
  };
}

async function inspect(client: DaemonClientCore, target: Target, signal: AbortSignal) {
  const active = await history(client, "active", signal);
  const snapshot = await client.fetchAgent({ agentId: target.agentId, timeout: 4_000 });
  const agent = snapshot?.agent;
  if (!agent || agent.id !== target.agentId || agent.workspaceId !== target.workspaceId ||
      agent.archivedAt || agent.internal || agent.background) throw new Error("会话、工作区或归档状态已变化。");
  assertHost(client, target.hostId);
  assertActive(signal);
  return { relation: describeRelation(target.hostId, agent, active), agent };
}

const archiving = new Set<string>();
type ArchiveResult = RpcOutput<typeof archiveAgentSafely> & { skipped?: boolean };

async function archive(
  client: DaemonClientCore, context: PluginHandlerContext, target: Target, signal: AbortSignal,
  invalidate: () => void, deadline: number, confirmation?: RpcInput<typeof archiveAgentSafely>,
): Promise<ArchiveResult> {
  const key = JSON.stringify([target.hostId, target.agentId]);
  if (archiving.has(key)) return { ok: false, skipped: true, error: "此会话正在归档。" };
  archiving.add(key);
  let submitted = false;
  try {
    const { relation, agent } = await inspect(client, target, signal);
    if (confirmation) {
      if (confirmation.relationStamp !== relation.relationStamp ||
          (relation.isRunning && confirmation.allowRunning !== true)) {
        return { ok: false, needsReconfirm: true, relation };
      }
    } else if (!safe(agent) || relation.hasParent || relation.childCount) {
      return { ok: false, skipped: true, error: "会话存在活动、等待或父子关系，已跳过。" };
    }
    if (Date.now() >= deadline) return { ok: false, skipped: true, error: "归档核验超时，请刷新重试。" };
    const ref = context.paseo.agents.ref(target.agentId);
    assertActive(signal);
    assertHost(client, target.hostId);
    submitted = true;
    const receipt = await ref.archive();
    if (!validTimestamp(receipt?.archivedAt)) throw new Error("归档回执无效。");
    return { ok: true };
  } catch (error) {
    if (submitted) return { ok: false, unknown: true, error: "归档结果未知，请刷新后核实。" };
    return { ok: false, skipped: true, error: error instanceof Error ? error.message : "归档前复核失败。" };
  } finally {
    archiving.delete(key);
    if (submitted) invalidate();
  }
}

export function registerWorkflowTools(server: PluginServerContext, life: Lifecycle, invalidate: () => void) {
  const { signal } = life;
  const subscribers = new Set<(event: Event) => void>();
  server.handle(subagentCreated, (_, ctx) => {
    const push = (event: Event) => {
      if (signal.aborted || ctx.signal.aborted) return;
      try { void life.track(ctx.push(event)).catch(() => subscribers.delete(push)); }
      catch { subscribers.delete(push); }
    };
    subscribers.add(push);
    return () => { subscribers.delete(push); };
  });
  const removeCreateHook = server.addHook("agent.create.after", async ({ agent }, context) => {
    if (!subscribers.size || signal.aborted || !agent.parentAgentId || agent.background || !agent.workspaceId) return;
    const [hostId, snap] = await Promise.all([currentHost(context), context.paseo.agents.ref(agent.id).refresh()]);
    const fresh = snap?.agent;
    if (!fresh || fresh.id !== agent.id || fresh.archivedAt || fresh.background || fresh.internal ||
        fresh.workspaceId !== agent.workspaceId || parentId(fresh) !== agent.parentAgentId) return;
    const parentServerId = parentServer(fresh);
    if (parentServerId && parentServerId !== hostId) return;
    if (!(await loadPolicy()).autoOpenSubagentTab || signal.aborted || context.signal.aborted) return;
    const event = {
      hostId, agentId: fresh.id, workspaceId: agent.workspaceId, parentServerId,
      parentAgentId: agent.parentAgentId, title: fresh.title ?? null,
    };
    for (const push of subscribers) push(event);
  });

  server.handle(inspectAgentRelation, (input, context) => withHostClient(context,
    async client => (await inspect(client, input, signal)).relation, input.hostId));
  server.handle(archiveAgentSafely, (input, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, client => archive(client, context, input, signal, invalidate, deadline, input), input.hostId);
  });
  server.handle(listUnarchivedCandidates, (_, context) => withHostClient(context, async client => {
    const active = await history(client, "active", signal);
    const parents = new Set(active.map(parentId));
    const candidates = active.filter(safe).map(a => ({
      id: a.id, workspaceId: a.workspaceId ?? null,
      title: a.title || "未命名会话", status: a.status, updatedAt: a.updatedAt || "",
      hasParent: !!parentId(a), hasChildren: parents.has(a.id),
    })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { candidates, workspaceIds: [...new Set(candidates.flatMap(a => a.workspaceId ? [a.workspaceId] : []))] };
  }));

  server.handle(batchArchiveAgents, ({ hostId, targets }, context) => {
    const deadline = Date.now() + 20_000;
    return withHostClient(context, async client => {
      const result: RpcOutput<typeof batchArchiveAgents> = { archivedIds: [], skipped: [], failed: [], unknown: [] };
      for (const { id, workspaceId } of targets) {
        if (signal.aborted || !workspaceId || Date.now() >= deadline) {
          result.skipped.push({ id, message: "工作区或本批次已失效，未提交。" });
          continue;
        }
        const item = await archive(client, context, { hostId, workspaceId, agentId: id }, signal, invalidate, deadline);
        if (item.ok) result.archivedIds.push(id);
        else {
          const kind = item.unknown ? "unknown" : item.skipped ? "skipped" : "failed";
          result[kind].push({ id, message: item.error || "归档失败。" });
          if (item.unknown) break;
        }
      }
      return result;
    }, hostId);
  });
  return () => { removeCreateHook(); subscribers.clear(); };
}
~~~~~

</details>

#### client（25）

<details>
<summary><code>client/agent-archive-pill.tsx</code> · 6294 B · LF-finalCRLF</summary>

<!-- file client/agent-archive-pill.tsx LF-finalCRLF 6294 6f36d8fc8443f364d0060bf3f3fc9b70b29037493ce19518ef1c44f7f2ca46af -->
~~~~~tsx
import {
  useRpc,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useLive } from "./use-live";
import { closeOriginalTab, originalTab } from "./workspace-tabs-helper";
import {
  archiveAgentSafely,
  inspectAgentRelation,
  type AgentRelation,
} from "../shared/workflow";

export function AgentArchivePill(props: PluginComposerPillItemProps) {
  return <TargetPill key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])} {...props} />;
}

type Review = { relation: AgentRelation; tabId: string };

function TargetPill({
  host,
  agentId,
  workspaceId,
  theme,
}: PluginComposerPillItemProps) {
  const inspectRelation = useRpc(inspectAgentRelation);
  const archiveSafely = useRpc(archiveAgentSafely);
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const live = useLive();
  const inFlight = useRef(false);
  const [review, setReview] = useState<Review | null>(null);
  const confirmRelation = review?.relation;
  const action = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (confirmed: Review | null) => {
      if (!live.current || layout.workspaceId !== workspaceId) return;
      const tabId = confirmed?.tabId ?? originalTab(layout, agentId);
      if (!tabId || originalTab(layout, agentId) !== tabId) throw new Error("原标签已关闭或目标发生变化");
      const target = { agentId, workspaceId, hostId: host.id };
      const relation = confirmed?.relation ?? await inspectRelation(target);
      if (!live.current) return;
      if (relation.agentId !== agentId || !relation.relationStamp) throw new Error("无法核实原会话关系");
      if (!confirmed && (relation.isRunning || relation.hasParent || relation.childCount)) {
        setReview({ relation, tabId });
        return;
      }
      if (originalTab(layout, agentId) !== tabId) throw new Error("原标签已发生变化");
      const result = await archiveSafely({
        ...target,
        relationStamp: relation.relationStamp,
        allowRunning: confirmed?.relation.isRunning === true,
      });
      if (!live.current) return;
      if (result.needsReconfirm && result.relation?.agentId === agentId) {
        setReview({ relation: result.relation, tabId });
        toast.show("会话关系或运行状态已变化，请重新确认", { variant: "warning" });
        return;
      }
      setReview(null);
      if (!result.ok) throw new Error(result.error || "无法确认归档结果，请刷新核对");
      try {
        closeOriginalTab(layout, tabId, agentId);
        toast.show("已归档当前会话", { variant: "success" });
      } catch {
        toast.show("会话已归档，原标签关闭失败，请检查布局", { variant: "warning" });
      }
    },
    onError: (err) => {
      if (!live.current) return;
      setReview(null);
      toast.show(`无法完成操作：${err.message}。请核对会话状态。`, { variant: "warning" });
    },
    onSettled: () => { inFlight.current = false; },
  });

  function run(confirmed: Review | null) {
    if (!live.current || inFlight.current) return;
    inFlight.current = true;
    action.mutate(confirmed);
  }

  function closeTabOnly() {
    if (!live.current || inFlight.current || !review) return;
    setReview(null);
    try {
      if (!closeOriginalTab(layout, review.tabId, agentId)) {
        toast.show("原标签已关闭或已变化", { variant: "warning" });
      }
    } catch {
      toast.show("关闭标签失败，请检查布局", { variant: "warning" });
    }
  }

  const busy = action.isPending;

  return (
    <>
      <ComposerPill
        icon="Archive"
        label={busy ? "处理中…" : "关闭并归档"}
        disabled={busy}
        onPress={() => {
          run(null);
        }}
      />

      {confirmRelation ? (
        <Modal
          title={
            confirmRelation.hasParent || confirmRelation.childCount > 0
              ? "检测到父子代理关系"
              : confirmRelation.isRunning ? "会话正在运行中" : "会话关系已变化"
          }
          icon={<Icon name="Archive" size={18} color={theme.colors.statusWarning} />}
          open
          onOpenChange={(open) => {
            if (!open && !inFlight.current) setReview(null);
          }}
        >
          <Modal.Content>
            <SettingsCard>
              <SettingsRow
                label={confirmRelation.title}
                hint={[
                  confirmRelation.isRunning
                    ? "当前会话或关联子代理正在运行，归档可能中断正在执行的任务。"
                    : null,
                  confirmRelation.hasParent
                    ? "当前窗口是子代理，仍关联着父代理。"
                    : null,
                  confirmRelation.childCount > 0
                    ? `当前窗口有 ${confirmRelation.childCount} 个未归档子代理（${confirmRelation.childTitles.join("、")}）；归档父代理会触发 Paseo 级联归档或解除父子关联。`
                    : null,
                ]
                  .filter(Boolean)
                  .join("\n")}
              />
              {confirmRelation.hasParent && confirmRelation.childCount === 0 ? (
                <SettingsAction
                  label="保留父子联动，仅关闭当前标签页"
                  actionLabel="仅关闭窗口"
                  disabled={busy}
                  onPress={closeTabOnly}
                />
              ) : null}
              <SettingsAction
                label="确认归档此会话（归档后可在归档区找回）"
                actionLabel={busy ? "正在归档…" : confirmRelation.isRunning ? "确认中断并归档" : "确认归档"}
                disabled={busy}
                onPress={() => {
                  if (review) run(review);
                }}
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
~~~~~

</details>

<details>
<summary><code>client/archive-screen.tsx</code> · 14958 B · LF-finalCRLF</summary>

<!-- file client/archive-screen.tsx LF-finalCRLF 14958 0a6dba345473be45d72bdfcb7f044742509f7fb45aacd658e87d1380a21fff0d -->
~~~~~tsx
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { archiveInstant, deleteArchived, listArchived } from "../shared/archive";
import {
  batchArchiveAgents,
  listUnarchivedCandidates,
  type UnarchivedCandidate,
} from "../shared/workflow";
import { SelectionRow } from "./selection-row";
import { tabSnapshot, type LayoutResolver } from "./workspace-tabs-helper";
import { queryKey } from "./query-keys";
import { submitSerial, useBatchNotice } from "./batch";
import { useLive } from "./use-live";

type Props = PluginScreenProps & { resolveLayout: LayoutResolver };

type Session = { id: string; title: string; archivedAt: string; time: number };
const localTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

type Notice = { id: string; message: string };
function classify(id: string, ids: string[], response: {
  skipped: Notice[]; failed: Notice[]; unknown?: Notice[]; warnings?: Notice[];
}) {
  const { skipped, failed, unknown = [], warnings = [] } = response;
  if (unknown.length || ids.length + skipped.length + failed.length !== 1) {
    return { done: false, unknown: true, detail: unknown[0]?.message };
  }
  if (ids[0] === id) return { done: true, detail: warnings.map(item => item.message).join("；") };
  if (skipped[0]?.id === id) return { done: false, detail: "已跳过：" + skipped[0].message };
  if (failed[0]?.id === id) return { done: false, detail: "失败：" + failed[0].message };
  return { done: false, unknown: true };
}

function archiveDate(row: Session) {
  const { time } = row;
  return `${Number.isFinite(time) ? localTime.format(time) : "时间未知"}  ·  ${row.id.slice(0, 8)}`;
}

function Picker({ theme, host, layout, resolveLayout }: Props) {
  const live = useLive();
  const deleteKey = host.id + "/delete";
  const archiveKey = host.id + "/archive";
  const [limit, setLimit] = useState(50);
  const [scanLimit, setScanLimit] = useState(50);
  const load = useRpc(listArchived);
  const remove = useRpc(deleteArchived);
  const scanUnarchived = useRpc(listUnarchivedCandidates);
  const archiveBatch = useRpc(batchArchiveAgents);
  const toast = useToast();
  const cache = useQueryClient();
  const archivedKey = queryKey(host.id, "archived");
  const [unarchivedRows, setUnarchivedRows] = useState<UnarchivedCandidate[] | null>(null);
  const [selectedUnarchived, setSelectedUnarchived] = useState<ReadonlySet<string>>(new Set());
  const [unarchivedNotice, setUnarchivedNotice, archiving] = useBatchNotice(archiveKey);
  const list = useQuery({
    queryKey: archivedKey,
    queryFn: () => load({}),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const { sessions, eligible } = useMemo(() => {
    const sessions = (list.data?.sessions ?? []).map(row => ({
      ...row, time: archiveInstant.safeParse(row.archivedAt).success ? Date.parse(row.archivedAt) : NaN,
    }));
    return { sessions, eligible: sessions.filter(row => Number.isFinite(row.time)) };
  }, [list.data]);
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(new Map());
  const [review, setReview] = useState<Session[] | null>(null);
  const [notice, setNotice, deleting] = useBatchNotice(deleteKey);
  const [currentNumber, setCurrentNumber] = useState(1);
  const inFlight = useRef(false);
  const picked = useMemo(() => eligible.filter(row => selected.get(row.id) === row.archivedAt),
    [eligible, selected]);

  const deletion = useMutation({
    networkMode: "always",
    mutationFn: (rows: Session[]) => submitSerial(deleteKey, rows, () => live.current, row => row.id,
      async (row, index) => {
        setCurrentNumber(index + 1);
        const res = await remove({ hostId: host.id, sessions: [{ id: row.id, archivedAt: row.archivedAt }] });
        return classify(row.id, res.deletedIds, res);
      }),
    onSuccess: ({ succeeded, details }, rows) => {
      if (!live.current) return;
      const summary = `已删除 ${succeeded.length} 条会话`;
      const ids = new Set(succeeded);
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      setNotice([summary, ...rows.filter(r => ids.has(r.id)).map(r => `「${r.title}」`), ...details].join("\n"));
    },
    onSettled: async () => {
      if (!live.current) return cache.invalidateQueries({ queryKey: archivedKey });
      setSelected(new Map());
      setReview(null);
      try { await list.refetch(); } finally { inFlight.current = false; }
    },
    retry: false,
  });

  function selectRow(row: Session, value: boolean) {
    setSelected(current => {
      const next = new Map(current);
      if (value) next.set(row.id, row.archivedAt);
      else next.delete(row.id);
      return next;
    });
  }

  function refresh() {
    setSelected(new Map());
    setNotice("");
    void list.refetch();
  }

  const scanMutation = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      const res = await scanUnarchived({});
      const layoutOf = tabSnapshot(resolveLayout);
      let open = 0, unknown = 0, related = 0;
      const filtered = res.candidates.filter(row => {
        const state = layoutOf(row);
        if (state === "unknown") unknown++;
        else if (state === "open") open++;
        else if (row.hasParent || row.hasChildren) related++;
        else return true;
        return false;
      });
      return { filtered, open, unknown, related };
    },
    onSuccess: ({ filtered, open, unknown, related }) => {
      if (!live.current) return;
      setScanLimit(50);
      setUnarchivedRows(filtered);
      setSelectedUnarchived(new Set());
      setUnarchivedNotice(`发现 ${filtered.length} 条候选。已排除本窗口打开 ${open} 条、布局未知 ${unknown} 条、含父子关系 ${related} 条。`);
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`扫描失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const batchArchiveMutation = useMutation({
    networkMode: "always",
    mutationFn: (rows: UnarchivedCandidate[]) => submitSerial(archiveKey, rows, () => live.current, row => row.id,
      async row => {
        const state = tabSnapshot(resolveLayout)(row);
        if (state !== "closed" || !row.workspaceId) {
          return { done: false, detail: state === "open" ? "已跳过，标签已重新打开。" : "已跳过，布局未知。" };
        }
        const res = await archiveBatch({ hostId: host.id, targets: [{ id: row.id, workspaceId: row.workspaceId }] });
        return classify(row.id, res.archivedIds, res);
      }),
    onSuccess: ({ succeeded, details, uncertain }) => {
      if (!live.current) return;
      const summary = `已归档 ${succeeded.length} 条会话`;
      setUnarchivedNotice([summary, ...details].join("\n"));
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      const done = new Set(succeeded);
      setUnarchivedRows(prev => uncertain ? null : prev?.filter(r => !done.has(r.id)) ?? null);
      setSelectedUnarchived(new Set());
      void list.refetch();
    },
    onSettled: () => {
      inFlight.current = false;
      if (!live.current) return cache.invalidateQueries({ queryKey: archivedKey });
    },
    retry: false,
  });

  const allPicked = !picked.length ? false : picked.length === eligible.length ? true : "mixed";
  const busy = archiving || deleting ||
    deletion.isPending ||
    list.isFetching ||
    scanMutation.isPending ||
    batchArchiveMutation.isPending;
  if (list.isPending) return <Loading />;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{
        alignSelf: "center", width: "100%", maxWidth: 800, padding: layout.compact ? 16 : 24,
      }}>
        <SettingsSection title="清理已关闭但未归档的会话">
          <SettingsCard>
            <SettingsAction
              label={
                unarchivedRows === null
                  ? "扫描历史中已关闭但未进入归档区的会话"
                  : `扫描到 ${unarchivedRows.length} 条候选会话（已选 ${selectedUnarchived.size} 条）`
              }
              hint={batchArchiveMutation.isPending ? undefined : unarchivedNotice || undefined}
              actionLabel={scanMutation.isPending ? "扫描中…" : "扫描未归档"}
              disabled={busy}
              onPress={() => {
                scanMutation.mutate();
              }}
            />
            {unarchivedRows && unarchivedRows.length > 0 ? (
              <>
                <SettingsAction
                  label="快捷选择：仅勾选状态为 closed 且无父子关系的会话"
                  actionLabel="勾选安全项"
                  disabled={busy}
                  onPress={() => {
                    const safeIds = unarchivedRows
                      .filter((r) => r.status === "closed" && !r.hasParent && !r.hasChildren)
                      .map((r) => r.id);
                    setSelectedUnarchived(new Set(safeIds));
                  }}
                />
                <SettingsAction
                  label={`批量归档已选的 ${selectedUnarchived.size} 条会话（归档后可随时恢复）`}
                  actionLabel={batchArchiveMutation.isPending ? "归档中…" : "归档所选"}
                  disabled={busy || selectedUnarchived.size === 0}
                  onPress={() => {
                    if (inFlight.current) return;
                    inFlight.current = true;
                    batchArchiveMutation.mutate(unarchivedRows.filter(row => selectedUnarchived.has(row.id)));
                  }}
                />
              </>
            ) : null}
          </SettingsCard>
          {unarchivedRows && unarchivedRows.length > 0 ? (
            <SettingsCard>
              {unarchivedRows.slice(0, scanLimit).map((row) => {
                const tags = [row.status];
                if (row.hasParent) tags.push("子代理");
                if (row.hasChildren) tags.push("含子代理");
                if (row.updatedAt) tags.push(row.updatedAt.slice(0, 16).replace("T", " "));
                return (
                  <SelectionRow
                    key={row.id}
                    theme={theme}
                    label={row.title}
                    hint={`${tags.join(" · ")} · ${row.id.slice(0, 8)}`}
                    checked={selectedUnarchived.has(row.id)}
                    disabled={busy}
                    onChange={(checked) => {
                      setSelectedUnarchived((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(row.id);
                        else next.delete(row.id);
                        return next;
                      });
                    }}
                  />
                );
              })}
              {unarchivedRows.length > scanLimit && <SettingsAction label="较早的候选会话"
                actionLabel="加载更多" onPress={() => setScanLimit(n => n + 50)} />}
            </SettingsCard>
          ) : null}
        </SettingsSection>

        <SettingsSection title="已归档会话">
          <SettingsCard>
            <SettingsAction
              label={list.isError ? "无法读取归档" : `共 ${sessions.length} 条会话`}
              error={list.error?.message}
              actionLabel={list.isFetching ? "正在刷新…" : "刷新"}
              disabled={busy}
              onPress={refresh}
            />
            {sessions.length > 0 && (
              <SettingsAction
                label={`已选 ${picked.length} 条`}
                actionLabel="删除所选…"
                disabled={busy || list.isError || !picked.length}
                onPress={() => { setNotice(""); setReview(picked); }}
              />
            )}
          </SettingsCard>
          {notice && !deletion.isPending ? (
            <SettingsCard>
              <SettingsRow label="清理结果" hint={notice} />
            </SettingsCard>
          ) : null}
          {sessions.length > 0 && (
            <SettingsCard>
              <SelectionRow
                theme={theme}
                label="全选归档"
                checked={allPicked}
                disabled={busy || !eligible.length}
                onChange={value => setSelected(
                  value ? new Map(eligible.map(row => [row.id, row.archivedAt])) : new Map(),
                )}
              />
              {sessions.slice(0, limit).map(row => (
                <SelectionRow
                  key={row.id}
                  theme={theme}
                  label={row.title}
                  hint={archiveDate(row)}
                  checked={selected.get(row.id) === row.archivedAt}
                  disabled={busy || !Number.isFinite(row.time)}
                  onChange={value => selectRow(row, value)}
                />
              ))}
              {sessions.length > limit && <SettingsAction label="较早的归档会话"
                actionLabel="加载更多" onPress={() => setLimit(n => n + 50)} />}
            </SettingsCard>
          )}
        </SettingsSection>
      </ScrollView>
      {review && (
        <Modal
          title={`永久删除 ${review.length} 条会话？`}
          icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />}
          open
          onOpenChange={open => { if (!open && !inFlight.current) setReview(null); }}
        >
          <Modal.Content>
            <SettingsCard>
              {review.map(row => (
                <SettingsRow key={row.id} label={row.title} hint={archiveDate(row)} />
              ))}
            </SettingsCard>
            <SettingsCard>
              <SettingsAction
                label="删除后无法从历史记录恢复"
                actionLabel={deletion.isPending ? `正在删除 ${currentNumber}/${review.length}…` : "确认删除"}
                disabled={deletion.isPending}
                onPress={() => {
                  if (inFlight.current) return;
                  inFlight.current = true;
                  setCurrentNumber(1);
                  deletion.mutate(review);
                }}
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      )}
    </View>
  );
}

export function ArchiveScreen(props: Props) {
  return <Picker key={props.host.id} {...props} />;
}
~~~~~

</details>

<details>
<summary><code>client/batch.ts</code> · 3053 B · LF-finalCRLF</summary>

<!-- file client/batch.ts LF-finalCRLF 3053 fd9b6075194b8552c6670ca1490c93cae4c30f83aabd5fe117b9927cd6d5d0fd -->
~~~~~ts
import { useState, useSyncExternalStore } from "react";

type Progress = { succeeded: string[]; details: string[]; uncertain?: string };
type Decision = { done: boolean; detail?: string; unknown?: boolean };
const pending = Symbol();
const batches = new Map<string, string | typeof pending>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(key: string, state?: string | typeof pending) {
  if (state) batches.set(key, state);
  else batches.delete(key);
  listeners.forEach(listener => listener());
}

export function takeBatchNotice(key: string) {
  const state = batches.get(key);
  return state === pending ? "正在等待已提交项的回执，请勿重复操作。" : state ?? "";
}

// A page can remount before the previous submission returns. A one-time
// read on mount would miss its eventual confirmation or unknown result.
export function useBatchNotice(key: string) {
  const state = useSyncExternalStore(subscribe, () => batches.get(key));
  const [local, setLocal] = useState("");
  function update(message: string) {
    if (typeof batches.get(key) === "string") publish(key);
    setLocal(message);
  }
  return [state ? takeBatchNotice(key) : local, update, state === pending] as const;
}

// A host change or unmount can only prevent future submissions. Preserve a
// non-sensitive count for the next visit, including the last in-flight result.
export async function submitSerial<T extends { title: string }>(
  key: string, rows: readonly T[], live: () => boolean, identify: (row: T) => string,
  submit: (row: T, index: number) => Promise<Decision>,
): Promise<Progress> {
  const progress: Progress = { succeeded: [], details: [] };
  if (batches.get(key) === pending) {
    progress.details.push(takeBatchNotice(key), `尚未提交 ${rows.length} 条。`);
    return progress;
  }
  publish(key, pending);
  let sent = 0;
  try {
    for (const row of rows) {
      if (!live()) break;
      let result: Decision;
      try {
        result = await submit(row, sent++);
      } catch (error) {
        result = { done: false, unknown: true, detail: error instanceof Error ? error.message : String(error) };
      }
      if (result.unknown) {
        progress.uncertain = identify(row);
        progress.details.push(`「${row.title}」结果未知，已停止，请刷新核对。${result.detail ?? ""}`);
        break;
      }
      if (result.done) progress.succeeded.push(identify(row));
      if (result.detail) progress.details.push(`「${row.title}」${result.detail}`);
    }
    if (sent < rows.length || progress.uncertain) progress.details.push(`尚未提交 ${rows.length - sent} 条。`);
    return progress;
  } finally {
    publish(key, live() ? undefined :
      `上次操作已停止，确认成功 ${progress.succeeded.length} 条。尚未提交 ${rows.length - sent} 条。` +
      (progress.uncertain ? "有结果未知的操作，请先刷新核对。" : ""));
  }
}
~~~~~

</details>

<details>
<summary><code>client/cli-login-view.tsx</code> · 15909 B · LF-finalCRLF</summary>

<!-- file client/cli-login-view.tsx LF-finalCRLF 15909 92d5b25ac174be14e5efce23fff9238133be4c93ddcc3aa2733c30285d0c8202 -->
~~~~~tsx
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  copyText, Icon, Modal, ScrollView, SettingsAction, SettingsCard, SettingsInput,
  SettingsRow, SettingsSection, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Platform, Share, View } from "react-native";
import {
  cancelCliLogin, getCliAuthStatus, logoutCli, openCleanBrowser, pollCliLogin,
  startCliLogin, submitCliLoginCode, type CliLoginSession, type CliTarget,
} from "../shared/cli";
import { useCliTask } from "./cli-task";
import { invalidateUsage, queryKey } from "./query-keys";
import { useLive } from "./use-live";
import { copyWebText } from "./web";

type Reset = { hostId: string; codexHome: string; codexResetToken: string };
const native = Platform.OS !== "web";
const label = (target: CliTarget) => target === "codex" ? "Codex CLI" : "Antigravity CLI";

async function copyToClipboard(text: string) {
  try {
    await copyText(text);
    return true;
  } catch {
    return copyWebText(text).then(() => true, () => false);
  }
}

function Authorization({ session, refresh, openBrowser, workspaceId, hostId }: {
  session: CliLoginSession; refresh: () => void;
  openBrowser?: NonNullable<PluginScreenProps["navigation"]>["openBrowser"];
  workspaceId?: string | null; hostId: string;
}) {
  const live = useLive();
  const { sessionId, target, url } = session;
  const codex = target === "codex";
  const toast = useToast();
  const [input, setInput] = useState("");
  const [raw, setRaw] = useState(!codex);
  const [notice, setNotice] = useState("");
  const submitCode = useRpc(submitCliLoginCode);
  const launch = useRpc(openCleanBrowser);
  const [sent, setSent] = useState(false);
  function warn(message: string) {
    if (live.current) toast.show(message, { variant: "warning" });
  }
  const submit = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!live.current) return;
      if (!input.trim() || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) {
        throw new Error("请输入不含换行或控制字符的授权内容，最多 4096 个字符");
      }
      const res = await submitCode({ sessionId, code: input.trim(), mode: raw ? "raw" : "url" });
      if (!res.ok) throw new Error(res.error || "授权提交失败");
    },
    onSuccess: () => {
      if (!live.current) return;
      setInput("");
      setSent(true);
      refresh();
    },
    onError: err => warn(err.message),
    retry: false, gcTime: 0,
  });
  const clean = useMutation({
    networkMode: "always",
    mutationFn: () => launch({ url: url ?? undefined }),
    onSuccess: res => {
      if (!live.current) return;
      if (!res.ok) return warn(res.error || "启动纯净浏览器失败");
      setNotice(`已启动 ${res.browserName ?? "纯净浏览器"}（${[res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ")}）`);
    },
    onError: err => warn(err.message),
    retry: false, gcTime: 0,
  });

  return <>
    {url ? <>
      {!native && <SettingsAction
        label="全新纯净浏览器打开（独立临时目录、指纹扩展、代理校验）"
        actionLabel={clean.isPending ? "启动中…" : "纯净浏览器打开"}
        disabled={clean.isPending} onPress={() => clean.mutate()} />}
      <SettingsAction label="标准 OAuth 授权链接" hint={url} actionLabel="复制链接"
        onPress={() => void copyToClipboard(url).then(ok => {
          if (live.current) toast.show(ok ? "已复制授权链接" : "复制失败", { variant: ok ? "success" : "warning" });
        })} />
      {native && <SettingsAction label="通过系统分享面板发送到浏览器" actionLabel="分享链接"
        onPress={() => void Share.share({ message: url }).catch(() => warn("分享失败"))} />}
      {openBrowser && workspaceId ? <SettingsAction label="也可以在 Paseo 内置浏览器中打开"
        actionLabel="在 Paseo 浏览器打开" onPress={() => {
          try {
            openBrowser({ url, workspaceId, serverId: hostId });
            setNotice("已在 Paseo 内置浏览器中打开授权页");
          } catch { warn("打开失败，请复制链接到其他浏览器。"); }
        }} /> : null}
    </> : null}
    {notice ? <SettingsRow label="浏览器" hint={notice} /> : null}
    {sent ? <SettingsRow label="授权已提交，正在等待登录结果…" /> : <>
      {codex && <SettingsAction
        label={raw ? "仅粘贴授权码，不能包含回调网址" : "异机授权请粘贴完整回调链接，系统将校验登录会话"}
        actionLabel={raw ? "改用回调链接" : "手动输入裸码"} disabled={submit.isPending}
        onPress={() => { setInput(""); setRaw(!raw); }} />}
      <SettingsInput key={sessionId + (raw ? "-raw" : "-url")}
        label={raw ? "授权码" : "异机回调 URL（本机自动回调，无需填写）"}
        placeholder={raw ? "将页面显示的授权码粘贴到这里" : "http://127.0.0.1:1455/auth/callback?..."}
        initialValue="" disabled={submit.isPending} onChangeText={setInput} />
      <SettingsAction label={raw ? "提交授权码" : "手动提交回调链接"}
        actionLabel={submit.isPending ? "提交中…" : "提交"}
        disabled={submit.isPending || !input.trim()} onPress={() => submit.mutate()} />
    </>}
  </>;
}

export function CliLoginView(props: PluginScreenProps) {
  return <HostLogin key={props.host.id} {...props} />;
}

function HostLogin({ theme, host, layout, navigation }: PluginScreenProps) {
  const live = useLive();
  const fetchAuth = useRpc(getCliAuthStatus);
  const startLogin = useRpc(startCliLogin);
  const pollLogin = useRpc(pollCliLogin);
  const cancelLogin = useRpc(cancelCliLogin);
  const runLogout = useRpc(logoutCli);
  const launch = useRpc(openCleanBrowser);
  const cache = useQueryClient();
  const toast = useToast();
  const [manualUrl, setManualUrl] = useState("");
  const [lastCleanInfo, setLastCleanInfo] = useState("");
  const [reset, setReset] = useState<Reset>();
  const resetLock = useRef(false);
  const statusQuery = useQuery({
    queryKey: queryKey(host.id, "cli-auth"),
    queryFn: () => fetchAuth({}),
    refetchOnWindowFocus: false, retry: false,
  });

  function warn(message: string) {
    if (live.current) toast.show(message, { variant: "warning" });
  }
  function identityChanged() {
    invalidateUsage(cache, host.id);
    if (live.current) void statusQuery.refetch();
  }
  function finished(session: CliLoginSession) {
    if (session.status === "succeeded") {
      toast.show(`${label(session.target)} 登录成功`, { variant: "success" });
      identityChanged();
    } else if (session.status === "failed") warn(session.error || "登录未完成");
  }
  const poll = (sessionId: string) => pollLogin({ sessionId });
  const codex = useCliTask(host.id, "login", "codex", poll, finished);
  const antigravity = useCliTask(host.id, "login", "antigravity", poll, finished);
  const tasks = { codex, antigravity };
  const start = useMutation({
    networkMode: "always",
    mutationFn: async (target: CliTarget) => {
      const login = tasks[target];
      const session = await login.start(() => startLogin({ target }));
      if (!session?.url || !login.current(session.sessionId)) return;
      const copied = !native && await copyToClipboard(session.url);
      if (!login.current(session.sessionId)) return;
      toast.show(copied ? "已自动复制授权链接，请粘贴到目标浏览器打开" : "已生成授权链接，请复制或分享打开",
        { variant: "success" });
    },
    onError: err => warn(`获取授权链接失败：${err.message}`),
    retry: false, gcTime: 0,
  });

  const cancel = useMutation({
    networkMode: "always",
    mutationFn: async (id: string) => {
      if (!(await cancelLogin({ sessionId: id })).ok) throw new Error("会话已结束或无法取消");
    },
    onError: err => warn(`取消登录失败：${err.message}`),
    onSettled: (_, __, id) => {
      for (const login of Object.values(tasks)) if (login.current(id)) login.retry();
    },
    retry: false,
  });

  const prepare = useMutation({
    networkMode: "always",
    mutationFn: async () => {
      if (!live.current) return;
      const { hostId, codexHome, codexResetToken } = await fetchAuth({ prepareCodexReset: true, hostId: host.id });
      if (hostId !== host.id || !codexHome || !codexResetToken) throw new Error("未能核实主机或 Codex 专用目录");
      if (live.current) setReset({ hostId, codexHome, codexResetToken });
    },
    onError: err => warn(`重置预检失败：${err.message}`),
    retry: false, gcTime: 0,
  });
  const logout = useMutation({
    networkMode: "always",
    mutationFn: (target: CliTarget) => {
      if (!live.current) throw new Error("当前页面已关闭");
      if (target === "codex" && reset?.hostId !== host.id) throw new Error("请重新预检");
      return runLogout({ target, ...(target === "codex" ? reset : { hostId: host.id }) });
    },
    onSuccess: (res, target) => {
      if (!live.current) return;
      const action = target === "codex" ? "退出并重置" : "退出登录";
      toast.show(`${label(target)} ${action}${res.ok ? "成功" : "未完成"}\n${[res.error, res.output].filter(Boolean).join("\n")}`,
        { variant: res.ok ? "success" : "warning" });
    },
    onError: err => warn(`操作结果待核实：${err.message}。请刷新登录状态。`),
    onSettled: (_, __, target) => {
      resetLock.current = false;
      if (live.current) { setReset(undefined); tasks[target].retry(); }
      identityChanged();
    },
    retry: false, gcTime: 0,
  });

  const clean = useMutation({
    networkMode: "always",
    mutationFn: () => launch({ url: manualUrl.trim() || undefined }),
    onSuccess: res => {
      if (!live.current) return;
      if (!res.ok) return warn(res.error || "启动纯净浏览器失败");
      setLastCleanInfo(`最近启动：${res.browserName ?? "浏览器"}（${[res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ")}）`);
      toast.show("已打开独立纯净浏览器", { variant: "success" });
    },
    onError: err => warn(err.message),
    retry: false,
  });
  const busy = statusQuery.isFetching || start.isPending || prepare.isPending || logout.isPending || cancel.isPending;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{
        alignSelf: "center", width: "100%", maxWidth: 800, padding: layout.compact ? 16 : 24, gap: 16,
      }}>
        <SettingsSection title="CLI 登录管理（获取标准 OAuth 链接，不弹系统浏览器）">
          <SettingsCard>
            <SettingsAction
              label={statusQuery.isError ? "无法读取登录状态" : statusQuery.isFetching ? "正在检测登录状态…" : "授权链接可复制到任意浏览器打开"}
              error={statusQuery.error?.message} actionLabel="刷新状态" disabled={busy}
              onPress={() => void statusQuery.refetch()} />
          </SettingsCard>

          {(["codex", "antigravity"] as const).map(target => {
            const { task, error, id, retry } = tasks[target];
            if (!id && !task && !error) return null;
            return <SettingsSection key={target} title={`当前登录会话：${label(target)}`}>
              <SettingsCard>
                {error && id ? <SettingsAction label="登录状态未知" error={error} actionLabel="恢复查询" onPress={retry} /> :
                  <SettingsRow label={!task ? (error ? "登录任务已失效" : "正在查询登录进度…")
                    : task.status === "pending" ? target === "codex" ? "等待浏览器授权回调（127.0.0.1:1455）…" : "等待粘贴授权码…"
                    : task.status === "succeeded" ? "登录成功" : task.status === "cancelled" ? "已取消" : "登录失败"}
                    hint={task?.output || undefined} error={error || task?.error} />}
                {task?.status === "pending" && !error && <Authorization key={task.sessionId} session={task}
                  refresh={retry} workspaceId={statusQuery.data?.defaultWorkspaceId}
                  openBrowser={navigation?.openBrowser} hostId={host.id} />}
                {id && <SettingsAction label="终止当前流程并释放资源" actionLabel="取消登录"
                  disabled={cancel.isPending} onPress={() => cancel.mutate(id)} />}
              </SettingsCard>
            </SettingsSection>;
          })}

          {statusQuery.data?.items.map(item => (
            <SettingsCard key={item.target}>
              <SettingsAction label={`${item.label}（${item.loggedIn ? "已登录" : "未登录"}）`}
                hint={item.detail} error={item.error}
                actionLabel={start.isPending && start.variables === item.target ? "正在生成…" :
                  item.loggedIn || tasks[item.target].id ? "重新获取链接" : "获取授权链接"}
                disabled={busy} onPress={() => start.mutate(item.target)} />
              {item.target === "codex" ? (
                <SettingsAction label="退出并清除 Codex 账号、本地会话数据库与缓存（仅保留根 config.toml）"
                  actionLabel={prepare.isPending ? "正在预检…" : item.loggedIn ? "退出并彻底重置" : "清理残留痕迹"}
                  disabled={busy} onPress={() => prepare.mutate()} />
              ) : item.loggedIn ? (
                <SettingsAction label="切换账号前可先退出当前登录态" actionLabel="退出登录"
                  disabled={busy} onPress={() => logout.mutate(item.target)} />
              ) : null}
            </SettingsCard>
          ))}
        </SettingsSection>

        {!native && <SettingsSection title="独立纯净浏览器（随时手动打开）">
          <SettingsCard>
            <SettingsInput label="起始网址（可选）" initialValue={manualUrl} onChangeText={setManualUrl}
              placeholder="留空打开空白页，或输入如 chatgpt.com" />
            <SettingsAction label="打开全新纯净浏览器"
              hint={lastCleanInfo || "使用独立临时目录，检查代理可达性并尝试加载指纹扩展。浏览器策略可能限制扩展。"}
              actionLabel={clean.isPending ? "启动中…" : "打开纯净浏览器"}
              disabled={clean.isPending} onPress={() => clean.mutate()} />
          </SettingsCard>
        </SettingsSection>}
      </ScrollView>

      {reset && <Modal title="确认退出并彻底重置 Codex？"
        icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />} open
        onOpenChange={open => { if (!open && !resetLock.current) setReset(undefined); }}>
        <Modal.Content>
          <SettingsCard>
            <SettingsRow label={`主机：${host.label}（${reset.hostId}）`} hint={reset.codexHome} />
            <SettingsRow label="请先备份，删除后无法恢复"
              hint="将退出 Codex，并删除上述目录下除根 config.toml 外的全部内容，包括账号凭据、installation_id、本地会话数据库和缓存。不会清理 Paseo 历史。若文件正被占用，请自行关闭相关程序。" />
            <SettingsAction label="仅对以上主机和目录执行本次重置"
              actionLabel={logout.isPending ? "正在重置…" : "确认重置"} disabled={logout.isPending}
              onPress={() => {
                if (resetLock.current) return;
                resetLock.current = true;
                logout.mutate("codex");
              }} />
          </SettingsCard>
        </Modal.Content>
      </Modal>}
    </View>
  );
}
~~~~~

</details>

<details>
<summary><code>client/cli-task.ts</code> · 4125 B · LF-finalCRLF</summary>

<!-- file client/cli-task.ts LF-finalCRLF 4125 fd019b162e7fe93ea35506ad5c2df7f806520f2ceebe64cc614ecb673fdab4b1 -->
~~~~~ts
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CliLoginSession, CliTarget, CliUpdateJob } from "../shared/cli";
import { useLive } from "./use-live";

type Task = CliLoginSession | CliUpdateJob;
type Kind = "login" | "update";
const taskId = (task: Task) => "sessionId" in task ? task.sessionId : task.jobId;
const isActive = (task: Task) => task.status === "pending" || task.status === "running";

// Keep only identifiers between tabs. Never put OAuth URLs or codes in the task registry.
const ids = new Map<string, string>();
const starts = new Map<string, symbol>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(key: string, id?: string) {
  if (id) ids.set(key, id);
  else ids.delete(key);
  listeners.forEach(listener => listener());
}

export function useCliTask<T extends Task>(
  hostId: string, kind: Kind, target: CliTarget,
  poll: (id: string) => Promise<T>, finished: (task: T) => void,
) {
  const key = JSON.stringify([hostId, kind, target]);
  const id = useSyncExternalStore(subscribe, () => ids.get(key));
  const live = useLive();
  const [result, setResult] = useState<T>();
  const [error, setError] = useState("");
  const handlers = useRef({ poll, finished });
  useLayoutEffect(() => { handlers.current = { poll, finished }; });
  const wake = useRef<() => void>(() => {});

  async function start(request: () => Promise<T>) {
    if (!live.current) return;
    const token = Symbol();
    if (starts.has(key)) throw new Error("任务正在启动");
    starts.set(key, token);
    try {
      const task = await request();
      if (task.target !== target) throw new Error("任务来源不匹配");
      if (starts.get(key) !== token) return;
      if (live.current) {
        setError("");
        setResult(task);
        if (!isActive(task)) handlers.current.finished(task);
      }
      publish(key, isActive(task) ? taskId(task) : undefined);
      return live.current ? task : undefined;
    } finally {
      if (starts.get(key) === token) starts.delete(key);
    }
  }

  useLayoutEffect(() => {
    if (!id) return;
    setError("");
    let stopped = false, polling = false, rerun = false, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !stopped && ids.get(key) === id;
    const tick = async () => {
      if (!current()) return;
      if (polling) { rerun = true; return; }
      clearTimeout(timer);
      polling = true;
      try {
        const next = await handlers.current.poll(id);
        if (!current()) return;
        if (taskId(next) !== id || next.target !== target) throw new Error("任务身份不匹配");
        failures = 0;
        setError("");
        setResult(next);
        if (!isActive(next)) {
          publish(key);
          handlers.current.finished(next);
          return;
        }
      } catch (err) {
        if (!current()) return;
        const message = err instanceof Error ? err.message : String(err);
        const expired = message.includes("不存在或已过期");
        if (expired || ++failures >= (kind === "login" ? 5 : 3)) {
          setError(expired ? message : "连接中断，任务状态未知，请恢复查询。");
          if (expired) {
            setResult(undefined);
            publish(key);
          }
          return;
        }
      } finally {
        polling = false;
      }
      if (!current()) return;
      timer = setTimeout(tick, rerun ? 0 : 1500);
      rerun = false;
    };
    wake.current = () => { failures = 0; void tick(); };
    void tick();
    return () => {
      stopped = true;
      wake.current = () => {};
      clearTimeout(timer);
    };
  }, [key, id, target, kind]);

  const retry = useCallback(() => wake.current(), []);
  const task = result && (id ? taskId(result) === id : !isActive(result)) ? result : undefined;
  return { task, id, error, start, retry, current: (value: string) => live.current && ids.get(key) === value };
}
~~~~~

</details>

<details>
<summary><code>client/cli-update-view.tsx</code> · 6902 B · LF-finalCRLF</summary>

<!-- file client/cli-update-view.tsx LF-finalCRLF 6902 1007510e5dba8c249bf5c7643b728b809b8b03630c65fba47d47f5f349178113 -->
~~~~~tsx
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCliTask } from "./cli-task";
import { queryKey } from "./query-keys";
import { useLive } from "./use-live";
import { View } from "react-native";
import {
  cancelCliUpdate,
  checkCliVersions,
  pollCliUpdate,
  startCliUpdate,
  type CliTarget,
  type CliUpdateJob,
  type CliVersionItem,
} from "../shared/cli";

function versionChange(job: CliUpdateJob) {
  if (!job.afterVersion) return "";
  return job.beforeVersion && job.beforeVersion !== job.afterVersion
    ? `（v${job.beforeVersion} → v${job.afterVersion}）` : `（v${job.afterVersion}）`;
}

function versionSummary(item: CliVersionItem): string {
  const current = item.currentVersion ? `v${item.currentVersion}` : "未检测到";
  if (!item.supportsRemoteCheck) {
    return `当前版本：${current}`;
  }
  const latest = item.latestVersion ? `v${item.latestVersion}` : "查询失败";
  if (item.hasUpdate === true) {
    return `当前 ${current} → 最新 ${latest}（有可用更新）`;
  }
  if (item.hasUpdate === false) {
    return `当前 ${current}（已是最新 ${latest}）`;
  }
  return `当前 ${current} / 最新 ${latest}`;
}

export function CliUpdateView(props: PluginScreenProps) {
  return <HostUpdates key={props.host.id} {...props} />;
}

function HostUpdates({ theme, host, layout }: PluginScreenProps) {
  const live = useLive();
  const check = useRpc(checkCliVersions);
  const startUpdate = useRpc(startCliUpdate);
  const pollUpdate = useRpc(pollCliUpdate);
  const cancelUpdate = useRpc(cancelCliUpdate);
  const toast = useToast();

  const query = useQuery({
    queryKey: queryKey(host.id, "cli-versions"),
    queryFn: () => check({}),
    refetchOnWindowFocus: false,
    retry: false,
  });

  function finished(job: CliUpdateJob) {
    const name = job.target === "codex" ? "Codex CLI" : "Antigravity CLI";
    const success = job.status === "succeeded";
    toast.show(success ? `${name} 更新完成${versionChange(job)}` : `${name} 更新未完成：${job.error ?? ""}`,
      { variant: success ? "success" : "warning" });
    void query.refetch();
  }
  const poll = (jobId: string) => pollUpdate({ jobId });
  const codex = useCliTask(host.id, "update", "codex", poll, finished);
  const antigravity = useCliTask(host.id, "update", "antigravity", poll, finished);
  const jobs = { codex, antigravity };

  const starter = useMutation({
    networkMode: "always",
    mutationFn: (target: CliTarget) => jobs[target].start(() => startUpdate({ target })),
    onError: err => {
      if (live.current) toast.show(`启动更新失败：${err.message}`, { variant: "warning" });
    },
    gcTime: 0, retry: false,
  });
  const canceller = useMutation({
    networkMode: "always",
    mutationFn: async (jobId: string) => {
      if (!(await cancelUpdate({ jobId })).ok) throw new Error("任务已结束或无法取消");
    },
    onError: err => {
      if (live.current) toast.show(`取消更新失败：${err.message}`, { variant: "warning" });
    },
    onSettled: (_, __, id) => {
      for (const job of Object.values(jobs)) if (job.current(id)) job.retry();
    },
    retry: false,
  });
  const items = query.data?.items ?? [];
  const busy = query.isFetching || starter.isPending;

  if (query.isPending && !codex.id && !antigravity.id) return <Loading />;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView
        contentContainerStyle={{
          alignSelf: "center",
          width: "100%",
          maxWidth: 800,
          padding: layout.compact ? 16 : 24,
          gap: 16,
        }}
      >
        <SettingsSection title="CLI 版本检查与原地更新">
          <SettingsCard>
            <SettingsAction
              label={
                query.isError
                  ? "版本检查失败"
                  : query.isFetching
                    ? "正在检查版本…"
                    : "已加载 Codex 与 Antigravity CLI 版本信息"
              }
              error={query.error?.message}
              actionLabel={query.isFetching ? "检查中…" : "重新检查"}
              disabled={busy}
              onPress={() => {
                void query.refetch();
              }}
            />
          </SettingsCard>

          {items.map((item) => {
            const isUpdatingThis = !!jobs[item.target].id;
            const actionLabel = isUpdatingThis
              ? "正在更新…"
              : item.supportsRemoteCheck
                ? item.hasUpdate
                  ? "立即更新"
                  : "重新安装/更新"
                : "检查并更新";
            return (
              <SettingsCard key={item.target}>
                <SettingsAction
                  label={item.label}
                  hint={versionSummary(item)}
                  error={item.error}
                  actionLabel={actionLabel}
                  disabled={busy || isUpdatingThis}
                  onPress={() => {
                    starter.mutate(item.target);
                  }}
                />
                <SettingsRow
                  label="程序路径"
                  hint={[item.commandPath, item.note].filter(Boolean).join("\n")}
                />
              </SettingsCard>
            );
          })}

          {(["codex", "antigravity"] as const).map(target => {
            const { task, id, error, retry } = jobs[target];
            const name = target === "codex" ? "Codex CLI" : "Antigravity CLI";
            if (!id && !error && !task) return null;
            return (
              <SettingsCard key={target + "-job"}>
                {error && id ? <SettingsAction label={name} error={error} actionLabel="恢复查询" onPress={retry} /> : null}
                {id ? (
                  <SettingsAction
                    label={error ? `${name} 更新状态未知` : `${name} 正在后台更新…`}
                    hint={task?.output || "正在查询任务状态…"}
                    actionLabel="取消更新"
                    disabled={canceller.isPending}
                    onPress={() => canceller.mutate(id)}
                  />
                ) : (
                  <SettingsRow
                    label={`${name} ${task?.status === "succeeded" ? "更新完成" : "更新未完成"}${task ? versionChange(task) : ""}`}
                    hint={task?.output || undefined}
                    error={error || task?.error}
                  />
                )}
              </SettingsCard>
            );
          })}
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
~~~~~

</details>

<details>
<summary><code>client/extensions-screen.tsx</code> · 12898 B · LF-finalCRLF</summary>

<!-- file client/extensions-screen.tsx LF-finalCRLF 12898 b2f873f579c572456b3de03aaf827678b2c8db5308d295e41392157dde7af01a -->
~~~~~tsx
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { queryKey } from "./query-keys";
import { useLive } from "./use-live";
import type { LayoutResolver } from "./workspace-tabs-helper";
import { Platform, Pressable, Text, View } from "react-native";
import { openCleanBrowser } from "../shared/cli";
import {
  getWorkflowSettings,
  updateWorkflowSettings,
} from "../shared/workflow";
import { ArchiveScreen } from "./archive-screen";
import { CliLoginView } from "./cli-login-view";
import { CliUpdateView } from "./cli-update-view";
import { ImportScreen } from "./import-screen";

type ExtensionTab = "import" | "archive" | "cli-update" | "cli-login";

const TABS: { id: ExtensionTab; label: string }[] = [
  { id: "import", label: "批量导入" },
  { id: "archive", label: "归档清理" },
  { id: "cli-update", label: "CLI 版本更新" },
  { id: "cli-login", label: "CLI 登录" },
];

type Props = PluginScreenProps & { resolveLayout: LayoutResolver };

export function ExtensionsScreen(props: Props) {
  return <HostExtensions key={props.host.id} {...props} />;
}

function HostExtensions(props: Props) {
  const live = useLive();
  const { theme, layout, host } = props;
  const isMobileNative = Platform.OS !== "web";
  const initialTab =
    (props.params?.tab as ExtensionTab | undefined) &&
    TABS.some((t) => t.id === props.params?.tab)
      ? (props.params?.tab as ExtensionTab)
      : "import";
  const [activeTab, setActiveTab] = useState<ExtensionTab>(initialTab);
  useEffect(() => { setActiveTab(initialTab); }, [initialTab, props.params?.tab]);
  const [experienceModalOpen, setExperienceModalOpen] = useState(false);

  const launchCleanBrowser = useRpc(openCleanBrowser);
  const readWorkflow = useRpc(getWorkflowSettings);
  const writeWorkflow = useRpc(updateWorkflowSettings);
  const cache = useQueryClient();
  const toast = useToast();

  const workflowKey = queryKey(host.id, "workflow-settings");
  const workflowQuery = useQuery({
    queryKey: workflowKey,
    queryFn: () => readWorkflow({}),
    enabled: experienceModalOpen,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const workflowMutation = useMutation({
    networkMode: "always",
    mutationFn: (patch: {
      autoOpenSubagentTab?: boolean;
      autoCleanArchivedEnabled?: boolean;
      autoCleanArchivedDays?: number;
    }) => writeWorkflow({ ...patch, hostId: host.id }),
    onSuccess: (next) => {
      if (!live.current) return;
      cache.setQueryData(workflowKey, next);
      void workflowQuery.refetch();
      toast.show("已保存设置", { variant: "success" });
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`保存失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const cleanBrowserMutation = useMutation({
    networkMode: "always",
    mutationFn: () => launchCleanBrowser({}),
    onSuccess: (res) => {
      if (!live.current) return;
      if (res.ok) {
        const detail = [res.fingerprintSummary, res.proxyUrl].filter(Boolean).join(" · ");
        toast.show(
          detail
            ? `已打开全新纯净 ${res.browserName ?? "浏览器"}（${detail}）`
            : `已打开全新纯净 ${res.browserName ?? "浏览器"}（关窗自动销毁）`,
          { variant: "success" },
        );
      } else {
        toast.show(res.error || "启动纯净浏览器失败", { variant: "warning" });
      }
    },
    onError: (err) => {
      if (!live.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`启动纯净浏览器失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const wfState = workflowQuery.data;
  const wfBusy = workflowQuery.isFetching || workflowMutation.isPending;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: layout.compact ? 12 : 24,
          paddingVertical: 10,
        }}
      >
        <View
          style={{
            alignSelf: "center",
            width: "100%",
            maxWidth: 800,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: layout.compact ? "nowrap" : "wrap",
            gap: 8,
          }}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            {TABS.map((tab) => {
              const active = tab.id === activeTab;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setActiveTab(tab.id)}
                  style={{
                    paddingHorizontal: layout.compact ? 11 : 14,
                    paddingVertical: 7,
                    borderRadius: 8,
                    backgroundColor: active
                      ? theme.colors.accent
                      : theme.colors.surface2,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: active
                        ? theme.colors.accentForeground ?? "#ffffff"
                        : theme.colors.foreground,
                      fontSize: layout.compact ? 12 : 13,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {!isMobileNative ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开全新纯净浏览器"
                disabled={cleanBrowserMutation.isPending}
                onPress={() => cleanBrowserMutation.mutate()}
                style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: layout.compact ? 8 : 10,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  opacity: cleanBrowserMutation.isPending ? 0.6 : 1,
                  backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Icon name="Globe" size={14} color={theme.colors.foreground} />
                {!layout.compact ? (
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {cleanBrowserMutation.isPending ? "启动中…" : "纯净浏览器"}
                  </Text>
                ) : null}
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="体验优化"
              onPress={() => setExperienceModalOpen(true)}
              style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: layout.compact ? 8 : 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Icon name="SlidersHorizontal" size={14} color={theme.colors.foreground} />
              {!layout.compact ? (
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  体验优化
                </Text>
              ) : null}
            </Pressable>
          </View>
        </View>
      </View>

      <View style={{ flex: 1 }}>
        {activeTab === "import" && <ImportScreen {...props} />}
        {activeTab === "archive" && <ArchiveScreen {...props} />}
        {activeTab === "cli-update" && <CliUpdateView {...props} />}
        {activeTab === "cli-login" && <CliLoginView {...props} />}
      </View>

      {experienceModalOpen ? (
        <Modal
          title="体验优化"
          icon={<Icon name="SlidersHorizontal" size={18} color={theme.colors.foreground} />}
          open
          onOpenChange={setExperienceModalOpen}
        >
          <Modal.Content>
            <SettingsCard>
              {workflowQuery.isError ? (
                <SettingsAction
                  label="无法读取体验优化设置"
                  error={
                    workflowQuery.error instanceof Error
                      ? workflowQuery.error.message
                      : String(workflowQuery.error)
                  }
                  actionLabel="重试"
                  onPress={() => {
                    void workflowQuery.refetch();
                  }}
                />
              ) : (
                <>
                  <SettingsAction
                    label="子代理自动弹出为新标签页"
                    hint={
                      wfState
                        ? wfState.autoOpenSubagentTab
                          ? "当前状态：已开启（创建可交互 Paseo 子代理时自动在当前工作区打开标签页）"
                          : "当前状态：已关闭"
                        : "读取中…"
                    }
                    actionLabel={wfState?.autoOpenSubagentTab ? "关闭" : "开启"}
                    disabled={wfBusy || !wfState}
                    onPress={() => {
                      if (!wfState) return;
                      workflowMutation.mutate({
                        autoOpenSubagentTab: !wfState.autoOpenSubagentTab,
                      });
                    }}
                  />
                  <SettingsAction
                    label={`归档超 ${wfState?.autoCleanArchivedDays ?? 15} 天自动彻底清理`}
                    hint={
                      wfState
                        ? [
                            wfState.autoCleanArchivedEnabled
                              ? "当前状态：已开启（每 6 小时静默检查，0 模型额度）"
                              : "当前状态：已关闭（默认关闭以防误删历史数据）",
                            wfState.expiredCountStatus === "error"
                              ? "当前超期归档：暂时无法统计"
                              : wfState.expiredCountStatus === "ok"
                                ? `当前超期归档：${wfState.expiredArchivedCount} 条`
                                : "当前超期归档：统计中…",
                            wfState.lastAutoCleanAt ? `上次检查：${wfState.lastAutoCleanAt}` : null,
                            wfState.lastAutoCleanSummary
                              ? `上次记录：${wfState.lastAutoCleanSummary}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join("\n")
                        : "读取中…"
                    }
                    actionLabel={wfState?.autoCleanArchivedEnabled ? "关闭" : "开启"}
                    disabled={wfBusy || !wfState}
                    onPress={() => {
                      if (!wfState) return;
                      workflowMutation.mutate({
                        autoCleanArchivedEnabled: !wfState.autoCleanArchivedEnabled,
                      });
                    }}
                  />
                </>
              )}
              <SettingsRow
                label="侧边栏项目内置顶"
                hint="请前往 Paseo「设置 → 侧边栏 → 侧边栏视图」选择「项目内置顶」（0 补丁、桌面与手机全端支持）。"
              />
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
~~~~~

</details>

<details>
<summary><code>client/hidden-subagents-pill.tsx</code> · 3453 B · LF</summary>

<!-- file client/hidden-subagents-pill.tsx LF 3453 eaa626dc9d0281ab9baae84ba2e6e34086feb8ed3c8ab258c1f47144ec5ca7a9 -->
~~~~~tsx
import { useSubscription, useWorkspaceLayout, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill, Modal, SettingsAction, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { hiddenSubagentsChanged, type HiddenSubagentItem } from "../shared/hidden-subagents";

const statusText = {
  initializing: "初始化中", running: "运行中", idle: "空闲", closed: "已关闭", error: "异常",
};

function summary(items: HiddenSubagentItem[]) {
  const active = items.filter(item =>
    item.status === "running" || item.status === "initializing" || item.pendingPermissionsCount > 0);
  const pending = active.reduce((count, item) => count + item.pendingPermissionsCount, 0);
  const running = active.some(item => item.status === "running" || item.status === "initializing");
  return [
    `隐藏子任务 ${items.length}`,
    running && `${active.length} 运行中`,
    pending > 0 && `${pending} 待审批`,
  ].filter(Boolean).join(" · ");
}

export function HiddenSubagentsPill(props: PluginComposerPillItemProps) {
  return <TargetPill key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])} {...props} />;
}

function TargetPill({ host, workspaceId, agentId }: PluginComposerPillItemProps) {
  const [items, setItems] = useState<HiddenSubagentItem[]>([]);
  const [open, setOpen] = useState(false);
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const subscription = useSubscription(hiddenSubagentsChanged, { hostId: host.id, agentId }, event => {
    setItems(event.items);
    if (event.items.length === 0) setOpen(false);
  });
  if (items.length === 0 || subscription.status === "error" || subscription.status === "closed") return null;
  const label = summary(items);

  function reveal(child: HiddenSubagentItem) {
    if (child.workspaceId !== workspaceId) {
      toast.show(child.workspaceId ? "该子任务位于其他工作区，请前往对应工作区查看。" : "该子任务没有可用的工作区。",
        { variant: "warning" });
      return;
    }
    try {
      if (layout.workspaceId !== workspaceId || !layout.open({
        panelId: "paseo/agent", params: { agentId: child.id },
      }, { intent: "reveal" }).tabId) throw new Error("未能定位会话标签页。");
      setOpen(false);
    } catch {
      toast.show("打开子任务对话失败，请检查当前工作区和会话是否可用。", { variant: "warning" });
    }
  }

  return (
    <>
      <ComposerPill icon="EyeOff" label={label} title={label} onPress={() => setOpen(true)} />
      {open ? (
        <Modal title="隐藏子任务" open onOpenChange={setOpen}>
          <Modal.Content>
            <SettingsCard>
              {items.map(item => (
                <SettingsAction
                  key={item.id}
                  label={item.title || item.id.slice(0, 8)}
                  hint={[
                    statusText[item.status],
                    item.pendingPermissionsCount > 0 && `${item.pendingPermissionsCount} 待审批`,
                    [item.provider, item.model].filter(Boolean).join(" / "),
                  ].filter(Boolean).join(" · ")}
                  actionLabel="打开对话"
                  onPress={() => reveal(item)}
                />
              ))}
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
~~~~~

</details>

<details>
<summary><code>client/import-screen.tsx</code> · 8313 B · LF-finalCRLF</summary>

<!-- file client/import-screen.tsx LF-finalCRLF 8313 1229a4d092b2f82dd358136bf02de973b355ad2f13882e3838c284565c36c124 -->
~~~~~tsx
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { importSession, listImportable, type ImportCandidate } from "../shared/import";
import { submitSerial, useBatchNotice } from "./batch";
import { useLive } from "./use-live";
import { queryKey } from "./query-keys";
import { SelectionRow } from "./selection-row";

const pageLimits = [15, 45, 90, 200];
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function sessionKey(row: ImportCandidate) {
  return JSON.stringify([row.providerId, row.handle]);
}

function sessionHint(row: ImportCandidate, projectDirectory: string | null) {
  const time = Date.parse(row.updatedAt);
  const parts = [row.providerLabel];
  if (Number.isFinite(time)) parts.push(dateFormat.format(time));
  if (row.cwd !== projectDirectory) parts.push(row.cwd);
  return parts.join(" · ");
}

function ImportPicker({ theme, host, layout }: PluginScreenProps) {
  const live = useLive();
  const importKey = host.id + "/import";
  const refresh = useRef(true);
  const fetchSessions = useRpc(listImportable);
  const importOne = useRpc(importSession);
  const cache = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState("");
  const [page, setPage] = useState({ query: "", limit: pageLimits[0] });
  const [selected, setSelected] = useState<ReadonlyMap<string, ImportCandidate>>(new Map());
  const [message, setMessage, pending] = useBatchNotice(importKey);
  const [progress, setProgress] = useState(0);
  const submitting = useRef(false);

  useEffect(() => {
    const query = draft.trim();
    if (query === page.query) return;
    // Match the search delay used in Paseo's single-session importer.
    const timer = setTimeout(() => setPage({ query, limit: pageLimits[0] }), 200);
    return () => clearTimeout(timer);
  }, [draft, page.query]);

  const queryRoot = queryKey(host.id, "importable");
  const list = useQuery({
    queryKey: [...queryRoot, page.query, page.limit],
    queryFn: () => {
      const force = refresh.current;
      refresh.current = false;
      return fetchSessions({ ...page, refresh: force });
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const groups = list.data?.groups ?? [];
  const visible = groups.flatMap(group => group.sessions);
  const selectedElsewhere = selected.size - visible.filter(row => selected.has(sessionKey(row))).length;
  const nextLimit = pageLimits.find(limit => limit > page.limit);

  const batch = useMutation({
    networkMode: "always",
    mutationFn: (rows: ImportCandidate[]) => submitSerial(importKey, rows, () => live.current, sessionKey,
      async (row, index) => {
        setProgress(index + 1);
        const result = await importOne({ ...row, hostId: host.id });
        if (result.unknown || (!result.agentId && !result.error)) {
          return { done: false, unknown: true, detail: result.error };
        }
        return { done: !!result.agentId, detail: result.error };
      }),
    onSuccess: ({ succeeded: imported, details, uncertain }) => {
      if (!live.current) return;
      const summary = `已导入 ${imported.length} 条会话`;
      setMessage([summary, ...details].join("\n"));
      toast.show(summary, { variant: details.length ? "warning" : "success" });
      setSelected(current => {
        const next = new Map(current);
        for (const id of imported) next.delete(id);
        if (uncertain) next.delete(uncertain);
        return next;
      });
    },
    onSettled: async () => {
      refresh.current = true;
      try { await cache.invalidateQueries({ queryKey: queryRoot }); }
      finally { submitting.current = false; }
    },
    retry: false,
  });

  function mark(rows: ImportCandidate[], checked: boolean) {
    setSelected(current => {
      const next = new Map(current);
      for (const row of rows) {
        if (checked) next.set(sessionKey(row), row);
        else next.delete(sessionKey(row));
      }
      return next;
    });
  }

  function submit() {
    if (pending || submitting.current || !selected.size) return;
    submitting.current = true;
    setMessage("");
    setProgress(1);
    batch.mutate([...selected.values()]);
  }

  const busy = pending || batch.isPending || list.isFetching || draft.trim() !== page.query;
  const horizontal = layout.compact ? 16 : 24;
  const noRows = !visible.length && !list.isError && !list.isFetching;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{
        width: "100%", alignSelf: "center", maxWidth: 800, padding: horizontal, gap: 16,
      }}>
        <SettingsCard>
          <SettingsInput label="搜索会话" placeholder="输入会话关键词"
            initialValue="" disabled={pending || batch.isPending} onChangeText={setDraft} />
          <SettingsAction
            label={list.isError ? "读取会话失败" : list.isFetching ? "正在查找会话…" : `找到 ${visible.length} 条会话`}
            error={list.error?.message} actionLabel="刷新" disabled={busy}
            onPress={() => { refresh.current = true; void list.refetch(); }} />
        </SettingsCard>
        {message && !batch.isPending ? <SettingsCard><SettingsRow label="导入结果" hint={message} /></SettingsCard> : null}
        {list.data?.errors.length ? (
          <SettingsCard><SettingsRow label="部分会话未能载入" error={list.data.errors.join("\n")} /></SettingsCard>
        ) : null}
        {noRows && <SettingsCard><SettingsRow label={page.query ? "没有匹配的会话" : "没有可导入的会话"} /></SettingsCard>}
        {groups.map(group => {
          const count = group.sessions.filter(row => selected.has(sessionKey(row))).length;
          return (
            <SettingsSection key={group.id} title={group.title}>
              <SettingsCard>
                <SelectionRow label={`全选本组 ${group.sessions.length} 条`} hint={group.directory || undefined}
                  checked={count === group.sessions.length ? true : count ? "mixed" : false}
                  disabled={busy} theme={theme} onChange={checked => mark(group.sessions, checked)} />
                {group.sessions.map(row => (
                  <SelectionRow key={sessionKey(row)} label={row.title} hint={sessionHint(row, group.directory)}
                    checked={selected.has(sessionKey(row))} disabled={busy} theme={theme}
                    onChange={checked => mark([row], checked)} />
                ))}
              </SettingsCard>
            </SettingsSection>
          );
        })}
        {list.data?.hasMore && (
          <SettingsCard>
            {nextLimit ? <SettingsAction label="较早的会话" actionLabel="加载更多" disabled={busy}
              onPress={() => setPage({ ...page, limit: nextLimit })} />
              : <SettingsRow label="已到显示上限" hint="输入关键词可查找其他会话。" />}
          </SettingsCard>
        )}
      </ScrollView>
      <View style={{ alignSelf: "center", width: "100%", maxWidth: 800,
        paddingHorizontal: horizontal, paddingVertical: 8 }}>
        <SettingsCard>
          {selectedElsewhere > 0 && !batch.isPending && (
            <SettingsAction label={`${selectedElsewhere} 条所选会话不在当前列表`}
              actionLabel="清空选择" disabled={busy} onPress={() => setSelected(new Map())} />
          )}
          <SettingsAction label={`已选 ${selected.size} 条`}
            actionLabel={batch.isPending ? `正在导入 ${progress}/${batch.variables?.length ?? 0}…` : "导入所选"}
            disabled={busy || list.isError || !selected.size} onPress={submit} />
        </SettingsCard>
      </View>
    </View>
  );
}

export function ImportScreen(props: PluginScreenProps) {
  return <ImportPicker key={props.host.id} {...props} />;
}
~~~~~

</details>

<details>
<summary><code>client/project-pinned-sidebar-view.tsx</code> · 39045 B · LF</summary>

<!-- file client/project-pinned-sidebar-view.tsx LF 39045 bdd4969d471a9d5612f215c9c838ca04cf5b9f05abe4961157abe9325d47b426 -->
~~~~~tsx
import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useHosts, usePaseo, useProject, useProjects, useRpc, useWorkspace, useWorkspaces,
  type PluginSidebarViewProps, type ProjectRef, type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  copyText, Icon, ProjectIcon, ScrollView, useToast,
} from "@getpaseo/plugin/client/ui";
import {
  useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from "react";
import {
  Animated, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View,
} from "react-native";
import {
  activityIndex, composeOrder, orderRows, readStamp, resolveSort,
  sidebarQueries, STATUS, STATUS_ORDER, UNGROUPED_KEY, visibleRows, workspaceClipboardPath,
} from "./sidebar-model";
import { openWorkspaceFolder, sameWorkspaceDirectory, setWorkspaceReadState } from "../shared/sidebar";
import { PreferencesMenu, SidebarMenu, type Anchor, type MenuItems } from "./sidebar-menu";
import { SidebarMetaProvider } from "./sidebar-meta";
import { DragMode, Interaction, UI, useUI, type Hit, type Menu, type SidebarUI, type Target } from "./sidebar-context";
import { WorkspaceRow, useDragItem, type Drag } from "./sidebar-row";
import { ArchiveDialog, RenameDialog } from "./sidebar-dialogs";
import { useLatestAction, useSidebarSettings, type SidebarSettings } from "./sidebar-settings";
import { useNativeDragHost, useNativeDragList, type DragListOptions } from "./sidebar-native-drag";
import { sidebarPalette, StatusMark, uiFontFamily, type Palette } from "./sidebar-status";
import { folderHostId, openInFileManager, projectIconInitial, touchBrowser, useProjectDrag } from "./web";

const WEB = Platform.OS === "web";
const DragSection = WEB ? View : Animated.View;
const projectIconRef = (ref: View | null) => projectIconInitial(ref, uiFontFamily, 9);
const PROJECTS_QUERY = { orderBy: "displayName" } as const;
const EMPTY: readonly WorkspaceRef[] = [];

function GroupLink({ title, onPress, plus }: { title: string; onPress: () => void; plus?: boolean }) {
  const { theme, touch, palette } = useUI();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress}
      style={({ pressed, hovered }: Hit) => [styles.header, {
        height: touch ? 36 : 24, gap: 4,
        backgroundColor: pressed ? palette.selected : hovered ? palette.hover : "transparent",
      }]}
    >
      {({ hovered, pressed }: Hit) => {
        const color = hovered || pressed ? theme.colors.foreground : theme.colors.foregroundMuted;
        return (
          <>
            {plus && <Icon name="Plus" size={touch ? 14 : 12} color={color} />}
            <Text style={{ color, fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "normal" }}>{title}</Text>
          </>
        );
      }}
    </Pressable>
  );
}

type ListOptions = DragListOptions & { palette: Palette; border: string; scope?: "project" | "workspace" };
function useWebList({ keys, enabled, move, palette, border, scope }: ListOptions): Drag {
  const web = useProjectDrag(keys, enabled, move, palette.selected, border, palette.dark, scope);
  return useMemo(() => ({ web }), [web]);
}
function useNativeList(options: ListOptions): Drag {
  const native = useNativeDragList(options);
  return useMemo(() => ({ native }), [native]);
}
const useDragList = WEB ? useWebList : useNativeList;

type GroupProps = {
  pins: readonly WorkspaceRef[];
  rows: readonly WorkspaceRef[];
  active?: string;
  activity: ReadonlyMap<string, WorkspaceIndicator>;
  collapsed: boolean;
  onToggle: () => void;
  drag: Drag;
  bucket?: WorkspaceIndicator;
};

function ProjectSection({ project, ...props }: GroupProps & { project: ProjectRef }) {
  const name = useProject(project, p => p.displayName);
  if (name == null) return null;
  return <Group {...props} project={project} name={name || "未命名项目"} />;
}

function Group({ project, name, pins, rows, active, activity, collapsed, onToggle, drag, bucket }:
  GroupProps & { project?: ProjectRef; name: string }) {
  const { theme, openProject, touch, palette, settings } = useUI();
  const { dragEnabled, dragHost } = useContext(DragMode);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [plusFocused, setPlusFocused] = useState(false);
  const item = useDragItem(drag, project?.key);

  const groupKey = project?.key ?? UNGROUPED_KEY;
  const pinOrder = settings.pinnedOrderByProject[groupKey];
  const rowOrder = settings.workspaceOrderByProject[groupKey];
  const sortedPins = useMemo(() => orderRows(pins, pinOrder), [pins, pinOrder]);
  const options = { dragHost, palette, border: theme.colors.border, scope: "workspace" as const };
  const pinDrag = useDragList({
    ...options, keys: sortedPins.map(r => r.key), enabled: dragEnabled,
    move: change => settings.moveWorkspace("pinnedOrderByProject", groupKey, pins, change),
  });
  const manual = !bucket && resolveSort(settings) === "manual";
  const sorted = useMemo(() => manual ? orderRows(rows, rowOrder) : rows, [manual, rows, rowOrder]);
  const { leading, items, hidden, badge } = useMemo(() => visibleRows(sorted, activity, active, collapsed, expanded),
    [sorted, activity, active, collapsed, expanded]);
  const rowDrag = useDragList({
    ...options, keys: items.map(r => r.key), enabled: dragEnabled && manual && !collapsed,
    move: change => settings.moveWorkspace("workspaceOrderByProject", groupKey, rows, change),
  });
  const size = touch ? 20 : 16;
  const badgeSize = badge === "running" || badge === "waiting" ? 14 : 12;
  const badgeOffset = 2 - badgeSize / 2;
  const showPlus = touch || hovered || focused || plusFocused;
  const chevron = <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14}
    color={touch ? palette.tertiary : theme.colors.foregroundMuted} />;
  const newWorkspace = () => { if (project) openProject(project); };
  const row = (ref: WorkspaceRef, rowDrag?: Drag) =>
    <WorkspaceRow key={ref.key} reference={ref} selected={active === ref.key} drag={rowDrag} />;

  return (
    <DragSection ref={item.section} collapsable={false} onLayout={item.onLayout}
      style={item.style ? [{ paddingBottom: 14 }, item.style] : { paddingBottom: 14 }}>
      <View
        onPointerEnter={e => { if (e.nativeEvent.pointerType === "mouse") setHovered(true); }}
        onPointerLeave={() => setHovered(false)}
        style={{ marginBottom: 2, borderRadius: 8,
          backgroundColor: item.lifted ? palette.selected : hovered ? palette.hover : "transparent" }}
      >
        <Pressable
          ref={item.handle} {...item.press}
          delayLongPress={250}
          onLongPress={!WEB ? () => {} : undefined}
          accessibilityRole="button" accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={name + (collapsed ? "，展开" : "，收起") + (bucket ? "分组" : "项目")}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onPress={() => { if (!item.suppressClick()) onToggle(); }}
          style={({ pressed }) => [styles.header, { minHeight: touch ? 44 : 30, marginBottom: 0 },
            pressed && { backgroundColor: palette.selected }]}
        >
          <View pointerEvents="none" style={[styles.center, { width: size, height: 20 }]}>
            <View ref={project && !bucket ? projectIconRef : undefined} style={{ width: size, height: size }}>
              {bucket ? <StatusMark palette={palette} indicator={bucket} touch={touch} /> : project
                ? <ProjectIcon project={project} displayName={name} size={size} />
                : <Icon name="Folder" color={theme.colors.foregroundMuted} size={size} />}
              {badge && !bucket && (
                <View style={[styles.center, {
                  position: "absolute", right: badgeOffset, bottom: badgeOffset,
                  width: badgeSize, height: badgeSize, borderRadius: badgeSize / 2,
                  backgroundColor: hovered ? palette.hover : palette.surface,
                }]}>
                  <StatusMark palette={palette} indicator={badge} touch={touch} />
                </View>
              )}
            </View>
          </View>
          <Text numberOfLines={1} style={{
            flexShrink: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "500", fontSize: 13, lineHeight: 16,
            color: theme.colors.foregroundMuted,
          }}>{name}</Text>
          {touch ? (
            <>
              <View style={{ transform: [{ translateY: 1 }] }}>{chevron}</View>
              {project && <View style={{ width: 24 }} />}
            </>
          ) : (
            <View style={{ marginLeft: "auto", marginRight: -5, paddingLeft: project ? 26 : 0 }}>
              {chevron}
            </View>
          )}
        </Pressable>
        {project && (
          <Pressable accessibilityRole="button" accessibilityLabel={"在 " + name + " 新建工作区"}
            pointerEvents={showPlus ? "auto" : "none"}
            onFocus={() => setPlusFocused(true)} onBlur={() => setPlusFocused(false)}
            onPress={newWorkspace}
            style={[styles.center, {
              position: "absolute", top: touch ? 0 : 3, right: touch ? -8 : 23,
              width: touch ? 44 : 24, height: touch ? 44 : 24, opacity: showPlus ? 1 : 0,
            }]}
          >
            {({ hovered: over, pressed }: Hit) => (
              <View style={[styles.center, {
                width: touch ? 28 : 24, height: touch ? 28 : 24, borderRadius: 6,
                backgroundColor: over || pressed ? palette.hover : "transparent",
              }]}>
                <Icon name="Plus" size={15}
                  color={over || pressed ? theme.colors.foreground : theme.colors.foregroundMuted} />
              </View>
            )}
          </Pressable>
        )}
      </View>
      {sortedPins.length > 0 && (
        <View ref={pinDrag.web?.root} collapsable={false}>
          {sortedPins.map(ref => row(ref, pinDrag))}
        </View>
      )}
      {pins.length > 0 && items.length > 0 && (
        <View style={{ height: 1, marginHorizontal: 8, marginVertical: 4, backgroundColor: theme.colors.border }} />
      )}
      {leading && row(leading)}
      <View ref={rowDrag.web?.root} collapsable={false}>
        {/* Native keeps measuring while disabled. Switching to manual may not trigger a new layout. */}
        {items.map(ref => row(ref, !WEB || (manual && !collapsed) ? rowDrag : undefined))}
      </View>
      {hidden > 0 && (
        <GroupLink title={expanded ? "收起" : "再显示 " + hidden + " 个"} onPress={() => setExpanded(!expanded)} />
      )}
      {project && !collapsed && rows.length + pins.length === 0 && (
        <GroupLink title="新建工作区" plus onPress={newWorkspace} />
      )}
    </DragSection>
  );
}

function WorkspacesHeader({ collapsed, toggle, filter, pinned }: {
  collapsed: boolean; toggle: () => void; filter?: (anchor: Anchor) => void; pinned?: boolean;
}) {
  const { theme, palette, touch } = useUI();
  const [over, setOver] = useState(false);
  const trigger = useRef<View>(null);
  const title = pinned ? "置顶" : "工作区";
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", paddingTop: touch ? 16 : 8,
      paddingBottom: touch ? 4 : 8, paddingLeft: 8, paddingRight: 12, marginBottom: touch ? 0 : 6,
    }}>
      <Pressable accessibilityRole="button" accessibilityLabel={title}
        accessibilityState={{ expanded: !collapsed }} hitSlop={touch ? 12 : 6}
        onHoverIn={() => setOver(true)} onHoverOut={() => setOver(false)} onPress={toggle}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", height: 16, gap: 8 }}
      >
        <Text style={{
          color: over && !touch ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, lineHeight: 16, fontWeight: "normal",
        }}>{title}</Text>
        {(over || touch) && (
          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={touch ? 14 : 12} color={palette.tertiary} />
        )}
      </Pressable>
      {filter && <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel="显示偏好"
        onPress={e => {
          if (touch || !trigger.current) return filter({ x: e.nativeEvent.pageX, y: e.nativeEvent.pageY });
          trigger.current.measureInWindow((x, y, w, h) => filter({ x: x + w, y: y + h + 4 }));
        }}
        style={[styles.center, touch
          ? { width: 44, height: 40, marginTop: -20, marginBottom: -4, paddingTop: 16, marginRight: -20 }
          : { width: 28, height: 28, marginVertical: -6, marginRight: -12 }]}
      >
        {({ hovered }: Hit) => (
          <View style={[styles.center, {
            height: 28, width: 28, borderRadius: 6,
            backgroundColor: hovered ? palette.hover : "transparent",
          }]}>
            <Icon name="Settings2" size={14} color={theme.colors.foregroundMuted} />
          </View>
        )}
      </Pressable>}
    </View>
  );
}

function FlatRows({ rows, active, activity, pinned, collapsed = false }: {
  rows: readonly WorkspaceRef[]; active?: string; activity: GroupProps["activity"]; pinned?: boolean; collapsed?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items, hidden, leading } = useMemo(() => visibleRows(rows, activity, active, collapsed, expanded, pinned),
    [rows, activity, active, collapsed, expanded, pinned]);
  return <View style={{ paddingBottom: 14 }}>
    {leading && <WorkspaceRow reference={leading} selected />}
    {items.map(ref => <WorkspaceRow key={ref.key} reference={ref} selected={active === ref.key} />)}
    {hidden > 0 && <GroupLink title={expanded ? "收起" : "再显示 " + hidden + " 个"}
      onPress={() => setExpanded(!expanded)} />}
  </View>;
}

function SelectionBar({ count, exit, archive }: { count: number; exit: () => void; archive: () => void }) {
  const { theme: { colors, fontSize }, touch } = useUI();
  return <View style={{ flexDirection: "row", alignItems: "center", padding: 8, gap: 8,
    backgroundColor: colors.surface1, borderTopWidth: 1, borderTopColor: colors.border }}>
    <Text numberOfLines={1} style={{ flex: 1, fontFamily: uiFontFamily, color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>已选择 {count} 项</Text>
    <Pressable accessibilityLabel="批量归档" accessibilityRole="button" disabled={!count} onPress={archive}
      style={[styles.center, { minHeight: touch ? 44 : 28, flexDirection: "row", gap: 4, paddingHorizontal: 6 }]}>
      <Icon name="Archive" color={count ? colors.foreground : colors.foregroundMuted} size={14} />
      <Text style={{ fontFamily: uiFontFamily, color: count ? colors.foreground : colors.foregroundMuted, fontSize: fontSize?.base ?? 14 }}>归档</Text>
    </Pressable>
    <Pressable accessibilityLabel="退出选择" accessibilityRole="button" onPress={exit}
      style={[styles.center, { minHeight: touch ? 44 : 28, paddingHorizontal: 4 }]}>
      <Text style={{ fontFamily: uiFontFamily, color: colors.foreground, fontSize: fontSize?.base ?? 14 }}>退出选择</Text>
    </Pressable>
  </View>;
}

type Groups = readonly { key: string; items: readonly WorkspaceRef[] }[];
function indexGroups(groups: Groups, projects: ReadonlyMap<string, ProjectRef>) {
  const byProject = new Map<string, readonly WorkspaceRef[]>();
  const others: WorkspaceRef[] = [];
  for (const group of groups) {
    if (projects.has(group.key)) byProject.set(group.key, group.items);
    else others.push(...group.items);
  }
  byProject.set(UNGROUPED_KEY, others);
  return byProject;
}

function usePinAction(pins: Groups, rows: Groups, releasePin: (key: string) => void) {
  const paseo = usePaseo();
  const toast = useToast();
  type Lock = { target: boolean; timer: ReturnType<typeof setTimeout> };
  const pending = useRef(new Map<string, Lock>());
  const unlock = useCallback((key: string, lock: Lock) => {
    if (pending.current.get(key) !== lock) return;
    clearTimeout(lock.timer);
    pending.current.delete(key);
  }, []);
  useEffect(() => () => {
    for (const lock of pending.current.values()) clearTimeout(lock.timer);
    pending.current.clear();
  }, []);
  useEffect(() => {
    for (const [key, lock] of pending.current) {
      const groups = lock.target ? pins : rows;
      if (groups.some(group => group.items.some(item => item.key === key))) unlock(key, lock);
    }
  }, [pins, rows, unlock]);
  return async ({ reference, isPinned }: Target) => {
    const key = reference.key;
    if (pending.current.has(key)) {
      toast.show("正在等待主机更新置顶状态", { variant: "info" });
      return;
    }
    const lock: Lock = { target: !isPinned, timer: setTimeout(() => {
      unlock(key, lock);
      toast.show("主机尚未返回新的置顶状态，请检查连接后重试", { variant: "warning" });
    }, 10000) };
    pending.current.set(key, lock);
    try {
      const result = await paseo.workspaces.ref(reference).setPinned(lock.target);
      if ((result.pinnedAt != null) !== lock.target) throw new Error("主机未确认更改");
      if (!lock.target) releasePin(key);
    } catch (error) {
      if (pending.current.get(key) !== lock) return;
      unlock(key, lock);
      toast.show("更新置顶状态失败，" + String(error), { variant: "warning" });
    }
  };
}

// The public plugin API has no attention methods. The server uses the 0.22.3
// Node client. Keep device overrides while offline or on another installation.
function useReadState(settings: SidebarSettings, active: WorkspaceRef | null) {
  const rpc = useRpc(setWorkspaceReadState);
  const toast = useToast();
  type Pending = { stamp: string; work: Promise<Awaited<ReturnType<typeof rpc>> | undefined> };
  type Settled = { sourceStamp: string; changed: NonNullable<Awaited<ReturnType<typeof rpc>>["changed"]> };
  const pending = useRef(new Map<string, Pending>());
  const settled = useRef(new Map<string, Settled>());
  const previous = useRef(active?.key);
  // Retire old events on the next edit without causing a settings write on every status push.
  const stale = useWorkspaces({ where: w => {
    const stamp = settings.read[w.ref.key] ?? settings.unread[w.ref.key];
    return stamp != null && stamp !== readStamp(w);
  } });
  const current = useWorkspace(active ?? "", w => ({
    stamp: readStamp(w), indicator: w.indicator, status: w.status, statusEnteredAt: w.statusEnteredAt, lastPromptAt: w.lastPromptAt,
  }));
  const mark = useCallback((reference: WorkspaceRef, event: Pick<Target, "status" | "statusEnteredAt" | "lastPromptAt" | "stamp">,
    unread: boolean, manual: boolean) => {
    const { key, hostId, id: workspaceId } = reference;
    const { stamp, status, statusEnteredAt } = event;
    settings.mark(key, stamp, unread ? "unread" : settings.unread[key] === stamp ? "clear" : "read", stale);
    // Serialize quick unread → open clicks, including clicks made before the
    // host has published its attention update.
    const prior = pending.current.get(key);
    const cached = settled.current.get(key);
    if (cached && cached.sourceStamp !== stamp) settled.current.delete(key);
    if (!manual && !prior && settings.unread[key] !== stamp) return;
    const work = (async () => {
      try {
        const ack = await prior?.work;
        const expected = (prior?.stamp === stamp ? ack?.changed : undefined) ??
          (cached?.sourceStamp === stamp ? cached.changed : undefined) ??
          { expectedStatus: status, expectedStatusEnteredAt: statusEnteredAt, expectedLastUserMessageAt: event.lastPromptAt };
        const res = await rpc({ hostId, workspaceId, unread, ...expected });
        if (res?.changed) settled.current.set(key, { sourceStamp: stamp, changed: res.changed });
        return res;
      } catch (error) {
        toast.show("已读状态暂存于本机，主机同步失败，" + String(error), { variant: "warning" });
      }
    })();
    pending.current.set(key, { stamp, work });
    void work.finally(() => { if (pending.current.get(key)?.work === work) pending.current.delete(key); });
  }, [rpc, settings.mark, settings.unread, stale, toast]);
  useEffect(() => {
    if (previous.current === active?.key) return;
    if (active && (!current || !settings.deviceReady)) return;
    previous.current = active?.key;
    if (active && current && (settings.unread[active.key] === current.stamp || current.indicator === "attention")) {
      mark(active, current, false, false);
    }
  }, [active, current, settings.deviceReady, settings.unread, mark]);
  return mark;
}

function useFolderHost(menu: Menu | null) {
  const paseo = usePaseo();
  const hosts = useHosts();
  const toast = useToast();
  const [probe, setProbe] = useState<{ api: typeof paseo; id?: string; until: number }>();
  const online = hosts.some(h => h.status === "online" && h.serverId === menu?.reference.hostId);
  const failed = useLatestAction((error: unknown) =>
    toast.show("无法确认文件管理器所在主机，" + String(error), { variant: "warning" }));
  useEffect(() => {
    if (!online || !menu?.directory.trim() || (probe?.api === paseo && probe.until > Date.now())) return;
    let alive = true;
    void folderHostId(async () => (await paseo.hosts.list()).self.serverId).then(id => {
      if (alive) setProbe({ api: paseo, id, until: Date.now() + 30000 });
    }).catch(error => {
      if (alive) {
        setProbe(undefined);
        failed(error);
      }
    });
    return () => { alive = false; };
  }, [menu, online, paseo, failed, probe]);
  return online && probe?.api === paseo && probe.until > Date.now() ? probe.id : undefined;
}

export function ProjectPinnedSidebarView({ active, navigation, theme, layout }: PluginSidebarViewProps) {
  const toast = useToast();
  const paseo = usePaseo();
  const hosts = useHosts();
  const openFolder = useRpc(openWorkspaceFolder);
  const { width } = useWindowDimensions();
  const touch = !WEB || layout.compact || touchBrowser();
  const palette = useMemo(() => sidebarPalette(theme), [theme]);
  const raw = useProjects(PROJECTS_QUERY);
  const online = useMemo(() => raw.map(p => p.key), [raw]);
  const lookup = useMemo(() => new Map(raw.map(p => [p.key, p])), [raw]);
  const settings = useSidebarSettings(online);
  const { groupMode, projectOrder, collapsedProjectKeys, selectedProjectKeys, hostReady, move } = settings;
  const mark = useReadState(settings, active.workspace);
  const projectMode = groupMode === "project";
  const hostIds = useMemo(() => new Set(settings.selectedHostIds.filter(id => hosts.some(h => h.serverId === id))),
    [settings.selectedHostIds, hosts]);
  const projects = useMemo(() => composeOrder(projectOrder, online)
    .filter(key => !hostIds.size || hostIds.has(lookup.get(key)!.hostId)), [projectOrder, online, hostIds, lookup]);
  const selected = useMemo(() => new Set(selectedProjectKeys.filter(key => projects.includes(key))),
    [selectedProjectKeys, projects]);
  const filtered = selected.size > 0 || hostIds.size > 0;
  const visible = useMemo(() => !selected.size ? projects : projects.filter(key => selected.has(key)),
    [projects, selected]);
  const collapsed = useMemo(() => new Set(collapsedProjectKeys), [collapsedProjectKeys]);
  const queries = useMemo(() => sidebarQueries(settings, selected, hostIds), [settings, selected, hostIds]);
  const pins = useWorkspaces(queries.pins);
  const rows = useWorkspaces(queries.rows);
  const statuses = useWorkspaces(queries.activity);
  const activity = useMemo(() => activityIndex(statuses), [statuses]);
  const pinned = useMemo(() => indexGroups(pins, lookup), [pins, lookup]);
  const ordinary = useMemo(() => projectMode ? indexGroups(rows, lookup)
    : new Map(rows.map(group => [group.key, group.items])), [rows, lookup, projectMode]);
  const togglePin = usePinAction(pins, rows, settings.releasePin);
  const folded = settings.collapsedSections.includes("workspaces");
  const [filter, setFilter] = useState<Anchor | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const folderHost = useFolderHost(menu);
  const [selection, setSelection] = useState<Map<string, Target> | null>(null);
  const [rename, setRename] = useState<Target | null>(null);
  const [archive, setArchive] = useState<Target[] | null>(null);
  const [warning, setWarning] = useState("");
  const [archiving, setArchiving] = useState(false);
  const [renamingModal, setRenamingModal] = useState(false);
  const archivingRef = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const renamingKeysRef = useRef(new Set<string>());
  const inline = WEB && !touch && width >= 992;
  const dragEnabled = projectMode && !folded && hostReady && !filter && !menu && !rename && !archive && !selection;
  const dragHost = useNativeDragHost();
  const drag = useDragList({
    keys: visible, enabled: dragEnabled, move, palette, border: theme.colors.border, dragHost,
  });
  const available = useMemo(() => new Set([...pins, ...rows].flatMap(g => g.items.map(w => w.key))), [pins, rows]);
  const availableRef = useRef(available);
  useLayoutEffect(() => { availableRef.current = available; }, [available]);
  const visibleHostIds = useMemo(() => new Set([
    ...visible.map(key => lookup.get(key)!.hostId),
    ...[...pins, ...rows].flatMap(g => g.items.map(w => w.hostId)),
  ]), [visible, lookup, pins, rows]);

  // Never include a filtered or no-longer-present workspace in a later batch.
  useEffect(() => {
    if (archiving || !selection) return;
    if ([...selection.keys()].some(key => !available.has(key))) {
      setSelection(new Map([...selection].filter(([key]) => available.has(key))));
    }
  }, [archiving, available, selection]);

  const select = useCallback((target: Target) => {
    setSelection(prev => {
      const next = new Map(prev);
      const key = target.reference.key;
      if (!next.delete(key)) next.set(key, target);
      return next;
    });
  }, []);
  const openProject = useLatestAction((project: ProjectRef) => navigation.openProject(project));
  const visit = useLatestAction((target: Target) => {
    if (target.indicator === "attention" || settings.unread[target.reference.key] === target.stamp) {
      mark(target.reference, target, false, false);
    }
    navigation.openWorkspace(target.reference);
  });
  const requestArchive = useCallback((...targets: Target[]) => {
    if (!targets.length) return;
    setWarning("");
    setArchive(targets);
  }, []);
  const confirmArchive = async () => {
    if (!archive || archivingRef.current) return;
    archivingRef.current = true;
    setArchiving(true);
    setWarning("");
    const failures: Target[] = [];
    const errors: string[] = [];
    try {
      for (const target of archive) {
        if (!mounted.current) return;
        try {
          if (!availableRef.current.has(target.reference.key)) throw new Error("工作区已不可用");
          const fresh = await paseo.workspaces.ref(target.reference).refresh();
          if (!mounted.current) return;
          if (!fresh || fresh.id !== target.reference.id || fresh.archivingAt != null || fresh.internal ||
              !availableRef.current.has(target.reference.key)) {
            throw new Error("工作区已变更或正在归档");
          }
          const result = await paseo.workspaces.ref(target.reference).archive();
          if (result.error != null || result.warnings?.length || !result.archivedAt ||
              result.workspaceId !== target.reference.id) {
            const detail = [result.error, ...(result.warnings ?? []).map(w => w.message)].filter(Boolean).join("\n");
            throw new Error(detail || "主机未确认归档，请检查工作区状态。");
          }
        } catch (error) {
          failures.push(target);
          errors.push(target.label + " · " + (error instanceof Error ? error.message : String(error)));
        }
      }
      if (!mounted.current) return;
      setArchive(failures.length ? failures : null);
      if (selection) setSelection(failures.length ? new Map(failures.map(t => [t.reference.key, t])) : null);
      if (errors.length) setWarning(errors.join("\n"));
      const count = archive.length - failures.length;
      if (count) toast.show("已归档 " + count + " 个工作区", { variant: "success" });
    } finally {
      archivingRef.current = false;
      if (mounted.current) setArchiving(false);
    }
  };

  const finishEdit = useLatestAction((text?: string): boolean => {
    if (!rename) return true;
    const key = rename.reference.key;
    if (renamingKeysRef.current.has(key)) {
      toast.show("正在保存该工作区的新名称", { variant: "info" });
      return false;
    }
    const value = text?.trim();
    if (!value || value === rename.title) {
      if (text != null && !value) {
        toast.show("名称不能为空", { variant: "warning" });
        if (!inline) return false;
      }
      setRename(null);
      return true;
    }
    const targetRef = rename.reference;
    renamingKeysRef.current.add(key);
    if (inline) setRename(null);
    else setRenamingModal(true);
    void (async () => {
      try {
        const result = await paseo.workspaces.ref(targetRef).setTitle(value);
        if (result.title !== value) throw new Error("主机未确认新名称");
        if (!inline) setRename(null);
      } catch (error) {
        toast.show("重命名失败，" + String(error), { variant: "warning" });
      } finally {
        renamingKeysRef.current.delete(key);
        if (!inline) setRenamingModal(false);
      }
    })();
    return true;
  });

  const copy = useLatestAction((value: string) => {
    void copyText(value).then(
      () => toast.show("已复制", { variant: "success" }),
      error => toast.show("复制失败，" + String(error), { variant: "warning" }),
    );
  });
  const menuKey = menu?.reference.key ?? (filter ? "preferences" : undefined);
  const editing = inline ? rename?.reference.key : undefined;
  const canPreview = useLatestAction(() => !menuKey);
  const interaction = useMemo(() => ({ selection, editing, menuKey }), [selection, editing, menuKey]);
  const dragMode = useMemo(() => ({ dragEnabled, dragHost }), [dragEnabled, dragHost]);
  const ui = useMemo<SidebarUI>(() => ({
    theme, touch, palette, openProject, openMenu: setMenu, archive: requestArchive,
    copy, finishEdit, canPreview, select, visit, settings,
  }), [theme, touch, palette, openProject, requestArchive, copy, finishEdit, canPreview, select, visit, settings]);

  const menuItems: MenuItems = [];
  if (menu) {
    const { directory, branch, reference, indicator, isPinned } = menu;
    if (directory.trim()) menuItems.push({ icon: "Copy", label: "复制路径", run: () => copy(workspaceClipboardPath(directory)) });
    if (branch) menuItems.push({ icon: "Copy", label: "复制分支名称", run: () => copy(branch) });
    menuItems.push({ icon: "Pencil", label: "重命名工作区", run: () => setRename(menu) });
    if (indicator === "attention" || indicator === "failed") {
      menuItems.push({ icon: "CircleCheck", label: "标记为已读", run: () => mark(reference, menu, false, true) });
    } else if (indicator === "done") {
      menuItems.push({ icon: "Circle", label: "标记为未读", run: () => mark(reference, menu, true, true) });
    }
    menuItems.push({ icon: isPinned ? "PinOff" : "Pin", label: isPinned ? "取消置顶" : "置顶",
      run: () => void togglePin(menu) });
    if (directory.trim() && folderHost === reference.hostId) {
      menuItems.push({ icon: "FolderOpen", label: "在文件管理器中打开", run: () => {
        const { hostId, id } = reference;
        let path = directory;
        const open = async () => {
          const current = await folderHostId(async () => (await paseo.hosts.list()).self.serverId);
          if (!mounted.current) return;
          if (current !== hostId) throw new Error("文件管理器所在主机已改变。");
          return openInFileManager(hostId, async () => {
            const fresh = await paseo.workspaces.ref(reference).refresh();
            if (!mounted.current || !fresh || fresh.id !== id || fresh.internal || fresh.archivingAt != null) {
              throw new Error("工作区已不可用。");
            }
            if (!sameWorkspaceDirectory(fresh.workspaceDirectory, directory)) {
              throw new Error(`工作区目录已改变，当前目录「${fresh.workspaceDirectory || "空路径"}」。`);
            }
            path = fresh.workspaceDirectory;
            const result = await openFolder({ hostId, validateWorkspaceId: id, expectedDirectory: directory });
            if (!result.verifiedDirectory) throw new Error("主机未返回校验后的目录，请检查客户端与主机插件版本。");
            path = result.verifiedDirectory;
            return mounted.current ? path : undefined;
          }, () => openFolder({ hostId, workspaceId: id }));
        };
        void open().then(route => {
          if (route === "rpc") toast.show("已在主机启动文件管理器", { variant: "info" });
        }).catch(error => toast.show(`打开文件夹「${path}」失败，${String(error)}`, { variant: "warning" }));
      } });
    }
    menuItems.push(
      { icon: "SquareCheckBig", label: "选择", run: () => select(menu) },
      { icon: "Archive", label: "归档", run: () => requestArchive(menu) },
    );
  }

  function group(key: string): GroupProps {
    return {
      pins: projectMode ? pinned.get(key) ?? EMPTY : EMPTY, rows: ordinary.get(key) ?? EMPTY, activity,
      active: active.workspace?.key, collapsed: collapsed.has(key), drag,
      onToggle: () => settings.toggle("collapsedProjectKeys", key),
    };
  }
  const other = group(UNGROUPED_KEY);
  const hasOther = other.rows.length + other.pins.length > 0;
  const globalPins = !projectMode ? pins[0]?.items ?? EMPTY : EMPTY;
  const pinsFolded = settings.collapsedSections.includes("pinned");
  const peek = folded && active.workspace && (projectMode ? available.has(active.workspace.key)
    : rows.some(group => group.items.some(row => row.key === active.workspace!.key))) ? active.workspace : null;
  const step = (key: string, delta: -1 | 1) => {
    const index = projects.indexOf(key);
    if (index === -1) return undefined;
    const anchor = projects[index + delta];
    if (!hostReady || !anchor) return undefined;
    return () => move({ visible: projects, key, anchor, after: delta > 0 });
  };

  return (
    <UI.Provider value={ui}>
      <Interaction.Provider value={interaction}>
        <DragMode.Provider value={dragMode}>
          <SidebarMetaProvider showBackground={settings.showBackground} theme={theme} touch={touch} rowItems={settings.rowItems} titleSource={settings.titleSource}
            checksDisplay={settings.checksDisplay} groupMode={groupMode} visibleHostIds={visibleHostIds}>
            <View style={{ flex: 1, minHeight: 0 }} {...dragHost?.handlers}>
              <ScrollView {...dragHost?.scrollProps}
                style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 8 }}>
                {globalPins.length > 0 && <>
                  <WorkspacesHeader pinned collapsed={pinsFolded} toggle={() => settings.toggle("collapsedSections", "pinned")} />
                  <FlatRows rows={globalPins} active={active.workspace?.key} activity={activity} pinned collapsed={pinsFolded} />
                  <View style={{ height: 1, backgroundColor: palette.borderAccent }} />
                </>}
                <WorkspacesHeader collapsed={folded}
                  toggle={() => settings.toggle("collapsedSections", "workspaces")} filter={setFilter} />
                {settings.failed && <GroupLink title="侧边栏设置暂不可用，点击重试" onPress={settings.retry} />}
                {folded ? (
                  peek && <WorkspaceRow reference={peek} selected />
                ) : projectMode ? (
                  <>
                    {hasOther && <Group {...other} name="无项目" />}
                    <View ref={drag.web?.root} collapsable={false}>
                      {visible.map(key => <ProjectSection key={key} project={lookup.get(key)!} {...group(key)} />)}
                    </View>
                  </>
                ) : groupMode === "status" ? STATUS_ORDER.map(key => ordinary.has(key) && (
                  <Group key={key} {...group(key)} name={STATUS[key]} bucket={key}
                    collapsed={settings.collapsedSections.includes(key)}
                    onToggle={() => settings.toggle("collapsedSections", key)} />
                )) : (
                  <FlatRows rows={other.rows} activity={activity} active={active.workspace?.key} />
                )}
                {!folded && !available.size && !(projectMode && visible.length) && (
                  filtered ? <GroupLink title="清除筛选" onPress={() => settings.set({ selectedProjectKeys: [], selectedHostIds: [] })} />
                    : <Text style={{ padding: 8, fontFamily: uiFontFamily, color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                      暂无工作区
                    </Text>
                )}
              </ScrollView>
              {selection && <SelectionBar count={selection.size} exit={() => setSelection(null)}
                archive={() => requestArchive(...selection.values())} />}
              {menu && <SidebarMenu anchor={menu} items={menuItems} title={menu.label}
                close={() => setMenu(null)} theme={theme} touch={touch} palette={palette} />}
              {filter && <PreferencesMenu anchor={filter} theme={theme} touch={touch} palette={palette}
                settings={settings} projects={projects.map(key => lookup.get(key)!)} selected={selected}
                hostIds={hostIds} step={step} pinned={pinned} ordinary={ordinary} close={() => setFilter(null)} />}
              {rename && !inline && <RenameDialog key={rename.reference.key} rename={rename} renamingModal={renamingModal}
                close={() => setRename(null)} finishEdit={finishEdit} />}
              {archive && <ArchiveDialog archive={archive} archiving={archiving} warning={warning}
                close={() => setArchive(null)} confirmArchive={confirmArchive} />}
            </View>
          </SidebarMetaProvider>
        </DragMode.Provider>
      </Interaction.Provider>
    </UI.Provider>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  header: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8, paddingRight: 12,
    marginBottom: 2, borderRadius: 8, userSelect: "none",
  },
});
~~~~~

</details>

<details>
<summary><code>client/query-keys.ts</code> · 601 B · LF-finalCRLF</summary>

<!-- file client/query-keys.ts LF-finalCRLF 601 d4a3004a6c7c7e055bf06c92f1416632804c3fca82e9a70d30867d22b42fd198 -->
~~~~~ts
import type { QueryClient } from "@tanstack/react-query";

export function queryKey(hostId: string, name: string) {
  return ["paseo-archive-cleaner", hostId, name] as const;
}

const generations = new Map<string, number>();
export function usageGeneration(hostId: string) {
  return generations.get(hostId) ?? 0;
}

// Invalidate in-flight manual merges as well as the ordinary Query cache.
export function invalidateUsage(cache: QueryClient, hostId: string) {
  generations.set(hostId, usageGeneration(hostId) + 1);
  void cache.resetQueries({ queryKey: queryKey(hostId, "sidebar-cli-usage") });
}
~~~~~

</details>

<details>
<summary><code>client/selection-row.tsx</code> · 2301 B · LF-finalCRLF</summary>

<!-- file client/selection-row.tsx LF-finalCRLF 2301 9882f11ffefb7999345ff2942e026028e42e9036f655d8618ba504a80f6e76e0 -->
~~~~~tsx
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, SettingsRow } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, View } from "react-native";

type SelectionRowProps = {
  label: string;
  hint?: string;
  checked: boolean | "mixed";
  onChange: (checked: boolean) => void;
  theme: PluginScreenProps["theme"];
  disabled?: boolean;
  testID?: string;
};

// Match the host checkbox glyph and Space behavior
// while letting the host render the row's text, spacing, and hint.
export function SelectionRow({ label, hint, checked, onChange, theme, disabled = false, testID }: SelectionRowProps) {
  const { colors } = theme;
  const marked = checked !== false;
  const toggle = () => onChange(checked !== true);
  const webKeys = Platform.OS === "web" && !disabled ? {
    onKeyDown(event: { key: string; repeat?: boolean; preventDefault(): void }) {
      if (event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        if (!event.repeat) toggle();
      }
    },
  } : {};

  return (
    <Pressable
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      disabled={disabled}
      onPress={toggle}
      {...webKeys}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.row,
        disabled && styles.disabled,
        !disabled && (hovered || pressed) && { backgroundColor: colors.surface2 },
      ]}
    >
      <View style={[styles.box, {
        backgroundColor: marked ? colors.accent : "transparent",
        borderColor: marked ? colors.accent : colors.border,
      }]}>
        {marked && <Icon name={checked === "mixed" ? "Minus" : "Check"} size={14} color={colors.accentForeground} />}
      </View>
      <View style={styles.content}>
        <SettingsRow label={label} hint={hint} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingLeft: 16 },
  box: { width: 18, height: 18, flexShrink: 0, borderRadius: 2, borderWidth: 1,
    alignItems: "center", justifyContent: "center" },
  content: { flex: 1, minWidth: 0 },
  disabled: { opacity: 0.5 },
});
~~~~~

</details>

<details>
<summary><code>client/sidebar-context.tsx</code> · 1658 B · LF</summary>

<!-- file client/sidebar-context.tsx LF 1658 9c0b9ab2b755641021330b32034d971ef190459a6ed4e0a531138b99ce27540a -->
~~~~~tsx
import type { PluginTheme, WorkspaceIndicator } from "@getpaseo/plugin";
import type { ProjectRef, WorkspaceRef } from "@getpaseo/plugin/client";
import { createContext, useContext } from "react";
import type { Anchor } from "./sidebar-menu";
import type { useNativeDragHost } from "./sidebar-native-drag";
import type { SidebarSettings } from "./sidebar-settings";
import type { Palette } from "./sidebar-status";

export type Hit = { pressed: boolean; hovered?: boolean; focused?: boolean };
export type Target = {
  reference: WorkspaceRef;
  indicator: WorkspaceIndicator;
  stamp: string;
  status: WorkspaceIndicator;
  statusEnteredAt: string | null;
  lastPromptAt: string | null;
  label: string;
  title: string;
  isPinned: boolean;
  branch: string | null;
  directory: string;
};
export type Menu = Target & Anchor;
export type SidebarUI = {
  settings: SidebarSettings;
  select: (target: Target) => void;
  visit: (target: Target) => void;
  theme: PluginTheme;
  palette: Palette;
  touch: boolean;
  openProject: (project: ProjectRef) => void;
  openMenu: (target: Menu) => void;
  archive: (target: Target) => void;
  copy: (value: string) => void;
  finishEdit: (text?: string) => boolean;
  canPreview: () => boolean;
};
export const UI = createContext<SidebarUI | null>(null);
export const useUI = () => useContext(UI)!;

export const Interaction = createContext<{
  selection: ReadonlyMap<string, Target> | null;
  editing?: string;
  menuKey?: string;
}>({ selection: null });
export const DragMode = createContext<{
  dragEnabled: boolean;
  dragHost: ReturnType<typeof useNativeDragHost>;
}>({ dragEnabled: false, dragHost: null });
~~~~~

</details>

<details>
<summary><code>client/sidebar-dialogs.tsx</code> · 1915 B · LF</summary>

<!-- file client/sidebar-dialogs.tsx LF 1915 92613690b9115131db4cd631a078d7203c72ffd766c41ffe0d7072a510428962 -->
~~~~~tsx
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import type { Target } from "./sidebar-context";

export function RenameDialog({ rename, renamingModal, finishEdit, close }: {
  rename: Target; renamingModal: boolean; finishEdit: (draft: string) => void; close: () => void;
}) {
  const draft = useRef(rename.title);
  return (
    <Modal open title="重命名工作区" onOpenChange={open => { if (!open && !renamingModal) close(); }}>
      <Modal.Content>
        <SettingsCard>
          <SettingsInput label="新名称" initialValue={rename.title} disabled={renamingModal} onChangeText={text => { draft.current = text; }} />
          <SettingsAction label="保存新名称" actionLabel={renamingModal ? "保存中…" : "确认重命名"}
            disabled={renamingModal} onPress={() => finishEdit(draft.current)} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

export function ArchiveDialog({ archive, archiving, warning, confirmArchive, close }: {
  archive: Target[]; archiving: boolean; warning: string; confirmArchive: () => Promise<void>; close: () => void;
}) {
  return (
    <Modal open title={archive.length > 1 ? "确认归档 " + archive.length + " 个工作区？" : "确认归档工作区？"}
      onOpenChange={open => { if (!open && !archiving) close(); }}>
      <Modal.Content>
        <SettingsCard>
          {archive.map(target => <SettingsRow key={target.reference.key} label={target.label} hint={target.directory} />)}
          {!!warning && <SettingsRow label="以下工作区未确认归档" error={warning} />}
          <SettingsAction label="归档工作区" actionLabel={archiving ? "归档中…" : "确认归档"}
            disabled={archiving} onPress={() => void confirmArchive()} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}
~~~~~

</details>

<details>
<summary><code>client/sidebar-menu.tsx</code> · 16807 B · LF</summary>

<!-- file client/sidebar-menu.tsx LF 16807 16f56ad18ffd8daa1cbb068511f2823275f9c77bb26e915f91e2ad7790147f51 -->
~~~~~tsx
import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts, useProject, useWorkspace, type ProjectRef, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, Modal, ProjectIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Modal as Overlay, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import type { SidebarDevice } from "../shared/sidebar";
import { orderRows, resolveSort, SORTS, UNGROUPED_KEY, type WorkspaceOrder } from "./sidebar-model";
import type { SidebarSettings } from "./sidebar-settings";
import { uiFontFamily, type Palette } from "./sidebar-status";
import { projectIconInitial, revealMenu } from "./web";

export type Anchor = { x: number; y: number; alignEnd?: boolean };
type Entry = {
  key?: string;
  label: string;
  value?: string;
  icon?: string;
  hostStatus?: ReturnType<typeof useHosts>[number]["status"];
  project?: ProjectRef;
  workspace?: WorkspaceRef;
  checked?: boolean;
  indicator?: boolean;
  keepOpen?: boolean;
  disabled?: boolean;
} & (
  | { run: () => void; children?: never; reorder?: never }
  | { children: MenuItems; run?: never; reorder?: never }
  | { reorder: { up?: () => void; down?: () => void }; run?: never; children?: never }
);
export type MenuItems = (Entry | null)[];
type MenuProps = {
  anchor: Anchor;
  theme: PluginTheme;
  palette: Palette;
  touch: boolean;
  close: () => void;
};
type Branch = { key: string; x: number; y: number; title: string };
type ItemProps = {
  item: Entry; theme: PluginTheme; touch: boolean; active: boolean;
  enter: (ref: View | null, click: boolean, label: string) => void;
  cancel: () => void;
};

function ProjectItem(props: ItemProps & { project: ProjectRef }) {
  const name = useProject(props.project, p => p.displayName);
  return <Item {...props} item={{ ...props.item, label: name || "未命名项目" }} />;
}

function WorkspaceItem(props: ItemProps & { workspace: WorkspaceRef }) {
  const name = useWorkspace(props.workspace, w => w.name);
  return <Item {...props} item={{ ...props.item, label: name || "未命名工作区" }} />;
}

const projectIconRef = (ref: View | null) => projectIconInitial(ref, uiFontFamily, 8);

function Item({ item, theme, touch, active, enter, cancel }: ItemProps) {
  const { colors, fontSize } = theme;
  const node = useRef<View>(null);
  const { label, icon, checked, value, children, disabled, project, reorder, hostStatus } = item;
  const size = fontSize?.base ?? 14;
  const arrow = (up: boolean, action?: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={(up ? "上移 " : "下移 ") + label}
      disabled={!action} onPress={action} style={styles.arrow}>
      <Icon name={up ? "ChevronUp" : "ChevronDown"} size={16}
        color={action ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
  return (
    <View style={styles.line}>
      <Pressable ref={node} accessibilityRole="menuitem" accessibilityLabel={label}
        accessibilityState={{ checked, disabled, expanded: children ? active : undefined }}
        disabled={disabled || !!reorder}
        onHoverIn={touch ? undefined : () => enter(node.current, false, label)}
        onHoverOut={cancel} onPress={() => enter(node.current, true, label)}
        style={({ hovered, pressed, focused }: { hovered?: boolean; pressed: boolean; focused?: boolean }) =>
          [styles.item, { minHeight: touch ? 44 : 28, opacity: disabled ? 0.5 : 1,
            backgroundColor: active || (!disabled && !reorder && (hovered || pressed || focused))
              ? colors.surface2 : "transparent" }]}
      >
        {(icon || project) && <View style={styles.slot} ref={project ? projectIconRef : undefined}>
          {project ? <ProjectIcon project={project} displayName={label} size={14} />
            : <Icon name={icon!} size={14} color={colors.foregroundMuted} />}
          {hostStatus && <View style={[styles.hostDot, { borderColor: colors.surface1,
            backgroundColor: hostStatus === "online" ? colors.statusSuccess
              : hostStatus === "connecting" ? colors.statusWarning : colors.statusDanger }]} />}
        </View>}
        <Text numberOfLines={1} style={[styles.label, { color: colors.foreground, fontSize: size }]}>{label}</Text>
        {children ? (
          <View style={styles.trailing}>
            {value && <Text numberOfLines={1} style={[styles.value, { fontSize: size, color: colors.foregroundMuted }]}>
              {value}
            </Text>}
            {item.indicator && <View style={[styles.indicator, { backgroundColor: colors.accent }]} />}
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </View>
        ) : checked && (
          <View style={styles.trailing}><Icon name="Check" size={16} color={colors.foregroundMuted} /></View>
        )}
      </Pressable>
      {reorder && <>{arrow(true, reorder.up)}{arrow(false, reorder.down)}</>}
    </View>
  );
}

const id = (item: Entry) => item.key ?? item.label;
const within = (pos: number, limit: number) => Math.max(8, Math.min(pos, limit - 8));

// Desktop pages are siblings, so a long project list can scroll without
// clipping its submenu. Touch layouts use one sheet with a back stack.
export function SidebarMenu({ items, title, preferences, anchor, theme, touch, palette, close }:
  MenuProps & { items: MenuItems; title: string; preferences?: boolean }) {
  const { width, height } = useWindowDimensions();
  const [path, setPath] = useState<Branch[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const pages = [{ items, title, ...anchor }];
  for (const branch of path) {
    const entry = pages[pages.length - 1].items.find(i => i && id(i) === branch.key);
    if (!entry?.children) break;
    pages.push({ items: entry.children, ...branch });
  }
  const back = () => path.length ? setPath(path.slice(0, -1)) : close();
  const pageWidth = (depth: number, entries: MenuItems) => {
    const desired = depth ? (entries.some(i => i?.project) ? 232 : 180) : preferences ? 232 : 260;
    return Math.min(desired, width - 16);
  };
  const render = (depth: number) => pages[depth].items.map((item, index) => {
    if (!item) return <View key={"sep" + index} style={{ height: 1, marginVertical: 4, backgroundColor: palette.borderAccent }} />;
    const key = id(item);
    const enter = (node: View | null, click: boolean, title: string) => {
      cancel();
      if (item.disabled || item.reorder) return;
      if (click && item.run) {
        if (!item.keepOpen) close();
        item.run();
        return;
      }
      const open = () => {
        const parent = path.slice(0, depth);
        if (!item.children) {
          if (path.length > depth) setPath(parent);
          return;
        }
        const show = (x: number, y: number) => setPath([...parent, { key, x, y, title }]);
        if (touch) show(0, 0);
        else node?.measureInWindow((x, y, w) => {
          // The button is inset 5px from its surface, matching the flyout offset in 806.
          const nextWidth = pageWidth(depth + 1, item.children!);
          show(x + w + nextWidth <= width - 8 ? x + w : x - nextWidth, y);
        });
      };
      if (click) open();
      else timer.current = setTimeout(open, 90);
    };
    const props = { item, theme, touch, active: path[depth]?.key === key, enter, cancel };
    if (item.workspace) return <WorkspaceItem key={key} {...props} workspace={item.workspace} />;
    return item.project ? <ProjectItem key={key} {...props} project={item.project} /> : <Item key={key} {...props} />;
  });
  if (touch) {
    const depth = pages.length - 1;
    return (
      <Modal title={pages[depth].title} open onOpenChange={open => { if (!open) back(); }}>
        <Modal.Content key={depth} contentContainerStyle={{ paddingHorizontal: 0, paddingVertical: 4, gap: 0 }}>
          {depth > 0 && <Item item={{ icon: "ArrowLeft", label: "返回", run: back }} theme={theme} touch active={false}
            cancel={cancel} enter={back} />}
          {render(depth)}
        </Modal.Content>
      </Modal>
    );
  }
  const backdrop = {
    onContextMenu: (e: { preventDefault(): void }) => { e.preventDefault(); close(); },
  };
  return (
    <Overlay transparent visible animationType="none" onRequestClose={back}>
      <View style={{ flex: 1 }} {...backdrop}>
        <Pressable accessibilityLabel="关闭菜单" style={StyleSheet.absoluteFillObject} onPress={close} />
        {pages.map((page, depth) => {
          const menuWidth = pageWidth(depth, page.items);
          const pageHeight = Math.min(height - 16, page.items.reduce((h, entry) => h + (entry ? 28 : 9), 10));
          return (
            <View ref={revealMenu} key={depth + page.title} accessibilityRole="menu" onPointerEnter={cancel}
              style={[styles.floating, {
                width: menuWidth, maxHeight: height - 16, backgroundColor: theme.colors.surface1,
                borderColor: palette.borderAccent, boxShadow: palette.menuShadow,
                left: within(page.x - (!depth && (preferences || anchor.alignEnd) ? menuWidth : 0), width - menuWidth),
                top: within(page.y, height - pageHeight),
              }]}>
              <ScrollView style={{ flexGrow: 0, maxHeight: height - 18 }}
                contentContainerStyle={{ paddingVertical: 4 }}>{render(depth)}</ScrollView>
            </View>
          );
        })}
      </View>
    </Overlay>
  );
}

const GROUP = { project: "项目", status: "状态", none: "不分组" };
const SORT = { manual: "手动", created: "创建时间", lastPrompt: "最近提示词", status: "状态", statusChange: "状态变更" };
const TITLE = { title: "标题", branch: "分支名称" };
const SHOW = {
  branch: ["分支", "GitBranch"], project: ["项目", "Folder"], host: ["主机", "Server"],
  changeRequest: ["拉取请求", "GitPullRequest"], services: ["服务", "Globe"],
  waitingCount: ["等待数量", "Hourglass"], heartbeats: ["心跳", "HeartPulse"],
} satisfies Record<keyof SidebarDevice["rowItems"], string[]>;
const CHECKS = { iconAndText: "图标和文字", icon: "仅图标", none: "隐藏" };

function choices<K extends string>(labels: Record<K, string>, active: K, select: (key: K) => void,
  icons?: Record<K, string>, values: readonly K[] = Object.keys(labels) as K[]): MenuItems {
  return values.map(key => ({
    label: labels[key], icon: icons?.[key], checked: key === active, run: () => select(key),
  }));
}

export function PreferencesMenu({ settings: s, projects, selected, hostIds, step, pinned, ordinary, ...props }: MenuProps & {
  settings: SidebarSettings; projects: ProjectRef[]; selected: ReadonlySet<string>; hostIds: ReadonlySet<string>;
  step: (key: string, delta: -1 | 1) => (() => void) | undefined;
  pinned: ReadonlyMap<string, readonly WorkspaceRef[]>;
  ordinary: ReadonlyMap<string, readonly WorkspaceRef[]>;
}) {
  const hosts = useHosts();
  const sort = resolveSort(s);
  const show: MenuItems = (Object.keys(SHOW) as (keyof typeof SHOW)[]).map(key => ({
    label: SHOW[key][0], icon: SHOW[key][1], checked: s.rowItems[key], keepOpen: true,
    run: () => s.toggleRowItem(key),
  }));
  show.push({
    label: "检查", icon: "CircleCheck", children: choices(CHECKS, s.checksDisplay, checksDisplay => s.set({ checksDisplay }),
      { iconAndText: "Captions", icon: "CircleCheck", none: "EyeOff" }),
  }, null);
  for (const key of ["diff", "timestamp"] as const) {
    show.push({
      label: key === "diff" ? "差异统计" : "最近活动", icon: key === "diff" ? "Diff" : "Clock",
      checked: s.trailing === key, keepOpen: true, run: () => s.set({ trailing: s.trailing === key ? "none" : key }),
    });
  }
  const items: MenuItems = [{
    label: "分组", value: GROUP[s.groupMode],
    children: choices(GROUP, s.groupMode, groupMode => s.set({ groupMode }),
      { project: "Folder", status: "Circle", none: "List" }),
  }];
  if (sort) items.push({ label: "排序", value: SORT[sort],
    children: choices(SORT, sort, workspaceSort => s.set({ workspaceSort }), undefined, SORTS[s.groupMode]) });
  items.push({
    label: "标题", value: TITLE[s.titleSource],
    children: choices(TITLE, s.titleSource, titleSource => s.set({ titleSource }), { title: "Type", branch: "GitBranch" }),
  }, { label: "显示", children: show });
  if (hosts.length > 1 || projects.length > 0) items.push(null);
  if (hosts.length > 1) items.push({
    label: "主机", indicator: !!hostIds.size, children: [
      { label: "所有主机", checked: !hostIds.size, keepOpen: true, run: () => s.set({ selectedHostIds: [] }) },
      ...hosts.map(h => ({ key: h.serverId, label: h.label?.trim() || h.serverId, icon: "Server",
        hostStatus: h.status, keepOpen: true,
        checked: hostIds.has(h.serverId), run: () => s.toggle("selectedHostIds", h.serverId) })),
    ],
  });
  const filters: MenuItems = [
    { label: "所有项目", checked: !selected.size, keepOpen: true, run: () => s.set({ selectedProjectKeys: [] }) },
    ...projects.map(project => ({ key: project.key, label: "", project, checked: selected.has(project.key),
      keepOpen: true, run: () => s.toggle("selectedProjectKeys", project.key) })),
  ];
  if (props.touch && projects.length > 1) filters.push(null, {
    label: "调整项目顺序", icon: "ArrowUpDown", disabled: !s.hostReady,
    children: projects.map(project => ({ key: project.key, label: "", project,
      reorder: { up: step(project.key, -1), down: step(project.key, 1) } })),
  });
  if (props.touch && s.groupMode === "project") {
    // Build each set of arrows against its own list. Pin ordering is always
    // available, even when ordinary workspaces are ordered by time.
    const groups: MenuItems = [];
    const controls = (key: string, field: WorkspaceOrder, rows?: readonly WorkspaceRef[]): MenuItems => {
      if (!rows || rows.length < 2) return [];
      const refs = orderRows(rows, s[field][key]);
      const visible = refs.map(ref => ref.key);
      const move = (index: number, delta: -1 | 1) => {
        const anchor = visible[index + delta];
        return anchor && s.hostReady ? () => s.moveWorkspace(field, key, rows, {
          visible, key: visible[index], anchor, after: delta > 0,
        }) : undefined;
      };
      return refs.map((workspace, i) => ({ key: workspace.key, workspace, label: "",
        icon: field === "pinnedOrderByProject" ? "Pin" : undefined,
        reorder: { up: move(i, -1), down: move(i, 1) } }));
    };
    for (const project of [undefined, ...projects]) {
      const key = project?.key ?? UNGROUPED_KEY;
      const pins = controls(key, "pinnedOrderByProject", pinned.get(key));
      const rows = sort === "manual" ? controls(key, "workspaceOrderByProject", ordinary.get(key)) : [];
      if (!pins.length && !rows.length) continue;
      const children = pins.length && rows.length ? [...pins, null, ...rows] : [...pins, ...rows];
      groups.push({ key, project, label: project ? key : "无项目", children });
    }
    if (groups.length) filters.push({
      label: "调整工作区顺序", icon: "ArrowUpDown", disabled: !s.hostReady, children: groups,
    });
  }
  if (projects.length || filters.length > 1) items.push({ label: "项目", indicator: !!selected.size, children: filters });
  items.push(null, { label: "显示后台工作区", checked: s.showBackground, keepOpen: true,
    run: () => s.set({ showBackground: !s.showBackground }) });
  return <SidebarMenu {...props} title="显示" preferences items={items} />;
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", flexShrink: 0 },
  item: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, borderRadius: 6,
    marginHorizontal: 4, paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1, borderColor: "transparent",
    outlineWidth: 0, outlineColor: "transparent",
  },
  label: { fontFamily: uiFontFamily, fontWeight: "normal", lineHeight: 18, flexShrink: 1, minWidth: 0 },
  value: { fontFamily: uiFontFamily, fontWeight: "normal", flexShrink: 1 },
  trailing: { marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 6 },
  slot: { width: 16, alignItems: "center", justifyContent: "center" },
  hostDot: { position: "absolute", right: -1, bottom: -2, width: 8, height: 8, borderWidth: 1, borderRadius: 4 },
  arrow: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  indicator: { width: 6, height: 6, borderRadius: 3 },
  floating: {
    position: "absolute", borderRadius: 8, borderWidth: 1, overflow: "hidden",
  },
});
~~~~~

</details>

<details>
<summary><code>client/sidebar-meta.tsx</code> · 17684 B · LF</summary>

<!-- file client/sidebar-meta.tsx LF 17684 80475cee6624e7321a452c5ed3c87d9baa18d9683e48d638a0352e9c973de910 -->
~~~~~tsx
import type { PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { getPaseoClient, openExternalUrl, useHosts, useWorkspaces } from "@getpaseo/plugin/client";
import { Icon, useToast, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import {
  createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode,
} from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SidebarDevice } from "../shared/sidebar";
import { useLatestAction } from "./sidebar-settings";
import { sidebarPalette, uiFontFamily } from "./sidebar-status";

type PaseoWorkspaceListResult = Awaited<ReturnType<ReturnType<typeof getPaseoClient>["workspaces"]["list"]>>;
type PaseoWorkspace = PaseoWorkspaceListResult["entries"][number];
type PullRequest = NonNullable<NonNullable<PaseoWorkspace["githubRuntime"]>["pullRequest"]>;
type Summary = { state: "passed" | "failed" | "running"; quarters: number };

// 3843–3844. A failed check takes precedence over pending checks. Skipped
// and cancelled checks count as completed for the progress icon.
function summarizeChecks(pr: PullRequest): Summary | null {
  if (pr.checks?.length) {
    let completed = 0;
    for (const { status } of pr.checks) {
      if (status === "failure") return { state: "failed", quarters: 4 };
      if (status === "success" || status === "skipped" || status === "cancelled") completed++;
    }
    const quarters = Math.floor(completed / pr.checks.length * 4);
    return { state: quarters === 4 ? "passed" : "running", quarters };
  }
  switch (pr.checksStatus) {
    case "success": return { state: "passed", quarters: 4 };
    case "failure": return { state: "failed", quarters: 4 };
    case "pending": return { state: "running", quarters: 0 };
    default: return null;
  }
}

function requestHint(workspace: PaseoWorkspace) {
  const pr = workspace.githubRuntime?.pullRequest;
  if (!pr?.url) return null;
  try {
    const url = new URL(pr.url);
    const match = /\/(pull|pulls|merge_requests)\/(\d+)(?:\/|$)/.exec(url.pathname);
    if (!match || !/^https?:$/.test(url.protocol)) return null;
    const state = pr.isMerged || pr.state === "merged" ? "merged" : pr.state === "open" ? "open" : "closed";
    return {
      url: pr.url, number: Number(match[2]), state, checks: summarizeChecks(pr),
      mergeRequest: workspace.forge === "gitlab" || match[1] === "merge_requests",
    } as const;
  } catch {
    return null;
  }
}

function facts(workspace: PaseoWorkspace) {
  let service: { name: string; unhealthy: boolean } | undefined;
  for (const item of workspace.scripts ?? []) {
    if (item.lifecycle !== "running" || (item.type ?? "service") !== "service") continue;
    const unhealthy = item.health === "unhealthy";
    if (!service || unhealthy) service = { name: item.scriptName, unhealthy };
    if (unhealthy) break;
  }
  return {
    // PluginWorkspaceSnapshot only exposes gitRuntime.currentBranch (2244).
    legacyBranch: workspace.gitRuntime?.currentBranch === undefined ? workspace.branch : null,
    project: workspace.projectCustomName,
    waiting: Math.max(0, workspace.waitingOn ?? 0),
    heartbeats: Math.max(0, workspace.heartbeatCount ?? 0),
    request: requestHint(workspace),
    service,
  };
}

type Facts = ReturnType<typeof facts>;

// Snapshots omit scripts, PRs and counts. Keep only those display fields per
// host. Each subscriber reads its own stable entry via useSyncExternalStore.
export function createDirectory() {
  const hosts = new Map<string, Map<string, Facts>>();
  const listeners = new Map<string, Set<() => void>>();
  const key = (host: string, id: string) => JSON.stringify([host, id]);
  function watch(serverId: string, includeBackground: boolean, onError: (error: unknown) => void) {
    const rows = new Map<string, Facts>();
    hosts.set(serverId, rows);
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    let stream: PaseoWorkspaceListResult["subscription"];
    let generation = 0;
    let changed: Set<string> | undefined;
    const filter = { includeBackground };
    function publish(id: string, row?: Facts) {
      const previous = rows.get(id);
      if (previous === row || previous && row && JSON.stringify(previous) === JSON.stringify(row)) return;
      if (row) rows.set(id, row);
      else rows.delete(id);
      listeners.get(key(serverId, id))?.forEach(notify => notify());
    }
    function clear() {
      for (const id of rows.keys()) publish(id);
    }
    function failed(error: unknown) {
      if (stopped) return;
      generation++;
      changed = undefined;
      clear();
      onError(error);
    }
    async function load() {
      const { workspaces } = getPaseoClient(serverId);
      const first = await workspaces.list({ filter, page: { limit: 200 }, subscribe: {} });
      stream = first.subscription;
      if (stopped) return stream.release();
      // Owned subscriptions replay their snapshot and any buffered deltas on
      // subscribe. A reconnect starts a new generation, including pagination.
      unsubscribe = stream.subscribe({
        snapshot(snapshot) {
          if (stopped) return;
          const current = ++generation;
          const live = changed = new Set<string>();
          const missing = new Set(rows.keys());
          void (async () => {
            let page: PaseoWorkspaceListResult = snapshot;
            const cursors = new Set<string>();
            while (!stopped && generation === current) {
              for (const row of page.entries) {
                missing.delete(row.id);
                if (!live.has(row.id)) publish(row.id, facts(row));
              }
              const cursor = page.pageInfo.nextCursor;
              if (!cursor || page.pageInfo.hasMore === false) {
                for (const id of missing) if (!live.has(id)) publish(id);
                changed = undefined;
                return;
              }
              if (cursors.has(cursor)) throw new Error("工作区分页游标重复");
              cursors.add(cursor);
              page = await workspaces.list({ filter, page: { limit: 200, cursor } });
            }
          })().catch(error => { if (generation === current) failed(error); });
        },
        update(message) {
          if (stopped || message.type !== "workspace_update") return;
          const update = message.payload;
          const id = update.kind === "upsert" ? update.workspace.id : update.id;
          changed?.add(id);
          publish(id, update.kind === "upsert" ? facts(update.workspace) : undefined);
        },
        error: failed,
      });
    }
    void load().catch(failed);
    return () => {
      stopped = true;
      unsubscribe?.();
      void stream?.release().catch(error => console.warn("无法释放侧边栏工作区订阅", error));
      if (hosts.get(serverId) === rows) {
        hosts.delete(serverId);
        clear();
      }
    };
  }

  return {
    watch,
    read: (workspace: PluginWorkspaceSnapshot) => hosts.get(workspace.hostId)?.get(workspace.id),
    subscribe(hostId: string, id: string, listener: () => void) {
      const identity = key(hostId, id);
      const set = listeners.get(identity) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(identity, set);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(identity);
      };
    },
  };
}

type Directory = ReturnType<typeof createDirectory>;
type Options = Pick<SidebarDevice, "rowItems" | "checksDisplay"> & {
  groupMode: SidebarDevice["groupMode"];
  titleSource: SidebarDevice["titleSource"];
  theme: PluginTheme;
  touch: boolean;
};
const Context = createContext<(Options & {
  directory: Directory;
  hostLabels: ReadonlyMap<string, string>;
}) | null>(null);

function HostFeed({ directory, serverId, background }: { directory: Directory; serverId: string; background: boolean }) {
  const toast = useToast();
  const onError = useLatestAction((error: unknown) => {
    toast.show("无法读取工作区详情，部分侧栏信息暂不可用，" + String(error), { variant: "warning" });
  });
  useEffect(() => directory.watch(serverId, background, onError), [directory, serverId, background, onError]);
  return null;
}

export function SidebarMetaProvider({
  theme, rowItems, checksDisplay, groupMode, titleSource, touch, visibleHostIds, showBackground, children,
}: Options & { visibleHostIds: ReadonlySet<string>; showBackground: boolean; children: ReactNode }) {
  const [directory] = useState(createDirectory);
  const hosts = useHosts();
  const value = useMemo(() => {
    // PluginHostSummary exposes the host name but not its custom appearance.
    const visible = visibleHostIds;
    const hostLabels = new Map<string, string>();
    if (rowItems.host && visible.size >= 2) {
      for (const host of hosts) {
        if (visible.has(host.serverId)) hostLabels.set(host.serverId, host.label.trim() || host.serverId);
      }
    }
    return { theme, rowItems, checksDisplay, groupMode, titleSource, touch, directory, hostLabels };
  }, [theme, rowItems, checksDisplay, groupMode, titleSource, touch, directory, hosts, visibleHostIds]);
  const live = rowItems.waitingCount || rowItems.heartbeats || rowItems.services || rowItems.changeRequest ||
    checksDisplay !== "none" || (rowItems.project && groupMode !== "project");
  // A modern snapshot already carries its branch. Only ask for the legacy
  // fallback on hosts where a visible workspace could actually use it.
  const legacy = useWorkspaces({ where: w => !live && (titleSource === "branch" || rowItems.branch) &&
    w.branch == null && w.archivingAt == null && (showBackground || !w.background) && visibleHostIds.has(w.hostId) });
  const legacyHosts = useMemo(() => new Set(legacy.map(row => row.hostId)), [legacy]);
  return (
    <Context.Provider value={value}>
      {hosts.map(h => h.status === "online" && visibleHostIds.has(h.serverId) && (live || legacyHosts.has(h.serverId))
        ? <HostFeed key={h.serverId} serverId={h.serverId} directory={directory} background={showBackground} /> : null)}
      {children}
    </Context.Provider>
  );
}

function useMetadata<T>(workspace: PluginWorkspaceSnapshot | null, select: (row: Facts) => T) {
  const { directory } = useContext(Context)!;
  const host = workspace?.hostId, id = workspace?.id;
  const subscribe = useCallback((listener: () => void) =>
    host && id ? directory.subscribe(host, id, listener) : () => {}, [directory, host, id]);
  return useSyncExternalStore(subscribe, () => {
    const row = workspace && directory.read(workspace);
    return row ? select(row) : undefined;
  }, () => undefined);
}

function useFacts(workspace: PluginWorkspaceSnapshot) {
  return { ...useContext(Context)!, row: useMetadata(workspace, row => row) };
}

function branchName(name?: string | null) {
  const trimmed = name?.trim();
  return trimmed && trimmed !== "HEAD" ? trimmed : null;
}

export function useWorkspaceBranch(workspace: PluginWorkspaceSnapshot | null) {
  const legacy = useMetadata(workspace?.branch == null ? workspace : null, row => row.legacyBranch);
  return branchName(workspace?.branch ?? legacy);
}

// WaitingRingIcon in module 3163 uses r=size*5/12 on title badges.
const dash = 5 * Math.PI / 8;
const waitingIcon = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" stroke="currentColor" fill="none" stroke-width="1.5" stroke-dasharray="${dash} ${dash}" transform="rotate(-101.25 6 6)"/></svg>`,
};
type RowProps = { workspace: PluginWorkspaceSnapshot };

export function RowBadges({ workspace }: RowProps) {
  const { rowItems, row } = useFacts(workspace);
  const waiting = rowItems.waitingCount ? row?.waiting : 0;
  const hearts = rowItems.heartbeats ? row?.heartbeats : 0;
  if (!waiting && !hearts) return null;
  return (
    <View style={styles.badges}>
      {!!waiting && <WorkspaceRowBadge icon={waitingIcon} label={String(waiting)} tone="info"
        accessibilityLabel={`等待数量 ${waiting}`} />}
      {!!hearts && <WorkspaceRowBadge icon="HeartPulse" label={String(hearts)} tone="muted"
        accessibilityLabel={`${hearts} 个心跳`} />}
    </View>
  );
}

function Request({ request, theme, interactive }: {
  request: NonNullable<Facts["request"]>; theme: PluginTheme; interactive: boolean;
}) {
  const toast = useToast();
  const { colors, fontSize } = theme;
  const { state, number, mergeRequest } = request;
  const icon = state === "open" ? "GitPullRequest" : state === "merged" ? "GitMerge" : "GitPullRequestClosed";
  const color = state === "open" ? colors.statusSuccess : state === "closed" ? colors.statusDanger
    : sidebarPalette(theme).dark ? "#a890d5" : "#7347af";
  return (
    <Pressable
      disabled={!interactive}
      pointerEvents={interactive ? "auto" : "none"}
      accessibilityRole="link"
      accessibilityLabel={mergeRequest ? `合并请求 !${number}` : `拉取请求 #${number}`}
      hitSlop={4}
      onPressIn={e => e.stopPropagation()}
      onPress={e => {
        e.stopPropagation();
        void openExternalUrl(request.url).catch(() => toast.error("无法打开请求链接"));
      }}
      style={({ pressed }) => [styles.item, pressed && { opacity: 0.82 }]}
    >
      {({ hovered }: { hovered?: boolean; pressed: boolean }) => (
        <>
          <Icon name={hovered ? "ExternalLink" : icon} size={12} color={hovered ? colors.foreground : color} />
          <Text numberOfLines={1} style={{
            fontFamily: uiFontFamily, fontWeight: "normal", lineHeight: 16, fontSize: fontSize?.sm ?? 12,
            color: hovered ? colors.foreground : colors.foregroundMuted,
          }}>
            {number}{state === "merged" ? " 已合并" : state === "closed" ? " 已关闭" : ""}
          </Text>
        </>
      )}
    </Pressable>
  );
}

// 3846–3847 render pending checks as a circle filled in quarter increments.
function checkIcon({ state, quarters }: Summary, touch: boolean) {
  const stroke = touch ? 1.75 : 1.5;
  const end = ["", "19 12", "12 19", "5 12"][quarters];
  const mark = state === "running"
    ? end ? `<path fill="currentColor" stroke="none" d="M12 12 L12 5 A7 7 0 ${quarters > 2 ? 1 : 0} 1 ${end} Z"/>` : ""
    : `<path d="${state === "passed" ? "M8 12.5 L11 15.5 L16.5 9" : "M8.5 8.5 L15.5 15.5 M15.5 8.5 L8.5 15.5"}"/>`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" fill="none"><circle cx="12" cy="12" r="${12 - stroke / 2}"/>${mark}</svg>`,
  };
}

function fallbackProjectName(id: string | null) {
  if (!id) return null;
  const remote = "remote:github.com/";
  if (id.startsWith(remote)) return id.slice(remote.length) || id;
  return id.split(/[\\/]/).filter(Boolean).at(-1) || id;
}

export function RowMeta({ workspace, interactive = true }: RowProps & { interactive?: boolean }) {
  const { theme, touch, rowItems, groupMode, checksDisplay, hostLabels, row } = useFacts(workspace);
  const branch = rowItems.branch && branchName(workspace.branch ?? row?.legacyBranch);
  const project = rowItems.project && groupMode !== "project" &&
    (row?.project ?? workspace.projectDisplayName ?? fallbackProjectName(workspace.projectId));
  const host = hostLabels.get(workspace.hostId);
  const request = rowItems.changeRequest && row?.request;
  const checks = checksDisplay !== "none" && row?.request?.checks;
  const service = rowItems.services && row?.service;
  if (!branch && !project && !host && !request && !checks && !service) return null;
  const { foregroundMuted, statusSuccess, statusDanger, statusWarning } = theme.colors;
  const label = { fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, lineHeight: 16, flexShrink: 1 };
  const item = (icon: string, name: string, color = foregroundMuted, accessibilityLabel?: string) => (
    <View style={[styles.item, icon === "Server" ? styles.host : styles.identity]} accessibilityLabel={accessibilityLabel}>
      <Icon name={icon} color={color} size={12} />
      <Text numberOfLines={1} style={[label, { color }]}>{name}</Text>
    </View>
  );
  const checkLabel = checks && { passed: "通过", failed: "失败", running: "运行中" }[checks.state];
  const checkColor = checks && checks.state === "passed" ? statusSuccess
    : checks && checks.state === "failed" ? statusDanger : statusWarning;
  return (
    <View style={styles.line}>
      {!!branch && item("GitBranch", branch)}
      {!!project && item("Folder", project)}
      {!!host && item("Server", host)}
      {!!request && <Request request={request} theme={theme} interactive={interactive} />}
      {!!checks && (
        <View style={styles.item} accessibilityLabel={`检查${checkLabel}`}>
          <Icon icon={checkIcon(checks, touch)} size={12} color={checkColor} />
          {checksDisplay === "iconAndText" && <Text style={[label, { color: checkColor }]}>{checkLabel}</Text>}
        </View>
      )}
      {!!service && item("Globe", service.name, service.unhealthy ? statusDanger : statusSuccess,
        `服务 ${service.name} ${service.unhealthy ? "异常" : "运行中"}`)}
    </View>
  );
}

const styles = StyleSheet.create({
  badges: { height: 20, flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  line: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, overflow: "hidden" },
  item: { flexDirection: "row", alignItems: "center", gap: 3, minWidth: 0, flexShrink: 0 },
  identity: { flexShrink: 1 },
  host: { minWidth: 12, flexShrink: 100 },
});
~~~~~

</details>

<details>
<summary><code>client/sidebar-model.ts</code> · 9193 B · LF</summary>

<!-- file client/sidebar-model.ts LF 9193 f3b9b0866bcc70d038f867e31f1c7e7d549167454b07d615b97161a0aec56574 -->
~~~~~ts
import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import type { WorkspaceRef } from "@getpaseo/plugin/client";
import type { SidebarDevice, SidebarHost } from "../shared/sidebar";

export const UNGROUPED_KEY = "__ungrouped__";
export const STATUS = {
  needs_input: "需要输入", failed: "失败", attention: "待查看",
  running: "运行中", waiting: "等待中", done: "已完成",
} satisfies Record<WorkspaceIndicator, string>;
export const STATUS_ORDER = Object.keys(STATUS) as WorkspaceIndicator[];
const PRIORITY = ["needs_input", "failed", "running", "waiting", "attention"] as const;

// 3297. Keep the saved choice while a different grouping temporarily hides it.
export const SORTS = {
  project: ["manual", "created", "lastPrompt"],
  status: [],
  none: ["created", "lastPrompt", "status", "statusChange"],
} as const;
export function resolveSort({ groupMode, workspaceSort }: SidebarDevice) {
  return SORTS[groupMode].find(v => v === workspaceSort) ?? (groupMode === "status" ? null : "created");
}

export function timestamp(value: string | null) {
  return value ? Date.parse(value) || 0 : 0;
}

// 3355 → 3356 → 563. The clipboard gets a normalized display path. The editor
// bridge must receive the original native path, including any UNC prefix.
export function workspaceClipboardPath(directory: string) {
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(directory)) {
    const path = directory.replace(/\\/g, "/")
      .replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
    const drive = /^([a-z]):\/(.*)$/i.exec(path);
    if (drive) return drive[1].toUpperCase() + ":/" + drive[2].replace(/\/+$/, "");
    if (/^\/\/[^/]+\/[^/]+/.test(path)) return path.replace(/\/+$/, "");
  }
  return directory.replace(/\/+$/, "") || "/";
}

export function readStamp(w: PluginWorkspaceSnapshot) {
  return JSON.stringify([w.indicator, w.statusEnteredAt, w.lastPromptAt]);
}

export function indicatorFor(w: PluginWorkspaceSnapshot, prefs: Pick<SidebarDevice, "read" | "unread">) {
  const key = w.ref.key;
  if (w.indicator === "done" && prefs.unread[key] === readStamp(w)) return "attention";
  if ((w.indicator === "attention" || w.indicator === "failed") && prefs.read[key] === readStamp(w)) {
    return "done";
  }
  return w.indicator;
}

type Snapshot = PluginWorkspaceSnapshot;
// Use the same visibility predicate for all projections. Ref lists are interned
// by the SDK, so the separate activity groups also track changes in-place.
export function sidebarQueries(prefs: SidebarDevice, selected: ReadonlySet<string>, hosts: ReadonlySet<string>) {
  const sort = resolveSort(prefs);
  const project = prefs.groupMode === "project";
  const bucket = (w: Snapshot) => indicatorFor(w, prefs);
  const visible = (w: Snapshot) => (prefs.showBackground || !w.background) && w.archivingAt == null &&
    (!selected.size || !!w.project && selected.has(w.project.key)) &&
    (!hosts.size || hosts.has(w.hostId));
  const byProject = (w: Snapshot) => w.project?.key ?? UNGROUPED_KEY;
  const all = () => UNGROUPED_KEY;
  const ordinary = (w: Snapshot) => visible(w) && w.pinnedAt == null;
  const byKey = (a: Snapshot, b: Snapshot) => a.ref.key.localeCompare(b.ref.key);
  const byTime = (w: Snapshot) => timestamp(sort === "lastPrompt" ? w.lastPromptAt ?? w.createdAt : w.createdAt);
  const orderBy = (a: Snapshot, b: Snapshot) => {
    if (prefs.groupMode === "status" || sort === "status" || sort === "statusChange") {
      const rank = sort === "status" ? STATUS_ORDER.indexOf(bucket(a)) - STATUS_ORDER.indexOf(bucket(b)) : 0;
      return rank || timestamp(b.statusEnteredAt) - timestamp(a.statusEnteredAt) ||
        (a.projectDisplayName ?? "").localeCompare(b.projectDisplayName ?? "") ||
        a.name.localeCompare(b.name) || byKey(a, b);
    }
    return byTime(b) - byTime(a) || byKey(a, b);
  };
  return {
    pins: {
      where: (w: Snapshot) => visible(w) && w.pinnedAt != null,
      orderBy: (a: Snapshot, b: Snapshot) => timestamp(b.pinnedAt) - timestamp(a.pinnedAt) || byKey(a, b),
      groupBy: project ? byProject : all,
    },
    rows: { where: ordinary, orderBy, groupBy: project ? byProject : prefs.groupMode === "status" ? bucket : all },
    activity: { where: (w: Snapshot) => ordinary(w) && bucket(w) !== "done", groupBy: bucket },
  };
}

export function activityIndex(groups: readonly { key: string; items: readonly WorkspaceRef[] }[]) {
  const result = new Map<string, WorkspaceIndicator>();
  for (const indicator of PRIORITY) {
    const group = groups.find(g => g.key === indicator);
    if (group) for (const ref of group.items) result.set(ref.key, indicator);
  }
  return result;
}

export function visibleRows(
  rows: readonly WorkspaceRef[],
  activity: ReadonlyMap<string, WorkspaceIndicator>,
  activeKey: string | undefined,
  collapsed: boolean,
  expanded: boolean,
  pinned = false,
) {
  if (collapsed) {
    const status = new Set(rows.map(row => activity.get(row.key)));
    return {
      items: rows.filter(row => row.key === activeKey),
      hidden: 0,
      badge: PRIORITY.find(value => status.has(value)),
    };
  }
  const baseline: WorkspaceRef[] = [];
  let peek: WorkspaceRef | undefined;
  for (const row of rows) {
    if (baseline.length < (pinned ? 20 : 7) || (!pinned && activity.has(row.key))) baseline.push(row);
    else if (row.key === activeKey) peek = row;
  }
  const hidden = rows.length - baseline.length - (peek ? 1 : 0);
  return {
    items: expanded || !hidden ? rows : baseline, hidden, badge: undefined,
    leading: expanded || !hidden ? undefined : peek,
  };
}

export type ProjectMove = {
  visible: readonly string[];
  key: string;
  anchor: string;
  after: boolean;
};

// 3805 sorts pins by pinnedAt before 3780 applies stored order. Like 2180,
// keep each unknown key in its incoming slot, including newly pinned rows at the top.
export function composeOrder(stored: readonly string[], online: readonly string[]) {
  const available = new Set(online);
  const saved = new Set(stored.filter(k => available.has(k)));
  const items = [...saved];
  let cursor = 0;
  return online.map(key => saved.has(key) ? items[cursor++] : key);
}

export function orderRows(rows: readonly WorkspaceRef[], stored: readonly string[] | undefined) {
  if (!stored?.length) return rows;
  const refs = new Map(rows.map(row => [row.key, row]));
  return composeOrder(stored, [...refs.keys()]).map(key => refs.get(key)!);
}

// Reapply the move relative to the drop target on each fresh revision. Never
// overwrite slots owned by filtered, offline or newly discovered projects.
export function moveProjects(
  stored: readonly string[],
  online: readonly string[],
  move: ProjectMove,
) {
  const current = composeOrder(stored, online);
  const onlineSet = new Set(online);
  let pos = 0;
  const full = [...new Set(stored)].map(key => onlineSet.has(key) ? current[pos++] : key);
  full.push(...current.slice(pos));
  const allowed = new Set(move.visible);
  const visible = full.filter(key => allowed.has(key));
  const from = visible.indexOf(move.key);
  if (from < 0 || move.key === move.anchor || !visible.includes(move.anchor)) return full;
  visible.splice(from, 1);
  visible.splice(visible.indexOf(move.anchor) + Number(move.after), 0, move.key);
  let cursor = 0;
  return full.map(key => allowed.has(key) ? visible[cursor++] : key);
}

export type WorkspaceOrder = "pinnedOrderByProject" | "workspaceOrderByProject";

// 3869 keeps row orders independent. Scope both the source and its anchor to
// the same project list, including when replaying an edit against a new revision.
export function reorderWorkspaces(
  state: SidebarHost, field: WorkspaceOrder, project: string,
  rows: readonly WorkspaceRef[], change: ProjectMove,
) {
  const keys = rows.map(row => row.key);
  const allowed = new Set(keys);
  const visible = change.visible.filter(key => allowed.has(key));
  if (change.key === change.anchor || !visible.includes(change.key) || !visible.includes(change.anchor)) return state;
  const orders = state[field];
  const next = moveProjects(orders[project] ?? [], keys, { ...change, visible });
  return { ...state, [field]: { ...orders, [project]: next } };
}

export function removeReleasedPins(state: SidebarHost, released: ReadonlySet<string>): SidebarHost {
  const pinnedOrderByProject = { ...state.pinnedOrderByProject };
  for (const [project, keys] of Object.entries(pinnedOrderByProject)) {
    const remaining = keys.filter(key => !released.has(key));
    if (remaining.length === keys.length) continue;
    if (remaining.length) pinnedOrderByProject[project] = remaining;
    else delete pinnedOrderByProject[project];
  }
  return { ...state, pinnedOrderByProject };
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export function relativeTime(ts: number, now: number) {
  const mins = Math.floor((now - ts) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return mins + "m";
  if (mins < 1440) return Math.floor(mins / 60) + "h";
  if (mins < 10080) return Math.floor(mins / 1440) + "d";
  const d = new Date(ts);
  return MONTHS[d.getMonth()] + " " + d.getDate();
}
~~~~~

</details>

<details>
<summary><code>client/sidebar-native-drag.ts</code> · 10808 B · LF</summary>

<!-- file client/sidebar-native-drag.ts LF 10808 467546fe687f1b886148ea0cb6a38dc7e3bbdabb97ca7661fddbb22715d62653 -->
~~~~~ts
import { useLayoutEffect, useMemo, useState } from "react";
import {
  Animated, AppState, PanResponder, Platform,
  type GestureResponderEvent, type LayoutChangeEvent, type ScrollView, type ScrollViewProps,
} from "react-native";
import type { ProjectMove } from "./sidebar-model";

const HOLD_MS = 250;
const SLOP = 8;

type Slot = {
  key: string;
  y: number;
  height: number;
  offset: Animated.Value;
};
type List = {
  keys: readonly string[];
  slots: Map<string, Slot>;
  move: (change: ProjectMove) => void;
};
type Gesture = {
  list: List;
  slots: Slot[];
  from: number;
  target: number;
  startX: number;
  startY: number;
  fingerY: number;
  startScroll: number;
  active: boolean;
};

// Layout boxes include the row's bottom padding and are local to one list.
// Cross the next sibling's midpoint with the moving edge. This also works
// for an expanded project next to a much shorter collapsed one.
function preview(g: Gesture, delta: number) {
  const { slots, from } = g;
  const source = slots[from], last = slots[slots.length - 1];
  const dy = Math.max(slots[0].y - source.y,
    Math.min(delta, last.y + last.height - source.y - source.height));
  source.offset.setValue(dy);
  let target = from;
  if (dy > 0) {
    const bottom = source.y + source.height + dy;
    while (target + 1 < slots.length && bottom > slots[target + 1].y + slots[target + 1].height / 2) target++;
  } else {
    const top = source.y + dy;
    while (target > 0 && top < slots[target - 1].y + slots[target - 1].height / 2) target--;
  }
  if (target === g.target) return;
  for (let i = Math.min(target, g.target); i <= Math.max(target, g.target); i++) {
    if (i === from) continue;
    const shift = i > from && i <= target ? -source.height : i < from && i >= target ? source.height : 0;
    Animated.timing(slots[i].offset, { toValue: shift, duration: 150, useNativeDriver: true }).start();
  }
  g.target = target;
}

// One responder above the ScrollView, shared by the three kinds of list.
// Only a handle's Pressable can arm it. The menu, + and nested links have
// their own Pressables, so touching them never starts the hold timer.
function createHost(setLocked: (locked: boolean) => void) {
  let gesture: Gesture | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let blocked = false;
  const scroll = { current: null as ScrollView | null };
  let offset = 0, content = 0, top = 0, height = 0;
  let frame: number | undefined;

  function finish(commit = false) {
    const g = gesture;
    if (!g) return;
    gesture = undefined;
    clearTimeout(hold);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (!g.active) return;
    setLocked(false);
    // setValue also stops any in-flight sibling animation.
    for (const slot of g.slots) slot.offset.setValue(0);
    if (commit && g.from !== g.target) {
      g.list.move({
        visible: g.slots.map(s => s.key), key: g.slots[g.from].key,
        anchor: g.slots[g.target].key, after: g.target > g.from,
      });
    }
  }

  function cancel() {
    if (gesture) blocked = true;
    finish();
  }

  // Programmatic edge scrolling remains available while touch scrolling
  // is locked. Never scroll farther than the source list can move.
  function paint(g: Gesture) {
    const dy = g.fingerY - g.startY;
    const delta = dy + offset - g.startScroll;
    preview(g, delta);
    if (!height || !scroll.current) return;
    const edge = Math.min(56, height / 5);
    const depth = dy > SLOP ? Math.max(0, g.fingerY - top - height + edge)
      : dy < -SLOP ? Math.min(0, g.fingerY - top - edge) : 0;
    if (!depth) {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      return;
    }
    if (frame !== undefined) return;
    const source = g.slots[g.from], last = g.slots[g.slots.length - 1];
    const room = depth < 0 ? source.y + delta - g.slots[0].y
      : last.y + last.height - source.y - source.height - delta;
    const speed = Math.min(1, Math.abs(depth) / edge) * 10;
    const step = Math.sign(depth) * Math.min(speed, Math.max(0, room));
    const next = Math.max(0, Math.min(content - height, offset + step));
    if (Math.abs(next - offset) < 0.5) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (gesture !== g) return;
      offset = next;
      scroll.current?.scrollTo({ y: next, animated: false });
      paint(g);
    });
  }

  function begin(list: List, slot: Slot, { nativeEvent: e }: GestureResponderEvent) {
    if (blocked || gesture || e.touches.length !== 1 || list.keys.length < 2) return;
    const slots = list.keys.flatMap(key => {
      const item = list.slots.get(key);
      return item && item.height > 0 ? [item] : [];
    });
    const from = slots.indexOf(slot);
    if (from < 0 || slots.length < 2) return;
    const g: Gesture = {
      list, slots, from, target: from, active: false,
      startX: e.pageX, startY: e.pageY, fingerY: e.pageY, startScroll: offset,
    };
    gesture = g;
    hold = setTimeout(() => {
      if (gesture !== g) return;
      g.active = true;
      blocked = true;
      setLocked(true);
      height = 0;
      scroll.current?.getNativeScrollRef?.()?.measureInWindow?.((_x, y, _w, h) => {
        if (gesture !== g) return;
        top = y;
        height = h;
        paint(g);
      });
    }, HOLD_MS);
  }

  function move({ nativeEvent: e }: GestureResponderEvent) {
    const g = gesture;
    if (!g) return;
    if (e.touches.length !== 1) return cancel();
    if (!g.active) {
      if (Math.hypot(e.pageX - g.startX, e.pageY - g.startY) > SLOP) cancel();
      return;
    }
    g.fingerY = e.pageY;
    paint(g);
  }

  const pan = PanResponder.create({
    onStartShouldSetPanResponderCapture: ({ nativeEvent }) => {
      if (nativeEvent.touches.length === 1) {
        finish();
        blocked = false;
      } else cancel();
      return false;
    },
    onMoveShouldSetPanResponderCapture: event => {
      if (!gesture?.active) move(event);
      return !!gesture?.active;
    },
    // PanResponder resets dy on grant. Use pageY from the original press
    // so even a single move followed immediately by release is counted.
    onPanResponderGrant: move,
    onPanResponderStart: event => {
      if (event?.nativeEvent?.touches && event.nativeEvent.touches.length !== 1) cancel();
    },
    onPanResponderMove: move,
    onPanResponderRelease: event => {
      if (event?.nativeEvent?.touches?.length) cancel();
      else finish(true);
    },
    onPanResponderTerminationRequest: () => !gesture?.active,
    onPanResponderReject: cancel,
    onPanResponderTerminate: cancel,
  });
  const scrollProps: ScrollViewProps = {
    scrollEventThrottle: 16,
    onContentSizeChange: (_width, h) => { content = h; },
    onScroll: ({ nativeEvent }) => {
      if (gesture?.active) return;
      offset = nativeEvent.contentOffset.y;
      if (gesture && Math.abs(offset - gesture.startScroll) > SLOP) cancel();
    },
    onScrollBeginDrag: cancel,
  };
  return {
    begin, cancel,
    // Pressable also fires press-out when PanResponder takes ownership.
    // Only a pending hold should be disarmed by losing the press.
    pressOut: (slot: Slot) => {
      if (gesture && !gesture.active && gesture.slots[gesture.from] === slot) finish();
    },
    cancelList: (list: List) => { if (gesture?.list === list) cancel(); },
    lifted: (slot: Slot) => !!gesture?.active && gesture.slots[gesture.from] === slot,
    suppressClick: () => blocked,
    handlers: {
      ...pan.panHandlers,
      // Once this view owns the responder it may no longer receive capture
      // negotiation for a second finger, but raw touches still bubble here.
      onTouchStart: ({ nativeEvent }: GestureResponderEvent) => {
        if (nativeEvent.touches.length > 1) cancel();
      },
      // A stationary hold has no move to transfer the responder from Pressable.
      onTouchEnd: ({ nativeEvent }: GestureResponderEvent) => {
        if (nativeEvent.touches.length) cancel();
        else finish(true);
      },
      onTouchCancel: cancel,
    },
    scrollProps: { ...scrollProps, ref: scroll },
  };
}

export function useNativeDragHost() {
  const [locked, setLocked] = useState(false);
  const host = useMemo(() => Platform.OS === "web" ? null : createHost(setLocked), []);
  useLayoutEffect(() => {
    if (!host) return;
    const sub = AppState.addEventListener("change", state => { if (state !== "active") host.cancel(); });
    return () => { sub.remove(); host.cancel(); };
  }, [host]);
  return host && {
    host, handlers: host.handlers,
    scrollProps: {
      ...host.scrollProps, scrollEnabled: !locked,
      // Keep the transformed source visible as its original slot leaves the viewport.
      removeClippedSubviews: locked ? false : undefined,
    },
  };
}

export type DragListOptions = {
  dragHost: ReturnType<typeof useNativeDragHost>;
  keys: readonly string[];
  enabled: boolean;
  move: (change: ProjectMove) => void;
};

export function useNativeDragList({ dragHost, keys, enabled, move }: DragListOptions) {
  const host = dragHost!.host;
  const list = useMemo<List>(() => ({ keys: [], slots: new Map(), move }), [host]);
  useLayoutEffect(() => {
    const next = enabled ? keys : [];
    if (list.keys.length !== next.length || next.some((key, i) => key !== list.keys[i])) host.cancelList(list);
    list.keys = next;
    list.move = move;
  });
  useLayoutEffect(() => () => host.cancelList(list), [host, list]);
  return useMemo(() => ({ list, host }), [list, host]);
}

export function useNativeDragItem(native: ReturnType<typeof useNativeDragList> | undefined, key?: string) {
  const slot = useMemo(() => native && key
    ? { key, height: 0, y: 0, offset: new Animated.Value(0) } : undefined, [native, key]);
  useLayoutEffect(() => {
    if (!native || !slot) return;
    const { list, host } = native;
    list.slots.set(slot.key, slot);
    return () => {
      host.cancelList(list);
      list.slots.delete(slot.key);
    };
  }, [native, slot]);
  if (!native || !slot) return { lifted: false, suppressClick: () => false };
  const { host, list } = native;
  const lifted = host.lifted(slot);
  return {
    lifted, suppressClick: host.suppressClick,
    onLayout: ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
      if (slot.y === layout.y && slot.height === layout.height) return;
      host.cancelList(list);
      slot.y = layout.y;
      slot.height = layout.height;
    },
    press: {
      onPressIn: (event: GestureResponderEvent) => host.begin(list, slot, event),
      onPressOut: () => host.pressOut(slot),
    },
    style: {
      zIndex: lifted ? 1000 : 0,
      transform: [{ translateY: slot.offset }, { scale: lifted ? 1.02 : 1 }],
    },
  };
}
~~~~~

</details>

<details>
<summary><code>client/sidebar-row.tsx</code> · 17033 B · LF</summary>

<!-- file client/sidebar-row.tsx LF 17033 fcd1c8549d98ba36392125d0f404c908f3b1c0b2e0b0c795c73655a6a22a0d07 -->
~~~~~tsx
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { useHosts, useWorkspace, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject,
} from "react";
import { Animated, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Interaction, useUI, type Hit, type Target } from "./sidebar-context";
import { indicatorFor, readStamp, relativeTime, STATUS, timestamp } from "./sidebar-model";
import { RowBadges, RowMeta, useWorkspaceBranch } from "./sidebar-meta";
import { useNativeDragItem, type useNativeDragList } from "./sidebar-native-drag";
import { StatusMark, uiFontFamily } from "./sidebar-status";
import { scrim, showHoverCard, touchBrowser, type useProjectDrag } from "./web";

const WEB = Platform.OS === "web";
const DragSection = WEB ? View : Animated.View;

// Match the host's clock boundaries. Only subscribed labels whose text
// actually changed need a render, even when the sidebar has many projects.
function clock(interval: number) {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    timer = setTimeout(() => {
      schedule();
      for (const tick of listeners) tick();
    }, interval - Date.now() % interval);
  }
  return (tick: () => void) => {
    listeners.add(tick);
    if (listeners.size === 1) schedule();
    return () => {
      listeners.delete(tick);
      if (!listeners.size) clearTimeout(timer);
    };
  };
}
const minute = clock(60000);
const halfHour = clock(1800000);
const hour = clock(3600000);
const staticTime = () => () => {};

function RowTime({ value }: { value: string | null }) {
  const { theme, palette } = useUI();
  const ts = timestamp(value);
  const elapsed = Date.now() - ts;
  const subscribe = elapsed < 3600000 ? minute : elapsed < 86400000 ? halfHour
    : elapsed < 604800000 ? hour : staticTime;
  const label = useSyncExternalStore(subscribe, () => ts ? relativeTime(ts, Date.now()) : "");
  if (!ts) return null;
  return (
    <Text numberOfLines={1} style={{
      height: 20, lineHeight: 20, fontFamily: uiFontFamily, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "normal",
      flexShrink: 0, color: palette.tertiary,
    }}>
      {label}
    </Text>
  );
}

function HoverCard({ row, workspace, dismiss }: {
  row: RefObject<View | null>;
  workspace: PluginWorkspaceSnapshot;
  dismiss: () => void;
}) {
  const { theme: { colors, fontSize }, copy, palette } = useUI();
  const card = useRef<View>(null);
  const hosts = useHosts();
  const { menuKey } = useContext(Interaction);
  const host = hosts.find(h => h.serverId === workspace.hostId);
  useLayoutEffect(() => menuKey ? dismiss() : showHoverCard(row.current, card.current, dismiss), [row, dismiss, menuKey]);
  if (menuKey) return null;
  const info = (icon: string, value: string, canCopy = true) => (
    <Pressable disabled={!canCopy} style={styles.detail} onPress={() => copy(value)}>
      {({ hovered }: Hit) => {
        const copying = hovered && canCopy;
        const color = copying ? colors.foreground : colors.foregroundMuted;
        return <>
          <Icon name={copying ? "Copy" : icon} size={12} color={color} />
          <Text numberOfLines={1} style={{
            flex: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "normal", fontSize: fontSize?.sm ?? 12, color,
          }}>{value}</Text>
        </>;
      }}
    </Pressable>
  );
  return (
    <View ref={card} style={[styles.floating, {
      position: "absolute", left: -9999, opacity: 0, width: 260, paddingTop: 8,
      borderColor: palette.borderAccent, backgroundColor: colors.surface1,
    }]}>
      <Text style={{ paddingHorizontal: 12, paddingBottom: 8, fontSize: fontSize?.base ?? 14,
        fontFamily: uiFontFamily, fontWeight: "normal", color: colors.foreground }}>{workspace.name}</Text>
      {workspace.diffStat && (
        <View style={styles.detail}>
          <Icon name="FileDiff" size={12} color={colors.foregroundMuted} />
          <Text style={{ fontFamily: uiFontFamily, color: colors.statusSuccess, fontSize: fontSize?.sm ?? 12 }}>
            +{workspace.diffStat.additions}
          </Text>
          <Text style={{ fontFamily: uiFontFamily, color: colors.statusDanger, fontSize: fontSize?.sm ?? 12 }}>
            −{workspace.diffStat.deletions}
          </Text>
        </View>
      )}
      {info("Server", host?.label || workspace.hostId, false)}
      {workspace.branch && info("GitBranch", workspace.branch)}
      {workspace.directory && info("Folder", workspace.directory)}
    </View>
  );
}

function InlineRename({ initial }: { initial: string }) {
  const { theme, finishEdit } = useUI();
  const inputRef = useRef<TextInput>(null);
  const done = useRef(false);
  const hasFocused = useRef(false);
  const draft = useRef(initial);
  useEffect(() => {
    let cancelled = false;
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
          if (cancelled) return;
          inputRef.current?.focus();
        })
      : undefined;
    if (raf === undefined) inputRef.current?.focus();
    return () => {
      cancelled = true;
      if (raf !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, []);
  const finish = (cancel = false) => {
    if (done.current) return;
    if (finishEdit(cancel ? undefined : draft.current)) done.current = true;
  };
  return (
    <TextInput
      ref={inputRef}
      autoCapitalize="none" autoCorrect={false} spellCheck={false}
      selectTextOnFocus defaultValue={initial} accessibilityLabel="重命名工作区"
      onFocus={() => { hasFocused.current = true; }}
      onChangeText={value => { draft.current = value; }}
      onBlur={() => { if (hasFocused.current) finish(); }}
      onSubmitEditing={() => finish()}
      onKeyPress={event => { if (event.nativeEvent.key === "Escape") finish(true); }}
      style={{
        flex: 1, minWidth: 0, height: 20, margin: 0, borderWidth: 0, backgroundColor: "transparent",
        fontFamily: uiFontFamily, fontWeight: "400", includeFontPadding: false,
        color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14,
        padding: 0, borderRadius: 2, outlineColor: theme.colors.accent, outlineWidth: 1,
        outlineStyle: "solid", outlineOffset: 2,
      }}
    />
  );
}

function RowAction({ icon, label, onPress }: {
  icon: string;
  label: string;
  onPress: (x: number, y: number) => void;
}) {
  const { theme, touch, palette } = useUI();
  const size = touch ? 32 : 18;
  const button = useRef<View>(null);
  return (
    <Pressable
      ref={button} accessibilityLabel={label} accessibilityRole="button"
      onPress={e => {
        if (touch || icon === "Archive" || !button.current) return onPress(e.nativeEvent.pageX, e.nativeEvent.pageY);
        button.current.measureInWindow((x, y, w, h) => onPress(x + w, y + h + 4));
      }}
      style={({ hovered }: Hit) => [styles.center, {
        width: size, height: size, borderRadius: 4,
        marginRight: icon === "Archive" ? 8 : touch ? -14 : -7,
        backgroundColor: hovered ? palette.highlight : "transparent",
      }]}
    >
      {({ hovered }: Hit) => (
        <Icon name={icon} size={touch ? 18 : 14}
          color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

const diffFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
function Trailing({ workspace: w }: { workspace: PluginWorkspaceSnapshot }) {
  const { settings, theme } = useUI();
  if (settings.trailing === "timestamp" && w.statusEnteredAt) {
    return <View style={styles.trailing}><RowTime value={w.statusEnteredAt} /></View>;
  }
  if (settings.trailing !== "diff" || !w.diffStat) return null;
  const fontSize = theme.fontSize?.sm ?? 12;
  return <View style={[styles.trailing, { flexDirection: "row", alignItems: "center", gap: 4 }]}>
    <Text style={{ fontFamily: uiFontFamily, fontSize, color: theme.colors.statusSuccess }}>+{diffFormat.format(w.diffStat.additions).toLowerCase()}</Text>
    <Text style={{ fontFamily: uiFontFamily, fontSize, color: theme.colors.statusDanger }}>-{diffFormat.format(w.diffStat.deletions).toLowerCase()}</Text>
  </View>;
}

type RowProps = { reference: WorkspaceRef; selected: boolean; drag?: Drag };

// Project the changing UI state to primitive props before the memo boundary.
// Selecting one more workspace does not redraw the other rows.
export const WorkspaceRow = memo(function WorkspaceRow(props: RowProps) {
  const { selection, menuKey, editing } = useContext(Interaction);
  const { key } = props.reference;
  return <RowContent {...props} checked={selection?.has(key)} menuHere={menuKey === key} editingHere={editing === key} />;
});

const RowContent = memo(function RowContent({ reference, selected, drag, checked, menuHere, editingHere }: RowProps & {
  checked?: boolean; menuHere: boolean; editingHere: boolean;
}) {
  const w = useWorkspace(reference);
  const branch = useWorkspaceBranch(w);
  const { theme, palette, touch, settings, openMenu, archive, canPreview, select, visit } = useUI();
  const row = useRef<View>(null);
  const [over, setOver] = useState(false);
  const [preview, setPreview] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dismiss = useCallback(() => setPreview(false), []);
  const item = useDragItem(drag, reference.key, !!w && w.archivingAt == null);
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  if (!w || w.archivingAt != null) return null;
  const label = w.name || w.title || "未命名工作区";
  const primary = settings.titleSource === "branch" ? branch ?? label : label;
  const indicator = indicatorFor(w, settings);
  const target: Target = {
    reference, label, title: w.title ?? label, isPinned: w.pinnedAt != null,
    branch, directory: w.directory, indicator, stamp: readStamp(w),
    status: w.status, statusEnteredAt: w.statusEnteredAt, lastPromptAt: w.lastPromptAt,
  };
  const selection = checked !== undefined;
  const hovered = over && !menuHere && !editingHere && !item.dragging();
  const highlighted = checked ?? selected;
  const backgroundColor = highlighted || item.lifted ? palette.selected : hovered ? palette.hover : "transparent";
  const menu = (x = 0, y = 0, alignEnd = false) => {
    if (selection || item.dragging()) return;
    dismiss();
    setOver(false);
    openMenu({ ...target, x, y, alignEnd });
  };
  const context = WEB ? {
    onContextMenu: (e: { clientX: number; clientY: number; nativeEvent?: { pointerType?: string };
      preventDefault(): void; stopPropagation(): void }) => {
      if (editingHere) return;
      e.preventDefault();
      e.stopPropagation();
      // 3858 disables the row context menu on touch. Keep real mouse right-clicks.
      const pointer = e.nativeEvent?.pointerType;
      if (pointer !== "touch" && (pointer || !touchBrowser())) menu(e.clientX, e.clientY);
    },
  } : {};
  const checkSize = touch ? 18 : 15;
  const status = (
    <View style={[styles.center, { width: touch ? 20 : 16, height: 20 }]}>
      {selection ? (
        <View style={[styles.center, {
          width: checkSize, height: checkSize, borderWidth: 1.5, borderRadius: 2,
          borderColor: checked ? theme.colors.accent : palette.borderAccent,
          backgroundColor: checked ? theme.colors.accent : "transparent",
        }]}>
          {checked && <Icon name="Check" size={11} color={theme.colors.accentForeground} />}
        </View>
      ) : <StatusMark palette={palette} touch={touch} indicator={indicator} kind={w.kind} />}
    </View>
  );
  const height = touch ? 44 : 36;
  const actionVisible = !selection && !editingHere && (hovered || touch);
  return (
    <DragSection ref={item.section} collapsable={false} onLayout={item.onLayout}
      style={item.style ? [{ paddingBottom: 2 }, item.style] : { paddingBottom: 2 }}>
      <View ref={row} {...context}
        onPointerEnter={e => {
          if (touch || e.nativeEvent.pointerType === "touch" || e.nativeEvent.buttons) return;
          clearTimeout(closeTimer.current);
          setOver(true);
          if (!selection && canPreview() && !editingHere) setPreview(true);
        }}
        onPointerLeave={() => {
          setOver(false);
          clearTimeout(closeTimer.current);
          closeTimer.current = setTimeout(dismiss, 100);
        }}
        style={{ borderRadius: 8, backgroundColor }}
      >
        {editingHere ? (
          <View style={[styles.workspace, { minHeight: height }]}>
            {status}
            <InlineRename key={reference.key} initial={target.title} />
          </View>
        ) : (
          <Pressable ref={item.handle} {...item.press}
            delayLongPress={250}
            onLongPress={!WEB && !selection ? () => {} : undefined}
            accessibilityRole={selection ? "checkbox" : "button"}
            accessibilityState={selection ? { checked } : { selected }}
            accessibilityLabel={indicator === "done" ? primary : primary + "，" + STATUS[indicator]}
            onPress={() => {
              if (item.suppressClick()) return;
              dismiss();
              if (selection) select(target);
              else visit(target);
            }}
            style={({ pressed }) => [styles.workspace, { minHeight: height, flexDirection: "column", gap: 0 },
              pressed && { backgroundColor: palette.selected }]}
          >
            <View style={{ flexDirection: "row", alignItems: "flex-start", width: "100%", gap: 8 }}>
              {status}
              <View style={{ flex: 1, minWidth: 0 }}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.rowTitle, {
                    color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14,
                    opacity: hovered || checked ? 1 : 0.76,
                  }]}>{primary}</Text>
                  <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                    <RowBadges workspace={w} />
                    {touch && !selection ? <View style={{ width: 18 }} /> :
                      <Trailing workspace={w} />}
                  </View>
                </View>
                <RowMeta workspace={w} interactive={!selection} />
              </View>
            </View>
          </Pressable>
        )}
        {actionVisible && (
          <View style={[styles.actions, { top: touch ? 6 : 8, right: 12 }]}>
            {!touch && (
              <>
                <View pointerEvents="none" ref={node => scrim(node, backgroundColor)}
                  style={{ position: "absolute", top: 0, right: -2, height: 20, width: 76 }} />
                <RowAction label={"归档 " + label} icon="Archive" onPress={() => { dismiss(); archive(target); }} />
              </>
            )}
            <RowAction label={label + " 的操作"} icon="EllipsisVertical" onPress={(x, y) => menu(x, y, true)} />
          </View>
        )}
        {preview && !touch && !selection && !menuHere && !editingHere && (
          <HoverCard row={row} workspace={w} dismiss={dismiss} />
        )}
      </View>
    </DragSection>
  );
});

export type Drag = {
  web?: ReturnType<typeof useProjectDrag>;
  native?: ReturnType<typeof useNativeDragList>;
};
export function useDragItem(drag: Drag | undefined, key?: string, visible = true) {
  const web = drag?.web;
  const section = useCallback((node: View | null) => { if (key) web?.section(key, node); }, [web, key]);
  const handle = useCallback((node: View | null) => { if (key) web?.handle(key, node); }, [web, key]);
  const native = useNativeDragItem(drag?.native, visible ? key : undefined);
  return {
    section, handle, ...native,
    dragging: () => web?.dragging() || native.lifted,
  };
}
const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  workspace: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 8, paddingRight: 12,
    paddingVertical: 8, borderRadius: 8, userSelect: "none",
  },
  rowTitle: { flex: 1, minWidth: 0, fontFamily: uiFontFamily, fontWeight: "400", lineHeight: 20 },
  trailing: { minWidth: 18, height: 20, marginRight: -2, alignItems: "flex-end" },
  actions: { position: "absolute", flexDirection: "row", alignItems: "flex-start" },
  floating: {
    borderRadius: 8, borderWidth: 1, shadowColor: "#000", shadowOpacity: 0.2,
    shadowRadius: 8, shadowOffset: { width: 0, height: 4 }, elevation: 8,
  },
  detail: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingBottom: 8 },
});
~~~~~

</details>

<details>
<summary><code>client/sidebar-settings.ts</code> · 8983 B · LF</summary>

<!-- file client/sidebar-settings.ts LF 8983 1c6f57a85c27cf999aecf7bdbf1ae8604bf4b68b54fb7f71ccb9d89d33196d1a -->
~~~~~ts
import { useSettings, useWorkspaces, type WorkspaceRef } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { sidebarDeviceSettings, sidebarHostSettings, type SidebarDevice } from "../shared/sidebar";
import {
  moveProjects, removeReleasedPins, reorderWorkspaces, type ProjectMove, type WorkspaceOrder,
} from "./sidebar-model";

type DocumentState<T> = (
  | { status: "ready"; values: T; revision: string }
  | { status: "error" | "invalid" | "loading" }
) & {
  saving: boolean;
  save(values: T, revision: string): Promise<boolean>;
  reload(): Promise<void>;
};
// SDK hooks can return a new wrapper even when their underlying methods
// refer to the same document. Keep event callbacks stable between commits.
export function useLatestAction<Args extends unknown[], R>(action: (...args: Args) => R) {
  const current = useRef(action);
  useLayoutEffect(() => { current.current = action; });
  return useCallback((...args: Args) => current.current(...args), []);
}

type Edit<T> = (current: T) => T;

// Keep edits, not a stale replacement document. In-flight edits remain in the
// optimistic projection until useSettings publishes the acknowledged revision.
function useEdits<T>(state: DocumentState<T>, defaults: T, label: string) {
  const toast = useToast();
  const [queue, setQueue] = useState<Edit<T>[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const [ack, setAck] = useState<{ revision: string; count: number } | null>(null);
  const ready = state.status === "ready";
  const saved = ready ? state.values : defaults;
  const applied = ready && ack && ack.revision !== state.revision ? ack.count : 0;
  const values = useMemo(
    () => queue.slice(applied).reduce((value, edit) => edit(value), saved),
    [queue, applied, saved],
  );

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!queue.length || inFlight.current || state.saving || state.status === "loading") return;
    if (state.status !== "ready") {
      setQueue([]);
      setAck(null);
      setAttempt(0);
      setFailedCount(0);
      toast.show("保存" + label + "失败，已撤销未保存的更改", { variant: "warning" });
      return;
    }
    if (attempt >= 3) {
      const drop = failedCount > 0 ? Math.min(failedCount, queue.length) : queue.length;
      setQueue(prev => prev.slice(drop));
      setAck(null);
      setAttempt(0);
      setFailedCount(0);
      toast.show("保存" + label + "失败，已撤销该批未保存的更改", { variant: "warning" });
      return;
    }
    if (ack) {
      if (applied) {
        setQueue(prev => prev.slice(applied));
        setAck(null);
      }
      return;
    }
    const batchCount = failedCount > 0 ? Math.min(failedCount, queue.length) : queue.length;
    const batchValues = batchCount === queue.length
      ? values
      : queue.slice(0, batchCount).reduce((value, edit) => edit(value), saved);
    if (JSON.stringify(batchValues) === JSON.stringify(saved)) {
      setQueue(prev => prev.slice(batchCount));
      setAttempt(0);
      setFailedCount(0);
      return;
    }
    const revision = state.revision;
    inFlight.current = true;
    void (async () => {
      let ok = false;
      try {
        ok = await state.save(batchValues, revision);
        if (!ok && mounted.current) await state.reload();
      } catch (error) {
        console.warn("保存或重新读取" + label + "失败", error);
      } finally {
        inFlight.current = false;
        if (mounted.current) {
          if (ok) {
            setAttempt(0);
            setFailedCount(0);
            setAck({ revision, count: batchCount });
          } else {
            setFailedCount(batchCount);
            setAttempt(n => n + 1);
          }
        }
      }
    })();
  }, [ack, applied, attempt, failedCount, label, queue, saved, state, toast, values]);

  const reload = useLatestAction(() => state.reload().catch(error => {
    if (mounted.current) toast.show("重新读取" + label + "失败，" + String(error), { variant: "warning" });
  }));
  // Bounded recovery if ack'd revision reverts or matches before React observes the change.
  useEffect(() => {
    if (!ack || applied) return;
    const timer = setTimeout(() => {
      if (!mounted.current) return;
      setQueue(prev => prev.slice(ack.count));
      setAck(null);
      void reload();
    }, 3000);
    return () => clearTimeout(timer);
  }, [ack, applied, reload]);

  const edit = useCallback((change: Edit<T>) => {
    setQueue(prev => [...prev, change]);
  }, []);
  return { ready, values, edit };
}

const DEVICE_DEFAULTS = sidebarDeviceSettings.schema.parse({});
const HOST_DEFAULTS = sidebarHostSettings.schema.parse({});

export function useSidebarSettings(online: readonly string[]) {
  const toast = useToast();
  const device = useSettings(sidebarDeviceSettings);
  const host = useSettings(sidebarHostSettings);
  const prefs = useEdits(device, DEVICE_DEFAULTS, "本机侧边栏设置");
  const order = useEdits(host, HOST_DEFAULTS, "侧边栏顺序");

  const move = useCallback((change: ProjectMove) => {
    order.edit(prev => ({ ...prev, projectOrder: moveProjects(prev.projectOrder, online, change) }));
  }, [order.edit, online]);

  const moveWorkspace = useCallback((
    field: WorkspaceOrder, project: string, rows: readonly WorkspaceRef[], change: ProjectMove,
  ) => {
    order.edit(prev => reorderWorkspaces(prev, field, project, rows, change));
  }, [order.edit]);

  const releasePin = useCallback((key: string) => {
    order.edit(prev => removeReleasedPins(prev, new Set([key])));
  }, [order.edit]);

  // Only an explicit unpin retires a saved slot. Filtering and disconnecting
  // also hide rows. Read the acknowledged values so an optimistic rollback
  // cannot requeue a failed cleanup indefinitely.
  const savedPins = host.status === "ready" ? host.values.pinnedOrderByProject : HOST_DEFAULTS.pinnedOrderByProject;
  const savedPinKeys = useMemo(() => new Set(Object.values(savedPins).flat()), [savedPins]);
  const released = useWorkspaces({ where: w => w.pinnedAt === null && savedPinKeys.has(w.ref.key) });
  const previousRelease = useRef("");
  useEffect(() => {
    if (!order.ready) return;
    const keys = released.map(w => w.key);
    const signature = JSON.stringify(keys);
    if (signature === previousRelease.current) return;
    previousRelease.current = signature;
    if (!keys.length) return;
    const removed = new Set(keys);
    order.edit(prev => removeReleasedPins(prev, removed));
  }, [order.ready, order.edit, released]);

  const set = useCallback((patch: Partial<SidebarDevice>) => {
    prefs.edit(prev => ({ ...prev, ...patch }));
  }, [prefs.edit]);

  const toggleRowItem = useCallback((key: keyof SidebarDevice["rowItems"]) => {
    const enabled = !prefs.values.rowItems[key];
    prefs.edit(prev => ({
      ...prev,
      rowItems: { ...prev.rowItems, [key]: enabled },
    }));
  }, [prefs.edit, prefs.values.rowItems]);

  const toggle = useCallback((field: "collapsedProjectKeys" | "collapsedSections" | "selectedProjectKeys" | "selectedHostIds", key: string) => {
    const enabled = !prefs.values[field].includes(key);
    prefs.edit(prev => {
      const next = new Set(prev[field]);
      if (enabled) next.add(key);
      else next.delete(key);
      return { ...prev, [field]: [...next] };
    });
  }, [prefs.edit, prefs.values]);

  const mark = useCallback((
    key: string, stamp: string, action: "read" | "unread" | "clear", stale: readonly { key: string }[],
  ) => {
    prefs.edit(prev => {
      const read = { ...prev.read };
      const unread = { ...prev.unread };
      for (const ref of stale) {
        delete read[ref.key];
        delete unread[ref.key];
      }
      delete read[key];
      delete unread[key];
      if (action === "unread") unread[key] = stamp;
      if (action === "read") read[key] = stamp;
      return { ...prev, read, unread };
    });
  }, [prefs.edit]);

  const failed = [host, device].some(s => s.status === "invalid" || s.status === "error");
  const retry = useLatestAction(() => {
    void Promise.all([host.reload(), device.reload()]).catch(error =>
      toast.show("重新读取侧边栏设置失败，" + String(error), { variant: "warning" }));
  });
  return useMemo(() => ({
    ...prefs.values, ...order.values, move, moveWorkspace, releasePin, toggle, set, toggleRowItem, mark,
    hostReady: order.ready, deviceReady: prefs.ready, failed, retry,
  }), [prefs.values, order.values, move, moveWorkspace, releasePin, toggle, set, toggleRowItem, mark,
    order.ready, prefs.ready, failed, retry]);
}

export type SidebarSettings = ReturnType<typeof useSidebarSettings>;
~~~~~

</details>

<details>
<summary><code>client/sidebar-status.tsx</code> · 8746 B · LF</summary>

<!-- file client/sidebar-status.tsx LF 8746 27d56d3b84d640c866ee8204430e4e73fae7d5943517047b03806407f1113090 -->
~~~~~tsx
import type { PluginTheme, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, AppState, Platform, StyleSheet, View } from "react-native";
import { spin } from "./web";

// 2957 scopes its font rule to #root and #overlay-root. RN Web Modal (1250)
// portals to a different body child, where each Text resets its own font (265).
const defaultUiFont = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
export const uiFontFamily = Platform.OS === "web" ? `var(--paseo-ui-font, ${defaultUiFont})` : undefined;

// 0.22.3 modules 350–352. toPluginTheme (3180) omits the derived sidebar
// surfaces, tertiary text and statusDot* palette. Index built-ins by surface0.
const BUILT_INS: Record<string, readonly [string, string, string, string, string]> = {
  "#ffffff": ["#f4f4f5", "#e5e5e6", "#d4d4d5", "#a1a1aa", "rgba(26, 26, 30, 0.09)"],
  "#181b1a": ["#141716", "#1f2120", "#282a29", "#717574", "rgba(250, 250, 250, 0.059)"],
  "#18181b": ["#131316", "#1e1e20", "#272729", "#71717a", "rgba(250, 250, 250, 0.063)"],
  "#161820": ["#121420", "#1d1e27", "#27282f", "#6b6e82", "rgba(250, 250, 250, 0.063)"],
  "#1f1f1e": ["#1a1918", "#232222", "#2c2b2b", "#78746f", "rgba(250, 250, 250, 0.055)"],
  "#282c34": ["#21252d", "#2a2d33", "#32353a", "#a0a4b2", "rgba(250, 250, 250, 0.055)"],
  "#222222": ["#222222", "#2a2a29", "#333231", "#75716a", "rgba(218, 215, 203, 0.066)"],
  "#000000": ["#000000", "#111111", "#1d1d1d", "#71717a", "rgba(250, 250, 250, 0.09)"],
};

function luminance(color: string) {
  const hex = /^#([\da-f]{3}|[\da-f]{6})(?:[\da-f]{2})?$/i.exec(color)?.[1];
  const rgb = hex
    ? (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g)!).map(c => parseInt(c, 16))
    : /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color)?.slice(1).map(Number);
  if (!rgb) return undefined;
  const [r, g, b] = rgb.map(n => n / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function sidebarPalette({ colors }: PluginTheme) {
  const dark = (luminance(colors.surface0) ?? 0.18) < (luminance(colors.foreground) ?? 0.18);
  const highlight = dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.06)";
  // 2774 gives contributed themes an explicit hex border and reuses it as
  // borderAccent, even when their surface0 matches a built-in theme.
  const builtIn = colors.border.startsWith("#") ? undefined : BUILT_INS[colors.surface0.toLowerCase()];
  const [surface, hover, selected, tertiary, borderFallback] = builtIn ?? [
    dark ? colors.surface0 : colors.surface2, highlight,
    dark ? "rgba(255,255,255,.14)" : "rgba(0,0,0,.12)", colors.foregroundMuted, colors.border,
  ];
  // RN Web (113) rounds rgba alpha to 2 decimals. 114 preserves CSS variables,
  // so the same Unistyles token as 1395 keeps e.g. Zinc's 0.063 border intact.
  const borderAccent = Platform.OS === "web" ? `var(--colors-border-accent, ${borderFallback})` : borderFallback;
  return {
    surface, hover, selected, tertiary, highlight, dark, borderAccent,
    // AnchoredSurface (1395) uses surface1 and shadow.md, even in dark mode.
    menuShadow: dark ? "0 4px 8px rgba(0, 0, 0, 0.20)" : "0 4px 16px rgba(0, 0, 0, 0.04)",
    running: dark ? "#5caaf6" : "#268ae0",
    success: dark ? "#35c264" : "#299f51",
    danger: dark ? "#f7796d" : "#f12e2f",
    warning: dark ? "#db932e" : "#b37824",
    muted: colors.foregroundMuted,
    base: colors.surface0,
  };
}
export type Palette = ReturnType<typeof sidebarPalette>;

// 3161/3163 use eight equal dashes and gaps on a 10px ring.
const dash = Math.PI * 4.25 / 8;
const waiting = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="butt" stroke-dasharray="${dash} ${dash}" fill="none" transform="rotate(-101.25 5 5)"/></svg>`,
};

// Share a single subscription across all visible rings. RN Web (1387) keys
// listeners by callback text. Per-row subscriptions would remove each other.
const motionListeners = new Set<() => void>();
let stopMotionWatch: (() => void) | undefined;
let reduced = true;

function notifyMotion() {
  for (const listener of motionListeners) listener();
}

function subscribeMotion(listener: () => void) {
  motionListeners.add(listener);
  if (motionListeners.size === 1) {
    let pending = true;
    const change = (enabled: boolean) => {
      pending = false;
      reduced = enabled;
      notifyMotion();
    };
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", change);
    const visibility = AppState.addEventListener("change", notifyMotion);
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (pending) change(enabled);
    }, () => {});
    stopMotionWatch = () => {
      pending = false;
      motion?.remove();
      visibility?.remove();
    };
  }
  return () => {
    motionListeners.delete(listener);
    if (!motionListeners.size) {
      stopMotionWatch?.();
      stopMotionWatch = undefined;
    }
  };
}

function moving() {
  return !reduced && AppState.currentState === "active";
}

function NativeArc({ color, animate }: { color: string; animate: boolean }) {
  const [value] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(Animated.timing(value, {
      duration: 900, toValue: 1, useNativeDriver: true, isInteraction: false,
      easing: t => Math.floor(t * 27) / 27,
    }));
    loop.start();
    return () => {
      loop.stop();
      value.setValue(0);
    };
  }, [value, animate]);
  return (
    <Animated.View style={[styles.rotator, { transform: [{ rotate: value.interpolate({
      inputRange: [0, 1], outputRange: ["0deg", "360deg"],
    }) }] }]}>
      <View style={[styles.ring, styles.arc, { borderTopColor: color }]} />
    </Animated.View>
  );
}

function Running({ color }: { color: string }) {
  const ref = useRef<View>(null);
  const animate = useSyncExternalStore(subscribeMotion, moving, () => false);
  useLayoutEffect(() => {
    if (Platform.OS === "web" && animate) return spin(ref.current);
  }, [animate]);
  return (
    <View style={styles.frame}>
      <View style={[styles.ring, styles.track, { borderColor: color }]} />
      {Platform.OS === "web" ? (
        <View ref={ref} style={styles.rotator}>
          <View style={[styles.ring, styles.arc, { borderTopColor: color }]} />
        </View>
      ) : (
        <NativeArc color={color} animate={animate} />
      )}
      <View style={[styles.dot, { backgroundColor: color }]} />
    </View>
  );
}

export function StatusMark({ indicator, palette: p, kind, touch }: {
  indicator: WorkspaceIndicator;
  palette: Palette;
  kind?: PluginWorkspaceSnapshot["kind"];
  touch: boolean;
}) {
  switch (indicator) {
    case "running":
      return <Running color={p.running} />;
    case "waiting":
      return <View style={styles.frame}><Icon icon={waiting} color={p.running} size={10} /></View>;
    case "needs_input":
      return (
        <Icon
          size={12}
          color={p.base}
          icon={{ svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor" stroke-width="${touch ? 1.75 : 1.5}" stroke-linecap="round"><circle cx="12" cy="12" r="10" fill="${p.warning}"/><path d="M12 8v4m0 4h.01"/></svg>` }}
        />
      );
    case "attention":
      return <View style={[styles.dot, { backgroundColor: p.success }]} />;
    case "failed":
      if (!kind) return <View style={[styles.dot, { backgroundColor: p.danger }]} />;
      return (
        <>
          <Icon name={kind === "local_checkout" ? "Monitor" : kind === "worktree" ? "FolderGit2" : "Folder"}
            size={touch ? 18 : 14} color={p.muted} />
          <View style={[styles.failure, { backgroundColor: p.danger, borderColor: p.base }]} />
        </>
      );
    case "done":
      return null;
    default:
      return null;
  }
}

const styles = StyleSheet.create({
  dot: { width: 6, height: 6, borderRadius: 3 },
  failure: {
    position: "absolute", right: 0, bottom: 0, width: 8, height: 8, borderRadius: 4, borderWidth: 1,
  },
  frame: { width: 14, height: 14, borderRadius: 7, alignItems: "center", justifyContent: "center" },
  ring: { width: 12, height: 12, borderRadius: 6, borderWidth: 1.5 },
  track: { position: "absolute", opacity: 0.3 },
  rotator: { position: "absolute", width: 12, height: 12 },
  arc: { borderColor: "transparent", opacity: 0.9 },
});
~~~~~

</details>

<details>
<summary><code>client/sidebar-usage-card.tsx</code> · 15539 B · LF-finalCRLF</summary>

<!-- file client/sidebar-usage-card.tsx LF-finalCRLF 15539 f7f75dd4fab2f4975f2eada32ebf26de319cf9a82f8720aa7acb96725a26433d -->
~~~~~tsx
import { useRpc, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { queryKey as keyFor, usageGeneration } from "./query-keys";
import { Platform, Pressable, Text, View } from "react-native";
import {
  getCliUsage,
  type CliTarget,
  type CliUsageBar,
  type CliUsageRow,
} from "../shared/cli";

const CODEX_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M21.55 10.004a5.416 5.416 0 00-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0010.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 001.76 7.496a5.487 5.487 0 00.691 6.5 5.416 5.416 0 00.477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0013.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 003.715-2.66 5.488 5.488 0 00-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 01-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 00.364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 01-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 01-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 015.198 6.41l-.002.151v5.06a.711.711 0 00.364.624l5.42 3.087-1.876 1.07a.067.067 0 01-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 01.063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 01-2.174 1.807V12.38a.71.71 0 00-.363-.623zm1.867-2.773a6.04 6.04 0 00-.132-.078l-4.44-2.53a.731.731 0 00-.729 0l-5.42 3.088V7.325a.068.068 0 01.027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 01-.036-.051V6.559c0-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 00-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z"/></svg>';

const ANTIGRAVITY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"/></svg>';

function providerSvg(target: CliTarget): { svg: string } {
  return { svg: target === "codex" ? CODEX_SVG : ANTIGRAVITY_SVG };
}

function segmentColor(
  bar: CliUsageBar,
  index: number,
  colors: PluginSidebarItemProps["theme"]["colors"],
): string {
  if (bar.pct >= 95) return colors.statusDanger;
  if (bar.pct >= 80) return colors.statusWarning;
  const lbl = bar.label.toLowerCase();
  if (lbl.includes("7d") || lbl.includes("30d") || index === 1) {
    return "#3b82f6";
  }
  return colors.accent;
}

export function SidebarUsageCard(props: PluginSidebarItemProps) {
  return <HostUsage key={props.host.id} {...props} />;
}

function HostUsage({ theme, host }: PluginSidebarItemProps) {
  const refreshing = useRef(false);
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const fetchUsage = useRpc(getCliUsage);
  const cache = useQueryClient();
  const toast = useToast();
  const queryKey = keyFor(host.id, "sidebar-cli-usage");
  const [hoveredTarget, setHoveredTarget] = useState<CliTarget | null>(null);
  const [pinnedTooltipTarget, setPinnedTooltipTarget] = useState<CliTarget | null>(null);
  const activeTooltipTarget = pinnedTooltipTarget ?? hoveredTarget;

  const targets: CliTarget[] = ["codex", "antigravity"];
  function empty(target: CliTarget, error?: string): CliUsageRow {
    return {
      target, label: target === "codex" ? "Codex" : "Antigravity",
      status: error ? "error" : "not_fetched", primaryPct: null,
      summaryText: error || "点击右侧刷新", error,
    };
  }
  const query = useQuery({
    queryKey,
    queryFn: () => fetchUsage({ refresh: false }),
    refetchOnWindowFocus: false,
    retry: false,
  });

  const refreshMutation = useMutation({
    networkMode: "always",
    mutationFn: async (generation: number) => {
      const valid = () => live.current && generation === usageGeneration(host.id);
      if (!valid()) return;
      await cache.cancelQueries({ queryKey });
      if (!valid()) return;
      const mergeTargetIntoCache = (
        target: CliTarget,
        data: { fetchedAt: string | null; rows: CliUsageRow[]; error?: string },
      ) => {
        const freshRow = data.rows.find((r) => r.target === target);
        if (!freshRow || !valid()) return;
        cache.setQueryData(
          queryKey,
          (prev: { fetchedAt: string | null; rows: CliUsageRow[]; error?: string } | undefined) => {
            const nextRows = targets.map(t => t === target ? freshRow :
              prev?.rows.find(r => r.target === t) ?? empty(t));
            const nextFetchedAt =
              prev?.fetchedAt && data.fetchedAt
                ? prev.fetchedAt > data.fetchedAt
                  ? prev.fetchedAt
                  : data.fetchedAt
                : data.fetchedAt ?? prev?.fetchedAt ?? null;
            return { fetchedAt: nextFetchedAt, rows: nextRows };
          },
        );
      };

      const settled = await Promise.allSettled(
        targets.map(async (target) => {
          const res = await fetchUsage({ refresh: true, target });
          if (res.error) throw new Error(res.error);
          const row = res.rows.find((r) => r.target === target);
          if (!row) throw new Error(`${target}：缺少额度数据`);
          mergeTargetIntoCache(target, res);
          if (row.status === "error") {
            throw new Error(`${row.label}：${row.error || row.summaryText}`);
          }
          return res;
        }),
      );
      const errors = settled
        .filter((s): s is PromiseRejectedResult => s.status === "rejected")
        .map((s) => (s.reason instanceof Error ? s.reason.message : String(s.reason)));
      if (errors.length === targets.length) {
        throw new Error(errors.join("；"));
      }
      return { partialError: errors.length > 0 ? errors.join("；") : undefined };
    },
    onSettled: () => { refreshing.current = false; },
    onSuccess: (res, generation) => {
      if (live.current && generation === usageGeneration(host.id) && res?.partialError) {
        toast.show(`部分额度刷新失败：${res.partialError}`, { variant: "warning" });
      }
    },
    onError: (err, generation) => {
      if (!live.current || generation !== usageGeneration(host.id)) return;
      const msg = err instanceof Error ? err.message : String(err);
      toast.show(`刷新额度失败：${msg}`, { variant: "warning" });
    },
    retry: false,
  });

  const busy = query.isFetching || refreshMutation.isPending;
  const cacheError = query.error?.message || query.data?.error;
  const rows = targets.map(target => cacheError ? empty(target, "缓存读取失败：" + cacheError) :
    query.data?.rows.find(r => r.target === target) ?? empty(target));

  const hoveredRow = activeTooltipTarget
    ? rows.find((r) => r.target === activeTooltipTarget) ?? null
    : null;

  const tooltipLines: string[] = hoveredRow
    ? hoveredRow.status === "available"
      ? hoveredRow.primaryPct === null && !hoveredRow.bars?.length
        ? [`${hoveredRow.label}：无可用数据`]
        : hoveredRow.resetLines && hoveredRow.resetLines.length > 0
        ? hoveredRow.resetLines
        : [hoveredRow.summaryText]
      : hoveredRow.status === "not_logged_in"
        ? [`${hoveredRow.label}：未登录`]
        : hoveredRow.status === "error"
          ? [`${hoveredRow.label}：${hoveredRow.error || "获取失败"}`]
          : [`${hoveredRow.label}：点击右侧刷新获取额度`]
    : [];

  const { colors } = theme;
  const muted = colors.foregroundMuted ?? colors.foreground;
  const web = Platform.OS === "web";

  // PhoneMoreSheet (3766) already draws separators around the footer group.
  return (
    <View
      style={web ? {
        alignSelf: "stretch",
        width: "100%",
        position: "relative",
        overflow: "visible",
        zIndex: 50,
      } : {
        alignSelf: "stretch",
        width: "100%",
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderWidth: 0,
        borderRadius: 0,
        backgroundColor: "transparent",
      }}
    >
      {web && hoveredRow && tooltipLines.length > 0 ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: "100%",
            marginBottom: 6,
            zIndex: 1000,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            shadowColor: "#000000",
            shadowOpacity: 0.14,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 2 },
            elevation: 6,
            gap: 2,
          }}
        >
          {tooltipLines.map((line, idx) => (
            <Text
              key={idx}
              style={{
                color: colors.foreground,
                fontSize: 11,
                lineHeight: 15,
              }}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : null}

      <View
        style={web ? {
          alignSelf: "stretch",
          width: "100%",
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
        } : {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: web ? 10 : 12 }}>
          {rows.map((row) => {
            const iconColor = row.status === "available" ? colors.foreground : muted;
            const isHighlighted = activeTooltipTarget === row.target;
            const bars =
              row.status === "available" && row.bars && row.bars.length > 0
                ? row.bars.slice(0, 2)
                : row.status === "available" && row.primaryPct !== null
                  ? [{ label: "额度", pct: row.primaryPct, resetText: null }]
                  : [];

            return (
              <Pressable
                key={row.target}
                accessibilityRole="button"
                accessibilityLabel={`${row.label} 额度详情`}
                accessibilityState={web ? undefined : { expanded: isHighlighted }}
                onPress={() =>
                  setPinnedTooltipTarget((cur) => (cur === row.target ? null : row.target))
                }
                onHoverIn={
                  web ? () => setHoveredTarget(row.target) : undefined
                }
                onHoverOut={
                  web
                    ? () => setHoveredTarget((cur) => (cur === row.target ? null : cur))
                    : undefined
                }
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: web ? undefined : 36,
                  paddingVertical: web ? 2 : 6,
                  paddingHorizontal: 3,
                  marginHorizontal: -3,
                  borderRadius: 5,
                  backgroundColor: isHighlighted ? colors.surface2 : "transparent",
                }}
              >
                <Icon
                  icon={providerSvg(row.target)}
                  size={15}
                  color={iconColor}
                />
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  {bars.length > 0 ? (
                    bars.map((bar, idx) => {
                      const fillWidth = Math.max(0, Math.min(100, bar.pct));
                      return (
                        <View
                          key={`${bar.label}-${idx}`}
                          style={{
                            flex: 1,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor: "rgba(128, 128, 128, 0.22)",
                            overflow: "hidden",
                          }}
                        >
                          <View
                            style={{
                              height: "100%",
                              width: `${fillWidth}%`,
                              borderRadius: 4,
                              backgroundColor: segmentColor(bar, idx, colors),
                            }}
                          />
                        </View>
                      );
                    })
                  ) : (
                    <View
                      style={{
                        flex: 1,
                        height: 7,
                        borderRadius: 4,
                        backgroundColor: "rgba(128, 128, 128, 0.16)",
                      }}
                    />
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新额度"
          disabled={busy}
          onPress={() => {
            if (busy || refreshing.current) return;
            refreshing.current = true;
            refreshMutation.mutate(usageGeneration(host.id));
          }}
          style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
            width: web ? 28 : 40,
            height: web ? 28 : 40,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            opacity: busy ? 0.4 : 1,
            backgroundColor: !busy && (hovered || pressed) ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="RefreshCw" size={14} color={muted} />
        </Pressable>
      </View>
      {!web && hoveredRow && tooltipLines.length > 0 ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            marginTop: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            backgroundColor: colors.surface2,
            gap: 3,
          }}
        >
          {tooltipLines.map((line, idx) => (
            <Text
              key={idx}
              style={{
                color: colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
                lineHeight: 17,
              }}
            >
              {line}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
~~~~~

</details>

<details>
<summary><code>client/use-live.ts</code> · 315 B · LF-finalCRLF</summary>

<!-- file client/use-live.ts LF-finalCRLF 315 a66ef3c95feb69d80f21d6cb6cd0b5d92c49d885fa6ad97aa0e30a9466a7245e -->
~~~~~ts
import { useLayoutEffect, useRef } from "react";

// Parent components key each screen by host and, for pills, by the original target.
export function useLive() {
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return live;
}
~~~~~

</details>

<details>
<summary><code>client/web.ts</code> · 29298 B · LF</summary>

<!-- file client/web.ts LF 29298 2e20be806ae607c9302e771c62683a7013f4dc7d0fed691d36889ebd05a444b9 -->
~~~~~ts
import { useLayoutEffect, useMemo, useRef } from "react";
import { Platform, type View } from "react-native";
import type { ProjectMove } from "./sidebar-model";

// Keep the client build free of lib.dom and the native path free of DOM calls.
type Point = { clientX: number; clientY: number };
type Pointer = Point & {
  type: string;
  target: unknown;
  button: number;
  buttons?: number;
  key?: string;
  detail?: number;
  repeat?: boolean;
  touches?: ArrayLike<Point>;
  pointerType: string;
  isPrimary: boolean;
  pointerId: number;
  preventDefault(): void;
  stopImmediatePropagation(): void;
};
type ResizeObserverLike = {
  observe(target: Element): void;
  disconnect(): void;
};
type ResizeObserverCtor = new (callback: () => void) => ResizeObserverLike;
type Listener = (event: Pointer) => void;
type Target = {
  addEventListener(name: string, listener: Listener, capture: boolean | { capture: boolean; passive: boolean }): void;
  removeEventListener(name: string, listener: Listener, capture: boolean | { capture: boolean }): void;
};
type Animation = { startTime: number; cancel(): void };
type Browser = Target & {
  innerHeight: number;
  innerWidth: number;
  ResizeObserver?: ResizeObserverCtor;
  matchMedia(query: string): { matches: boolean };
  getComputedStyle(el: Element): { overflowY: string };
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(id: number): void;
};
type DocumentLike = Target & {
  defaultView: Browser;
  hidden?: boolean;
};
type Element = Target & {
  contains(target: unknown): boolean;
  setAttribute(name: string, value: string): void;
  showPopover?(): void;
  hidePopover?(): void;
  getBoundingClientRect(): { top: number; right: number; height: number; bottom: number };
  ownerDocument: DocumentLike;
  parentElement: Element | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  offsetHeight: number;
  setPointerCapture(id: number): void;
  hasPointerCapture(id: number): boolean;
  releasePointerCapture(id: number): void;
  style: Record<string, string>;
  animate?(frames: { transform: string; opacity?: number }[], options: {
    duration: number; easing: string; iterations?: number;
  }): Animation;
};

function element(ref: View | null) {
  if (Platform.OS !== "web" || !ref) return null;
  // 0.22.3 Web modules 789, 177, 195–197 forward the real DOM node and
  // augment it with measure(). Reject other kinds of ref before attaching.
  const node = ref as unknown as Element;
  return typeof node.getBoundingClientRect === "function" && typeof node.contains === "function"
    ? node : null;
}

export async function copyWebText(text: string): Promise<void> {
  const clipboard = Platform.OS === "web"
    ? (globalThis as { navigator?: { clipboard?: { writeText(value: string): Promise<void> } } }).navigator?.clipboard
    : undefined;
  if (!clipboard?.writeText) throw new Error("当前客户端无法访问剪贴板。");
  await clipboard.writeText(text);
}

type DesktopHost = {
  invoke?(command: "desktop_daemon_status"): Promise<{ serverId?: string }>;
  editor?: {
    listTargets(input: { workspacePath?: string }): Promise<{ id: string; kind: string }[]>;
    openTarget(input: { editorId: string; workspacePath: string }): Promise<void>;
  };
};

function desktopHost() {
  if (Platform.OS !== "web") return;
  const { window } = globalThis as { window?: { paseoDesktop?: DesktopHost } };
  const desktop = window?.paseoDesktop;
  return desktop && typeof desktop === "object" ? desktop : undefined;
}

function desktopEditor(desktop: DesktopHost | undefined) {
  const editor = desktop?.editor;
  return typeof editor?.listTargets === "function" && typeof editor.openTarget === "function"
    ? editor : undefined;
}

// Modules 2634–2636 only expose local paths to Electron. Without an editor
// bridge the RPC can only open a workspace owned by this plugin installation.
export async function folderHostId(getRpcHost: () => Promise<string>) {
  const desktop = desktopHost();
  const editor = desktopEditor(desktop);
  if (!desktop?.invoke && !editor) return getRpcHost();
  const local = (await desktop?.invoke?.("desktop_daemon_status"))?.serverId?.trim();
  if (!local) throw new Error("无法确认桌面端的本地主机。");
  if (editor) return local;
  return await getRpcHost() === local ? local : undefined;
}

// Modules 3861 and 2637 list global targets with {} and pass the directory
// only to openTarget. Propagate bridge failures so one click cannot open twice.
export async function openInFileManager(
  hostId: string, verifyDirectory: () => Promise<string | undefined>, fallback: () => Promise<{ ok: true }>,
) {
  const editor = desktopEditor(desktopHost());
  if (!editor) {
    if ((await fallback())?.ok !== true) throw new Error("主机未确认文件管理器已启动。");
    return "rpc";
  }
  // Keep the real path for diagnostics even if target discovery fails. The
  // desktop bridge takes a native path, with no URI encoding or shell quoting.
  const workspacePath = await verifyDirectory();
  if (!workspacePath || workspacePath.trim() !== workspacePath) throw new Error("工作区没有可用的目录。");
  const target = (await editor.listTargets({})).find(item => item.kind === "file-manager");
  if (!target?.id) throw new Error("桌面端未找到可用的文件管理器。");
  const desktop = desktopHost();
  const local = (await desktop?.invoke?.("desktop_daemon_status"))?.serverId?.trim();
  if (!local || local !== hostId || desktopEditor(desktopHost()) !== editor) {
    throw new Error("桌面端的本地主机已改变。");
  }
  await editor.openTarget({ editorId: target.id, workspacePath });
  return "desktop";
}

// Web AnchoredSurface (1395) plays this once per mounted page.
export function revealMenu(ref: View | null) {
  const node = element(ref);
  if (!node || node.ownerDocument.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  node.animate?.([{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "scale(1)" }],
    { duration: 150, easing: "linear" });
}

export function spin(ref: View | null) {
  const node = element(ref);
  if (!node?.animate) return;
  const animation = node.animate(
    [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    { iterations: Infinity, duration: 900, easing: "steps(27)" },
  );
  animation.startTime = 0.0025;
  return () => animation.cancel();
}

export function touchBrowser() {
  return Platform.OS === "web" &&
    !!(globalThis as { matchMedia?: Browser["matchMedia"] }).matchMedia?.("(hover: none) and (pointer: coarse)").matches;
}

const translate = (y: number) => "translate3d(0px," + Math.round(y) + "px,0)";
const stopClick: Listener = event => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

function scrollParent(node: Element, win: Browser) {
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (/auto|scroll/.test(win.getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

function center(node: Element) {
  const box = node.getBoundingClientRect();
  return box.top + box.height / 2;
}

// SidebarDragSequence (3868) has a separate activation target inside each
// sortable wrapper. The project handle covers its header only. Each nested
// workspace list supplies only its own row handles, never the adjacent list
// or menu buttons.
function createDrag() {
  const root = { current: null as View | null };
  const sections = new Map<string, Element>();
  const handles = new Map<string, Element>();
  const animations: Animation[] = [];
  let cancel: (() => void) | undefined;
  let settle: (() => void) | undefined;
  let clearClick: (() => void) | undefined;
  let dragging = false;

  function track(map: Map<string, Element>) {
    return (key: string, ref: View | null) => {
      const node = element(ref);
      if (node) map.set(key, node);
      else map.delete(key);
    };
  }

  function stopAnimations() {
    for (const animation of animations.splice(0)) animation.cancel();
  }

  function attach(
    list: Element, order: readonly string[], commit: (change: ProjectMove) => void,
    selected: string, border: string, dark: boolean, scope: "workspace" | "project",
  ) {
    const win = list.ownerDocument.defaultView;
    if (!win || order.length < 2) return;
    // Install a non-passive listener before touchstart for WebKit (3083).
    // Touch events stay targeted at the original handle even outside the list.
    let touchMove: Listener | undefined;
    const onTouchMove: Listener = event => touchMove?.(event);

    const begin: Listener = down => {
      if (cancel || settle) return;
      const pointer = down.type === "pointerdown";
      const touch = down.type === "touchstart";
      const keyboard = down.type === "keydown";
      if (keyboard) {
        // Keep Enter for the row's normal Pressable action.
        if (down.repeat || down.key !== " ") return;
      } else if (touch) {
        if (down.touches?.length !== 1) return;
      } else if (down.button !== 0 || (pointer && (down.pointerType === "touch" || down.isPrimary === false))) {
        return;
      }
      // The host can publish a project ref before its snapshot is available.
      // Treat any not-yet-mounted section as another fixed slot.
      const keys = order.filter(key => sections.has(key) && handles.has(key));
      if (keys.length < 2) return;
      const from = keys.findIndex(key => handles.get(key)?.contains(down.target));
      if (from < 0) return;
      const handle = handles.get(keys[from])!;
      if (keyboard && down.target !== handle) return;
      // Ignore drags starting on interactive elements nested inside a handle (e.g. PR links).
      type DomNode = {
        tagName?: string;
        parentElement?: DomNode | null;
        getAttribute?(name: string): string | null;
      };
      for (let cur = down.target as DomNode | null; cur && cur !== (handle as unknown); cur = cur.parentElement ?? null) {
        const tag = cur.tagName?.toUpperCase();
        const role = cur.getAttribute?.("role")?.toLowerCase();
        if (tag === "A" || tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
            role === "link" || role === "button" || role === "textbox" || role === "checkbox") {
          return;
        }
      }
      const nodes = keys.map(key => sections.get(key)!);
      clearClick?.();
      stopAnimations();
      const boxes = nodes.map(node => node.getBoundingClientRect());
      if (boxes.some(box => !box.height)) return;
      const heights = nodes.map(node => node.offsetHeight);
      const centers = boxes.map(box => box.top + box.height / 2);
      const source = nodes[from];
      const doc = source.ownerDocument;
      const scroller = scrollParent(source, win);
      const startScroll = scroller?.scrollTop ?? 0;
      // Translated children extend scrollHeight. Bound edge scrolling by the
      // original content so dragging below the last row cannot grow it forever.
      let minScroll = 0;
      let maxScroll = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
      const first = boxes[0], last = boxes[boxes.length - 1];
      if (scope === "workspace" && scroller) {
        const bounds = scroller.getBoundingClientRect();
        minScroll = Math.max(minScroll, startScroll + Math.min(0, first.top - bounds.top));
        maxScroll = Math.min(maxScroll, startScroll + Math.max(0, last.bottom - bounds.bottom));
      }
      const reduced = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const id = down.pointerId;
      const matches = (event: Pointer) => !pointer || event.pointerId === id;
      const initial = touch ? down.touches![0] : keyboard ? { clientX: 0, clientY: centers[from] } : down;
      let hold: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      let target = from;
      let frame: number | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let observer: ResizeObserverLike | undefined;
      let y = initial.clientY;
      let restoreHandle: (() => void) | undefined;
      let lastFrame: number | undefined;

      const paint = (now?: number) => {
        if (now !== undefined && scroller && maxScroll > 0) {
          // 3083 uses a 20% edge region and 10px per 5ms at the edge.
          const { top, bottom } = scroller.getBoundingClientRect();
          const edge = Math.max(1, scroller.clientHeight / 5);
          const elapsed = lastFrame == null ? 16 : Math.min(32, now - lastFrame);
          lastFrame = now;
          const depth = y > initial.clientY ? Math.max(0, y - bottom + edge)
            : y < initial.clientY ? Math.min(0, y - top - edge) : 0;
          const speed = Math.max(-1, Math.min(1, depth / edge)) * elapsed * 2;
          const previous = scroller.scrollTop;
          scroller.scrollTop = Math.min(maxScroll, Math.max(minScroll, previous + speed));
          if (previous !== scroller.scrollTop) schedule();
        }
        const delta = y - initial.clientY + (scroller?.scrollTop ?? 0) - startScroll;
        // Keep the preview inside this section. Hit testing still follows
        // the pointer so a tall row can reach a much shorter end row.
        const preview = scope === "workspace"
          ? Math.max(first.top - boxes[from].top, Math.min(delta, last.bottom - boxes[from].bottom))
          : delta;
        source.style.transform = translate(preview) + (reduced ? "" : " scale(1.02)");
        const center = centers[from] + delta;
        let next = from;
        for (let i = 0; i < centers.length; i++) {
          if (Math.abs(center - centers[i]) < Math.abs(center - centers[next])) next = i;
        }
        if (next === target) return;
        target = next;
        // verticalListSortingStrategy (3082) includes the adjacent gap.
        const gap = (j: number) => boxes[j].top - boxes[j - 1].bottom;
        nodes.forEach((node, i) => {
          if (i === from) return;
          const shift = i > from && i <= target ? -boxes[from].height - gap(i)
            : i < from && i >= target ? boxes[from].height + gap(i + 1) : 0;
          node.style.transform = translate(shift);
        });
      };
      const schedule = () => {
        if (frame !== undefined) return;
        frame = win.requestAnimationFrame(now => {
          frame = undefined;
          paint(now);
        });
      };

      let releaseClick: ((waitForPointerUp?: boolean) => void) | undefined;
      const activate = () => {
        dragging = true;
        previews.get(win)?.();
        if (pointer) {
          handle.addEventListener("lostpointercapture", onCancel, false);
          try { handle.setPointerCapture(id); } catch { /* Window capture remains active. */ }
        }
        if (win.ResizeObserver) {
          observer = new win.ResizeObserver(() => {
            // The initial delivery can run after the first scaled frame. A
            // transformed bounding rect made every project taller than 50px
            // cancel its own drag. offsetHeight measures the layout box.
            if (nodes.some((node, i) => node.offsetHeight !== heights[i])) finish(false, true);
          });
          for (const node of nodes) observer.observe(node);
        }
        // Only the compatibility click generated by this pointer on this
        // handle belongs to the drag. Never suppress keyboard activation.
        const onClick: Listener = event => {
          if (keyboard || event.detail === 0 || event.button !== 0 || !handle.contains(event.target)) return;
          if (pointer && event.pointerId != null && !matches(event)) return;
          if (touch && event.pointerType && event.pointerType !== "touch") return;
          stopClick(event);
          clearClick?.();
        };
        handle.addEventListener("click", onClick, true);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let waitUp: Listener | undefined;
        clearClick = () => {
          clearTimeout(timer);
          if (waitUp) {
            win.removeEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
            win.removeEventListener("pointercancel", waitUp, true);
            waitUp = undefined;
          }
          handle.removeEventListener("click", onClick, { capture: true });
          clearClick = undefined;
        };
        releaseClick = (waitForPointerUp = false) => {
          if (waitForPointerUp && !keyboard && !touch) {
            // Cancelled while button is still held (e.g. Escape / ResizeObserver):
            // keep click suppression until the matching pointerup + synthetic click finishes.
            waitUp = ev => {
              if (!matches(ev)) return;
              if (waitUp) {
                win.removeEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
                win.removeEventListener("pointercancel", waitUp, true);
                waitUp = undefined;
              }
              clearTimeout(timer);
              timer = setTimeout(() => clearClick?.(), 0);
            };
            win.addEventListener(pointer ? "pointerup" : "mouseup", waitUp, true);
            win.addEventListener("pointercancel", waitUp, true);
            timer = setTimeout(() => clearClick?.(), 2500);
          } else {
            timer = setTimeout(() => clearClick?.(), 0);
          }
        };
        for (const node of nodes) {
          node.style.transition = reduced || (node === source && !keyboard) ? "none" : "transform 200ms ease";
        }

        // 3081 moves the wrapper. 3827/3863 decorate only its active row or
        // header. Use an inset border so the decoration cannot change layout.
        const { cursor, boxShadow, zIndex, transform } = handle.style;
        const shadow = dark ? "0 4px 8px rgba(0,0,0,.2)" : "0 4px 16px rgba(0,0,0,.04)";
        restoreHandle = () => Object.assign(handle.style, { cursor, boxShadow, zIndex, transform });
        // Leave backgroundColor to Pressable, which changes it on press/release.
        Object.assign(handle.style, {
          cursor: "grabbing", zIndex: "3",
          boxShadow: "inset 0 0 0 1px " + border + ", inset 0 0 0 100px " + selected + ", " + shadow,
          transform: reduced ? "" : "scale(1.02)",
        });
        Object.assign(source.style, { zIndex: "1000", opacity: "0.9" });
      };
      const onMove: Listener = event => {
        if (!matches(event)) return;
        if (!touch && event.buttons === 0) return finish(false);
        if (touch && event.touches?.length !== 1) return finish(false);
        const point = touch ? event.touches![0] : event;
        y = point.clientY;
        if (!dragging) {
          const distance = Math.hypot(point.clientX - initial.clientX, y - initial.clientY);
          // Leave normal scrolling untouched until the hold timer fires.
          if (touch) {
            if (distance > 8) finish(false);
            return;
          }
          if (distance <= 6) return;
          activate();
        }
        event.preventDefault();
        schedule();
      };
      const preventNativeDrag: Listener = event => {
        if (handle.contains(event.target)) event.preventDefault();
      };
      const onUp: Listener = event => {
        if (!matches(event)) return;
        if (dragging) {
          if (touch) event.preventDefault(); // No compatibility click after a stationary hold.
          else y = event.clientY;
          paint();
        }
        finish(true);
      };
      const onCancel: Listener = event => { if (matches(event)) finish(false); };
      const onKeyDown: Listener = event => {
        if (event.key === "Escape") {
          if (dragging && handle.contains(event.target)) stopClick(event);
          return finish(false, true);
        }
        if (!keyboard || event.target !== handle) return;
        if (event.key === " " || event.key === "Enter" || event.key === "Tab") {
          stopClick(event);
          if (!event.repeat) finish(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          stopClick(event);
          const next = target + (event.key === "ArrowDown" ? 1 : -1);
          if (next < 0 || next >= nodes.length) return;
          if (scroller) {
            const bounds = scroller.getBoundingClientRect();
            const rect = boxes[next];
            const offset = scroller.scrollTop - startScroll;
            if (rect.bottom - offset > bounds.bottom) scroller.scrollTop = startScroll + rect.bottom - bounds.bottom;
            else if (rect.top - offset < bounds.top) scroller.scrollTop = startScroll + rect.top - bounds.top;
          }
          y = centers[next] + startScroll - (scroller?.scrollTop ?? 0);
          paint();
        } else finish(false);
      };
      const onVisibility: Listener = () => { if (doc.hidden) finish(false); };
      // Capture also receives blur from the previously focused Pressable.
      const onBlur: Listener = event => { if (event.target === win) finish(false); };
      const onScroll = () => {
        if (touch && !dragging) finish(false);
        else if (dragging && !keyboard) schedule();
      };
      const listeners: [string, Listener][] = [
        ["blur", onBlur], ["keydown", onKeyDown], ["resize", () => finish(false)],
        ["dragstart", preventNativeDrag], ["selectstart", preventNativeDrag],
      ];
      if (touch) listeners.push(["touchstart", onCancel], ["touchend", onUp], ["touchcancel", onCancel],
        ["contextmenu", event => {
          if (handle.contains(event.target) && (!event.pointerType || event.pointerType === "touch")) stopClick(event);
        }]);
      else if (pointer) listeners.push(["pointermove", onMove], ["pointerup", onUp], ["pointercancel", onCancel]);
      else if (keyboard) listeners.push(["pointerdown", () => finish(false)]);
      else listeners.push(["mousemove", onMove], ["mouseup", onUp]);
      const finish = (drop: boolean, stillHeld = false) => {
        if (finished) return;
        finished = true;
        cancel = undefined;
        clearTimeout(hold);
        touchMove = undefined;
        observer?.disconnect();
        observer = undefined;
        handle.removeEventListener("lostpointercapture", onCancel, false);
        doc.removeEventListener("visibilitychange", onVisibility, false);
        for (const [name, handler] of listeners) win.removeEventListener(name, handler, true);
        scroller?.removeEventListener("scroll", onScroll, true);
        if (frame !== undefined) win.cancelAnimationFrame(frame);
        if (!dragging) return;
        dragging = false;
        if (pointer && handle.hasPointerCapture?.(id)) {
          try { handle.releasePointerCapture(id); } catch { /* already released */ }
        }
        releaseClick?.(stillHeld);
        const before = nodes.map(center);
        // Retain the preview through React's commit. Invert the remaining
        // displacement before paint, including any partially finished shift.
        settle = () => {
          clearTimeout(settleTimer);
          settleTimer = undefined;
          settle = undefined;
          restoreHandle?.();
          for (const node of nodes) {
            node.style.transition = "none";
            node.style.transform = "";
          }
          Object.assign(source.style, { zIndex: "", opacity: "" });
          const after = nodes.map(center);
          nodes.forEach((node, i) => {
            node.style.transition = "";
            const dy = before[i] - after[i];
            if (reduced || !node.animate || Math.abs(dy) < 0.5) return;
            animations.push(node.animate(
              [{ transform: translate(dy) }, { transform: translate(0) }],
              { duration: 200, easing: "ease" },
            ));
          });
        };
        if (drop && target !== from) {
          settleTimer = setTimeout(() => settle?.(), 100);
          try {
            commit({ visible: keys, key: keys[from], anchor: keys[target], after: target > from });
          } catch (error) {
            settle?.();
            throw error;
          }
        } else settle();
      };
      cancel = () => finish(false);
      for (const [name, handler] of listeners) {
        win.addEventListener(name, handler, true);
      }
      doc.addEventListener("visibilitychange", onVisibility, false);
      scroller?.addEventListener("scroll", onScroll, true);
      if (touch) {
        touchMove = onMove;
        // Match 3081/3088: pick up even when the finger stays still.
        hold = setTimeout(() => { activate(); paint(); }, 180);
      } else if (keyboard) {
        stopClick(down);
        activate();
        paint();
      }
    };
    const cursors = new Map<Element, string>();
    for (const key of order) {
      const handle = handles.get(key);
      if (handle) {
        cursors.set(handle, handle.style.cursor);
        handle.style.cursor = "grab";
      }
    }
    // Some runtimes expose PointerEvent but dispatch compatibility mouse
    // events. The active session ignores duplicates.
    const starts = ["pointerdown", "mousedown", "touchstart", "keydown"];
    for (const name of starts) list.addEventListener(name, begin, true);
    list.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    return () => {
      for (const name of starts) list.removeEventListener(name, begin, true);
      list.removeEventListener("touchmove", onTouchMove, true);
      cancel?.();
      for (const [handle, cursor] of cursors) handle.style.cursor = cursor;
    };
  }
  return {
    root, section: track(sections), handle: track(handles), attach,
    dragging: () => dragging,
    settle: () => settle?.(),
    dispose: () => { cancel?.(); settle?.(); clearClick?.(); stopAnimations(); },
  };
}

export function useProjectDrag(
  keys: readonly string[],
  enabled: boolean,
  move: (change: ProjectMove) => void,
  selected: string,
  border = "transparent",
  dark = false,
  scope: "workspace" | "project" = "project",
) {
  const drag = useMemo(createDrag, []);
  const latest = useRef(move);
  // A settings acknowledgement can give the same order a fresh array identity.
  // Only cancel an in-progress drag if the actual set or order changes.
  const signature = JSON.stringify([keys, selected, border, dark, scope]);
  const binding = useRef<{ list: Element; signature: string; detach?: () => void } | null>(null);
  useLayoutEffect(() => {
    latest.current = move;
    drag.settle();
    const list = enabled ? element(drag.root.current) : null;
    if (list && binding.current?.list === list && binding.current.signature === signature) return;
    binding.current?.detach?.();
    binding.current = list ? {
      list, signature, detach: drag.attach(list, keys, change => latest.current(change), selected, border, dark, scope),
    } : null;
  });
  useLayoutEffect(() => () => {
    binding.current?.detach?.();
    binding.current = null;
    drag.dispose();
  }, [drag]);
  return drag;
}

const previews = new WeakMap<Browser, () => void>();

// A non-modal hover card must not steal focus or block clicks like RN Modal.
// Native popovers paint above the desktop panel's transform and clipping.
export function showHoverCard(anchor: View | null, ref: View | null, dismiss: () => void) {
  const row = element(anchor);
  const card = element(ref);
  if (!row || !card?.showPopover) return dismiss();
  const win = card.ownerDocument.defaultView;
  const rect = row.getBoundingClientRect();
  if (rect.right + 276 > win.innerWidth) return dismiss();
  previews.get(win)?.();
  previews.set(win, dismiss);
  card.setAttribute("popover", "manual");
  try { card.showPopover(); } catch { return dismiss(); }
  const top = Math.max(8, Math.min(rect.top, win.innerHeight - card.getBoundingClientRect().height - 8));
  Object.assign(card.style, {
    position: "fixed", margin: "0", left: rect.right + 8 + "px", top: top + "px",
    right: "auto", bottom: "auto", opacity: "1",
    transition: win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "" : "opacity 80ms ease",
  });
  win.addEventListener("scroll", dismiss, true);
  win.addEventListener("resize", dismiss, true);
  return () => {
    win.removeEventListener("scroll", dismiss, true);
    win.removeEventListener("resize", dismiss, true);
    if (previews.get(win) === dismiss) previews.delete(win);
    try { card.hidePopover?.(); } catch { /* already hidden */ }
  };
}

export function scrim(ref: View | null, color: string) {
  const node = element(ref);
  if (node) node.style.backgroundImage = "linear-gradient(to right, transparent, " + color + " 26.4px)";
}

// ProjectIcon (2288) fixes its fallback at >=9px/600 and exposes no textStyle.
// Only the RN Web Text (265) in this icon slot needs the 3787/3783 override.
export function projectIconInitial(ref: View | null, fontFamily: string | undefined, size: 8 | 9) {
  const slot = element(ref) as (Element & {
    querySelector?(selector: string): { style: Record<string, string> } | null;
  }) | null;
  const text = slot?.querySelector?.('[dir="auto"]');
  if (text && fontFamily) Object.assign(text.style, { fontFamily, fontSize: size + "px", fontWeight: "normal" });
}
~~~~~

</details>

<details>
<summary><code>client/workspace-tabs-helper.ts</code> · 1976 B · LF-finalCRLF</summary>

<!-- file client/workspace-tabs-helper.ts LF-finalCRLF 1976 0364db0414e380acd627c1c1dc224ced0f502921546b5622d42c525bf00223fd -->
~~~~~ts
import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";

export type LayoutResolver = (workspaceId: string) => PluginWorkspaceLayout;
type Target = { id: string; workspaceId: string | null };
type Tab = ReturnType<PluginWorkspaceLayout["get"]>["tabs"][number];

function agentOf(tab: Tab) {
  const id = tab.params?.agentId;
  return tab.panelId === "paseo/agent" && typeof id === "string" && id ? id : null;
}

// Scope each snapshot to one installation and one scan. Never cache across commits.
export function tabSnapshot(resolve: LayoutResolver) {
  const snapshots = new Map<string, Set<string> | null>();
  return ({ id, workspaceId }: Target): "open" | "closed" | "unknown" => {
    if (!workspaceId) return "unknown";
    if (!snapshots.has(workspaceId)) {
      try {
        const layout = resolve(workspaceId);
        if (layout.workspaceId !== workspaceId) return "unknown";
        const agents = new Set<string>();
        for (const tab of layout.get().tabs) {
          if (tab.panelId !== "paseo/agent") continue;
          const agent = agentOf(tab);
          if (!agent) throw new Error("无法识别会话标签");
          agents.add(agent);
        }
        snapshots.set(workspaceId, agents);
      } catch {
        snapshots.set(workspaceId, null);
      }
    }
    const agents = snapshots.get(workspaceId);
    return !agents ? "unknown" : agents.has(id) ? "open" : "closed";
  };
}

export function originalTab(layout: PluginWorkspaceLayout, agentId: string) {
  const { tabs, focusedTabId } = layout.get();
  const matches = tabs.filter(tab => agentOf(tab) === agentId);
  return matches.length === 1 ? matches[0].id : matches.find(tab => tab.id === focusedTabId)?.id;
}

export function closeOriginalTab(layout: PluginWorkspaceLayout, tabId: string, agentId: string) {
  const tab = layout.get().tabs.find(tab => tab.id === tabId);
  if (!tab || agentOf(tab) !== agentId) return false;
  layout.close(tabId);
  return true;
}
~~~~~

</details>

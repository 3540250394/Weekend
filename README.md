# Weekend

**v1.3.5** · 一个跑在自己电脑上的 AI Agent 运行时，加一套给小说、漫画用的创作工作台。

> 1.3.5 更新：钱看得见了。主对话每轮超过 12 万 token（或单轮 ≥$0.05）就当场打一行「本轮花费：模型 输入 524k token，约 $2.09（$4/$20 每百万）」；底座没设时不再静默拿主模型跑脏活，第一次用就当面告警；`/model` 写回 `模型.txt` 会明说“下次开机还是它”，只想试一次加 `--temp`；开机横幅的模型名后面直接跟单价。附 10 条假通道压测。详见「1.3.5 更新了什么」。
>
> 1.3.4 更新：`/model` 进了终端界面——`/` 菜单、Tab 补全、`/help` 网格都有它，无参敲就开 ↑↓ 选择器（打字筛选、数字键、Enter 生效，下一句就用新的）。顺手把执行底座的真实账单贴出来：底座一次 `$0.000136`，主模型审一次 `$0.000102`，单价差 4–5 倍，脏活压在便宜那侧。详见「1.3.4 更新了什么」。
>
> 1.3.3 更新：给模型打标记（`/model tag`），也给它配执行底座（`/model base`）。主模型带「持续模式」标记又设了底座时自动进指导模式：只定方向、给元认知、审查产出，写命令、搭构建、改文件这些脏活从它的工具表里摘掉，交到底座模型跑。详见「1.3.3 更新了什么」。
>
> 1.3.2 更新：`/model` 能换模型了，切完下一句就用新的，不用重启——主对话、子代理、并行车道、群聊成员一起跟着换；远程清单从网关的 `/models` 拉，画图/视频/配音模型自动滤掉；选过的那次写回 `模型.txt`。详见「1.3.2 更新了什么」。
>
> 1.3.1 更新：回合结束真的收尾了——「思考中」熄灯、工具计数行清掉、输入框准时回来；飞书推的是答案不是「我盯着」，长答案自动落成 md；`/new`、`/resume` 切会话先清屏。详见「1.3.1 更新了什么」。
>
> 1.3 更新：终端不再是「纯文字一坨」——命令帮助改成对齐网格、单条命令给卡片；三套皮肤 + 手点像素猫脸的开机卡；飞书推送砍掉碎段刷屏，长内容自动打包成 md 文件发过去。详见「1.3 更新了什么」。
>
> 1.2 更新：记忆写入侧（自动捕获 + 命中预算）、外部访问控制与设置向导、协议驱动的 Vue 渲染画布、两套记忆压测。详见「1.2 更新了什么」。

它能干这几件事：在终端里接活，把上下文按预算分层，快撑爆时自己压缩，长任务不至于半路失忆；把说过的事记进本地记忆库，下次接着用；把活拆给子 Agent 并行干，结果收回主干；旁边还挂着「一拍」——从梗概、骨架、人物、节奏一路写到成稿的本地小说编辑部，以及浏览器里的节点式编程画布。模型随便接，密钥不出这台机器。

Weekend 的主体是一个终端里的 Agent 循环：它把对话、工具调用、上下文分层、持久记忆、多角色委派这几件事拆成独立模块，用 Node 原生能力（`node:sqlite`、`node:test`）跑，不依赖外部框架。旁边挂着两块实验性的东西——「一拍」小说编辑部（Python，本地网页 + MCP 工具集）和「编程画布」（浏览器里的节点式编程/可视化编辑器）。三块共用同一个模型接入配置。

这个仓库是**可运行的骨架**：代码、前端页面、测试全在，个人使用过程中产生的会话库、记忆库、书稿、建模素材、个人提示词原稿都不在仓库里，需要你自己配置后从零跑起来。

## 1.3.5 更新了什么

- **每轮花费当场报**。主对话每轮拿到真实 `usage` 后，只要输入超过 12 万 token（或单轮估到 $0.05 以上）就打一行：`本轮花费：claude-opus-5-5 输入 524k token，约 $2.09（$4/$20 每百万）`。阈值用 `WK_COST_WARN_TOKENS` 调。原来这个问题最伤人：上下文上到几十万 token，按百万单价一乘就是美元级，但屏幕上什么提示都没有，等月底看账单才发现。
- **底座为空不再静默**。`execName()` 以前是 `exec(modelCfg) || process.env.WK_MODEL`，底座没设就悄悄拿主模型跑子代理和车道。现在第一次用到时会说明：`⚠ 执行底座未设置：子代理、并行车道、群聊成员都会跟着主模型 X 跑，按它的单价花钱。设置：/model base …`。
- **`/model` 不再无声写回**。切模型会改 `模型.txt`，让下次开机还是它——这本来是好事，但试一次贵模型就变成永久默认，很烧钱。现在回执直接写「已写回 模型.txt 下次开机还是它（只想这一次用加 --temp）」，并且 `--temp` 真的存在：`/model claude-opus-5-5 --temp` 只改本次会话。
- **开机横幅带单价**。模型名后面直接跟 `$4/$20`，一眼知道自己正在按什么价跑；没确认过报价的模型不显示金额。
- **单价单独成模块**（`src/model-cost.mjs`）。只收确认过的报价：`claude-opus-5-5` 是 `$4/$20` 每百万，`deepseek-v4.1-flash-1214` 是 `$1/$4`。认不出的模型只报 token，不编金额——宁可少说，不报假账。
- **10 条假通道压测**（`model-routing.test.mjs`）。假 remote 的 `model` 用 getter 读环境变量、`forModel` 返回新实例并记录，所以断言的是「请求真的发给了谁」，不是「配置读对了」。覆盖：同模型复用通道、底座另绑、切完 env 老实例立刻跟着换、底座为空会落到主模型（所以必须告警）、指导模式的三个前提、指导者拿不到写文件/跑命令/换脑、单价与成本换算、一行提示文案、`模型.txt` 写回只动第三个非空行、主循环 usage 回调端到端。

## 1.3.4 更新了什么

- **`/model` 进了终端界面**。以前能切模型，但得凭记忆敲——`/` 菜单、Tab 补全、`/help` 网格里都看不见它，因为 `src/registry.mjs` 的 `BASIC` 白名单没放行。现在放行了：`/` 菜单多一项「切换模型」，`/help` 网格占一行，Tab 敲 `/mo` 直接补成 `/model`。无参敲 `/model` 在 TTY 里直接开选择器（`term.openModal`）：↑↓ 移动、数字键直选、打字按模型名或标记筛，`●` 标当前项，带标记和「执行底座」角标，Enter 生效；管道、日志这种非 TTY 环境退回文本清单。切模型仍然只能人来做，模型自己不能用 `action` 换脑——`model` 一并进了 `AI_BLOCKED`。
- **换模型只有一个落点**（`switchModelTo()`）。终端选择器、`/model 3`、`/model claude-opus-5-5` 全走同一个函数：改 `WK_MODEL` → 真发一次请求校验通道 → 回写 `模型.txt` 第 3 个非空行（空行、base、key、第四行窗口值原样留着）→ 重画输入框 → 回执带上标记和「原来是哪个」。校验失败自动回滚，不会把 `模型.txt` 写成一个跑不起来的名字。
- **执行底座到底多便宜（同一天、同一台机器的实测）**。下面这张是单次调用的账单：底座 `deepseek-v4.1-flash-1214` 一次 37 入 / 59 出，花 `$0.000136`，首字 1.2s；主模型 `claude-opus-5-5` 一次 18 入 / 7 出，花 `$0.000102`，首字 1.6s。单价写在详情列：底座 `$1 / $4 每百万 token`，opus `$4 / $20`——**输入差 4 倍，输出差 5 倍**。所以「主模型只审、底座跑脏活」不是省一点：一个长任务里真正吃 token 的是跑命令、搭构建、改文件、子代理反复试，这些全落在便宜那侧；主模型只读现场、定方向、审产出，轮次涨上去，账单不会跟着一起炸。图里带令牌折扣（`0.5x` / `0.48x`），是实测不是标价；已裁掉账号与时间，只留模型和钱。

<img src="docs/images/model-cost.png" width="900" alt="执行底座与主模型的单次调用花费对比">

## 1.3.3 更新了什么

- **给模型打标记，标记还能当选择器**（`src/model-tags.mjs`）。`/model tag <序号|名字> <标记>` 给模型写一句人话用途，比如 `gpt-6.3-astra` 记「持续模式与小说」、`claude-opus-5-5` 记「学习研究与讨论」；`/model tag` 看全部，尾部 `off` 清掉。标记存 `WK_HOME/models.json`，跟仓库无关、跟着个人世界走。清单里直接带出来——`● gpt-6.3-astra · 持续模式与小说`；切换也能按标记来，`/model 小说` 比记模型名省事；多个模型都带同一个词就不猜，老老实实报歧义。
- **执行底座：脏活统一交给一个便宜快的模型**（`/model base`）。设了之后，子代理（`agent`/`delegate`/Fork）、并行车道、群聊成员、飞书后台复盘全部走它，主对话还是主模型。`/model base off` 就跟着主模型走。实测把底座设成 `deepseek-v4.1-flash-1214` 后，子代理那一侧发的请求体里模型名确实是它。
- **指导模式：主模型只动脑不动手**（`src/agents.mjs` 的 `GUIDE_SYSTEM` / `filterGuideTools`）。带「持续模式」标记、又设了执行底座的主模型，这一轮的工具表里直接没有 `write`、`edit`、`patch`、`command`、`cli_hub`、`exec_command`、`write_stdin`——它想改代码、跑 bash、装依赖只能 `agent`/`delegate` 派单给底座模型的执行子代理，拿到产出后审查：正确性、边界、失败路径、安全、风格，给出「通过」或「改成什么」。只读侦察（`list`/`read`/`search`）留着自己用，为了看懂现场、审得动代码。切到「学习研究与讨论」那种标记就不进指导模式，工具照旧全给。
- **测试**（`guide-mode.test.mjs`、`model-tags.test.mjs`、`model-switch.test.mjs`）。指导者工具表摘得干净、留得对；持续模式标记 + 底座才开指导模式；标记的设/覆盖/清、坏 JSON 退回默认、按标记找模型唯一命中才换；清单带标记与底座、当前项标 `●`。全量 113 条通过，另外终端那两条仍是 node-pty 的 `Cannot launch conpty`（环境问题，改动前就有）。

## 1.3.2 更新了什么

- **`/model` 换模型，切完立即生效**。以前模型只能在 `模型.txt` 第三行定死，想换得改文件重启。现在 `/model` 无参（或 `list`）列候选，`/model 3` 按序号切，`/model claude-opus-5-5` 直接写名字（也支持唯一前缀，`claude-o` 会补成 `claude-opus-5-5`）。生效方式是这次改动的关键：`remoteChat()` 与本地 `ollama()` 的模型名改成**每次请求现读** `process.env.WK_MODEL`（`generate.model` 变成 getter），所以主对话、子代理、并行车道、`studio` 群聊成员、`Modes` 这些启动时就绑好的老实例，不用重建也会跟着换——改完 env 的下一句就是新模型。
- **候选清单只留能对话的**（`src/model-switch.mjs`）。网关一次吐 160+ 个模型，里面一半是 `seedream`、`seedance`、`gpt-image`、`tts`、`embedding` 这类画画/视频/配音/向量模型，全列出来序号根本没法用。`filterChatModels()` 把它们滤掉（实测 163 → 126），只列聊天模型；名字里带 `seed` 的对话模型（`doubao-seed-2-1-pro`）不会被误杀。清单读不到（key 过期、额度不足、端点不通）不装死：给出状态码人话 + 「直接写名字也能切」的后路。
- **选择写回本地**。远程模式下切完会改掉 `模型.txt` 的第 3 个非空行（空行分组、base、key、第四行窗口 tokens 全部原样留着），下次开机还是它；本地 Ollama 不改文件，因为模型名是你在 `wk-local.cmd` 里指定的。
- **测试**（`model-switch.test.mjs`，7 条）。同一个 generate 实例改 env 后请求体里的 `model` 跟着变（切换立即生效的硬证据）、`forModel` 复用 base/key 只换名字、`listModels` 解析 `data[].id` 且 401 带状态、序号/唯一前缀/歧义不猜/清单没有也照写、过滤不误杀、清单排版标当前项、写回只换第三行。

## 1.3.1 更新了什么

- **回合收尾（`terminal.mjs` / `main.mjs`）**。以前一轮跑完，底部还会挂着「✻ 思考中…（0s · 共 8m 19s · 已用 ~13.6k tokens）」和「读取 2 个文件…（Ctrl+O 展开）」，输入框被这两行顶出视野，看着像卡死。根因有两个：一是回合结束后模型还会漏出最后一包用量/工具 end 事件，把刚熄灯的 HUD 重新点亮；二是工具计数行、任务树只在开下一轮时才清。现在 `setRunStats()` 带收尾闸门（`runClosed` / 新回合的 `startedAt` 才开灯），`endRun()` 一次把 HUD、计时器、工具计数、任务树、流式预览全熄掉再画回提示符，`emit()` 里收工后的事件直接丢弃。跑起来还是照旧：2 行状态 + Tip 提示，打字或 `/chahua` 随时插话。
- **飞书推的是答案，不是进度**。你在飞书上问一句，以前先收到「收到，我盯着。有结果、卡住或到点复盘我会主动说」，答案却留在终端。现在不抢先说话：这句话直接当提问交给加菲猫，跑完由 `pushTurnAnswer()` 把答案原文推回去——短答案一条消息，超过 `longAsFile`（默认 900 字）自动落成 `.md` 文件发过去，答案里点名的本地文件也会顺手推（最多 2 个、单个 ≤20MB）。飞书来的那一轮不再镜像「· 工具：xxx」这类过程行，手机上只留结果；出错照样一条人话（`HTTP 403: {"error":...}` 洗成「额度不足…」）。
- **切会话先清屏（`terminal.resetView()`）**。`/new` 开了新对话，上一段的正文还压在屏幕上，看着像没换会话。现在 `/new` 和 `/resume` 都会先抹掉可见屏、滚动回看缓冲、选中引用与动态区，再画新提示符；`/resume` 之后按新宽度重放该会话最近的消息。
- **测试**。新增 4 条：收尾后迟到事件不许点亮 HUD、收尾后动态区不挂「思考中/读取 N 个文件」且提示符回来、`/new` 清屏、飞书短答案整条发 + 长答案打包 md。`terminal-render` 10 条里 9 条过（剩下那条是 node-pty 的 conpty 环境问题，改动前就有），飞书两套 31/31、设置菜单/车道/deck/分叉 26/26、拷问测试 46/47（同样是 conpty 那条）。

## 1.3 更新了什么

- **命令说明从「一整段流水文字」改成网格 + 卡片**（`src/helpcard.mjs`）。`/help` 现在是按分组对齐的一行一条：左边只放 `/cmd`，右边一句短标签，64 列窗口也就三十来行，扫得动。单条命令（`/swarm`、`/config`、`/artifact` 这类无参调用）给一张卡：用法、说明、当前状态、代价，各占一行对齐。断行按词走，英文、路径、参数不会被拆开，句读标点不顶行首，整体用 text 代码块包住保住缩进。
- **皮肤与开机卡**（`look.mjs`）。三套配色 `garfield`（橘）/ `mondrian`（蓝黄块）/ `paper`（浅底），`WK_SKIN` 环境变量或 `/skin` 热切换，选过的记在 `skin.json` 里。猫脸是**手点像素表**画的 16 格宽 × 8 行小脸（`▀` 一格顶两行像素，所以五官都占两行，不会碎成点），用底色空格填充、没有半格拼缝；开机卡左图右字横排，右侧文字块垂直居中，窗口窄于 30 列或高度不够就自动退回竖排、隐掉脸。
- **飞书推送不再往手机倒洪水**（`src/feishu-bot.mjs`、`src/feishu-assistant.mjs`）。三件事：短话就一条整消息，不再按 140 字硬切、不再打 `[1/3]` 这种编号；超过 `longAsFile`（默认 900 字）就落成 `.md` 文件用 `im/v1/files` 传过去，聊天里只留一句「打包好了」；图片走 `im/v1/image` 直接当图片发。新增 `/feishu push <路径>` 手动把终端里的文件或图片甩到手机。报错只留一句人话——`HTTP 403: {"error":{"message":"额度不足"}}` 会被洗成「额度不足（多半是额度/权限，不是代码坏了）」。开机横幅、`飞书：长连接已连上` 这类过程行不再镜像到手机，`show()` 的 `noFeishu` 是真的不发了。
- **派活台**（`src/deck.mjs`）。把「说人话」翻成斜杠命令：给候选、按具体度排序、标风险，纯查询类可以直接代跑，选择器类（`/branch`、`/resume`）只填终端不代执行。
- **并行车道与 workflow**（`src/swarm.mjs`、`src/lanes.mjs`、`src/workflow.mjs`、`src/swarm-cognition.mjs`）。三条车道跑同一批子任务，结果回主干；认知层把「假设 / 待验 / 已确认 / 缺口」分开记账，配合 `swarm-cognition.contract.mjs` 做契约验收。
- **顺手把发出去不该发的东西收回**。上一版仓库里误带了作者本人的文风卡（`yipai/skills/` 下那张 2.5KB 的私人卡，里面是三处真实书稿原句）和以它命名的角色样例，这次整张卡换成通用示例 `yipai/skills/style.txt`，代码里的 `skill` 枚举与默认值也跟着改成 `style`，示例角色名换成中性名字。`mcp.json`、设置向导里的本机路径、测试里的真实飞书 `app_id` 一并换掉或改成临时文件断言。

## 1.2 更新了什么

- **记忆有了写入侧**（`auto-memory.mjs`）。之前只有读和检索，现在从用户的明确陈述里抽长期事实、偏好和纠偏，写进已确认记忆。守住四条：只认 `source=user` 的陈述；精确值（名称、版本、端口、路径、日期、金额）原样保留；否定与范围不反转；问候、元叙述、助手口吻和一次性提醒不进库。入库前过预算，超了就按 `BUDGET_LINES` / `BUDGET_BYTES` 截断。
- **外部访问控制**（`src/access.mjs`）。飞书、网页这些外部入口能进哪些人、能做什么，分四档：完全控制、仅对话、只读、关闭。白名单 / 黑名单按 `open_id`、`chat_id` 管，可禁斜杠命令，可给额外只读目录。本地终端永远完全控制，防止把自己锁在外面。
- **设置向导**（`src/settings-menu.mjs`）。把纯状态转成可上下键、数字键、搜索选择的菜单项，不碰终端渲染与落盘，能离线单测。访问、审批、上下文、飞书四组配置都在里面改。
- **协议驱动的 Vue 渲染画布**（`vue/` + `yipai/vue.mjs`）。AI 只输出节点树 JSON，Vue 按白名单组件渲染，再由浏览器量出来的事实做审计回环；`yipai/vue.mjs` 把单文件 `.vue` 编译成可预览页面，也能直接打印渲染器的装配规范。这块单独开源在 [vue-designer](https://github.com/3540250394/vue-designer)，本仓库带的是同一份文件，供「一拍」编程画布直接调用。
- **两套记忆压测**（`hy-memory-e2e.mjs`、`memory-stress-e2e.mjs`）。前者把写入、检索、冻结读者、冻结评审拆开打分（PRM + 2·ORM − 0.3·增长惩罚），后者压边界、洪泛和敏感信息过滤。都跑在独立临时目录，不碰真实 `data/`，不访问外部模型。`npm run test:memory` 一次跑完。
- **两个可直接看的界面**（`yipai/Muse.vue`、`yipai/NightRoom.vue`）。一个随笔编辑器，一个编剧室：三个角色在同一张桌上接话，引用、钉住、暂停都在本地完成，不连外部模型。

## 长什么样

终端界面是纯文本的，这里放两张非终端的实拍：

自己的模型丢进查看器，转着看结构和拆件：

<img src="docs/images/model-viewer.png" width="900" alt="白隼无人机模型查看器">

这一次把仓库整理、脱敏、写配置文档、发布、打 tag 的全程都交给它跑，账单是 3 块；旁边那根柱子是同一天另一套工具的花费（图里为当次实测，不是标价）：

<img src="docs/images/cost.png" width="900" alt="发布任务的实际花费对比">

## 目录结构

```
.
├─ main.mjs                 主程序入口（终端 UI、命令分发）
├─ agent-loop.mjs           Agent 循环：模型请求 → 工具提案 → 执行 → 回填
├─ tools.mjs                工具注册表与本地工具实现
├─ modes.mjs                模式系统（普通、持续、专项模式的切换与提示词装配）
├─ adapt.mjs                上下文适配：分层预算、裁剪、压缩
├─ compact.mjs              上下文压缩策略
├─ config.mjs               四分路径、TOML 配置、SQLite 迁移、备份
├─ memory.mjs               长期记忆读写
├─ auto-memory.mjs          记忆写入侧：抽取长期事实，带预算与陷阱过滤
├─ session.mjs              会话存储
├─ provider.mjs             模型 provider 抽象
├─ remote-chat.mjs          OpenAI 兼容 Chat Completions 客户端
├─ terminal.mjs             终端渲染与交互
├─ look.mjs                 皮肤、配色、手点像素猫脸与开机卡排版
├─ studio.mjs               创作工作台桥接
├─ feishu_bot.py            飞书机器人（长连接，另一条入口）
├─ local.py                 本地 Ollama/GGUF 启动器（不联网）
├─ src/                     模块化子系统：会话、房间、任务、MCP、委派、访问控制、设置向导、命令卡片（helpcard）、派活台（deck）、车道与 swarm、workflow、认知记账等
├─ rules/                   规则目录（仓库只带 AGENTS.md 示例，原稿自备，见下文）
├─ skills/                  可插拔技能示例
├─ vue/                     协议驱动的 Vue 渲染包（VueDesigner.vue + 装配规范）
├─ yipai/                   「一拍」小说/漫画工作台（Python）
├─ yipai/vue.mjs            单文件 .vue 编译预览 / 打印渲染器规范
├─ 谱子/                    简谱解析提示词
├─ wk.cmd                   Windows 启动脚本（远程模型）
├─ wk-local.cmd             Windows 启动脚本（本地 GGUF 模型）
├─ 启动一拍.cmd              启动「一拍」本地网页
├─ 一拍.html / yipai-编程画布.html / yipai.css   前端页面
├─ mcp.json                 MCP 客户端配置模板
├─ 模型.txt.example         模型配置文件模板
├─ hy-memory-e2e.mjs        Hy-Memory 思想驱动记忆 E2E（含陷阱、预算与增长惩罚）
├─ memory-stress-e2e.mjs    记忆压力集（边界、洪泛、敏感信息过滤）
└─ *.test.mjs               测试（node --test）
```

## 环境要求

- **Windows 10/11**（启动脚本是 `.cmd`；核心 mjs 逻辑跨平台，但 `node-pty`、路径假设、终端渲染都按 Windows 调过）
- **Node.js ≥ 22.5**（用到 `node:sqlite`、`node --test`）
- **Python ≥ 3.10**（一拍工作台、飞书机器人）
- 可选：`python -m pip install jsonschema`（一拍的书稿结构校验）
- 可选：`ollama`（想跑本地模型时）

```powershell
npm install
```

`node-pty` 需要编译工具链；如果安装失败，先装 VS Build Tools 的「使用 C++ 的桌面开发」再重试。

## 配置一：接模型（必须）

Weekend 的模型配置走一个四行纯文本文件 `模型.txt`，放在项目根目录。它被 `.gitignore` 排除，不会误传。

```text
https://api.openai.com/v1
sk-你的密钥
gpt-4o-mini
128000
```

四行依次是：**接口根地址**（OpenAI 兼容的 `/v1`，程序自己拼 `/chat/completions`）、**API Key**、**模型名**、**上下文窗口 tokens**。第四行可以省略，省略时按代码里的默认窗口估算；如果模型真实窗口和默认值差很多，建议写上，否则压缩时机算不准。

从模板开始：

```powershell
Copy-Item 模型.txt.example 模型.txt
notepad 模型.txt
```

程序读取逻辑在 `src/wk-env.mjs`：它会校验行数、去掉地址末尾的斜杠、把三行分别写进 `WK_BASE_URL` / `WK_API_KEY` / `WK_MODEL`，之后整个进程都用这三个环境变量。所以你也可以绕过文件、直接设环境变量启动：

```powershell
$env:WK_BASE_URL='https://api.openai.com/v1'
$env:WK_API_KEY='sk-...'
$env:WK_MODEL='gpt-4o-mini'
$env:WK_WINDOW_TOKENS='128000'
node --disable-warning=ExperimentalWarning src/launch.mjs
```

常用的可选环境变量：`WK_MAX_TOKENS`（单次回复上限）、`WK_MAX_ROUNDS`（单轮最多几轮工具循环）、`WK_HOME`（个人数据目录，默认 `~/.weekend`）、`WK_RULES_DIR`（规则目录，默认 `rules/`）、`WK_PORT`、`WK_SKIP_MCP=1`（跳过 MCP 加载）、`WK_STREAM_IDLE_TIMEOUT_MS`。

## 启动一：终端 Agent

```powershell
.\wk.cmd
```

等价的 `npm start`。启动时会打印实际使用的模型和服务域名，先确认这一步对得上再继续。

**本地模型（不联网）**：把 GGUF 路径塞给 `WK_GGUF`，然后跑 `.\wk-local.cmd`。`local.py` 会临时起一个只监听 127.0.0.1 随机端口的 `ollama serve`，用 `ollama create` 把 GGUF 导入成带哈希标签的临时模型，进程退出时一并关掉，不改你的全局 Ollama 配置。

```powershell
$env:WK_GGUF='D:\models\qwen2.5-7b-instruct-q4_k_m.gguf'
.\wk-local.cmd
```

## 数据放在哪

程序目录只读，个人世界独立持久，这是 `config.mjs` 里写死的一条约束（四个路径不允许互相重合）：

| 位置 | 内容 |
|---|---|
| `~/.weekend/`（可用 `WK_HOME` 改） | `config.toml` 总配置、`connectors.json`、`shortcuts.json`、`weekend.db` 会话与记忆库、`memory/` |
| `<项目>/.weekend/` | 项目级运行态 |
| 系统临时目录 | 隔离缓存（`wk-cache-<hash>`，可清） |
| 程序目录 | 只读源代码与规则 |

`config.toml` 分五段：`general`、`preferences`、`models`、`permissions`、`aliases`。值只支持字符串、布尔、安全整数和数组；第一次运行会自动生成，直接编辑即可。

## 配置二：一拍小说工作台

「一拍」是一个只在本机跑的写小说/漫画工作台：Python 起页面，模型只负责提 JSON 工具提案，网页不执行模型给的代码。

```powershell
python -m pip install jsonschema
```

它的模型配置**不复用** `模型.txt`，单独走环境变量：

| 变量 | 作用 |
|---|---|
| `YIPAI_BASE` | 兼容 OpenAI Chat Completions 的根地址，通常以 `/v1` 结尾 |
| `YIPAI_MODEL` | 主模型名，必须支持 strict `json_schema` |
| `YIPAI_KEY` | 密钥 |
| `YIPAI_LIBRARY` | 专用书库目录，不设则默认 `一拍书稿/` |
| `YIPAI_LENGTH` | 定长成文的字数，默认沿用 `YIPAI_MODEL` 的约定 |
| `YIPAI_SIGHT` / `YIPAI_FEEL` / `YIPAI_VOICE` / `YIPAI_WRITE` / `YIPAI_REVIEW` | 按角色覆盖模型；漫画需要 `sight`、`feel`、`review` 支持视觉 |

```powershell
$env:YIPAI_BASE='https://api.openai.com/v1'
$env:YIPAI_MODEL='gpt-4o'
$env:YIPAI_KEY='sk-...'
.\启动一拍.cmd
```

浏览器打开 `http://127.0.0.1:8787/`。流程是：放图或梗概 → 构思 → 确认主线 → 按骨架写成小说 → 确认差异。双击 `一拍.html` 和走这个本地网址**不是同一套浏览器存储**，书库功能只在本地网址下可用。

书库目录一本书一个文件夹，作者入口是两个可直接改的文件：`大纲/全书.md` 和 `记忆/作者钉住.md`（分别只读开头 650 和 600 字符，重要的往上写）。自动生成的文件按五位章号命名，会被程序重写，不要当双向编辑器用；要恢复内容读章节 JSON。

常驻的离线自检：

```powershell
python yipai\test_story.py
```

## 配置三：MCP 接入

`mcp.json` 是模板，里面的 `<项目根目录绝对路径>` 必须替换成你自己的绝对路径（JSON 不支持注释，所以我留了占位符，别原样丢给客户端）：

```json
{
  "mcpServers": {
    "yipai": {
      "command": "python",
      "args": ["-I", "-X", "utf8", "D:/your/path/Weekend/yipai/studio_mcp.py"],
      "env": { "YIPAI_LIBRARY": "D:/your/path/Weekend/一拍书稿" },
      "disabled": false
    }
  }
}
```

四个可接入的 MCP 服务：

| 服务 | 入口 | 说明 |
|---|---|---|
| 一拍综合工作室 | `yipai/studio_mcp.py` | 27 个工具：构思、写作、风格、版本与资料管理 |
| 一拍编程画布 | `yipai/yipai_mcp.py` | 22 个工具，需要先起本地 8793 端口的画布服务 |
| 一拍认知演法 | `yipai/cognition/mcp.py` | 21 个工具：概念、模型影响分析、实验分叉、证据绑定 |
| 象工作室 | `yipai/xiang/studio/app.py` | 4 个工具，启动时加 `--mcp` 参数 |

`yipai/cognition/fixtures.py` 是认知演法的验证集材料入口，默认读 `口喷实测_剪停顿/原声.wav`（仓库不含该音频）。`demo.py`、`test_acceptance.py`、`test_v1.py` 依赖它，跑之前用 `YIPAI_AUDIO` 指向你自己的 wav 文件。

## 配置四：飞书机器人（可选）

从模板复制一份真实配置，填自己的应用凭据：

```powershell
Copy-Item feishu_bot.example.json data\feishu_bot.json
notepad data\feishu_bot.json
```

`app_id` / `app_secret` 来自飞书开放平台的「企业自建应用」，要开长连接和消息权限。`data/` 整个目录被 `.gitignore` 排除，里面还会生成 `feishu_targets.json`（会话绑定）、`feishu_pending.json`、`feishu_reflections.jsonl`。也可以指定到别处：`WK_FEISHU_CONFIG=d:\cfg\feishu_bot.json`。

起机器人：`python feishu_bot.py`。它是独立入口，不依赖 Node 那套。

Node 侧那套（`src/feishu-bot.mjs` + `src/feishu-assistant.mjs`）的推送规矩写在代码里，可以按需改：短消息直接一条发；超过 `longAsFile`（默认 900 字，也在 `data/feishu_assistant.json` 里）就打包成 `.md` 传给手机，不把长文铺在聊天里；图片当图片发；报错只提炼成一句人话。终端里 `/feishu push <文件路径>` 可以手动推文件，`/feishu status` 看当前阈值和这一小时推了几条。

## 提示词与规则：仓库只带最小示例

这个运行时的人格、口吻、专项流程全是外部注入的提示词，不是代码逻辑。开发时用的那一整套（个人称呼、人设、思维方法、十几个专项原稿）属于私人设定，没随仓库发布；仓库里 `PERSON.md`、`DIALOG.md`、`解蔽.md` 只放通用模板，`rules/` 只留一份 `AGENTS.md` 示例，说明格式怎么组织。

装配方式三条：

1. **规则目录**：`main.mjs` 用 `WK_RULES_DIR`（默认 `./rules/`）定位，`modes.mjs` 启动时读 `AGENTS.md` 里那张「触发词 → 模式 → 原稿」表；表解析失败会回落到内置触发表，所以目录为空也能启动，只是专项模式读不到原稿。
2. **原稿按需加载**：专项流程写成普通 `.txt` / `.md` 放在同目录（或子目录，表里写相对路径），只在命中触发词时读，不整包塞进系统提示。想加自己的模式，在 `modes.mjs` 的 `FALLBACK` 表或 `AGENTS.md` 里加一行触发词即可。
3. **格式照抄示例**：`rules/AGENTS.md` 里那两行表格就是全部要求，改字就能用。

`.gitignore` 已经把 `rules/*.txt`、`rules/*.md` 和 `rules/专项原稿/` 排除，只放行 `AGENTS.md`——你后来自己写的原稿不会被误提交。

## 测试

```powershell
node --test
```

`*.test.mjs` 覆盖上下文窗口、轮次上限、审批线、分支、压缩、终端渲染、飞书桥接与推送清洗、命令卡片排版、派活台、swarm 车道、记忆启动、压力与折磨测试等。测试默认用 mock 模型，不花额度，需要 `WK_TEST_PROJECT` 之类环境变量的用例会自己建临时目录。部分用例依赖 Windows 终端行为；`settings-menu.test.mjs`、`deck.test.mjs` 的 HTTP 用例要先 `npm install`（`markdansi`、`vue` 这两个包在页面里真会用到）。

## 仓库里没有的东西

这些在开发者的机器上存在，但被有意排除，不属于开源部分：`模型.txt`（密钥）、`data/`（会话库、记忆库、飞书绑定、反思记录）、`一拍书稿/`（真实书稿与创作账本）、`一拍工程/`（画布工程与自动备份）、`建模/`（建模素材与打包产物）、`动画/`（分镜与提示词草稿）、`yipai/text_model.json`（个人模型配置）、`yipai/直接口喷构思.txt` 与 `yipai/故事梗概表.json`（私人构思）、`yipai/cognition/交付证据/`（运行证据与音频）、`yipai/验收运行报告*`（含本机路径的运行记录）、`rules/` 下的个人原稿（仓库只带 `AGENTS.md` 示例，`PERSON.md`、`DIALOG.md`、`解蔽.md` 也是通用模板，不是开发者私人版本）、`skills/getnote-*`（个人笔记技能）、两套记忆压测的 `.json` / `.md` 报告（含本机实测细节）、`node_modules/`、`__pycache__/`。你的数据只会在你配置之后、你自己的机器上生成。

## 已知限制

代码按个人长期自用的习惯演进，工程化程度不一致：部分模块的注释密度、错误处理和测试覆盖差别很大；`main.mjs`、`terminal.mjs`、`weekend-torture.test.mjs` 都是几百上千行的单体文件；路径和终端渲染假定 Windows；一拍的语义红线依赖模型识别而不是确定性规则。当作可读的实现参考和能跑起来的工作台来用，别当成生产级框架。

## 许可

MIT，见 `LICENSE`。

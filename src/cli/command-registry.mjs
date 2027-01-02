// 单一动作注册表：帮助、Tab 补全、菜单候选、键位与兼容别名全部由这里生成。
// main.mjs 只按 action.id 分发，不再在 commands/HELP/picker/dispatch 各维护一套。
import {commandGrid,wrap} from './help-card.mjs'
export const ACTIONS=[
 {id:'resume',cmds:['resume'],args:'[编号|关键词|del 编号]',label:'恢复会话',group:'日常',help:'/resume 会话选择器：↑↓ 选择、打字筛选、回车恢复、Del 删除；也可 /resume 编号 恢复、/resume del 编号 删除'},
 {id:'branch',cmds:['branch'],args:'[编号|关键词]',label:'回退分叉',group:'对话',help:'/branch（或 Ctrl+B）回退选择器：↑↓ 选某一轮提问、回车从那里分叉新对话，接上之前的上文、丢掉之后的内容，原话填进输入行；/resume 可切回原会话'},
 {id:'read',cmds:['read'],args:'路径',label:'读本地文件',group:'文件',help:'/read 路径 读取并分段展示文件（可 /filter 关键词）',complete:'file'},
 {id:'ask',cmds:['ask'],args:'[审批等级|问题]',label:'审批等级',group:'对话',help:'/ask 打开审批等级选择器（↑↓ 选、Enter 生效，默认自动化）；/ask auto|lax|full|strict 直接切换；/ask 问题 模型单轮问答（需 WK_MODEL）'},
 {id:'chahua',cmds:['chahua','steer'],args:'补充/纠正内容',label:'插话',group:'对话',help:'/chahua 内容（别名 /steer）模型干活中或等你选择时立即插队补充 · 忙时直接打字回车同效 · 面板输入框也可插话'},
 {id:'panel',cmds:['panel','fankui'],args:'[open|url]',label:'网页反馈面板',group:'对话',help:'/panel 打开交互菜单（打开面板/查看地址）· /panel open 直接在浏览器打开 · /panel url 看地址'},
 {id:'feishu',cmds:['feishu'],args:'[status|test|targets|mode on/off]',label:'飞书手机对话',group:'对话',help:'飞书默认「长文 + 纯聊」模式：主模型直接写长文、0 工具调用，手机发一句回原文纯文字（不打包文件、不报进度）。/feishu mode on|off 切换该模式（空参翻面，落盘记忆）· /feishu status|test|targets 查看状态/测试/目标'},
 {id:'steps',cmds:['steps'],args:'[编号|all]',label:'看执行步骤',group:'对话',help:'本地查看本轮意图步（小结+动作灰标签汇总）及每步具体工具明细，不额外消耗模型 token；运行中也可按 Ctrl+O 看实时明细'},
 {id:'add-dir',cmds:['add-dir'],args:'[目录|remove 目录]',label:'添加工作目录',group:'对话',help:'Claude Code 同款：把主工作目录外的目录加入本次会话查找范围，模型只在该范围及主目录内找文件；无参查看，remove 移除'},
 {id:'who',cmds:['who'],args:'',label:'谁在忙',group:'任务',help:'/who 当前频道的运行成员与状态'},
 {id:'details',cmds:['details'],args:'',label:'展开或收起活动',group:'界面',help:'/details 展开或收起活动详情'},
 {id:'skin',cmds:['skin'],args:'[garfield|mondrian|paper]',label:'换皮肤',group:'界面',help:'/skin 看现在这套 · /skin garfield|mondrian|paper 立刻换配色，重启也记得'},
 {id:'answer',cmds:['answer'],args:'编号 内容',label:'回答问题',group:'消息',help:'/answer 编号 内容 回答待答卡'},
 {id:'pause',cmds:['pause'],args:'[成员]',label:'歇一会儿',group:'任务',help:'/pause [成员] 暂停输出'},
 {id:'go',cmds:['go'],args:'[成员]',label:'继续工作',group:'任务',help:'/go [成员] 继续输出'},
 {id:'stop',cmds:['stop'],args:'[成员]',label:'停止任务',group:'任务',help:'/stop [成员] 取消任务或指定成员'},
 {id:'p',cmds:['p','aside'],args:'[问题]',label:'私下找加菲猫',group:'日常',help:'/p [问题] 切换私聊；带问题直接私下问，不打断群任务'},
 {id:'group',cmds:['group'],args:'[群名]',label:'回群',group:'日常',help:'/group [群名] 回到群聊频道'},
 {id:'to',cmds:['to'],args:'成员 内容',label:'发给成员',group:'消息',help:'/to 成员 内容 发定向消息'},
 {id:'handoff',cmds:['handoff'],args:'成员 内容',label:'把活交出去',group:'消息',help:'/handoff 成员 内容 交接给成员'},
 {id:'work',cmds:['work'],args:'',label:'处理收件箱',group:'消息',help:'/work 处理各成员收件箱'},
 {id:'inspect',cmds:['inspect'],args:'成员',label:'查看收件箱',group:'消息',help:'/inspect 成员 查看成员收件箱'},
 {id:'filter',cmds:['filter'],args:'关键词',label:'筛选文件',group:'文件',help:'/filter 关键词 重新筛选当前读文件结果'},
 {id:'correct',cmds:['correct'],args:'内容',label:'纠正选中消息',group:'消息',help:'/correct 内容 纠正选中消息'},
 {id:'reply',cmds:['reply'],args:'内容',label:'回复选中消息',group:'消息',help:'/reply 内容 回复选中消息'},
 {id:'give',cmds:['give'],args:'成员 内容',label:'转交选中消息',group:'消息',help:'/give 成员 内容 把选中消息转交给成员'},
 {id:'fork',cmds:['fork'],args:'主题',label:'从这里分岔',group:'消息',help:'/fork 主题 从选中消息所在位置分岔'},
 {id:'back',cmds:['back'],args:'',label:'回主线',group:'消息',help:'/back 从分岔回到主线'},
 {id:'unfinished',cmds:['unfinished'],args:'',label:'中断记录',group:'文件',help:'/unfinished 列出可回读的中断正文'},
 {id:'page',cmds:['page'],args:'编号 [页]',label:'查看正文页',group:'文件',help:'/page 编号 [页] 回读落盘长正文页'},
 {id:'next',cmds:['next'],args:'编号',label:'继续阅读',group:'文件',help:'/next 编号 读下一未读页并确认游标'},
 {id:'help',cmds:['help','actions'],args:'',label:'使用说明',group:'日常',help:'/help 当前可用动作（由动作表生成）'},
 {id:'quit',cmds:['quit'],args:'',label:'退出',group:'日常',help:'/quit 退出'},
 {id:'new',cmds:['new'],args:'',label:'新对话',group:'日常',help:'/new 在当前频道开新对话（不丢历史）'},
 {id:'tasks',cmds:['tasks'],args:'',label:'任务列表',group:'任务',help:'/tasks 任务注册表：执行中、暂停、待审批、待答与最近结果'},
 {id:'rooms',cmds:['rooms'],args:'',label:'群与频道',group:'日常',help:'/rooms 列出当前项目持久化的群/频道'},
 {id:'contacts',cmds:['contacts'],args:'',label:'联系人',group:'日常',help:'/contacts 列出 Person/Agent 联系人（持久化）'},
 {id:'files',cmds:['files'],args:'',label:'待发附件',group:'文件',help:'/files 查看已暂存附件'},
 {id:'memory',cmds:['memory'],args:'[status|add 原话|remember 原话|search 词|list|get id|edit id 新内容|forget id|profile|auto on|off|start|stop]',label:'长期记忆',group:'设置',help:'/memory [status|add 原话|remember 原话|search 词|list|get id|edit id 新内容|forget id|profile|auto on|off|start|stop] 长期记忆（腾讯 Hy-Memory SDK + 本地模型）：聊天自动抽取偏好事实、按本轮话题语义召回；补记用 /memory add 原话（后台队列立即返回，30B 抽取不阻塞对话；模型补记也可用 action /memory add 原话），删除用 /memory forget id'},
 {id:'abilities',cmds:['abilities'],args:'[discover|install|enable|authorize|revoke|upgrade|rollback]',label:'能力与授权',group:'设置',help:'/abilities [discover|install|enable|authorize|revoke|uninstall|upgrade|rollback|get] 统一能力清单与授权'},
 {id:'settings',cmds:['settings','context'],args:'[set|audit|clear]',label:'设置',group:'设置',help:'/settings 打开上下文交互菜单（开关、触发/目标水位、压缩要求点选改）· 也可 /settings set triggerPct 80 · /settings audit · /settings clear'},
 {id:'access',cmds:['access'],args:'[status|full|chat|readonly|off|scope all|custom|project|allow <id>|deny <id>|remove <id>|block <cmd>|unblock <cmd>|root <目录>|unroot <目录>|list|reset]',label:'访问权限',group:'设置',help:'/access 打开交互菜单（数字键或↑↓选等级、可访问范围、增删白/黑名单、禁用命令、指定目录、恢复默认；默认完全控制+全范围）· 也可 /access scope all|custom|project、/access root <目录> 直接改；权限设置仅本地终端可改'},
 {id:'config',cmds:['config','backup','restore'],args:'[get|set|connectors|shortcuts|migrate|backup|verify|restore|cache]',label:'配置与备份',group:'设置',help:'/config [get|set|connectors|shortcuts|migrate|backup|verify|restore|cache] 四分目录、TOML 配置与备份'},
 {id:'attach',cmds:['attach'],args:'路径',label:'暂存附件',group:'文件',help:'/attach 路径 暂存附件（/send 才发送）'},
 {id:'preview',cmds:['preview'],args:'编号',label:'预览附件',group:'文件',help:'/preview 编号 本地预览附件'},
 {id:'remove',cmds:['remove'],args:'编号',label:'移除附件',group:'文件',help:'/remove 编号 移除暂存附件'},
 {id:'send',cmds:['send'],args:'要求',label:'发送附件给加菲猫',group:'文件',help:'/send 要求 明确发送已暂存附件'},
 {id:'artifacts',cmds:['artifacts'],args:'[new|show|export|versions|commit|diff|adopt|restore|handoff|handoffs]',label:'成品版本',group:'成品',help:'/artifacts [new|show|export|versions|commit|diff|adopt|restore|handoff|handoffs] 成品版本、差异与交接'},
 {id:'scene',cmds:['scene'],args:'[save|open|restore|branch|results|op|apply|finish|discard|collect|export]',label:'现场与账本',group:'现场',help:'/scene [save|open|restore|branch|results|op|apply|finish|discard|collect|export] 现场与操作账本'},
 {id:'modes',cmds:['modes'],args:'',label:'持续模式会话',group:'持续模式',help:'/modes 列出持续模式会话'},
 {id:'goal',cmds:['goal'],args:'[目标|continue|pause|edit|done|stop]',label:'目标卡',group:'持续模式',help:'/goal 目标 开目标 · /goal 看进度 · /goal continue 连推一批 · /goal done 由你拍板结案 · /goal stop 暂停'},
 {id:'plan',cmds:['plan','todo'],args:'[步骤1|步骤2|top 步骤|move 关键词|1 done|1 doing|1 del]',label:'计划与待办',group:'持续模式',help:'/plan 看计划 · /plan 步骤1|步骤2 拆步 · /plan 1 done 勾掉 · /plan top 千层面 插队置顶 · /plan move 睡觉 重排'},
 {id:'swarm',cmds:['swarm'],args:'目标 | off',label:'并行车道',group:'持续模式',help:'/swarm 目标 三条车道一起翻：翻冰箱（事实与来源）/ 挑刺（反例与坑）/ 动手（步骤与代价）· /swarm off 收车道'},
 {id:'compact',cmds:['compact','yasuo'],args:'[压缩要求|set 要求|status|log]',label:'压缩上下文',group:'持续模式',help:'/yasuo（同 /compact）立即按当前要求压缩本频道上下文 · /yasuo 压缩时保留… 保存要求并立即压缩 · /yasuo set 要求 只存要求 · /yasuo status 看状态与当前水位 · /yasuo log 看最近十次压缩省了多少'},
 {id:'goal-mod',cmds:['goal-mod'],args:'改|暂停|继续|终止',label:'改目标',group:'持续模式',help:'/goal-mod 改|暂停|继续|终止 修改目标卡'},
 {id:'trace',cmds:['trace'],args:'词',label:'溯源',group:'持续模式',help:'/trace 词 溯源节点'},
 {id:'cli',cmds:['cli'],args:'[list|search|info|install|help|run|preview|status] [名称] [参数…]',label:'外部软件 CLI 调度',group:'能力',help:'/cli search cad · /cli info freecad · /cli install freecad · /cli help freecad · /cli run freecad --json ...'},
 {id:'doctor',cmds:['doctor'],args:'',label:'环境诊断',group:'设置',help:'/doctor 环境与依赖诊断'},
 {id:'cost',cmds:['cost','花费','账单'],args:'',label:'看钱花在哪',group:'设置',help:'/cost 把上一轮拆开：输入多少 token、约多少钱、折成每百万多少，以及「入场费」里系统提示词/工具清单/历史各占多少；账单比拆账多出来的部分会单独说明（通常是记忆注入、通道固定开销、工具往返结果）。嫌贵先看这里，再决定是 /bare 还是 /model 换底座'},
 {id:'model',cmds:['model'],args:'[list|序号|名字|--temp|tag|base|main|price|group]',label:'切换模型',group:'设置',help:'/model 列候选（带标记、标出主力与执行底座、带单价）· /model 3 或 /model claude-opus-5-5 切换，切完下一句生效、远程写回 模型.txt；只想这一次用就加 --temp，不动 模型.txt · /model main <序号|名字> 把模型设为主力（开机默认就是它，不用每次敲 /model），/model main off 取消 · /model price 看实际单价（已乘分组倍率），/model price refresh 从网关重拉单价与分组 · /model group <通道名> 设走哪条通道（如 Antigravity_Cheap，账单上那个 0.73x），同一模型换通道能差 8 倍 · /model tag <序号|名字> <标记> 给模型打标记（如 持续模式与小说），标记里写「主力」也会顺手设成主力，/model tag 看全部、尾部 off 清除 · /model base <序号|名字> 设执行底座（子代理/车道/群聊走它），/model base off 跟回主模型；标记、主力、分组与底座存在 WK_HOME/models.json'},
 {id:'guide',cmds:['guide','指导'],args:'[on|off]',label:'底座接管工具循环',group:'设置',help:'/guide on（默认开）代码硬绑：只要设了执行底座（/model base），主对话整个工具循环（含读/搜/跑命令/总结）全部用底座模型发请求，主模型零参与，不靠提示词或 AI 决定；/guide off 切回主模型自己跑循环'},
 {id:'talk',cmds:['talk','纯聊'],args:'<想说的话>',label:'主模型纯聊天（不带工具）',group:'设置',help:'/talk <内容> 用当前 /model 选的主对话模型纯聊一句：不挂任何工具、不进工具循环，适合只想让主模型动嘴回答的场景；正常发消息默认全走底座循环'},
 {id:'bare',cmds:['bare','clean','无痕'],args:'[on|off]',label:'无痕会话',group:'设置',help:'/bare 进无痕：人格档案、主提示词、工具照旧，只把「攒下的记忆」和「之前那一大坨上下文」留在门外——从这一句起算新的一张纸，记忆库不注入也不写入，每轮上限 24k，省钱但不换人设；再敲一次退出'},
 {id:'deep',cmds:['deep','长文','深聊','长文深聊'],args:'[on|off]',label:'长文深度交流',group:'设置',help:'/deep 进长文深聊：这一局只写不干活——工具只剩 read/search/list/web_fetch/read_result/view_image 六个只读的，一轮最多翻 4 次，省下的预算和上下文全给正文；正文不设字数闸，第一轮就要求写够，输出触顶自动从断句处续上，不用你喊继续；再敲一次退出。和 /bare 互不干扰（一个管带不带旧账，一个管这局写文章还是干活）'},
 {id:'mutex',cmds:['mutex','抬杠','较真','对质','互斥'],args:'[on|off]',label:'抬杠推理（互斥归因）',group:'设置',help:'/抬杠 打开互斥推理：多个解释打架时，按 lingjing 技能把亲眼所见和猜测分开，调用灵境 MCP（diag/run/xverify）挨个验证、该问就问，不拿编圆的故事结案；普通聊天写代码不折腾，再敲一次或 /抬杠 off 关闭'},
 {id:'promote',cmds:['promote','转正','收下','adopt'],args:'',label:'转正为正常会话',group:'设置',help:'/promote 在无痕里用：把刚聊的这一段原样转成正常会话——记忆注入、自动记记忆、每轮 64k 上限一起回来，说过的话不用再说一遍，敲完提示符就回到 私聊 > 。不在无痕里敲会告诉你不用转正（/keep 是群管理的老名字，别混）'},
 {id:'connect',cmds:['connect'],args:'能力ID',label:'连接能力',group:'能力',help:'/connect 能力ID 连接已启用能力'},
 {id:'disconnect',cmds:['disconnect'],args:'能力ID',label:'断开能力',group:'能力',help:'/disconnect 能力ID 断开连接'},
 {id:'call',cmds:['call'],args:'能力ID 工具 [JSON]',label:'调用工具',group:'能力',help:'/call 能力ID 工具 [JSON参数] 调用已授权工具'},
 {id:'skill',cmds:['skill'],args:'[名称|目录|off]',label:'技能加载',group:'能力',help:'/skill 列出技能；/skill ponytail [lite|full|ultra] 加载并激活 SKILL.md；/skill off ponytail 关闭'},
 {id:'ponytail',cmds:['ponytail'],args:'[lite|full|ultra|off]',label:'极简编码',group:'能力',help:'/ponytail [lite|full|ultra] 开启精简编码模式（写代码默认按最简可用路径）；/ponytail off 关闭'},
 {id:'brain',cmds:['brain'],args:'[test|apply 编号|rollback]',label:'意识流',group:'能力',help:'/brain 看攒下的原话意识流与上岗补丁；/brain test 用合成假题对考新旧脑子（不动真项目）；/brain apply 编号 上岗；/brain rollback 撤回'},
 {id:'adapt',cmds:['adapt'],args:'[levels|learn|recent|gaps|observe|evidence|active|revoke|external]',label:'自我适配',group:'设置',help:'/adapt [levels|learn|recent|gaps|observe|evidence|active|revoke|external] 自我适配 L1–L5'},
 {id:'cards',cmds:['cards'],args:'',label:'选择待答卡',group:'消息',help:'/cards 选择并回答待答卡'},
 {id:'allow',cmds:['allow'],args:'',label:'允许本次操作',group:'任务',help:'/allow 批准本次待授权操作'},
 {id:'deny',cmds:['deny'],args:'',label:'拒绝本次操作',group:'任务',help:'/deny 拒绝本次待授权操作'},
 {id:'member',cmds:['helper','keep','room','invite','leave','join','mode','relay','team','discuss','style','inbox'],args:'…',label:'成员与群管理',group:'群聊',help:'/helper 名称 职责 · /keep 名称 · /room 群名 成员… · /invite 成员 · /leave 成员 · /join 群名 · /mode 主持|接力|讨论|点名 · /relay 要求 | 文件 · /team 任务 · /discuss 议题 · /style 内容 · /inbox'},
]
export const KEYBINDINGS=[
 {key:'Ctrl+B',action:'branch',label:'回退分叉对话'},
 {key:'Ctrl+O',action:'details',label:'展开/收起工具明细'},
 {key:'Ctrl+G',action:'cards',label:'选择待答卡（空格多选）'},
 {key:'Ctrl+N',action:'select',label:'选择已完成消息'},
 {key:'Ctrl+R',action:'quote',label:'引用选中消息'},
 {key:'Ctrl+J',action:'newline',label:'输入换行'},
 {key:'Ctrl+E',action:'expand',label:'展开粘贴'},
 {key:'Ctrl+C',action:'interrupt',label:'先取消当前任务'},
]
const byCmd=new Map()
for(const a of ACTIONS){for(const c of a.cmds)byCmd.set('/'+c,a)}
// 用户在界面（/ 菜单、Tab 补全、/help）直接可见的动作：基础交互、Goal/Plan/Todo 与压缩；其余内部功能仍可由模型用 action 调。
export const BASIC=['new','resume','branch','ask','access','goal','plan','swarm','chahua','panel','feishu','steps','add-dir','compact','cost','guide','talk','settings','memory','model','bare','deep','mutex','promote','quit']
export const PRIMARY=BASIC.map(id=>'/'+(ACTIONS.find(a=>a.id===id)?.cmds[0]||id))
const BASIC_ACTIONS=BASIC.map(id=>ACTIONS.find(a=>a.id===id)).filter(Boolean)
// 这些动作不能由模型自行触发：退出/新会话/切频道/启动自主任务/绕过权限审批/交互面板
// P0-4 防模型自我提权：cli（装/跑外部软件）、config（可改 permissions.mode 权限档）、abilities/call/connect（自授权并调外部能力）
// 一律不进模型 action 目录也不允许 action 调用；模型走专用工具（cli_hub 等）由 command 审批统一把关。
export const AI_BLOCKED=new Set(['quit','new','resume','branch','p','group','join','ask','access','stop','allow','deny','cards','work','member','help','chahua','panel','feishu','steps','add-dir','model','bare','mutex','promote','cli','config','abilities','call','connect','brain'])
export function isDevAllowed(env=process.env){return false}
export function actionsFor({dev=false,model=true}={}){return ACTIONS.filter(a=>(!a.dev||dev)&&(!a.model||model))}
export function basicActions({dev=false,model=true}={}){return BASIC_ACTIONS.filter(a=>(!a.model||model))}
export function lookup(token){return byCmd.get(String(token||'').toLowerCase())??null}
export function canonical(cmd){const a=byCmd.get(String(cmd||'').toLowerCase());return a?'/'+a.cmds[0]:cmd}
export function aliases(){return Object.fromEntries(ACTIONS.flatMap(a=>a.cmds.slice(1).map(c=>['/'+c,'/'+a.cmds[0]])))}
export function helpText({dev=false,model=true,colored=false,cols=96,all=false}={}){
 const full=actionsFor({dev,model})
 // 默认给精选那张表（首屏别糊成一张目录）；all=true 才把「只写了代码、界面上看不见」的那些也铺出来。
 const list=all?full:basicActions({dev,model})
 // 菜单体是 ```text 对齐表，不再是一串 Markdown 项目符号：终端里列对齐、扫一眼就能点。
 // 每条只占一行（名字 + 短标签），想看细节就打那条命令本身，出单条卡片。
 const card=commandGrid(list,{cols})
 const foot=[]
 foot.push('想看某条细节，直接打那条命令，比如 /swarm —— 会给一张卡片，写清用法和代价。')
 // 这一行是补上了以前那个坑：群管理、派活、调试那些命令一直都在，只是没进精选表，
 // 结果人能敲、界面上看不见，全靠记忆。现在把正名直接铺出来，看得见才叫「在界面上」。
 const other=full.filter(a=>!list.includes(a))
 if(other.length)foot.push('其余命令（正名在这儿，细节打 /help all，别名敲 / 再 Tab 也补得出来）：'+other.map(a=>'/'+a.cmds[0]).join(' '))
 foot.push('自然语言同样可用：「目标：…」「计划：…」「压缩时保留…」，拍板说「够了」，推进说「继续」。其余内部功能直接跟加菲猫说，它会用 action 工具调用。')
 // 别名不再各占一行：菜单、补全、帮助里只留正名，老名字照旧能敲。
 if(all){
  // 全量表里一条动作只占一格（正名），可用户记忆里的往往是别名——/keep 就是这么被漏掉的。
  // 所以全量视图额外铺一张「正名 ← 别名」索引，谁跟谁是一家一眼能对上。
  foot.push('别名索引（敲哪个都行，表里只列了正名）：')
  for(const a of full){
   if(a.cmds.length<2)continue
   foot.push(`/${a.cmds[0]} ← ${a.cmds.slice(1).map(c=>'/'+c).join(' · ')}（${a.label}）`)
  }
 }else{
  foot.push('老名字照旧能用，不再单独占一行：/steer = /chahua · /fankui = /panel · /yasuo = /compact · /todo = /plan · /context = /settings · /actions = /help · /backup 与 /restore = /config backup|restore')
 }
 foot.push('键位：'+KEYBINDINGS.map(k=>`${k.key} ${k.label}`).join(' · '))
 const tail=foot.flatMap(s=>wrap(s,Math.max(20,cols-2)).map((l,i)=>i?'  '+l:'  '+l))
 return ['```text',...card,'',...tail,'```'].join('\n')
}
// 给模型看的完整功能目录（不含被禁动作），供 action 工具按需调用。
export function aiActionCatalog({dev=false,model=true}={}){
 const byGroup=new Map()
 for(const a of actionsFor({dev,model})){
  if(AI_BLOCKED.has(a.id))continue
  const g=a.group;if(!byGroup.has(g))byGroup.set(g,[])
  const head=`/${a.cmds[0]}${a.args?' '+a.args:''}`
  byGroup.get(g).push(`${head} ${a.label}`)
 }
 return [...byGroup].map(([g,items])=>`【${g}】`+items.join(' · ')).join('\n')
}
// Tab 补全候选：以前只补精选表，于是 /keep、/helper 这些「能敲但补不出来」的命令全靠背。
// 现在按「用户真的能敲的一切」补（dev 专属除外），敲 /ke 就能看见 /keep。
export function completerFor({dev=false,model=true}={}){
 const tokens=actionsFor({dev,model}).flatMap(a=>a.cmds.map(c=>'/'+c))
 return s=>{
  if(!s.startsWith('/')||s.includes(' '))return [[],s]
  const q=s.toLowerCase(),hits=[...new Set(tokens)].filter(t=>t.startsWith(q)).sort((a,b)=>a.length-b.length||a.localeCompare(b))
  if(hits.length===1){const a=byCmd.get(hits[0]);const hint=a?.complete==='file'?' ':'';hits[0]+=hint}
  return [hits,s]
 }
}
// 菜单候选：只列正名，一条动作一行。别名（/steer、/fankui、/yasuo…）照样能敲、能补全，
// 但不再各占一格 —— 四格菜单里一半是“同 /chahua”的复读，纯属浪费。
export function pickerCommands({dev=false,model=true}={}){
 const out={}
 for(const a of basicActions({dev,model}))out[a.cmds[0]]=a.label
 return out
}
export function pickerLabel(cmd,{dev=false}={}){
 if(cmd==='group'){const rooms=arguments[1]?.rooms;return rooms?('回群 '+rooms[0]):'回群'}
 if(cmd==='p')return '私下找加菲猫'
 return byCmd.get('/'+cmd)?.label??cmd
}
// 判断一条输入是不是「#群名」切群快捷方式：只有独占一行、# 后面紧跟群名（无空格、无后续正文）才算。
// 「# 道德经·四十二章」这种 Markdown 标题、多行正文（哪怕第一行是 #标题）都不是命令，必须放行给模型。
export function roomShortcutName(s){
 const t=String(s??'').trim()
 if(!t.startsWith('#'))return null
 if(/[\r\n]/.test(t))return null
 const m=/^#([^\s#]+)$/.exec(t)
 return m?m[1]:null
}
export function routeCtx(){
 // main 中可扩展的上下文：解析 /别名 与 兼容别名
}

// 单一动作注册表：帮助、Tab 补全、菜单候选、键位与兼容别名全部由这里生成。
// main.mjs 只按 action.id 分发，不再在 commands/HELP/picker/dispatch 各维护一套。
export const ACTIONS=[
 {id:'resume',cmds:['resume'],args:'[编号|关键词|del 编号]',label:'恢复会话',group:'日常',help:'/resume 会话选择器：↑↓ 选择、打字筛选、回车恢复、Del 删除；也可 /resume 编号 恢复、/resume del 编号 删除'},
 {id:'branch',cmds:['branch'],args:'[编号|关键词]',label:'回退分叉',group:'对话',help:'/branch（或 Ctrl+B）回退选择器：↑↓ 选某一轮提问、回车从那里分叉新对话，接上之前的上文、丢掉之后的内容，原话填进输入行；/resume 可切回原会话'},
 {id:'read',cmds:['read'],args:'路径',label:'读本地文件',group:'文件',help:'/read 路径 读取并分段展示文件（可 /filter 关键词）',complete:'file'},
 {id:'ask',cmds:['ask'],args:'[审批等级|问题]',label:'审批等级',group:'对话',help:'/ask 打开审批等级选择器（↑↓ 选、Enter 生效，默认自动化）；/ask auto|lax|full|strict 直接切换；/ask 问题 模型单轮问答（需 WK_MODEL）'},
 {id:'chahua',cmds:['chahua','steer'],args:'补充/纠正内容',label:'插话',group:'对话',help:'/chahua 内容（别名 /steer）模型干活中或等你选择时立即插队补充 · 忙时直接打字回车同效 · 面板输入框也可插话'},
 {id:'panel',cmds:['panel','fankui'],args:'[open|url]',label:'网页反馈面板',group:'对话',help:'/panel 打开交互菜单（打开面板/查看地址）· /panel open 直接在浏览器打开 · /panel url 看地址'},
 {id:'feishu',cmds:['feishu'],args:'[status|test|targets|alert on|off|watch on|off|echo on|off|mirror on|off|reflect]',label:'飞书端侧助理',group:'对话',help:'/feishu 打开交互菜单（状态、测试、告警/盯梢/回显/镜像开关、复盘；数字键或↑↓选）· 也可 /feishu watch on|off · 手机发「状态」「复盘」「回看」「盯住」「安静 30」「提醒 20分钟 后 xxx」'},
 {id:'who',cmds:['who'],args:'',label:'谁在忙',group:'任务',help:'/who 当前频道的运行成员与状态'},
 {id:'details',cmds:['details'],args:'',label:'展开或收起活动',group:'界面',help:'/details 展开或收起活动详情'},
 {id:'actions',cmds:['actions'],args:'',label:'消息操作',group:'界面',help:'/actions 消息操作与键位提示'},
 {id:'answer',cmds:['answer'],args:'编号 内容',label:'回答问题',group:'消息',help:'/answer 编号 内容 回答待答卡'},
 {id:'pause',cmds:['pause'],args:'[成员]',label:'歇一会儿',group:'任务',help:'/pause [成员] 暂停输出'},
 {id:'go',cmds:['go'],args:'[成员]',label:'继续工作',group:'任务',help:'/go [成员] 继续输出'},
 {id:'stop',cmds:['stop'],args:'[成员]',label:'停止任务',group:'任务',help:'/stop [成员] 取消任务或指定成员'},
 {id:'p',cmds:['p','aside'],args:'[问题]',label:'私下找助理',group:'日常',help:'/p [问题] 切换私聊；带问题直接私下问，不打断群任务'},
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
 {id:'help',cmds:['help'],args:'',label:'使用说明',group:'日常',help:'/help 当前可用动作（由动作表生成）'},
 {id:'quit',cmds:['quit'],args:'',label:'退出',group:'日常',help:'/quit 退出'},
 {id:'new',cmds:['new'],args:'',label:'新对话',group:'日常',help:'/new 在当前频道开新对话（不丢历史）'},
 {id:'tasks',cmds:['tasks'],args:'',label:'任务列表',group:'任务',help:'/tasks 任务注册表：执行中、暂停、待审批、待答与最近结果'},
 {id:'rooms',cmds:['rooms'],args:'',label:'群与频道',group:'日常',help:'/rooms 列出当前项目持久化的群/频道'},
 {id:'contacts',cmds:['contacts'],args:'',label:'联系人',group:'日常',help:'/contacts 列出 Person/Agent 联系人（持久化）'},
 {id:'files',cmds:['files'],args:'',label:'待发附件',group:'文件',help:'/files 查看已暂存附件'},
 {id:'memory',cmds:['memory'],args:'[status|auto on|off|search 词|remember 域 原话|add|confirm|why|scope|revoke|archive|forget|history|rebuild]',label:'分域记忆',group:'设置',help:'/memory [status|auto on|off|search 词|remember 域 原话|…] 分域长期记忆；用户说「记住…」「以后不要…」「叫我…」时系统自动确认入库，模型补记隐含偏好用 action /memory remember 域 原话，禁止把猜测写成已确认事实'},
 {id:'abilities',cmds:['abilities'],args:'[discover|install|enable|authorize|revoke|upgrade|rollback]',label:'能力与授权',group:'设置',help:'/abilities [discover|install|enable|authorize|revoke|uninstall|upgrade|rollback|get] 统一能力清单与授权'},
 {id:'settings',cmds:['settings'],args:'[set|audit|clear]',label:'设置',group:'设置',help:'/settings 打开上下文交互菜单（开关、触发/目标水位、压缩要求点选改）· 也可 /settings set triggerPct 80 · /settings audit · /settings clear'},
 {id:'access',cmds:['access'],args:'[status|full|chat|readonly|off|allow <id>|deny <id>|remove <id>|block <cmd>|unblock <cmd>|root <目录>|unroot <目录>|list|reset]',label:'访问权限',group:'设置',help:'/access 打开交互菜单（数字键或↑↓选等级、增删白/黑名单、禁用命令、只读目录、恢复默认；默认完全控制）· 也可 /access full|allow <id>|root <目录> 直接改；权限设置仅本地终端可改'},
 {id:'config',cmds:['config'],args:'[get|set|connectors|shortcuts|migrate|backup|verify|restore|cache]',label:'配置与备份',group:'设置',help:'/config [get|set|connectors|shortcuts|migrate|backup|verify|restore|cache] 四分目录、TOML 配置与备份'},
 {id:'context',cmds:['context'],args:'[show|set|rule|rules|clear|layers]',label:'上下文与压缩',group:'设置',help:'/context 打开交互菜单（同 /settings）· 也可 /context set key value|audit|clear'},
 {id:'attach',cmds:['attach'],args:'路径',label:'暂存附件',group:'文件',help:'/attach 路径 暂存附件（/send 才发送）'},
 {id:'preview',cmds:['preview'],args:'编号',label:'预览附件',group:'文件',help:'/preview 编号 本地预览附件'},
 {id:'remove',cmds:['remove'],args:'编号',label:'移除附件',group:'文件',help:'/remove 编号 移除暂存附件'},
 {id:'send',cmds:['send'],args:'要求',label:'发送附件给助理',group:'文件',help:'/send 要求 明确发送已暂存附件'},
 {id:'artifacts',cmds:['artifacts'],args:'[new|show|export|versions|commit|diff|adopt|restore|handoff|handoffs]',label:'成品版本',group:'成品',help:'/artifacts [new|show|export|versions|commit|diff|adopt|restore|handoff|handoffs] 成品版本、差异与交接'},
 {id:'scene',cmds:['scene'],args:'[save|open|restore|branch|results|op|apply|finish|discard|collect|export]',label:'现场与账本',group:'现场',help:'/scene [save|open|restore|branch|results|op|apply|finish|discard|collect|export] 现场与操作账本'},
 {id:'modes',cmds:['modes'],args:'',label:'持续模式会话',group:'持续模式',help:'/modes 列出持续模式会话'},
 {id:'goal',cmds:['goal'],args:'[目标|continue|pause|edit|done|stop]',label:'目标卡',group:'持续模式',help:'/goal 目标 开目标 · /goal 看进度 · /goal continue 连推一批 · /goal done 由你拍板结案 · /goal stop 暂停'},
 {id:'plan',cmds:['plan'],args:'[步骤1|步骤2|top 步骤|move 关键词]',label:'计划与插队',group:'持续模式',help:'/plan 看计划 · /plan 步骤1|步骤2 拆步 · /plan top 千层面 插队置顶 · /plan move 睡觉 重排'},
 {id:'todo',cmds:['todo'],args:'[编号 done|doing|todo|del]',label:'任务列表',group:'持续模式',help:'/todo 看任务列表 · /todo 1 done 勾掉 · /todo 1 del 删除'},
 {id:'compact',cmds:['compact','yasuo'],args:'[压缩要求|set 要求|status]',label:'压缩上下文',group:'持续模式',help:'/yasuo（同 /compact）立即按当前要求压缩本频道上下文 · /yasuo 压缩时保留… 保存要求并立即压缩 · /yasuo set 要求 只存要求 · /yasuo status 看状态'},
 {id:'goal-mod',cmds:['goal-mod'],args:'改|暂停|继续|终止',label:'改目标',group:'持续模式',help:'/goal-mod 改|暂停|继续|终止 修改目标卡'},
 {id:'goal-verdict',cmds:['goal-verdict'],args:'',label:'目标回执',group:'持续模式',help:'/goal-verdict 查看目标 VERDICT 与六项回执'},
 {id:'trace',cmds:['trace'],args:'词',label:'溯源',group:'持续模式',help:'/trace 词 溯源节点'},
 {id:'cli',cmds:['cli'],args:'[list|search|info|install|help|run|preview|status] [名称] [参数…]',label:'外部软件 CLI 调度',group:'能力',help:'/cli search cad · /cli info freecad · /cli install freecad · /cli help freecad · /cli run freecad --json ...'},
 {id:'doctor',cmds:['doctor'],args:'',label:'环境诊断',group:'设置',help:'/doctor 环境与依赖诊断'},
 {id:'backup',cmds:['backup'],args:'目录',label:'整体备份',group:'设置',help:'/backup 目录 SQLite 一致性快照 + 个人世界逐项核对'},
 {id:'restore',cmds:['restore'],args:'目录',label:'恢复到新目录',group:'设置',help:'/restore 目录 恢复到新目录（不覆盖当前现场）'},
 {id:'connect',cmds:['connect'],args:'能力ID',label:'连接能力',group:'能力',help:'/connect 能力ID 连接已启用能力'},
 {id:'disconnect',cmds:['disconnect'],args:'能力ID',label:'断开能力',group:'能力',help:'/disconnect 能力ID 断开连接'},
 {id:'call',cmds:['call'],args:'能力ID 工具 [JSON]',label:'调用工具',group:'能力',help:'/call 能力ID 工具 [JSON参数] 调用已授权工具'},
 {id:'skill',cmds:['skill'],args:'目录 [临时]',label:'加载技能',group:'能力',help:'/skill 目录 [临时] 加载 SKILL.md（发现≠授权）'},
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
export const BASIC=['new','resume','branch','ask','access','goal','plan','todo','chahua','panel','feishu','compact','settings','quit']
export const PRIMARY=BASIC.map(id=>'/'+(ACTIONS.find(a=>a.id===id)?.cmds[0]||id))
const BASIC_ACTIONS=BASIC.map(id=>ACTIONS.find(a=>a.id===id)).filter(Boolean)
// 这些动作不能由模型自行触发：退出/新会话/切频道/启动自主任务/绕过权限审批/交互面板
export const AI_BLOCKED=new Set(['quit','new','resume','branch','p','group','join','ask','access','stop','allow','deny','cards','work','member','help','chahua','panel','feishu'])
export function isDevAllowed(env=process.env){return false}
export function actionsFor({dev=false,model=true}={}){return ACTIONS.filter(a=>(!a.dev||dev)&&(!a.model||model))}
export function basicActions({dev=false,model=true}={}){return BASIC_ACTIONS.filter(a=>(!a.model||model))}
export function lookup(token){return byCmd.get(String(token||'').toLowerCase())??null}
export function canonical(cmd){const a=byCmd.get(String(cmd||'').toLowerCase());return a?'/'+a.cmds[0]:cmd}
export function aliases(){return Object.fromEntries(ACTIONS.flatMap(a=>a.cmds.slice(1).map(c=>['/'+c,'/'+a.cmds[0]])))}
export function helpText({dev=false,model=true,colored=false}={}){
 const list=basicActions({dev,model})
 const lines=['### Weekend 常用指令（输入 / 弹菜单，Tab 补全）']
 for(const a of list){
  const alias=a.cmds.slice(1).map(c=>'/'+c).join(' ')
  lines.push(`- \`/${a.cmds[0]}\` **${a.label}**${alias?`（别名 \`${alias}\`）`:''}：${a.help}`)
 }
 lines.push('自然语言同样可用：「目标：…」「计划：…」「压缩时保留…」，拍板说「够了」，推进说「继续」。')
 lines.push('其余内部功能直接跟助理说，它会用 action 工具调用。')
 lines.push('键位：'+KEYBINDINGS.map(k=>`${k.key} ${k.label}`).join(' · '))
 return lines.join('\n')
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
// Tab 补全候选：只补全基础交互与设置；其余命令仍可手输但不提示。
export function completerFor({dev=false,model=true}={}){
 const tokens=basicActions({dev,model}).flatMap(a=>a.cmds.map(c=>'/'+c))
 return s=>{
  if(!s.startsWith('/')||s.includes(' '))return [[],s]
  const q=s.toLowerCase(),hits=[...new Set(tokens)].filter(t=>t.startsWith(q)).sort((a,b)=>a.length-b.length||a.localeCompare(b))
  if(hits.length===1){const a=byCmd.get(hits[0]);const hint=a?.complete==='file'?' ':'';hits[0]+=hint}
  return [hits,s]
 }
}
// 菜单候选：列出基础交互、Goal/Plan/Todo 与压缩（含别名，方便按 /ya 直接筛出 /yasuo）。
export function pickerCommands({dev=false,model=true}={}){
 const out={}
 for(const a of basicActions({dev,model})){
  for(const c of a.cmds)out[c]=c===a.cmds[0]?a.label:`${a.label}（同 /${a.cmds[0]}）`
 }
 return out
}
export function pickerLabel(cmd,{dev=false}={}){
 if(cmd==='group'){const rooms=arguments[1]?.rooms;return rooms?('回群 '+rooms[0]):'回群'}
 if(cmd==='p')return '私下找助理'
 return byCmd.get('/'+cmd)?.label??cmd
}
export function routeCtx(){
 // main 中可扩展的上下文：解析 /别名 与 兼容别名
}

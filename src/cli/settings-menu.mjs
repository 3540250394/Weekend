// 设置向导菜单表：把纯状态转成可上下键/数字键/搜索选择的菜单项，不碰终端与落盘，可离线单测。
// item.id 是动作令牌，由 main.mjs 统一执行；标题带序号，和 terminal.mjs 的数字快捷键一一对应。
import {ACCESS_LEVELS,ACCESS_SCOPES} from '../security/access-control.mjs'
import {APPROVAL_MODES} from '../security/tool-approval.mjs'

export const ACCESS_FIELDS={
 allowIds:{label:'白名单',addHint:'只允许名单内的 open_id / chat_id 从外部进入',addVerb:'allow',removeVerb:'remove',placeholder:'ou_... 或 oc_...'},
 denyIds:{label:'黑名单',addHint:'名单内的 open_id / chat_id 一律拒绝',addVerb:'deny',removeVerb:'remove',placeholder:'ou_... 或 oc_...'},
 blockedCommands:{label:'禁用命令',addHint:'禁止外部执行的斜杠命令',addVerb:'block',removeVerb:'unblock',placeholder:'/quit'},
 extraRoots:{label:'指定目录',addHint:'仅在「指定目录」档收窄范围时生效；「全范围」档默认整个磁盘可读可写',addVerb:'root',removeVerb:'unroot',placeholder:'D:/work/project'},
}
export const CONTEXT_FIELDS={
 triggerPct:{label:'触发水位',kind:'int',def:80,hint:'自动压缩触发百分比，1–100，须大于目标水位'},
 targetPct:{label:'目标水位',kind:'int',def:60,hint:'压缩后保留百分比，1–100，须小于触发水位'},
 autoCompactPct:{label:'自动压缩水位',kind:'int',def:80,hint:'自动压缩百分比，5–100'},
 softCapTokens:{label:'每轮上限',kind:'int',def:64000,hint:'每轮最多发送多少 token（窗口再大也别全塞进去）；64000 够聊天，长任务可调大，0 表示只按窗口'},
 compactInstruction:{label:'压缩要求',kind:'text',def:'未设',hint:'压缩时优先保留的内容'},
}
const num=(i,title,meta,id)=>({id,title:`${i+1}. ${title}`,meta:meta||'',hay:`${title} ${meta||''} ${id}`})

export function fieldConfig(field){return ACCESS_FIELDS[field]||CONTEXT_FIELDS[field]||null}

export function menuFor(key,ctx={}){
 const acc=ctx.access||{},appr=ctx.approval||'',cx=ctx.context||{},fs=ctx.feishu||{}
 const base={numberKeys:true,hint:'↑↓ 或数字 1–9 选择 · Enter 生效 · 打字筛选 · Esc 返回'}
 const level=ACCESS_LEVELS.find(x=>x.id===acc.level)||ACCESS_LEVELS[0]
 const scope=ACCESS_SCOPES.find(x=>x.id===(acc.scope||'all'))||ACCESS_SCOPES[0]
 const approval=APPROVAL_MODES.find(x=>x.id===appr)||APPROVAL_MODES[0]
 if(key==='root')return {...base,title:'设置 · ↑↓/数字选择',items:[
  num(0,`访问权限：${level.label} · ${scope.label}`,'等级、可访问范围、名单与禁用命令','open:access'),
  num(1,`审批等级：${approval.label}`,'工具调用审批松紧','open:approval'),
  num(2,'上下文与压缩',`触发 ${cx.triggerPct??80}% · 目标 ${cx.targetPct??60}%`,'open:context'),
  num(3,'飞书端侧助理',fs.status?.online?'已连上':'未连上','open:feishu'),
  num(4,'网页反馈面板',fs.feedbackUrl||'查看地址或打开','open:panel'),
 ]}
 if(key==='access')return {...base,title:'访问权限 · ↑↓/数字选择',items:[
  num(0,`访问等级：${level.label}`,level.hint,'open:access.level'),
  num(1,`可访问范围：${scope.label}`,scope.hint,'open:access.scope'),
  ...Object.entries(ACCESS_FIELDS).map(([f,cfg],i)=>num(i+2,`${cfg.label}（${(acc[f]||[]).length} 项）`,cfg.addHint,`open:access.list:${f}`)),
  num(6,'恢复默认（完全控制 · 全范围）','清空名单、禁用命令与指定目录，范围回到全范围','reset:access'),
  num(7,'返回总设置','','back'),
 ]}
 if(key==='access.level')return {...base,title:'访问等级 · ↑↓/数字选择',items:ACCESS_LEVELS.map((l,i)=>
  num(i,`${l.label}${l.id===acc.level?'  ← 当前':''}`,l.hint,`set:level:${l.id}`))}
 if(key==='access.scope')return {...base,title:'可访问范围 · ↑↓/数字选择',items:ACCESS_SCOPES.map((s,i)=>
  num(i,`${s.label}${s.id===(acc.scope||'all')?'  ← 当前':''}`,s.hint,`set:scope:${s.id}`))}
 if(key==='approval')return {...base,title:'审批等级 · ↑↓/数字选择',items:APPROVAL_MODES.map((m,i)=>
  num(i,`${m.label}${m.id===appr?'  ← 当前':''}`,m.hint,`set:approval:${m.id}`))}
 if(key.startsWith('access.list:')){
  const field=key.slice('access.list:'.length),cfg=ACCESS_FIELDS[field]
  if(!cfg)return null
  const vals=acc[field]||[]
  return {...base,title:`${cfg.label} · ↑↓/数字选择`,items:[
   num(0,'＋ 添加新项',cfg.addHint,`add:access:${field}`),
   ...vals.map((v,i)=>num(i+1,`− 删除 ${v}`,'Enter 删除',`remove:access:${field}:${v}`)),
   num(vals.length+1,'返回访问权限','','back'),
  ]}
 }
 if(key.startsWith('access.input:')){
  const field=key.slice('access.input:'.length),cfg=ACCESS_FIELDS[field]
  if(!cfg)return null
  return {...base,freeInput:true,placeholder:cfg.placeholder,
   title:`添加${cfg.label} · 直接输入`,hint:'直接输入内容 · Enter 确认 · Esc 返回',items:[]}
 }
 if(key==='context'){
  // 编号跟着字段数走，加一项不用再手改后面那几个数字（否则数字键会和看到的序号错位）
  const fields=Object.entries(CONTEXT_FIELDS)
  const n=fields.length+2
  return {...base,title:'上下文与压缩 · ↑↓/数字选择',items:[
  num(0,`上下文压缩：${cx.enabled===false?'关':'开'}`,'开关自动压缩总闸','toggle:context:enabled'),
  num(1,`自动压缩：${cx.autoCompact===false?'关':'开'}`,'达到水位自动压缩','toggle:context:autoCompact'),
  ...fields.map(([f,cfg],i)=>num(i+2,`${cfg.label}（${cx[f]??cfg.def??''}）`,cfg.hint,`open:context.input:${f}`)),
  num(n,'查看当前设置与规则','','context.show'),
  num(n+1,'查看压缩记录','','context.audit'),
  num(n+2,'清除频道临时规则','','context.clear'),
  num(n+3,'返回总设置','','back'),
 ]}}
 if(key.startsWith('context.input:')){
  const field=key.slice('context.input:'.length),cfg=CONTEXT_FIELDS[field]
  if(!cfg)return null
  return {...base,freeInput:true,placeholder:cfg.kind==='int'?'输入整数':'输入压缩要求文字',
   title:`设置${cfg.label} · 直接输入`,hint:cfg.hint+' · Enter 确认 · Esc 返回',items:[]}
 }
 if(key==='feishu')return {...base,title:'飞书手机对话 · ↑↓/数字选择',items:[
  num(0,'查看飞书连接状态','只看连接与访问权限','feishu.status'),
  num(1,'发一条测试消息','确认手机能收到','feishu.test'),
  num(2,'查看记住的会话','群与用户 open_id','feishu.targets'),
  num(3,'返回总设置','','back'),
 ]}
 if(key==='panel')return {...base,title:'网页反馈面板 · ↑↓/数字选择',items:[
  num(0,'在浏览器打开面板','实时抢答与插话','panel.open'),
  num(1,'查看面板地址','显示 URL','panel.url'),
  num(2,'返回总设置','','back'),
 ]}
 return null
}

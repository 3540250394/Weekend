// 访问权限：管外部入口（飞书 / 网页）能进哪些人、能做什么；本地终端永远完全控制，防止把自己锁在外面。
// 默认 full（完全控制）：不设白名单、不禁用命令、外部入口全开，装上去不改变现有用法。
// 纯逻辑 + 明确落盘，不碰终端界面，可离线单测。
import {readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs'
import {dirname} from 'node:path'

export const ACCESS_LEVELS=[
 {id:'full',label:'完全控制（默认）',hint:'终端、飞书、网页全开，所有对话与命令放行'},
 {id:'chat',label:'仅对话',hint:'外部只可提问与插话，禁斜杠命令与权限变更'},
 {id:'readonly',label:'只读',hint:'外部只可状态、复盘、回看与帮助，禁提问与干活'},
 {id:'off',label:'关闭外部',hint:'飞书与网页一律拒绝，只有本地终端可用'},
]
// 可访问范围：管工具能碰哪些路径。默认全范围（整个磁盘），可选只碰指定目录或只碰 Weekend 工作目录。
// 三档都绕不开硬禁区（系统目录、凭据、密钥、隐藏项），那层在 tools.mjs 里，这里只管选档。
export const ACCESS_SCOPES=[
 {id:'all',label:'全范围（默认）',hint:'整个磁盘可读可写，只挡系统目录与凭据'},
 {id:'custom',label:'指定目录',hint:'工作目录 + 你列的目录，可读可写'},
 {id:'project',label:'仅 Weekend 目录',hint:'只动工作目录，外面一律拒绝'},
]
export const DEFAULT_SCOPE='all'
const SCOPE_ALIASES={全范围:'all',全部:'all',全盘:'all',整机:'all',all:'all',指定:'custom',自定义:'custom',指定目录:'custom',custom:'custom',工程:'project',项目:'project',weekend:'project',weekend目录:'project','仅weekend':'project',project:'project'}
export function normaliseScope(x){
 const s=String(x??'').trim().toLowerCase().replace(/[\s_·—]/g,'')
 if(!s)return null
 if(ACCESS_SCOPES.some(v=>v.id===s))return s
 if(SCOPE_ALIASES[s])return SCOPE_ALIASES[s]
 for(const [k,v] of Object.entries(SCOPE_ALIASES))if(s.includes(k))return v
 return null
}
export const DEFAULT_ACCESS={level:'full',scope:DEFAULT_SCOPE,allowIds:[],denyIds:[],blockedCommands:[],extraRoots:[]}
const ALIASES={完全控制:'full',全开:'full',全部放行:'full',仅对话:'chat',只对话:'chat',只读:'readonly',关闭外部:'off',关闭:'off',禁用:'off',默认:'full'}
const READONLY_CMDS=/^(状态|现在怎样|怎么样了|盯一下|报一下|情况|进度|status|watch|复盘|反思|小结|总结|回顾|reflect|digest|回看|以前的复盘|翻记录|history|log|帮助|用法|能干什么|help|\?|？)$/i

export function normaliseLevel(x){
 const s=String(x??'').trim().toLowerCase()
 if(!s)return null
 if(/^\d+$/.test(s))return ACCESS_LEVELS[Number(s)-1]?.id||null
 if(ACCESS_LEVELS.some(l=>l.id===s))return s
 if(ALIASES[s])return ALIASES[s]
 for(const [k,v] of Object.entries(ALIASES))if(s.includes(k))return v
 return null
}
export function loadAccess(file){
 try{
  const raw=JSON.parse(readFileSync(file,'utf8'))
  if(!raw||typeof raw!=='object')return {...DEFAULT_ACCESS}
  const uniq=a=>[...new Set((Array.isArray(a)?a:[]).map(x=>String(x).trim()).filter(Boolean))]
  return {
   level:normaliseLevel(raw.level)||DEFAULT_ACCESS.level,
   scope:normaliseScope(raw.scope)||DEFAULT_SCOPE,
   allowIds:uniq(raw.allowIds),
   denyIds:uniq(raw.denyIds),
   blockedCommands:uniq(raw.blockedCommands).map(c=>c.startsWith('/')?c:'/'+c),
   extraRoots:uniq(raw.extraRoots),
  }
 }catch{return {...DEFAULT_ACCESS,allowIds:[],denyIds:[],blockedCommands:[],extraRoots:[]}}
}
export function saveAccess(file,cfg){
 try{
  mkdirSync(dirname(file),{recursive:true})
  const tmp=file+'.tmp'
  writeFileSync(tmp,JSON.stringify(cfg,null,2),'utf8')
  renameSync(tmp,file)
  return true
 }catch{return false}
}
const normCmd=c=>{
 const s=String(c??'').trim().toLowerCase()
 return s?s.startsWith('/')?s:'/'+s:''
}
// 返回 {ok,reason}。command 为已经解析出的斜杠命令，text 为原始输入。
export function checkAccess(cfg,{source='terminal',id='',chatId='',text='',command=''}={}){
 const c={...DEFAULT_ACCESS,...(cfg||{})}
 const cmd=normCmd(command||(/^\/[^\s]+/.exec(String(text||'').trim())?.[0]||''))
 if(cmd&&c.blockedCommands.includes(cmd))return {ok:false,reason:`命令 ${cmd} 已被禁用`}
 if(source==='terminal')return {ok:true}
 const level=ACCESS_LEVELS.find(l=>l.id===c.level)||ACCESS_LEVELS[0]
 if(!level.id||level.id==='off')return {ok:false,reason:'外部访问已关闭，只有本地终端可用'}
 const ids=[String(id||''),String(chatId||'')].filter(Boolean)
 if(ids.some(x=>c.denyIds.includes(x)))return {ok:false,reason:'当前会话在访问黑名单里'}
 if(source==='feishu'&&c.allowIds.length&&!ids.some(x=>c.allowIds.includes(x)))
  return {ok:false,reason:'当前会话不在访问白名单里'}
 if(level.id==='chat'&&cmd)return {ok:false,reason:'当前为「仅对话」，外部禁止斜杠命令'}
 if(level.id==='readonly'){
  if(cmd||!READONLY_CMDS.test(String(text||'').trim()))return {ok:false,reason:'当前为「只读」，外部只可查看状态、复盘与帮助'}
 }
 return {ok:true}
}
export function renderAccess(cfg){
 const c={...DEFAULT_ACCESS,...(cfg||{})}
 const l=ACCESS_LEVELS.find(x=>x.id===c.level)||ACCESS_LEVELS[0]
 const s=ACCESS_SCOPES.find(x=>x.id===c.scope)||ACCESS_SCOPES[0]
 const 范围=s.id==='all'?'整个磁盘':s.id==='project'?'仅 Weekend 工作目录':(c.extraRoots.length?`工作目录 + ${c.extraRoots.join('、')}`:'工作目录（还没列指定目录）')
 return [
  `── 访问权限：${l.label}`,
  `· 等级 ${c.level} · ${l.hint} · 本地终端永远完全控制`,
  `· 可访问范围：${s.label} → ${范围}`,
  `· 白名单：${c.allowIds.length?c.allowIds.join('、'):'未设（不限制）'}`,
  `· 黑名单：${c.denyIds.length?c.denyIds.join('、'):'无'}`,
  `· 禁用命令：${c.blockedCommands.length?c.blockedCommands.join('、'):'无'}`,
  `· 指定目录：${c.extraRoots.length?c.extraRoots.join('、'):'无'}`,
  '交互菜单：输入 /access（数字键 / ↑↓ / Enter 点选，Esc 返回）· 也可 /access full|scope all|custom|project|root <目录>',
 ].join('\n')
}
export function applyAccessArg(cfg,arg=''){
 const cur={...DEFAULT_ACCESS,...(cfg||{}),allowIds:[...(cfg?.allowIds||[])],denyIds:[...(cfg?.denyIds||[])],blockedCommands:[...(cfg?.blockedCommands||[])],extraRoots:[...(cfg?.extraRoots||[])]}
 const s=String(arg||'').trim()
 if(!s||/^status$/i.test(s))return {cfg:cur,message:renderAccess(cur),changed:false}
 const [op,...tail]=s.split(/\s+/),v=tail.join(' ').trim()
 // /access scope [档位]：不带参数就轮换，带了就指定
 if(op==='scope'||op==='范围'||op==='where'){
  const want=v?normaliseScope(v):null
  if(v&&!want)return {cfg:cur,message:'范围只能选：all（全范围）· custom（指定目录）· project（仅 Weekend 目录）喵',changed:false}
  const idx=ACCESS_SCOPES.findIndex(x=>x.id===cur.scope)
  const nextScope=want||ACCESS_SCOPES[(idx+1)%ACCESS_SCOPES.length].id
  const sc=ACCESS_SCOPES.find(x=>x.id===nextScope)
  const next={...cur,scope:nextScope}
  return {cfg:next,message:`可访问范围已切换：${sc.label} · ${sc.hint} · 输入 /access 看全部设置喵`,changed:true}
 }
 const level=normaliseLevel(s)
 if(level&&!v){
  const next={...cur,level}
  const l=ACCESS_LEVELS.find(x=>x.id===level)
  return {cfg:next,message:`已切换访问等级：${l.label} · 输入 /access 打开交互菜单喵`,changed:true}
 }
 if(op==='list')return {cfg:cur,message:renderAccess(cur),changed:false}
 if(op==='reset')return {cfg:{...DEFAULT_ACCESS,allowIds:[],denyIds:[],blockedCommands:[],extraRoots:[]},message:`访问权限已恢复默认：完全控制 · 可访问范围 ${ACCESS_SCOPES[0].label}喵`,changed:true}
 if((op==='allow'||op==='deny'||op==='remove'||op==='unallow')&&v){
  const next={...cur,allowIds:[...cur.allowIds],denyIds:[...cur.denyIds]}
  if(op==='allow'){next.allowIds.push(v);next.denyIds=next.denyIds.filter(x=>x!==v)}
  else if(op==='deny'){next.denyIds.push(v);next.allowIds=next.allowIds.filter(x=>x!==v)}
  else{next.allowIds=next.allowIds.filter(x=>x!==v);next.denyIds=next.denyIds.filter(x=>x!==v)}
  next.allowIds=[...new Set(next.allowIds)];next.denyIds=[...new Set(next.denyIds)]
  const verb={allow:'已加入白名单',deny:'已加入黑名单',remove:'已移出名单',unallow:'已移出白名单'}[op]
  return {cfg:next,message:`${verb}：${v} · 白名单 ${next.allowIds.length} / 黑名单 ${next.denyIds.length} · /access 打开交互菜单喵`,changed:true}
 }
 if((op==='block'||op==='unblock')&&v){
  const cmd=normCmd(v)
  if(!cmd)return {cfg:cur,message:'用法：/access block /quit 或 /access unblock /quit',changed:false}
  const blockedCommands=op==='block'?[...new Set([...cur.blockedCommands,cmd])]:cur.blockedCommands.filter(x=>x!==cmd)
  const next={...cur,blockedCommands}
  return {cfg:next,message:`${op==='block'?'已禁用':'已解禁'}命令 ${cmd} · /access 打开交互菜单喵`,changed:true}
 }
 if((op==='root'||op==='unroot')&&v){
  const dir=v.replace(/^["']|["']$/g,'').replace(/[\\/]+$/,'')
  const extraRoots=op==='root'?[...new Set([...cur.extraRoots,dir])]:cur.extraRoots.filter(x=>x!==dir)
  // 列了指定目录就自动切到「指定目录」档，不然用户会以为加了却还是只碰工作目录
  const next={...cur,extraRoots,scope:op==='root'?(cur.scope==='project'?'custom':cur.scope):(cur.scope!=='all'&&!extraRoots.length?'project':cur.scope)}
  return {cfg:next,message:`${op==='root'?'已添加':'已移除'}指定目录：${dir} · 范围 ${ACCESS_SCOPES.find(x=>x.id===next.scope).label} · /access 打开交互菜单喵`,changed:true}
 }
 return {cfg:cur,message:'输入 /access 打开交互菜单喵 · '+renderAccess(cur).split('\n').pop(),changed:false}
}

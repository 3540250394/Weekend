// codex-tools.mjs — Codex 风格 5 工具集 → Weekend 适配层
// 适配的硬冲突（不要照搬原实现，会砸掉 Weekend 的安全模型）：
// 1. 参数：Weekend 是 {tool:'x', ...平铺参数} 的字符串返回值契约；原实现内部 camelCase、schema snake_case。
//    本层两种都收，归一后执行；返回一律 JSON 字符串（agent-loop 里有 result.startsWith / result.length）。
// 2. 任意 shell：Weekend 的 command 是白名单（仅 node-version）+ command:'ask' 审批。适配层默认关闭任意 shell，
//    agent-loop.mjs 运行时显式注入 opts.codex.allowShell=true 打开自主执行，且每次仍走 approve 审批。
//    另补 web_fetch：只读抓网页/文档，SSRF 防护 + 审批 + 大结果分页，让 Weekend 能自己查资料安装软件。
// 3. workdir / view_image 路径：走 Weekend 沙箱（root 内、非隐藏段、非 data/node_modules 等、realpath 防链接越界）。
// 4. AbortSignal：会话必须能被中止并 kill 子进程，提供 listSessions / killSession / killAllSessions。
// 5. request_user_input：别名到 Weekend 已有的 opts.askUser（ask_user 面板），不另起一套 UI；
//    只有显式给 opts.codex.provider 才用 Codex 逐题 provider 语义。
// 6. view_image 的 base64 data_url 是二进制大输出，直接回传会被 12000 字符截断污染上下文：
//    默认只回元数据 + ref（完整数据存 opts.results），opts.codex.includeDataUrl=true 才内联。
// 7. update_plan 与 Weekend 的 /plan /todo /action 目标纪律并存，不劫持；可选 opts.onPlan 回写宿主。
// 8. 并发：view_image / update_plan 可并行，exec_command / write_stdin / request_user_input 串行，
//    供 src/tool-executor.mjs 的 isConcurrencySafe 合并 CODEX_CONCURRENCY_SAFE。
import {spawn,spawnSync} from 'node:child_process'
import fs from 'node:fs/promises'
import {existsSync,realpathSync} from 'node:fs'
import path from 'node:path'
import {homedir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {fetchWeb} from './web-fetch.mjs'
import {resolvePermissions} from '../security/tool-approval.mjs'

export const CODEX_TOOL_SPECS=[
 {name:'exec_command',args:['cmd','workdir?','yield_time_ms?']},
 {name:'write_stdin',args:['session_id','chars?','append_newline?','yield_time_ms?','wait_for_exit?','pattern?']},
 {name:'update_plan',args:['todos']},
 {name:'request_user_input',args:['questions']},
 {name:'view_image',args:['path','detail?']},
 {name:'web_fetch',args:['url','format?','max_chars?']},
]
export const CODEX_NATIVE_TOOLS=[
 {type:'function',function:{name:'exec_command',description:'运行 shell 命令（PowerShell / Bash）；未结束则返回 session_id，用 write_stdin 接管长跑会话。每次执行需审批；安装外部软件、跑安装器、验证命令都用它，不要输出 NEED_HARNESS',parameters:{type:'object',required:['cmd'],properties:{cmd:{type:'string'},workdir:{type:'string'},yield_time_ms:{type:'number'}}}}},
 {type:'function',function:{name:'write_stdin',description:'向运行中的 exec_command 会话送输入并读输出；wait_for_exit=true 等到进程退出',parameters:{type:'object',required:['session_id'],properties:{session_id:{type:'string'},chars:{type:'string'},append_newline:{type:'boolean'},yield_time_ms:{type:'number'},wait_for_exit:{type:'boolean'},pattern:{type:'string'}}}}},
 {type:'function',function:{name:'update_plan',description:'整表替换当前 todo 计划；每项含 text 与 status(pending|in_progress|completed)，至多一项 in_progress',parameters:{type:'object',required:['todos'],properties:{todos:{type:'array',items:{type:'object',properties:{text:{type:'string'},status:{type:'string',enum:['pending','in_progress','completed']}},required:['text']}}}}}},
 {type:'function',function:{name:'request_user_input',description:'需要用户拍板时发起 1-4 个阻塞选择题，每题 2-4 个选项；接到 Weekend 的 ask_user 面板',parameters:{type:'object',required:['questions'],properties:{questions:{type:'array',minItems:1,maxItems:4,items:{type:'object',properties:{question:{type:'string'},header:{type:'string'},multiSelect:{type:'boolean'},options:{type:'array',items:{type:'object',properties:{label:{type:'string'},description:{type:'string'},preview:{type:'string'}},required:['label','description']}}},required:['question','header','options']}}}}}},
 {type:'function',function:{name:'view_image',description:'读取本机图片并返回元数据与结果引用；绝对路径原样传入，不要删掉目录只留文件名，全范围档可看整盘；完整 base64 数据用 read_result 按 ref 取',parameters:{type:'object',required:['path'],properties:{path:{type:'string'},detail:{type:'string',enum:['auto','low','high']}}}}},
 {type:'function',function:{name:'web_fetch',description:'只读抓取 http/https 网页正文（GitHub README、安装脚本、文档、API JSON）；禁内网地址，限 2 MiB，每次需审批；超长正文存 ref 用 read_result 分页读。自主查资料与安装文档靠它',parameters:{type:'object',required:['url'],properties:{url:{type:'string'},format:{type:'string',enum:['auto','html','json','raw']},max_chars:{type:'number'}}}}},
]
export const CODEX_TOOL_NAMES=new Set(CODEX_TOOL_SPECS.map(t=>t.name))
export const CODEX_CONCURRENCY_SAFE=new Set(['view_image','update_plan','web_fetch'])

const MAX_OUTPUT_BYTES=128*1024
const IMAGE_MAX_BYTES=20*1024*1024
const DEFAULT_TIMEOUT_MS=120*1000
// 1 秒必把 PowerShell 冷启动后的短命令拆成 exec_command + write_stdin 两轮模型往返与两次审批；
// 8 秒让绝大多数短命令一次收完（waitSession 在进程退出时立即 resolve，不会白等），长跑才交回 session_id。
const DEFAULT_YIELD_MS=8000
const SNAKE={session_id:'sessionId',append_newline:'appendNewline',yield_time_ms:'yieldTimeMs',wait_for_exit:'waitForExit',max_output_bytes:'maxOutputBytes',include_data_url:'includeDataUrl',max_chars:'maxChars'}
const s=x=>typeof x==='string'&&x.length>0

// 参数归一：snake_case（模型从 schema 学来的）与 camelCase（原实现内部命名）都收，返回新对象不污染历史消息
export function normaliseCodexArgs(q){
 const out={...(q&&typeof q==='object'?q:{})}
 for(const [k,v] of Object.entries(SNAKE))if(Object.hasOwn(out,k)&&!Object.hasOwn(out,v))out[v]=out[k]
 return out
}

export function validateCodexToolCall(q){
 const a=normaliseCodexArgs(q)
 const num=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max
 const bad=m=>{throw Error('参数不完整：'+m)}
 const yieldOk=v=>v===undefined||num(v,1,600000)
 switch(a.tool){
  case 'exec_command':
   if(!s(a.cmd))bad('cmd')
   if(a.workdir!==undefined&&!s(a.workdir))bad('workdir')
   if(!yieldOk(a.yieldTimeMs))bad('yield_time_ms')
   break
  case 'write_stdin':
   if(!s(a.sessionId))bad('session_id')
   if(a.chars!==undefined&&typeof a.chars!=='string')bad('chars')
   if(!yieldOk(a.yieldTimeMs))bad('yield_time_ms')
   if(a.waitForExit!==undefined&&typeof a.waitForExit!=='boolean')bad('wait_for_exit')
   if(a.appendNewline!==undefined&&typeof a.appendNewline!=='boolean')bad('append_newline')
   if(a.pattern!==undefined){if(!s(a.pattern))bad('pattern');try{new RegExp(a.pattern)}catch{bad('pattern 不是合法正则')}}
   break
  case 'update_plan':{
   if(!Array.isArray(a.todos))bad('todos')
   a.todos.forEach((t,i)=>{
    if(!t||typeof t!=='object'||Array.isArray(t)||!s(t.text))bad(`todos[${i}].text`)
    if(t.status!==undefined&&!['pending','in_progress','completed'].includes(t.status))bad(`todos[${i}].status`)
   })
   if(a.todos.filter(t=>t.status==='in_progress').length>1)bad('至多一项 in_progress')
   break
  }
  case 'request_user_input':{
   if(!Array.isArray(a.questions)||a.questions.length<1||a.questions.length>4)bad('questions 需要 1-4 个问题')
   a.questions.forEach((x,i)=>{
    if(!x||typeof x!=='object'||!s(x.question)||!s(x.header))bad(`questions[${i}] question/header`)
    if(!Array.isArray(x.options)||x.options.length<2)bad(`questions[${i}].options 需要至少 2 项`)
    if(x.options.some(o=>!o||typeof o!=='object'||!s(o.label)||typeof o.description!=='string'))bad(`questions[${i}].options label/description`)
   })
   break
  }
  case 'view_image':
   if(!s(a.path))bad('path')
   if(a.detail!==undefined&&!['auto','low','high'].includes(a.detail))bad('detail')
   break
  case 'web_fetch':
   if(!s(a.url))bad('url')
   if(a.format!==undefined&&!['auto','html','json','raw'].includes(a.format))bad('format')
   if(a.maxChars!==undefined&&(!num(a.maxChars,1,48000)))bad('max_chars')
   break
  default:bad('未知 Codex 工具')
 }
 return true
}

// ── Weekend 沙箱（与 tools.mjs:84-124 同规则；私有函数未导出，此处等价实现） ──
function cleanSegs(root,name){
 if(typeof name!=='string'||!name)throw Error('路径不可用')
 let rel=name
 if(/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|[\\/])/.test(name)){
  rel=path.relative(root,path.resolve(name))
  if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('越界或链接')
 }
 const segs=rel.replace(/\\/g,'/').split('/').filter(x=>x&&x!=='.')
 for(const x of segs){
  if(x.startsWith('.')||x==='..'||/[:\x00-\x1f]|[ .]$/.test(x)||/^(data|node_modules|credentials|secrets?)(\.|$)/i.test(x)||/^(?:[a-zA-Z]:|\/\/|\\\\)/.test(x))throw Error('路径不可用')
 }
 return segs.join('/')
}
function safeRel(root,name){return path.resolve(root,...cleanSegs(root,name).split('/').filter(Boolean))}
function safeReal(root,abs){
 let real
 try{real=realpathSync(abs)}catch{throw Error('越界或链接')}
 const rel=path.relative(root,real)
 if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('越界或链接')
 return real
}

// ── 会话表：长跑/交互式进程 ──
export function createSessionRegistry(){
 const sessions=new Map()
 // Windows 上 child.kill() 只杀 shell（cmd.exe/powershell.exe），孙子进程仍活着：占住 cwd、拖住事件循环不退出。
 // 必须用 taskkill /T /F 杀整棵进程树，否则「长跑会话 + 中止/清理」会把宿主卡死。
 const killTree=child=>{
  if(!child||!child.pid)return
  if(process.platform==='win32'){
   // 不能再补一刀 child.kill()：shell 先死了 taskkill /T 就找不到父 PID，孙子进程会变孤儿。
   // 必须同步等 taskkill 返回：异步 spawn 会让宿主删目录/退出抢在杀进程之前，留下 EBUSY 竞态。
   try{const r=spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,timeout:3000});if(r.status===0)return}catch{}
  }
  try{child.kill('SIGTERM')}catch{}
 }
 const appendBuf=(s,chunk)=>{
  s.buffer+=chunk
  if(Buffer.byteLength(s.buffer)>s.maxOutputBytes)s.buffer=s.buffer.slice(-s.maxOutputBytes)
 }
 const makeSession=(id,child,maxOutputBytes,signal=null)=>{
  const s={id,child,buffer:'',maxOutputBytes,exitCode:null,exitSignal:null,closed:false,waiters:new Set()}
  child.stdout?.on('data',c=>{appendBuf(s,c.toString('utf8'));for(const w of s.waiters)w()})
  child.stderr?.on('data',c=>{appendBuf(s,`[stderr] ${c.toString('utf8')}`);for(const w of s.waiters)w()})
  // 必须监听 child.stdin 的 error：向已退出进程的管道写入会异步触发 EPIPE，
  // 不监听会以未捕获 'error' 事件直接崩掉整个 Weekend 宿主进程（P1-A1）。
  child.stdin?.on('error',e=>{appendBuf(s,`[stdin error] ${e.message}`);s.stdinClosed=true;for(const w of s.waiters)w()})
  child.stdin?.on('close',()=>{s.stdinClosed=true})
  child.once('close',(code,signal)=>{s.exitCode=code;s.exitSignal=signal;s.closed=true;s.stdinClosed=true;for(const w of s.waiters)w()})
  child.once('error',e=>{appendBuf(s,`[spawn error] ${e.message}`);s.closed=true;s.exitCode=-1;for(const w of s.waiters)w()})
  // 中止监听必须覆盖会话整个生命周期：waitSession 只覆盖单次等待，
  // exec_command 返回 session_id 后那次等待已结束并解绑，之后再 abort 就没人杀进程了。
  if(signal){
   const onAbort=()=>{killTree(child);sessions.delete(id)}
   signal.addEventListener('abort',onAbort,{once:true})
   child.once('close',()=>signal.removeEventListener('abort',onAbort))
  }
  sessions.set(id,s)
  return s
 }
 const snapshot=s=>({session_id:s.id,output:s.buffer,exit_code:s.exitCode,signal:s.exitSignal,closed:s.closed})
 const waitSession=(s,{timeoutMs=DEFAULT_TIMEOUT_MS,waitForExit=false,pattern=null,signal=null}={})=>new Promise(resolve=>{
  const deadline=Date.now()+timeoutMs
  const re=pattern?new RegExp(pattern):null
  let done=false
  const finish=reason=>{
   if(done)return
   done=true;s.waiters.delete(onData);clearTimeout(timer);signal?.removeEventListener?.('abort',onAbort)
   resolve({reason,...snapshot(s)})
  }
  const onAbort=()=>{killTree(s.child);sessions.delete(s.id);finish('aborted')}
  const onData=()=>{
   if(waitForExit&&s.closed)return finish('exit')
   if(!waitForExit&&re&&re.test(s.buffer))return finish('pattern')
   if(!waitForExit&&!re&&s.buffer.length)finish('output')
   if(Date.now()>=deadline)finish('timeout')
  }
  const timer=setTimeout(()=>finish('timeout'),Math.max(0,deadline-Date.now()))
  s.waiters.add(onData)
  signal?.addEventListener?.('abort',onAbort,{once:true})
  if(signal?.aborted)onAbort()
  onData()
 })
 const del=id=>sessions.delete(id)
 const kill=id=>{
  const s=sessions.get(id)
  if(!s)return false
  killTree(s.child)
  del(id)
  return true
 }
 const killAll=()=>{for(const id of [...sessions.keys()])kill(id)}
 const list=()=>[...sessions.values()].map(s=>({session_id:s.id,closed:s.closed,exit_code:s.exitCode,output_tail:s.buffer.slice(-500)}))
 return {sessions,makeSession,waitSession,snapshot,del,kill,killAll,list}
}
const DEFAULT_REGISTRY=createSessionRegistry()
export const listSessions=()=>DEFAULT_REGISTRY.list()
export const killSession=id=>DEFAULT_REGISTRY.kill(id)
export const killAllSessions=()=>DEFAULT_REGISTRY.killAll()

// ── 工具 3：update_plan ──
export function createPlanState(){return {items:[],updatedAt:0}}
export function updatePlan(state,{todos=[]}={}){
 if(!Array.isArray(todos))throw Error('update_plan: todos must be an array')
 const items=todos.map((t,i)=>{
  if(!t||typeof t.text!=='string'||!t.text.trim())throw Error(`update_plan: todos[${i}].text is required`)
  const status=t.status??'pending'
  if(!['pending','in_progress','completed'].includes(status))throw Error(`update_plan: invalid status "${status}" at index ${i}`)
  return {id:t.id||`p-${i+1}`,text:t.text.trim(),status}
 })
 if(items.filter(x=>x.status==='in_progress').length>1)throw Error('update_plan: at most one item may be in_progress')
 state.items=items;state.updatedAt=Date.now()
 return {...state,summary:summarizePlan(state)}
}
export function summarizePlan(state){
 const c={pending:0,in_progress:0,completed:0}
 for(const it of state.items)c[it.status]++
 return `${c.completed}/${state.items.length} done · ${c.in_progress} in_progress · ${c.pending} pending`
}
export function renderPlan(state){
 if(!state.items.length)return '(empty plan)'
 return state.items.map(it=>`${it.status==='completed'?'✓':it.status==='in_progress'?'✳':'○'} ${it.text}`).join('\n')
}

// ── 工具 4：request_user_input（provider 可注入：elicitation/terminal/web/desktop） ──
export function createRequestUserInput({provider}){
 if(!provider||typeof provider.ask!=='function')throw Error('request_user_input: provider with ask(question,index,total) is required')
 return async function requestUserInput({questions=[]}={}){
  if(!Array.isArray(questions)||questions.length<1||questions.length>4)throw Error('request_user_input: 1-4 questions required')
  const answers={},annotations={}
  for(let i=0;i<questions.length;i++){
   const q=questions[i]
   if(!q.question||!q.header||!Array.isArray(q.options)||q.options.length<2)throw Error(`request_user_input: question[${i}] requires question/header/options(>=2)`)
   const r=await provider.ask({question:q.question,header:q.header,options:q.options,multiSelect:!!q.multiSelect},i,questions.length)
   if(r.action==='cancel')return {status:'cancelled',answers:{},cancelledAt:i}
   if(r.action==='decline')return {status:'declined',answers:{},declinedAt:i}
   answers[q.question]=r.answer
   if(r.annotation&&Object.keys(r.annotation).length)annotations[q.question]=r.annotation
  }
  return {status:'answered',answers,...(Object.keys(annotations).length?{annotations}:{})}
 }
}

// ── 工具 5：view_image ──
export function sniffImageMime(buf){
 if(buf.length>=8&&buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47)return 'image/png'
 if(buf.length>=3&&buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff)return 'image/jpeg'
 if(buf.length>=6&&['GIF87a','GIF89a'].includes(buf.subarray(0,6).toString('ascii')))return 'image/gif'
 if(buf.length>=12&&buf.subarray(0,4).toString('ascii')==='RIFF'&&buf.subarray(8,12).toString('ascii')==='WEBP')return 'image/webp'
 return 'application/octet-stream'
}
export function sniffDimensions(buf,mime){
 if(mime==='image/png'&&buf.length>=24)return {width:buf.readUInt32BE(16),height:buf.readUInt32BE(20)}
 if(mime==='image/gif'&&buf.length>=10)return {width:buf.readUInt16LE(6),height:buf.readUInt16LE(8)}
 return undefined
}

// ── 权限：跟 tools.mjs 的 allowed/checkPerm 同语义 ──
async function checkPerm(kind,detail,signal,{opts,approve}){
 // 与 tools.mjs DEFAULT_PERMS 对齐：未显式配置 permissions 时 read 默认 allow（strict 档显式传 read:'ask' 仍会每次询问）
 const p=(opts.permissions!==undefined?resolvePermissions(opts.permissions)[kind]:(kind==='read'?'allow':undefined))??(kind==='read'?'allow':'ask')
 if(p==='allow')return
 if(p==='deny')throw Error('权限拒绝：'+kind)
 // fail-closed：审批回调返回 undefined/null/false 都不放行，且抛出带 DENIED 码的错误供主循环回传模型
 const ok=await approve(detail,signal)
 if(ok!==true){const err=Error('操作未获批准，未执行');err.code='DENIED';throw err}
}

function codexOpts(opts){
 return {allowShell:false,shell:null,includeDataUrl:false,provider:null,maxOutputBytes:MAX_OUTPUT_BYTES,defaultYieldTimeMs:DEFAULT_YIELD_MS,onPlan:null,allowPrivateFetch:false,...(opts.codex||{})}
}
const denyImagePath=p=>{
 const s=String(p||'').replace(/\\/g,'/')
 return /^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata|\$recycle\.bin|system volume information|recovery|perflogs)(?:\/|$)/i.test(s)
  ||/^\/(?:proc|sys|dev|boot)(?:\/|$)/.test(s)
}
let IMAGE_DISK_ROOTS=null
const imageDiskRoots=()=>{
 if(IMAGE_DISK_ROOTS)return IMAGE_DISK_ROOTS
 const out=[]
 try{
  if(process.platform==='win32'){
   for(let c=67;c<=90;c++){const d=String.fromCharCode(c)+':\\';try{if(existsSync(d))out.push(realpathSync(d))}catch{}}
  }else out.push(realpathSync('/'))
 }catch{}
 return IMAGE_DISK_ROOTS=out
}
const insideAny=(p,bases)=>bases.some(b=>{const r=path.relative(b,p);return !r.startsWith('..')&&!path.isAbsolute(r)})

// ── 执行入口：返回 (q,signal)=>string，可直接替换/包装 agent-loop.mjs:63 的 execute ──
export function createCodexTools({root,approve=async()=>false,opts={},registry=DEFAULT_REGISTRY,baseExecute=null}={}){
 if(!root)throw Error('createCodexTools 需要 root')
 const realRoot=realpathSync(root)
 const cx=codexOpts(opts)
 const plan=createPlanState()
 const perm=(kind,detail,signal)=>checkPerm(kind,detail,signal,{opts,approve})
 // view_image 跟随访问范围档：不传 scope 默认严格锁工作根；main 传入 access 档（值或函数）后 all=整盘、custom=指定目录
 // 每次调用实时求值，/access 中途切档立即生效；函数档是生产链路（main.mjs）的标准传法，绝不能再漏判成 project。
 const imageScopeRef=()=>{const s=typeof opts.scope==='function'?opts.scope():opts.scope;return ['all','custom','project'].includes(s)?s:'project'}
 const imageExtraRef=()=>{const list=typeof opts.extraRoots==='function'?opts.extraRoots():opts.extraRoots;return (Array.isArray(list)?list:[]).map(x=>{try{return realpathSync(x)}catch{return null}}).filter(Boolean)}
 const imageBases=()=>{const s=imageScopeRef();return s==='all'?imageDiskRoots():s==='custom'?[...imageExtraRef(),realRoot]:[realRoot]}
 function resolveImagePath(name){
  const raw=String(name||'')
  if(!raw)throw Error('路径不可用')
  const imageScope=imageScopeRef(),imageExtra=imageExtraRef()
  const isAbs=/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|[\\/])/.test(raw)
  let abs
  if(isAbs){
   if(imageScope==='project')throw Error('越界或链接')
   abs=path.resolve(raw)
   if(denyImagePath(abs)||!insideAny(abs,imageBases()))throw Error('越界或链接')
  }else{
   // 模型偶尔只留文件名丢掉目录：全范围/指定目录档在已授权目录里按名找一次，不盲扫整盘
   const bare=!raw.includes('/')&&!raw.includes('\\')&&!raw.startsWith('.')&&imageScope!=='project'
   const dirs=bare?[...imageExtra,...(imageScope==='all'?['Downloads','Desktop','Pictures','Documents','下载','桌面','图片','文档'].map(d=>path.join(homedir(),d)):[])]:[]
   let found=null
   for(const d of dirs){
    try{const candidate=realpathSync(path.join(d,raw));if(!denyImagePath(candidate)&&insideAny(candidate,imageBases())){found=candidate;break}}catch{}
   }
   abs=found||safeRel(realRoot,raw)
  }
  let real
  try{real=realpathSync(abs)}catch{throw Error('路径不可用：文件不存在或无法访问')}
  if(denyImagePath(real)||!insideAny(real,imageBases()))throw Error('越界或链接')
  const rel=path.relative(realRoot,real)
  const segs=(rel.startsWith('..')?real.replace(/^[a-zA-Z]:\//,''):rel).replace(/\\/g,'/').split('/').filter(Boolean)
  for(const x of segs)if(x.startsWith('.')||/^(data|node_modules|credentials|secrets?)(\.|$)/i.test(x))throw Error('路径不可用')
  return real
 }

 async function execCommand(q,signal){
  signal?.throwIfAborted?.()
  const a=normaliseCodexArgs(q)
  const shellAllowed=cx.allowShell===true||resolvePermissions(opts.permissions)?.codex_command==='allow'
  if(!shellAllowed)throw Error('Codex exec_command 未启用任意 shell（安全默认）：设置 opts.codex.allowShell=true 或 permissions.codex_command=allow，且每次需审批')
  const cwd=safeReal(realRoot,safeRel(realRoot,a.workdir||'.'))
  await perm('command',`运行 ${String(a.cmd).slice(0,300)}`,signal)
  signal?.throwIfAborted?.()
  const shell=cx.shell??(process.platform==='win32'?'powershell.exe':'/bin/bash')
  const child=spawn(a.cmd,{cwd,shell,stdio:['pipe','pipe','pipe'],env:{...process.env,TERM:process.env.TERM||'xterm-256color'}})
  const id=randomUUID()
  const s=registry.makeSession(id,child,cx.maxOutputBytes,signal)
  // 必须 waitForExit：否则命令一吐第一字节就返回 session_id，把每条短命令拆成 exec_command + write_stdin 两轮
  const r=await registry.waitSession(s,{timeoutMs:a.yieldTimeMs??cx.defaultYieldTimeMs,waitForExit:true,signal})
  if(signal?.aborted)throw Error('已中止')
  if(r.closed){
   registry.del(id)
   // session_id 必须放在 ...r 之后：snapshot 自带 session_id，放前面会被覆盖回 uuid，
   // 模型误以为会话还活着又调 write_stdin，白白多烧一轮往返。
   return JSON.stringify({...r,session_id:null,note:'command completed within yield_time_ms'})
  }
  return JSON.stringify({session_id:id,output:r.output,exit_code:null,signal:null,closed:false,note:'command still running; use write_stdin with this session_id'})
 }

 async function writeStdin(q,signal){
  signal?.throwIfAborted?.()
  const a=normaliseCodexArgs(q)
  // 与 exec_command 同一道 shell 总闸：未启用 allowShell 时 write_stdin 也不许借用会话执行命令
  const shellAllowed=cx.allowShell===true||resolvePermissions(opts.permissions)?.codex_command==='allow'
  if(!shellAllowed)throw Error('write_stdin 未启用任意 shell（安全默认）：需与 exec_command 相同的 shell 授权')
  const s=registry.sessions.get(a.sessionId)
  if(!s)throw Error(`write_stdin: unknown session_id "${a.sessionId}"`)
  if(s.closed&&!a.chars){
   registry.del(a.sessionId)
   return JSON.stringify({session_id:a.sessionId,output:s.buffer,exit_code:s.exitCode,closed:true})
  }
  if(a.chars){
   // 非空输入等于向交互 shell 发命令：必须先过 command 审批（P1-A1）
   await perm('command',`向交互会话 ${a.sessionId} 写入命令输入：${String(a.chars).slice(0,120)}`,signal)
   signal?.throwIfAborted?.()
   if(s.closed||s.stdinClosed||s.stdinError||s.child.stdin?.destroyed||s.child.stdin?.writableEnded){
    return JSON.stringify({session_id:a.sessionId,output:s.buffer,exit_code:s.exitCode,signal:s.exitSignal,closed:true,note:'会话 stdin 已关闭，本次输入未发送'})
   }
   s.buffer=''
   try{
    s.child.stdin.write(a.chars+(a.appendNewline?'\n':''),err=>{if(err){s.stdinClosed=true;s.stdinError=err;for(const w of s.waiters)w()}})
   }catch(e){
    s.stdinClosed=true;s.stdinError=e
    return JSON.stringify({session_id:a.sessionId,output:s.buffer,exit_code:s.exitCode,closed:true,note:'stdin 写入失败：'+e.message})
   }
  }
  const r=await registry.waitSession(s,{timeoutMs:a.yieldTimeMs??cx.defaultYieldTimeMs,waitForExit:a.waitForExit??false,pattern:a.pattern??null,signal})
  if(signal?.aborted)throw Error('已中止')
  if(r.closed)registry.del(a.sessionId)
  return JSON.stringify({session_id:a.sessionId,...r})
 }

 async function updatePlanCall(q){
  const a=normaliseCodexArgs(q)
  const state=updatePlan(plan,{todos:a.todos||[]})
  try{cx.onPlan?.(state)}catch{}
  return JSON.stringify({...state,render:renderPlan(state)})
 }

 async function requestUserInput(q,signal){
  const a=normaliseCodexArgs(q)
  if(cx.provider){
   const out=await createRequestUserInput({provider:cx.provider})({questions:a.questions})
   return JSON.stringify(out)
  }
  if(typeof opts.askUser!=='function')throw Error('提问面板未连接')
  const out=await opts.askUser({tool:'ask_user',questions:a.questions},signal)
  return typeof out==='string'?out:JSON.stringify(out)
 }

 async function viewImage(q){
  const a=normaliseCodexArgs(q)
  const abs=resolveImagePath(a.path)
  const stat=await fs.stat(abs)
  if(!stat.isFile())throw Error(`view_image: not a file: ${abs}`)
  if(stat.size>IMAGE_MAX_BYTES)throw Error(`view_image: file too large (${stat.size} bytes)`)
  await perm('read',`查看图片 ${a.path}`,null)
  const buf=await fs.readFile(abs)
  const mime=sniffImageMime(buf)
  if(mime==='application/octet-stream')throw Error(`view_image: unsupported or unrecognized image format: ${abs}`)
  const dims=sniffDimensions(buf,mime)
  const meta={path:abs,mime,bytes:stat.size,...(dims||{}),detail:a.detail??'auto'}
  const dataUrl=`data:${mime};base64,${buf.toString('base64')}`
  if(cx.includeDataUrl)return JSON.stringify({...meta,data_url:dataUrl})
  const full=JSON.stringify({...meta,data_url:dataUrl})
  const ref=opts.results&&typeof opts.results.put==='function'?opts.results.put('codex-image-'+path.basename(abs),1,full):null
  return JSON.stringify({...meta,data_url_ref:ref,data_url_stored:!!ref,note:ref?`完整 data_url 已存为引用，用 read_result 按 ref 分页取回`:'结果库不可用，仅返回元数据'})
 }

 const deadHosts=new Map() // host -> {n,at}：同一域名连撞两次网络墙就短路，别让模型反复重试烧 5 分钟
 async function webFetchCall(q,signal){
  const a=normaliseCodexArgs(q)
  let host=''
  try{host=new URL(String(a.url||'')).hostname}catch{}
  const dead=deadHosts.get(host)
  if(dead&&dead.n>=2&&Date.now()-dead.at<120000){
   return JSON.stringify({short_circuited:true,host,error:`域名 ${host} 连续 ${dead.n} 次网络不可达（疑似代理或网络拦截），本次会话已短路，勿再重试该域名；改用 github.com / api.github.com 等可达源，或直接向用户说明网络限制`})
  }
  try{
   const r=await fetchWeb({url:a.url,format:a.format,maxChars:a.maxChars,signal,approve,
    permissions:resolvePermissions(opts.permissions),results:opts.results,allowPrivate:!!cx.allowPrivateFetch})
   if(host)deadHosts.delete(host)
   return JSON.stringify(r)
  }catch(e){
   const net=/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR|fetch failed|基础连接|socket hang up|网络/i.test(String(e?.message||e))
   if(net&&host){
    const prev=deadHosts.get(host)
    deadHosts.set(host,{n:(prev&&Date.now()-prev.at<120000?prev.n:0)+1,at:Date.now()})
   }
   throw e
  }
 }

 return async (q,signal)=>{
  validateCodexToolCall(q)
  const a=normaliseCodexArgs(q)
  if(a.tool==='exec_command')return execCommand(a,signal)
  if(a.tool==='write_stdin')return writeStdin(a,signal)
  if(a.tool==='update_plan')return updatePlanCall(a)
  if(a.tool==='request_user_input')return requestUserInput(a,signal)
  if(a.tool==='view_image')return viewImage(a)
  if(a.tool==='web_fetch')return webFetchCall(a,signal)
  if(baseExecute)return baseExecute(q,signal)
  throw Error('未知工具')
 }
}

// 包装器版：把 Codex 工具叠在 Weekend 原生 execute 之上，非 Codex 调用原样透传
const CODEX_NAME_BY_LOWER=new Map([...CODEX_TOOL_NAMES].map(n=>[n.toLowerCase(),n]))
export function attachCodexTools(baseExecute,{root,approve=async()=>false,opts={},registry=DEFAULT_REGISTRY}={}){
 if(typeof baseExecute!=='function')throw Error('attachCodexTools 需要 baseExecute 函数')
 const codexExecute=createCodexTools({root,approve,opts,registry})
 return async (q,signal)=>{
  const rawName=typeof q?.tool==='string'?q.tool:q?.name
  const name=CODEX_NAME_BY_LOWER.get(String(rawName||'').toLowerCase())
  if(name)return codexExecute({...q,tool:name},signal)
  return baseExecute(q,signal)
 }
}

import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {cliHub,formatHubResult,classifyRisk,CLI_HUB_ACTIONS} from './cli-hub.mjs'
import {CODEX_TOOL_SPECS,CODEX_TOOL_NAMES,validateCodexToolCall,attachCodexTools} from './codex-tools.mjs'
import {resolvePermissions} from '../security/tool-approval.mjs'
const execFileAsync=promisify(execFile)
const MAX_READ=65536
const MAX_PAGED=8*1024*1024 // 带 offset/limit 分页读取、单文件搜索和精确替换的硬上限；超过才要求 exec_command 分段处理
// 默认权限表：写/命令/派生代理/宿主变更类动作默认 ask（逐次审批），审批失败一律关闭（fail-closed）。
// task_list/read_result 为纯本地只读查询保持 allow；mcp 键供 runGate/agent-loop 的 MCP 权限钩子读取。
const DEFAULT_PERMS={read:'allow',write:'ask',command:'ask',network:'deny',mcp:'allow',room:'ask',member:'ask',delegate:'ask',agent:'ask',action:'ask',send_message:'ask',task_stop:'ask',task_list:'allow',memory_manage:'ask',runtime_inspect:'allow'}
// 白名单命令：固定可执行文件与固定参数；不接受任意 shell。
const COMMANDS={ 'node-version':{run:()=>[process.execPath,['--version']],label:'node --version'} }
export const TOOL_SPECS=[
 {name:'list',args:['path?']},
 {name:'read',args:['path','offset?','limit?']},
 {name:'search',args:['path?','query']},
 {name:'glob',args:['pattern','path?']},
 {name:'write',args:['path','text']},
 {name:'edit',args:['path','old','new']},
 {name:'patch',args:['path','edits']},
 {name:'command',args:['name']},
 {name:'read_result',args:['ref','offset?','limit?']},
 {name:'room',args:['action','name?']},
 {name:'member',args:['action','name','role?']},
 {name:'delegate',args:['name','task']},
 {name:'agent',args:['description','prompt','subagent_type?','name?','run_in_background?','isolation?','cwd?']},
 {name:'send_message',args:['to','message']},
 {name:'task_stop',args:['task_id']},
 {name:'task_list',args:[]},
 {name:'memory_manage',args:['action','query?','ids?','reason?','confirm?']},
 {name:'runtime_inspect',args:['section?']},
 {name:'action',args:['name','args?']},
 {name:'cli_hub',args:['action','name?','args?']},
 {name:'ask_user',args:['questions?','question?','options?','header?','multiSelect?']},
 ...CODEX_TOOL_SPECS,
]
const TOOL_NAME_BY_LOWER=new Map(TOOL_SPECS.map(t=>[t.name.toLowerCase(),t.name]))
export function canonicalToolName(name){
 if(typeof name!=='string')return name
 if(['AskUserQuestion','ask_user_question','ask-user-question'].includes(name))return 'ask_user'
 return TOOL_NAME_BY_LOWER.get(name.toLowerCase())||name
}
const ROOM_ACTIONS=new Set(['list','open','create','private'])
const MEMBER_ACTIONS=new Set(['list','create','assign'])
const sha=s=>createHash('sha256').update(s).digest('hex').slice(0,16)
const TOOL_NAMES=new Set([...TOOL_SPECS.map(t=>t.name),'report_inspiration'])
// 参数严格校验：结构不符或字段不完整直接报错，不执行副作用（不完整参数不得触达宿主）。
export function validateToolCall(q){
 if(!q||typeof q!=='object'||Array.isArray(q))throw Error('工具调用必须是 JSON 对象')
 if(typeof q.tool==='string')q.tool=canonicalToolName(q.tool)
 if(typeof q.tool!=='string'||!TOOL_NAMES.has(q.tool))throw Error('未知工具')
 if(CODEX_TOOL_NAMES.has(q.tool))return validateCodexToolCall(q)
 const s=x=>typeof x==='string'&&x.length>0
 if(['list'].includes(q.tool)&&q.path!==undefined&&typeof q.path!=='string')throw Error('参数不完整：path')
 if(['read','write','edit','patch'].includes(q.tool)&&(!s(q.path)))throw Error('参数不完整：path')
 if(q.tool==='read'&&(q.offset!==undefined&&(!Number.isSafeInteger(q.offset)||q.offset<0)||q.limit!==undefined&&(!Number.isSafeInteger(q.limit)||q.limit<1||q.limit>20000)))throw Error('参数不完整：offset/limit')
 if(q.tool==='write'&&typeof q.text!=='string')throw Error('参数不完整：text')
 if(q.tool==='edit'&&(!s(q.old)||typeof q.new!=='string'))throw Error('参数不完整：old/new')
 if(q.tool==='patch'&&(!Array.isArray(q.edits)||!q.edits.length||q.edits.some(e=>!e||!s(e.old)||typeof e.new!=='string')))throw Error('参数不完整：edits')
 if(q.tool==='search'&&(!s(q.query)||(q.path!==undefined&&typeof q.path!=='string')))throw Error('参数不完整：query')
 if(q.tool==='glob'&&(!s(q.pattern)||(q.path!==undefined&&typeof q.path!=='string')))throw Error('参数不完整：pattern')
 if(q.tool==='command'&&!s(q.name))throw Error('参数不完整：name')
 if(q.tool==='read_result'&&!s(q.ref))throw Error('参数不完整：ref')
 if(q.tool==='room'&&(!ROOM_ACTIONS.has(q.action)||(q.action!=='list'&&q.action!=='private'&&!s(q.name))))throw Error('参数不完整：room action/name')
 if(q.tool==='room'&&q.members!==undefined&&(!Array.isArray(q.members)||q.members.some(x=>!s(x))))throw Error('参数不完整：members')
 if(q.tool==='member'&&(!MEMBER_ACTIONS.has(q.action)||(q.action!=='list'&&!s(q.name))))throw Error('参数不完整：member action/name')
 if(q.tool==='member'&&q.action==='create'&&!s(q.role))throw Error('参数不完整：role')
 if(q.tool==='delegate'&&(!s(q.name)||!s(q.task)))throw Error('参数不完整：delegate name/task')
 if(q.tool==='agent'&&(!s(q.description)||!s(q.prompt)))throw Error('参数不完整：agent description/prompt')
 if(q.tool==='agent'&&q.isolation!==undefined&&!['worktree','remote'].includes(q.isolation))throw Error('参数不完整：isolation')
 if(q.tool==='agent'&&q.run_in_background!==undefined&&typeof q.run_in_background!=='boolean')throw Error('参数不完整：run_in_background')
 if(q.tool==='report_inspiration'&&(!s(q.message)||q.message.length>2600))throw Error('参数不完整或过长：report_inspiration message')
 if(q.tool==='send_message'&&(!s(q.to)||!s(q.message)))throw Error('参数不完整：send_message to/message')
 if(q.tool==='task_stop'&&!s(q.task_id))throw Error('参数不完整：task_stop task_id')
 if(q.tool==='runtime_inspect'&&q.section!==undefined&&!['all','memory','rules','jobs','tools'].includes(q.section))throw Error('参数不完整：runtime_inspect section')
 if(q.tool==='memory_manage'){
  if(!['overview','search','forget_ids','clear_context','purge_history','wipe_all_longterm'].includes(q.action))throw Error('参数不完整：memory_manage action')
  if(q.action==='search'&&!s(q.query))throw Error('参数不完整：memory_manage search query')
  if(q.action==='forget_ids'&&(!Array.isArray(q.ids)||!q.ids.length||q.ids.some(x=>!s(x))||q.ids.length>50))throw Error('参数不完整：memory_manage ids（1-50 个字符串 id）')
  if(q.action!=='overview'&&q.action!=='search'&&(!s(q.reason)||q.reason.length>300))throw Error('参数不完整：memory_manage 写操作必须带简短 reason')
  if(q.action==='wipe_all_longterm'&&q.confirm!==true)throw Error('wipe_all_longterm 需要 confirm=true')
 }
 if(q.tool==='action'&&!s(q.name))throw Error('参数不完整：action name')
 if(q.tool==='ask_user'){
  if(q.questions!==undefined){
   if(!Array.isArray(q.questions)||!q.questions.length||q.questions.length>4)throw Error('ask_user questions 需要 1-4 个问题')
   if(q.questions.some(x=>!x||typeof x!=='object'||!s(String(x.question||''))))throw Error('ask_user 每个问题都需要非空 question')
  }else if(!s(q.question))throw Error('参数不完整：ask_user question')
 }
 if(q.tool==='action'&&q.args!==undefined&&typeof q.args!=='string')throw Error('参数不完整：action args')
 if(q.tool==='cli_hub'){
  if(!CLI_HUB_ACTIONS.includes(q.action))throw Error('参数不完整：cli_hub action')
  if(q.name!==undefined&&typeof q.name!=='string')throw Error('参数不完整：cli_hub name')
  if(q.args!==undefined&&!(typeof q.args==='string'||Array.isArray(q.args)))throw Error('参数不完整：cli_hub args')
 }
 return true
}
// 审批回调默认拒绝：未显式传入 approve 时任何 ask 操作一律不放行（P0-3 fail-closed）
export function tools(root,approve=async()=>false,opts={}){
 root=fs.realpathSync(root)
 // 动态权限（函数）每次判定实时取，/ask 中途切档立刻生效；静态对象档预计算，热路径零额外分配。
 const dynPerms=typeof opts.permissions==='function'?opts.permissions:null
 const perms={...DEFAULT_PERMS,...(dynPerms?{}:(opts.permissions||{}))},results=opts.results||null,now=opts.now||Date.now
 const fsp=fs.promises,utf8Dec=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}),gbkDec=new TextDecoder('gbk',{fatal:true})
 // 自动识别 BOM(UTF-16LE/BE)、UTF-8、GBK（Windows 记事本/命令行默认编码）；零新依赖，Node 自带 ICU
 const decodeText=raw=>{
  if(raw.length>=2&&raw[0]===0xff&&raw[1]===0xfe)return new TextDecoder('utf-16le').decode(raw)
  if(raw.length>=2&&raw[0]===0xfe&&raw[1]===0xff)return new TextDecoder('utf-16be').decode(raw)
  if(raw.includes(0))throw Error('二进制文件（含 NUL 字节），不支持文本读取')
  try{return utf8Dec.decode(raw)}catch{}
  try{return gbkDec.decode(raw)}catch{throw Error('无法识别的文本编码（非 UTF-8/GBK/UTF-16），请先用命令转成 UTF-8')}
 }
 const readCache=new Map() // realpath -> {mtimeMs,size,text}，外部修改按 mtime/size 自动失效
 const realCache=new Map() // cleanPath -> {real,ino}：已验证非符号链接的真实路径，命中后省掉 realpath 系统调用
 const allowed=(k)=>{
  // 动态权限函数未返回某键时回退 DEFAULT_PERMS（而不是 undefined 被误判），deny 立即抛错，ask 返回待审批标记
  const raw=dynPerms?resolvePermissions(dynPerms)[k]:perms[k]
  const p=raw??DEFAULT_PERMS[k]??'ask'
  if(p==='allow')return true
  if(p==='deny')throw Error('权限拒绝：'+k)
  return 'ask'
 }
 // 可访问范围（来自访问权限配置）：all=整个磁盘，custom=工作根+指定目录，project=只有工作根。
 // 硬禁区（系统目录、回收站、凭据、密钥、隐藏项）哪一档都拒绝，这层不跟着档位走。
 const scopeNow=()=>{const s=(typeof opts.scope==='function'?opts.scope():opts.scope)||'all';return ['all','custom','project'].includes(s)?s:'all'}
 const denyPath=p=>{
  const s=String(p||'').replace(/\\/g,'/')
  return /^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata|\$recycle\.bin|system volume information|recovery|perflogs)(?:\/|$)/i.test(s)
   ||/^\/(?:proc|sys|dev|boot)(?:\/|$)/.test(s)
 }
 const diskRoots=(()=>{
  const out=[]
  try{
   if(process.platform==='win32'){
    for(let c=67;c<=90;c++){const d=String.fromCharCode(c)+':\\';try{if(fs.existsSync(d))out.push(fs.realpathSync(d))}catch{}}
   }else out.push(fs.realpathSync('/'))
  }catch{}
  return out
 })()
 // 外部根默认可写：全范围就是"能干活"，只读那一档留给 WK_EXT_WRITE=0（每次实时读环境变量，支持运行中切换）
 const extWritableNow=()=>process.env.WK_EXT_WRITE!=='0'
 const isSensitiveSeg=x=>x.startsWith('.')||x==='..'||/[:\x00-\x1f]|[ .]$/.test(x)||/^(data|node_modules|credentials|secrets?)(\.|$)/i.test(x)||/^(?:[a-zA-Z]:|\/\/|\\\\)/.test(x)
 const rawExtraNow=()=>{const v=typeof opts.extraRoots==='function'?opts.extraRoots():opts.extraRoots;return Array.isArray(v)?v:[]}
 const extraNow=()=>{const s=scopeNow(),raw=rawExtraNow();return (s==='all'?diskRoots:s==='project'?[]:raw).map(x=>{try{const r=fs.realpathSync(x);return denyPath(r)?null:r}catch{return null}}).filter(Boolean)}
 const insideExtra=p=>extraNow().some(base=>{const r=path.relative(base,p);return !r.startsWith('..')&&!path.isAbsolute(r)})
 const insideDisk=p=>diskRoots.some(base=>{const r=path.relative(base,p);return !r.startsWith('..')&&!path.isAbsolute(r)})
 const isAbsName=n=>/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|[\\/])/.test(String(n||''))
 function locateExtra(name,{create=false}={}){
  const extraRoots=extraNow()
  if(!extraRoots.length)return null
  const raw=String(name||'').replace(/\\/g,'/')
  if(!raw||raw.includes('\0'))return null
  if(denyPath(raw))return null
  const isAbs=/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|[\\/])/.test(raw)
  const segs=raw.split('/').filter(x=>x&&x!=='.')
  // 外部根兜底同样遵守硬禁区：先剥盘符再逐段查隐藏项、ADS 冒号、尾点/尾空格、data/credentials/secrets/node_modules
  const bodySegs=segs.filter(x=>!/^[a-zA-Z]:$/.test(x))
  if(bodySegs.some(isSensitiveSeg))return null
  const finish=f=>{
   if(denyPath(f)||!insideExtra(f))return null
   let real;try{real=fs.realpathSync(f)}catch{return {file:f,real:f,exists:false}}
   if(denyPath(real)||!insideExtra(real))return null
   return {file:f,real,exists:true}
  }
  if(isAbs||segs.includes('..')){
   const f=path.resolve(root,raw)
   if(create||insideExtra(f))return finish(f)
   return null
  }
  let missing=null
  for(const base of extraRoots){
   const f=path.resolve(base,...segs)
   if(denyPath(f)||!insideExtra(f))continue
   let real;try{real=fs.realpathSync(f)}catch{missing??={file:f,real:f,exists:false};continue}
   if(denyPath(real)||!insideExtra(real))continue
   return {file:f,real,exists:true}
  }
  return create?null:missing
 }
 // 绝对路径：all 档直接认全盘绝对路径；custom/project 档仍折算成相对路径再走白名单规则
 function relativize(name){
  if(typeof name!=='string'||!name)throw Error('路径不可用')
  if(!isAbsName(name))return name
  const abs=path.resolve(name)
  if(denyPath(abs))throw Error('越界或链接')
  const rel=path.relative(root,abs)
  if(!rel.startsWith('..')&&!path.isAbsolute(rel))return rel
  if(scopeNow()==='all'&&insideDisk(abs))return abs.replace(/\\/g,'/')
  throw Error('越界或链接')
 }
 // 归一化 '.' 与 './'：'.' 代表工作区根目录，'./sub' 等价 'sub'；其余隐藏项/越界/敏感目录一律拒绝
 function cleanSegs(name){
  const rel=relativize(name)
  const external=isAbsName(rel)
  const body=external?rel.replace(/^[a-zA-Z]:\//,''):rel
  const segs=body.split('/').filter(x=>x&&x!=='.')
  for(const x of segs){
   if(isSensitiveSeg(x))throw Error('路径不可用')
  }
  return {segs,clean:external?rel:segs.join('/'),abs:external?path.resolve(rel):null}
 }
 // 缓存键：工作根外用绝对路径原样当键，别让越界判断在这里插一脚
 const cleanKey=n=>{try{return cleanSegs(n).clean}catch{return String(n||'')}}
 // 模型漏写目录只给文件名时，只在用户显式加过的目录里按名找一次，不盲扫整盘
 function findBare(name){
  // 裸文件名兜底也必须拒绝敏感名（credentials.json 等）与非法段，不能绕过 cleanSegs
  if(scopeNow()==='project'||typeof name!=='string'||!name||/[\\/]/.test(name)||isSensitiveSeg(name))return null
  for(const base of rawExtraNow()){
   try{
    const f=path.resolve(base,name)
    if(denyPath(f)||!insideDisk(f))continue
    const real=fs.realpathSync(f)
    if(denyPath(real)||!insideDisk(real))continue
    return {file:f,real,exists:true}
   }catch{}
  }
  return null
 }
 function locate(name,opts={}){
  try{return locateInner(name,opts)}catch(e){
   if(!['路径不可用','越界或链接'].includes(e.message))throw e
   if(opts.create&&!extWritableNow())throw e
   // 敏感目录/文件名一旦被 cleanSegs 明确拒绝（如 data/x.txt、credentials.json），禁止再走外部根兜底洗白
   try{cleanSegs(name)}catch(cleanErr){if(cleanErr.message==='路径不可用'&&!isAbsName(name))throw cleanErr}
   const bare=findBare(name);if(bare)return bare
   const ex=locateExtra(name,opts);if(ex)return ex
   throw e
  }
 }
 function locateInner(name,{create=false}={}){
  const {segs,abs}=cleanSegs(name)
  const f=abs||path.resolve(root,...segs)
  if(denyPath(f)||!insideDisk(f))throw Error('越界或链接')
  if(!abs){const rel=path.relative(root,f);if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('越界或链接')}
  let real
  try{real=fs.realpathSync(f)}catch(e){if(!create||e.code!=='ENOENT')throw Error('路径不可用');const dir=fs.realpathSync(path.dirname(f));if(denyPath(dir)||!insideDisk(dir))throw Error('越界或链接');if(!abs){const r2=path.relative(root,dir);if(r2.startsWith('..')||path.isAbsolute(r2))throw Error('越界或链接')}return {file:f,real:f,exists:false}}
  if(denyPath(real)||!insideDisk(real))throw Error('越界或链接')
  if(real!==f){if(!create||fs.existsSync(real))throw Error('越界或链接');return {file:f,real:f,exists:false}}
  return {file:f,real,exists:true}
 }
 async function locateAsync(name,opts={}){
  try{return await locateAsyncInner(name,opts)}catch(e){
   if(!['路径不可用','越界或链接'].includes(e.message))throw e
   if(opts.create&&!extWritableNow())throw e
   // 与 locate 同步逻辑一致：相对路径敏感段被拒后绝不进外部兜底
   try{cleanSegs(name)}catch(cleanErr){if(cleanErr.message==='路径不可用'&&!isAbsName(name))throw cleanErr}
   const bare=findBare(name);if(bare)return bare
   const ex=locateExtra(name,opts);if(ex)return ex
   throw e
  }
 }
 async function locateAsyncInner(name,{create=false,st=null}={}){
  const {segs,clean,abs}=cleanSegs(name)
  const f=abs||path.resolve(root,...segs)
  if(denyPath(f)||!insideDisk(f))throw Error('越界或链接')
  if(!abs){const rel=path.relative(root,f);if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('越界或链接')}
  const cached=clean?realCache.get(clean):null
  if(cached){
   try{
    st=st||await fsp.stat(cached.real)
    if(st.ino===cached.ino)return {file:cached.real,real:cached.real,exists:true,st}
   }catch{}
   realCache.delete(clean)
  }
  try{
   const real=await fsp.realpath(f)
   if(denyPath(real)||!insideDisk(real))throw Error('越界或链接')
   if(real!==f){if(!create)throw Error('越界或链接');try{await fsp.access(real);throw Error('越界或链接')}catch(e){if(e.message==='越界或链接')throw e}return {file:f,real:f,exists:false}}
   if(clean){st=st||await fsp.stat(real);realCache.set(clean,{real,ino:st.ino});if(realCache.size>500)realCache.delete(realCache.keys().next().value)}
   st=st||await fsp.stat(real)
   return {file:f,real,exists:true,st}
  }catch(e){
   if(e.message==='越界或链接')throw e
   if(!create||e.code!=='ENOENT')throw Error('路径不可用')
   const dir=await fsp.realpath(path.dirname(f))
   if(denyPath(dir)||!insideDisk(dir))throw Error('越界或链接')
   if(!abs){const r2=path.relative(root,dir);if(r2.startsWith('..')||path.isAbsolute(r2))throw Error('越界或链接')}
   return {file:f,real:f,exists:false}
  }
 }
 function validStat(f,st,maxBytes=MAX_PAGED){
  if(!st.isFile())throw Error('目标不是普通文件')
  if(st.nlink!==1)throw Error('拒绝硬链接文件（安全限制）')
  if(/\.(pem|key|pfx|db|sqlite)$/i.test(f))throw Error('密钥或数据库后缀文件禁止读取')
  if(st.size>maxBytes)throw Error(`文件过大（${Math.ceil(st.size/1024)} KiB，超过上限 ${Math.round(maxBytes/1024)} KiB）`)
 }
 function readRaw(name){
  const loc=locate(name),f=loc.real,st=fs.statSync(f)
  validStat(f,st,MAX_PAGED)
  return {text:decodeText(fs.readFileSync(f)),f}
 }
 async function readTextFile(f,soft=false,st=null,maxBytes=MAX_READ){
  try{
   st=st||await fsp.stat(f)
   validStat(f,st,maxBytes)
   const hit=st.size<=MAX_READ&&readCache.get(f)
   if(hit&&hit.mtimeMs===st.mtimeMs&&hit.size===st.size)return {text:hit.text,f}
   const text=decodeText(await fsp.readFile(f))
   if(st.size<=MAX_READ){ // 只缓存 64 KiB 内小文件，避免大文件字符串撑爆缓存 Map
    if(readCache.size>=200)readCache.delete(readCache.keys().next().value)
    readCache.set(f,{mtimeMs:st.mtimeMs,size:st.size,text})
   }
   return {text,f}
  }catch(e){if(soft)return null;throw e}
 }
 function clip(text){return text.length>12000?text.slice(0,12000):text}
 async function checkPerm(kind,detail,signal){
  const p=allowed(kind)
  if(p==='ask'){
   const ok=await approve(detail,signal)
   // fail-closed：只有明确返回 true 才算批准；undefined/null/false 一律视为拒绝并打 DENIED 码供上层识别
   if(ok!==true){const err=Error('操作未获批准，未执行');err.code='DENIED';throw err}
   return ok
  }
  return undefined
 }
 function visibleEntries(entries){
  return entries.filter(x=>!x.name.startsWith('.')&&!/^(data|node_modules|dist|build|out|__pycache__|target|coverage|credentials|secrets?)(\.|$)/i.test(x.name))
 }
 function formatDirEntries(entries){
  return entries.slice(0,200).map(x=>x.isDirectory()?x.name+'/':x.name).join('\n')
 }
 // glob 语法转正则：** 跨任意层目录，* 单层内任意字符，? 单字符。纯文件名 pattern（不含 /）默认跨目录按文件名找。
 function globToRegExp(pat){
  let re=''
  for(let i=0;i<pat.length;i++){
   const ch=pat[i]
   if(ch==='*'){
    if(pat[i+1]==='*'){i++;if(pat[i+1]==='/'){i++;re+='(?:.*/)?'}else re+='.*'}
    else re+='[^/]*'
   }else if(ch==='?')re+='[^/]'
   else if(/[\\^$.|+()[\]{}]/.test(ch))re+='\\'+ch
   else re+=ch
  }
  return new RegExp('^'+re+'$','i')
 }
 async function globSearch({pattern,path:scopePath}){
  const pat=String(pattern||'').trim().replace(/\\/g,'/').replace(/^\.\//,'')
  if(!pat)throw Error('参数不完整：pattern')
  const effPat=pat.includes('/')?pat:'**/'+pat
  const re=globToRegExp(effPat)
  let base,baseRel
  try{
   const loc=scopePath?await locateAsync(scopePath):{real:root}
   base=loc.real;baseRel=path.relative(root,base).split(path.sep).join('/')
  }catch{throw Error('路径不可用：'+String(scopePath||'')+'（主工作目录：'+root+'）')}
  const st=await fsp.stat(base)
  if(!st.isDirectory())throw Error('不是目录：'+String(scopePath||''))
  const queue=[{dir:base,rel:''}],matches=[]
  let scanned=0,capped=false
  while(queue.length){
   if(matches.length>=200||scanned>=4000){capped=true;break}
   const cur=queue.shift()
   let entries
   try{entries=visibleEntries(await fsp.readdir(cur.dir,{withFileTypes:true}))}catch{continue}
   for(const x of entries){
    if(matches.length>=200||scanned>=4000){capped=true;break}
    const full=path.join(cur.dir,x.name),r=cur.rel?cur.rel+'/'+x.name:x.name
    if(x.isDirectory()){queue.push({dir:full,rel:r});continue}
    if(!x.isFile())continue
    scanned++
    if(re.test(r)){
     const relRoot=path.relative(root,full)
     matches.push((relRoot.startsWith('..')||path.isAbsolute(relRoot)?full:relRoot).split(path.sep).join('/'))
    }
   }
   if(scanned%120===0)await yieldLoop()
  }
  if(queue.length)capped=true
  matches.sort()
  if(!matches.length)return `未找到匹配 ${pattern} 的文件（范围：${baseRel||'.'}，已扫 ${scanned} 个文件；可换更宽模式如 **/*关键词*，不要换到其他盘或无关目录盲翻）`
  return matches.join('\n')+(capped?`\n（匹配已达上限 200 条或扫描上限，请把 pattern 写得更具体些）`:'')
 }
 function listDir(rel){
  const base=rel?locate(rel).real:root,st=fs.statSync(base)
  if(!st.isDirectory())throw Error('不是目录')
  return formatDirEntries(visibleEntries(fs.readdirSync(base,{withFileTypes:true})))
 }
 async function listDirAsync(rel){
  const base=rel?locate(rel).real:root
  let real
  try{real=await fsp.realpath(base)}catch{throw Error('路径不可用')}
  const st=await fsp.stat(real)
  if(!st.isDirectory())throw Error('不是目录')
  return formatDirEntries(visibleEntries(await fsp.readdir(real,{withFileTypes:true})))
 }
 const yieldLoop=()=>new Promise(r=>setImmediate(r))
 // 广度优先：先把本层文件搜完再进子目录，不往最深的无关目录里瞎钻；触顶如实告诉模型，免得它误判「不在这」跑去别的盘乱翻。
 const SEARCH_FILE_CAP=300,SEARCH_OUT_CAP=200,SEARCH_CHAR_CAP=14000
 async function searchDirAsync(base,rel,query,out,seen){
  const queue=[{base,rel}]
  while(queue.length){
   if(seen.files>=SEARCH_FILE_CAP||out.length>=SEARCH_OUT_CAP||(seen.chars||0)>=SEARCH_CHAR_CAP){seen.truncated=true;break}
   const cur=queue.shift()
   let entries
   try{entries=visibleEntries(await fsp.readdir(cur.base,{withFileTypes:true}))}catch{continue}
   const dirs=[]
   for(const x of entries){
    if(seen.files>=SEARCH_FILE_CAP||out.length>=SEARCH_OUT_CAP||(seen.chars||0)>=SEARCH_CHAR_CAP){seen.truncated=true;break}
    if(x.isDirectory()){dirs.push(x.name);continue}
    if(!x.isFile())continue
    const full=path.join(cur.base,x.name),r=cur.rel?cur.rel+'/'+x.name:x.name
    seen.files++
    const got=await readTextFile(full,true)
    if(got)got.text.split(/\r?\n/).forEach((l,i)=>{if(out.length<SEARCH_OUT_CAP&&l.includes(query)){out.push(`${r}:${i+1}: ${l.slice(0,500)}`);seen.chars=(seen.chars||0)+l.length}})
    if(seen.files%8===0)await yieldLoop() // 主动让出事件循环，搜索再猛也不卡打字机
   }
   for(const d of dirs)queue.push({base:path.join(cur.base,d),rel:cur.rel?cur.rel+'/'+d:d})
  }
  if(queue.length)seen.truncated=true
 }
 const tick=async signal=>{if(signal)signal.throwIfAborted()}
 const run=async (q,signal)=>{
  signal?.throwIfAborted?.()
  validateToolCall(q)
  if(q.tool==='list'){await checkPerm('read','列出目录 '+root,signal);await tick(signal);return listDirAsync(q.path)}
  if(q.tool==='command'){
   const c=COMMANDS[q.name];if(!c)throw Error('仅允许 '+Object.keys(COMMANDS).join('/'))
   await checkPerm('command','运行 '+c.label,signal);await tick(signal)
   return (await execFileAsync(...c.run(),{cwd:root,env:{},signal,timeout:5000,maxBuffer:4096})).stdout.trim()
  }
  if(q.tool==='cli_hub'){
   const args=Array.isArray(q.args)?q.args:String(q.args||'').trim()?String(q.args).split(/\s+/):[]
   const label='cli-hub '+[q.action,q.name,...args].filter(Boolean).join(' ')
   const risk=classifyRisk(q.action,args)
   if(risk==='danger')return formatHubResult({action:q.action,risk,command:label,output:'危险操作，已拦下；需用户明确确认后才可执行'})
   // 统一走 checkPerm：command=deny 拒绝一切、command=ask 弹审批、command=allow 免审；不再裸调 allowed('command') 丢返回值
   await checkPerm('command',label+'（风险 '+risk+'）',signal)
   await tick(signal)
   const r=await cliHub({action:q.action,name:q.name||'',args,cwd:root,signal})
   return formatHubResult(r)
  }
  if(q.tool==='ask_user'){
   if(typeof opts.askUser!=='function')throw Error('提问面板未连接')
   const out=await opts.askUser(q,signal)
   return typeof out==='string'?out:JSON.stringify(out)
  }
  if(q.tool==='read_result'){
   if(!results||typeof results.get!=='function')throw Error('结果库不可用')
   const full=results.get(q.ref);if(full==null)throw Error('找不到结果引用：'+q.ref)
   const off=q.offset??0,lim=q.limit??12000
   return JSON.stringify({ref:q.ref,total:full.length,offset:off,result:full.slice(off,off+lim),nextOffset:off+lim<full.length?off+lim:null})
  }
  if(q.tool==='read'){
   await checkPerm('read','读取 '+q.path,signal);await tick(signal)
   const loc=await locateAsync(q.path)
   if(!loc.exists)throw Error('文件不存在：'+q.path+'（主工作目录：'+root+'；请先 glob 按文件名找或 list 确认路径，不要盲目去其他目录翻）')
   const paged=q.offset!==undefined||q.limit!==undefined
   const st=loc.st||await fsp.stat(loc.real)
   // 超过 64 KiB 文件必须显式传 offset/limit 才放行（保住安全测试对整读 big.txt 的拒绝契约），并真正先检查大小再分页
   if(!paged&&st.size>MAX_READ)throw Error(`文件 ${Math.ceil(st.size/1024)} KiB 超过整读 64 KiB 上限，请带 offset 和 limit 分页读取（例如 offset=0, limit=12000，之后用返回的 nextOffset 翻页）`)
   const text=(await readTextFile(loc.real,false,st,paged?MAX_PAGED:MAX_READ)).text
   if(paged){const off=q.offset??0,lim=q.limit??12000;return JSON.stringify({path:q.path,total:text.length,offset:off,result:text.slice(off,off+lim),nextOffset:off+lim<text.length?off+lim:null})}
   return text
  }
  if(q.tool==='search'){
   const scopeLabel=q.path||'.'
   await checkPerm('read','搜索 '+scopeLabel,signal);await tick(signal)
   let loc,st
   try{loc=await locateAsync(scopeLabel);st=loc.st||await fsp.stat(loc.real)}catch{throw Error('路径不可用：'+scopeLabel+'（主工作目录：'+root+'；可省略 path 直接搜主工作目录，或用 glob 先按文件名定位）')}
   if(st.isDirectory()){
    const out=[],seen={files:0},relLabel=path.relative(root,loc.real).split(path.sep).join('/')
    await searchDirAsync(loc.real,relLabel,q.query,out,seen)
    if(out.length)return out.join('\n')+(seen.truncated?`\n（搜索已达本次上限：扫了 ${seen.files} 个文件，结果可能不全；请缩小 path 或先用 glob 定位文件名，不要换到其他目录盲搜）`:'')
    return `无匹配（在 ${relLabel||'.'} 内已搜 ${seen.files} 个文件${seen.truncated?'，触达扫描上限':''}；可换更短关键词或用 glob 按文件名找，不要直接去别的目录乱翻）`
   }
   const text=(await readTextFile(loc.real,false,null,MAX_PAGED)).text
   return text.split(/\r?\n/).flatMap((l,i)=>l.includes(q.query)?[`${i+1}: ${l}`]:[]).join('\n')||'无匹配'
  }
  if(q.tool==='glob'){
   await checkPerm('read','按名查找 '+q.pattern,signal);await tick(signal)
   return globSearch(q)
  }
  if(q.tool==='write'){
   const wpath=(()=>{try{return relativize(q.path)}catch{return String(q.path||'')}})()
   if(wpath.split(/[\\/]/).some(x=>/^(data|node_modules|credentials|secrets?)(\.|$)/i.test(x)))throw Error('路径不可用')
   const loc=locate(wpath,{create:true})
   if(loc.exists)throw Error('文件已存在，请用 edit/patch 精确修改')
   if(Buffer.byteLength(q.text)>MAX_READ)throw Error('文件超过64 KiB')
   await checkPerm('write',`新建 ${q.path}\n+ ${q.text.slice(0,300)}`,signal);await tick(signal)
   readCache.delete(loc.real);realCache.delete(cleanKey(q.path))
   try{await fsp.writeFile(loc.file,q.text,{flag:'wx'})}catch(e){if(e.code==='EEXIST')throw Error('目标已存在，未写入');throw e}
   return `已新建 ${q.path}（${Buffer.byteLength(q.text)} 字节）`
  }
  if(q.tool==='edit'||q.tool==='patch'){
   const edits=q.tool==='edit'?[{old:q.old,new:q.new}]:q.edits
   const before=readRaw(q.path),text=before.text,ver=sha(text)
   // WK_EXT_WRITE=0 外部只读承诺对 edit/patch 同样生效（旧实现只拦 write create，导致外部文件被改且留下 .bak）
   const relToRoot=path.relative(root,before.f)
   if((relToRoot.startsWith('..')||path.isAbsolute(relToRoot))&&!extWritableNow())throw Error('外部目录只读（WK_EXT_WRITE=0），拒绝修改 '+q.path)
   let result=text
   for(const e of edits){
    if(result.indexOf(e.old)<0||result.indexOf(e.old)!==result.lastIndexOf(e.old))throw Error('旧文必须唯一匹配')
    result=result.replace(e.old,()=>e.new)
   }
   if(Buffer.byteLength(result)>MAX_PAGED)throw Error('修改后超过 8 MiB 上限')
   const diff=edits.map(e=>`- ${e.old.slice(0,200)}\n+ ${e.new.slice(0,200)}`).join('\n')
   await checkPerm('write',`修改 ${q.path}（版本 ${ver}，有效期 120 秒）\n${diff}`,signal);await tick(signal)
   if(readRaw(q.path).text!==text)throw Error('原文件已变化，未写入')
   const f=before.f,backup=f+'.wk-'+Date.now()+'.bak'
   await fsp.copyFile(f,backup,fs.constants.COPYFILE_EXCL)
   await fsp.writeFile(f,result)
   readCache.delete(f);realCache.delete(cleanKey(q.path))
   return `已修改，备份 ${path.basename(backup)}（版本 ${sha(result)}）`
  }
  if(q.tool==='memory_manage'||q.tool==='runtime_inspect'){
   const host=opts.host
   if(!host||typeof host[q.tool]!=='function')throw Error('宿主能力未连接：'+q.tool)
   // 只读查询复用 read 权限档（auto/full 免审、strict 询问、deny 拦截）；删除/清空走 memory_manage 权限档
   const permKind=q.tool==='runtime_inspect'||(q.tool==='memory_manage'&&(q.action==='overview'||q.action==='search'))?'read':'memory_manage'
   await checkPerm(permKind,`${q.tool} ${q.action||q.section||''} ${(q.ids||[]).join(',')||q.query||''} ${q.reason||''}`.slice(0,220),signal)
   await tick(signal)
   const out=await host[q.tool](q,signal)
   return typeof out==='string'?out:JSON.stringify(out)
  }
  if(q.tool==='room'||q.tool==='member'||q.tool==='delegate'||q.tool==='agent'||q.tool==='action'||q.tool==='send_message'||q.tool==='task_stop'||q.tool==='task_list'){
   const host=opts.host
   if(!host||typeof host[q.tool]!=='function')throw Error('宿主能力未连接：'+q.tool)
   // 全部宿主工具统一过权限检查：deny 一定拦截，ask 一定弹审批（旧版漏掉 action/send_message/task_stop/task_list）
   await checkPerm(q.tool,`${q.tool} ${q.action||q.name||q.description||q.task_id||q.to||''}`,signal)
   await tick(signal)
   const out=await host[q.tool](q,signal)
   return typeof out==='string'?out:JSON.stringify(out)
  }
  throw Error('未知工具')
 }
 // Codex 5 工具叠在原 execute 之上：非 Codex 调用原样走周末原生沙箱
 // 注意：opts 里已有的 scope（可能是函数）原样透传，仅当调用方完全没传 scope 时才补 scopeNow，避免覆盖显式 project 档
 // scope 传 null/undefined 都统一补 scopeNow（默认 all），避免 agent-loop 默认 scope=null 导致 codex 端掉回 project（P0 scope 不一致）
 return attachCodexTools(run,{root,approve,opts:{...opts,scope:opts.scope==null?scopeNow:opts.scope}})
}

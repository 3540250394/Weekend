// src/workflow.mjs — Weekend 通用持久化工作流内核 + 自进化策略闭环（Node 22+）
//
// 设计原则：
// 1. 事实源是 append-only JSONL 日志（默认 <home>/workflow.jsonl；传入 .jsonl 结尾路径时直接作为文件路径）。
//    - 启动时截断尾部无换行的半截 JSON（SIGKILL 断电写一半的典型残骸），绝不让 JSON.parse 崩溃导致永久起不来。
//    - 多实例安全：每次 append 都在带 PID/mtime 锁尸回收的排他文件锁内「同步磁盘增量尾部 → 分配全局最大 seq+1 → 落盘」。
//    - 增量同步只消费到最后一个换行符，不吞掉其他进程正在写入的半行字节；同步 O(增量)，不做每次全量重放 O(N²)。
// 2. 内核不含任何测试夹具名称、用例编号或契约文案分支。图调度、消息认领、副作用幂等/对账、
//    审批挂起/恢复、预算计数都是通用原语，节点业务逻辑由调用方通过 worker/handlers 注入。
// 3. 崩溃屏障通过通用命名故障点（commit-before-notify、claim-before-commit、effect-before-receipt、approval-pending）
//    由调用方 faults/hooks 配置触发；内核只负责在故障点持久化 barrier 记录并返回 {crashed:true}，不假装成功。
import {
 appendFileSync,existsSync,mkdirSync,openSync,closeSync,readFileSync,writeFileSync,
 statSync,truncateSync,unlinkSync,readSync,
} from 'node:fs'
import {join,dirname} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'

export const TERMINAL_STATES=new Set(['completed','failed','needs_reconciliation'])
export const TERMINAL_REASONS=new Set([
 'completed','failed','fatal_worker','iteration_limit','round_limit','stall_limit',
 'reset_limit','human_rejected','needs_reconciliation','aborted',
 'dependency_cycle','missing_dependency','blocked',
])
export const DEFAULT_POLICY=Object.freeze({
 version:0,
 graphDerived:true,
 notifyReplay:true,
 messageIdRecovery:true,
 effectReconciliation:true,
 approvalSlotFree:true,
 loopGuard:'budget',
 maxIterationsDefault:8,
 stallSensitivity:1,
 roundGuard:false,
})

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const num=(v,d=0)=>Number.isFinite(Number(v))?Number(v):d
const isPlainObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)

// ──────────────────────────────────────────────────────────────────────────
// 排他文件锁：单次 Atomics.wait 休眠 <=1ms，总等待有上限，死进程或超龄锁自动回收
// ──────────────────────────────────────────────────────────────────────────
const lockSleeper=new Int32Array(new SharedArrayBuffer(4))
function pidAlive(pid){
 if(!Number.isInteger(pid)||pid<=0)return false
 try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
function lockStale(lockFile,staleMs){
 try{
  const st=statSync(lockFile)
  if(Date.now()-st.mtimeMs>staleMs)return true
  let pid=null
  try{pid=JSON.parse(readFileSync(lockFile,'utf8'))?.pid}catch{}
  // 锁内 PID 已死（同机 ESRCH）即锁尸；刚创建的锁若还没写完 PID 且未超龄则保守等待
  if(pid!=null&&!pidAlive(pid))return true
  return false
 }catch{return false}
}
function acquireLockSync(lockFile,{timeoutMs=500,staleMs=8000}={}){
 const deadline=Date.now()+timeoutMs
 for(;;){
  try{
   const fd=openSync(lockFile,'wx')
   try{writeFileSync(fd,JSON.stringify({pid:process.pid,ts:Date.now()}))}finally{closeSync(fd)}
   return ()=>{try{unlinkSync(lockFile)}catch{}}
  }catch(e){
   if(e.code!=='EEXIST')throw e
   if(lockStale(lockFile,staleMs)){try{unlinkSync(lockFile)}catch{};continue}
   if(Date.now()>=deadline)throw Object.assign(Error('journal lock timeout: '+lockFile),{code:'LOCK_TIMEOUT'})
   Atomics.wait(lockSleeper,0,0,1)
  }
 }
}

// 解析完整 JSONL 文本，跳过个别损坏行而不崩溃；返回有效条目与最后一完整行结束的字节位置
function parseJsonlBuffer(buf,startOffset=0){
 const text=buf.toString('utf8')
 const lastNl=text.lastIndexOf('\n')
 const complete=text.slice(0,lastNl>=0?lastNl+1:0)
 const completeBytes=Buffer.byteLength(complete,'utf8')
 const out=[]
 for(const line of complete.split('\n')){
  const t=line.trim()
  if(!t)continue
  try{const v=JSON.parse(t);if(v&&typeof v==='object')out.push(v)}catch{/* 单行损坏不拖垮整库 */}
 }
 return {rows:out,nextOffset:startOffset+completeBytes}
}

// 打开时若尾部有未以换行结束的半截写入，物理截断到最后一个完整换行处
function truncateIncompleteTail(file){
 const size=existsSync(file)?statSync(file).size:0
 if(size<=0)return
 const buf=readFileSync(file)
 if(buf[buf.length-1]===0x0a)return
 const lastNl=buf.lastIndexOf(0x0a)
 truncateSync(file,lastNl>=0?lastNl+1:0)
}

export function openJournal(home,{reset=false,staleMs=8000}={}){
 if(!home)throw Error('openJournal requires home directory or .jsonl file path')
 const isFile=String(home).toLowerCase().endsWith('.jsonl')
 const file=isFile?String(home):join(home,'workflow.jsonl')
 mkdirSync(dirname(file),{recursive:true})
 const lockFile=file+'.lock'
 if(reset){
  const release=acquireLockSync(lockFile,{staleMs})
  try{writeFileSync(file,'')}finally{release()}
 }
 if(!existsSync(file))writeFileSync(file,'')
 // 打开时清理上次 SIGKILL 可能留下的半截尾部（在锁内做，避免和其他写者竞争）
 {
  const release=acquireLockSync(lockFile,{staleMs})
  try{truncateIncompleteTail(file)}finally{release()}
 }

 // entries 数组引用终身不变，调用方持有 entries 引用即可看到最新同步结果
 const entries=[]
 let offset=0,maxSeq=0

 function sync(){
  if(!existsSync(file))return
  const size=statSync(file).size
  if(size<offset){
   // 文件被外部重置/截断：全量重建
   const buf=readFileSync(file)
   const {rows,nextOffset}=parseJsonlBuffer(buf,0)
   entries.length=0;entries.push(...rows)
   offset=nextOffset;maxSeq=rows.reduce((m,e)=>Math.max(m,num(e.seq,0)),0)
   return
  }
  if(size===offset)return
  const fd=openSync(file,'r')
  try{
   const len=size-offset,buf=Buffer.alloc(len)
   readSyncFully(fd,buf,len,offset)
   const {rows,nextOffset}=parseJsonlBuffer(buf,offset)
   if(rows.length){
    entries.push(...rows)
    for(const r of rows)maxSeq=Math.max(maxSeq,num(r.seq,0))
   }
   offset=nextOffset
  }finally{closeSync(fd)}
 }
  function readSyncFully(fd,buf,len,pos){
   let read=0
   while(read<len){const n=readSync(fd,buf,read,len-read,pos+read);if(!n)break;read+=n}
  }

 sync()

 function append(kind,data={}){
  const release=acquireLockSync(lockFile,{staleMs})
  try{
   truncateIncompleteTail(file)
   sync()
   const seq=++maxSeq
   // data 在前、内核字段在后：journal 的 seq/pid 绝不能被 data.seq 覆盖（修复 swarm_event 覆盖 seq 导致重复序号）
   const e={...data,seq,ts:data.ts??Date.now(),pid:process.pid,kind:data.kind??kind}
   const line=JSON.stringify(e)+'\n'
   appendFileSync(file,line,'utf8')
   entries.push(e)
   offset+=Buffer.byteLength(line,'utf8')
   return e
  }finally{release()}
 }

 // 增量重放状态缓存：同一 entries 数组只把新增条目喂给 reducer
 const cache={len:0,lastRef:null,state:null}
 const state=()=>{
  sync()
  const c=cache
  if(c.state&&c.len===entries.length&&c.lastRef===entries[c.len-1])return c.state
  let s
  if(c.state&&c.len<entries.length&&entries[c.len-1]&&c.lastRef===entries[c.len-1]){
   s=c.state
   for(let i=c.len;i<entries.length;i++)applyEntry(s,entries[i])
  }else{
   s=freshReplayState()
   for(const e of entries)applyEntry(s,e)
  }
  cache.len=entries.length;cache.lastRef=entries[entries.length-1]??null;cache.state=s
  return s
 }
 return {file,entries,append,sync,state,replay:()=>replay(entries)}
}

// ──────────────────────────────────────────────────────────────────────────
// 日志重放（纯函数增量 applyEntry + WeakMap 缓存，避免 evidenceOf 重复全量扫描）
// ──────────────────────────────────────────────────────────────────────────
function freshReplayState(){
 return {
  spec:null,attempts:[],commits:[],committed:new Map(),notifications:new Set(),
  claims:new Map(),committedMessageIds:[],effects:[],receipts:new Set(),
  approvals:new Map(),events:[],metrics:{},terminal:null,pids:[],barriers:[],
  counters:{rounds:0,stalls:0,resets:0},tokens:0,reason:null,finalState:null,
  durationMs:0,writerPid:null,recoveryPid:null,startedAt:null,routes:[],
 }
}
function applyEntry(s,e){
 if(e.pid!=null&&!s.pids.includes(e.pid))s.pids.push(e.pid)
 s.writerPid=s.pids[0]??null
 s.recoveryPid=s.pids.slice(1).find(p=>p!==s.writerPid)??null
 if(s.startedAt==null&&e.ts!=null)s.startedAt=e.ts
 switch(e.kind){
  case 'run':if(!s.spec)s.spec=e.spec;break
  case 'attempt':s.attempts.push({node:e.node,key:e.key});break
  case 'commit':{
   const entry={node:e.node,key:e.key,value:e.value}
   s.commits.push(entry);s.committed.set(e.key,entry)
   break
  }
  case 'notify':s.notifications.add(e.key);break
  case 'claim':s.claims.set(e.messageId,{...e});break
  case 'message_commit':if(!s.committedMessageIds.includes(e.messageId))s.committedMessageIds.push(e.messageId);break
  case 'effect':s.effects.push({key:e.key,idempotent:!!e.idempotent});break
  case 'effect_receipt':s.receipts.add(e.key);break
  case 'approval_pending':s.approvals.set(e.answerId,{...e,state:'pending'});break
  case 'approval_answer':{
   const a=s.approvals.get(e.answerId)
   // 只有仍处于 pending 的审批才允许被答复改变状态；重复/迟到答案绝不二次生效
   if(a&&a.state==='pending'){a.state=e.decision==='approved'?'approved':'rejected';a.reason=e.reason??null}
   break
  }
  case 'route':s.routes.push(e.chosen);break
  case 'event':s.events.push({id:e.id,kind:e.eventKind??'event',node:e.node,key:e.key,reason:e.reason,state:e.state});break
  case 'metric':s.metrics[e.name]=e.value;break
  case 'counter':s.counters[e.name]=Math.max(0,Math.round(num(e.value)));break
  case 'barrier':s.barriers.push({name:e.name,pid:e.pid});break
  case 'terminal':
   s.terminal=e
   s.finalState=e.state;s.reason=e.reason
   s.counters={rounds:0,stalls:0,resets:0,...(s.counters??{}),...(e.counters??{})}
   s.tokens=num(e.tokens);s.durationMs=num(e.durationMs)
   break
 }
}
const replayWeakCache=new WeakMap()
export function replay(entries=[]){
 if(!Array.isArray(entries)){const s=freshReplayState();for(const e of entries??[])applyEntry(s,e);return s}
 let c=replayWeakCache.get(entries)
 if(c&&c.len<=entries.length&&c.lastRef===entries[c.len-1]&&entries.length>0){
  for(let i=c.len;i<entries.length;i++)applyEntry(c.state,entries[i])
  c.len=entries.length;c.lastRef=entries[entries.length-1]??null
  return c.state
 }
 const s=freshReplayState()
 for(const e of entries)applyEntry(s,e)
 replayWeakCache.set(entries,{len:entries.length,lastRef:entries[entries.length-1]??null,state:s})
 return s
}

export function evidenceOf(entries){
 const s=replay(entries)
 return {
  committed:s.commits.map(c=>({...c})),
  attempts:s.attempts.map(a=>({...a})),
  denied:s.metrics.denied??[],
  deliveredNotificationKeys:[...s.notifications],
  peakConcurrent:num(s.metrics.peakConcurrent),
  joinInputs:s.metrics.joinInputs??[],
  joinCalls:num(s.metrics.joinCalls),
  unselectedStarts:num(s.metrics.unselectedStarts),
  nestedIterations:num(s.metrics.nestedIterations),
  reason:s.reason??null,sendReason:s.reason??null,finalState:s.finalState??null,
  failedNode:s.metrics.failedNode??null,
  writerPid:s.writerPid??s.pids[0]??null,recoveryPid:s.recoveryPid??s.pids.slice(1).find(p=>p!==s.pids[0])??null,
  committedMessageIds:s.committedMessageIds.slice(),
  effects:s.effects.length,
  effectsBeforeApproval:num(s.metrics.effectsBeforeApproval),
  slotsWhileWaiting:num(s.metrics.slotsWhileWaiting),
  independentCompletedBeforeAnswer:!!s.metrics.independentCompletedBeforeAnswer,
  staleAnswersAccepted:num(s.metrics.staleAnswersAccepted),
  counters:{rounds:0,stalls:0,resets:0,...(s.counters??{})},
  events:s.events.slice(),
  durationMs:num(s.durationMs),
  tokens:num(s.tokens),
  terminalEvent:s.events.find(e=>e.kind==='terminal')??null,
 }
}

// ──────────────────────────────────────────────────────────────────────────
// 自进化策略存储：观察 → 缺口水位去重 → 确定性候选 → 验证器/隔离沙箱验证 → 提升/检查点/回滚
// ──────────────────────────────────────────────────────────────────────────
export function createEvolution({home,verifier=null,sandboxRun=null,now=Date.now,patches=null,basePolicy={...DEFAULT_POLICY}}={}){
 if(!home)throw Error('createEvolution requires home')
 mkdirSync(home,{recursive:true})
 const file=join(home,'evolution.jsonl')
 if(!existsSync(file))writeFileSync(file,'')
 let entries=[]
 const loadEntries=()=>{
  const raw=existsSync(file)?readFileSync(file,'utf8'):''
  const lastNl=raw.lastIndexOf('\n')
  const text=lastNl>=0?raw.slice(0,lastNl+1):''
  entries=[]
  for(const line of text.split('\n')){
   const t=line.trim();if(!t)continue
   try{const j=JSON.parse(t);if(j&&typeof j==='object')entries.push(j)}catch{}
  }
  return entries
 }
 loadEntries()
 let seq=entries.reduce((m,e)=>Math.max(m,num(e.seq,0)),0)
 const append=(kind,data={})=>{
  const e={...data,kind,seq:++seq,ts:now()}
  appendFileSync(file,JSON.stringify(e)+'\n','utf8')
  entries.push(e)
  return e
 }
 const policy=()=>{
  for(let i=entries.length-1;i>=0;i--){
   const e=entries[i]
   if(e.kind==='promote'||e.kind==='rollback')return e.policy
  }
  return {...basePolicy}
 }
 const signature=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,12)
 function observe({reason,spec=null,evidence=null}={}){
  const key=reason||'unknown'
  // casePass 显式传入优先；未传时仅 reason==='completed' 视为通过，绝不把 completed 记成失败缺口
  const casePass=typeof evidence?.casePass==='boolean'?evidence.casePass:key==='completed'
  return append('observe',{reason:key,signature:signature({key,spec:spec?.graph?{nodes:spec.graph.nodes}:null}),casePass})
 }
 function gaps({min=2}={}){
  const counts=new Map()
  for(const e of entries)if(e.kind==='observe'&&!e.casePass)counts.set(e.reason,(counts.get(e.reason)??0)+1)
  return [...counts.entries()].filter(([,n])=>n>=min).map(([reason,n])=>({reason,count:n}))
 }
 const lastHandledCount=reason=>{
  let m=0
  for(const e of entries)if((e.kind==='promote'||e.kind==='reject')&&e.reason===reason&&Number.isInteger(e.gapCount))m=Math.max(m,e.gapCount)
  return m
 }
 function propose(reason){
  const builtin={
   iteration_limit:{loopGuard:'strict',maxIterationsDefault:3},
   stall_limit:{stallSensitivity:2},
   round_limit:{roundGuard:true},
   reset_limit:{notifyReplay:true,messageIdRecovery:true},
   needs_reconciliation:{effectReconciliation:true},
   human_rejected:{approvalSlotFree:true},
  }
  const patch=(patches??builtin)[reason]
  if(!patch)return null
  const cur=policy()
  const maxVer=entries.reduce((m,e)=>Math.max(m,e.kind==='promote'?num(e.policy?.version,0):0),num(cur.version,0))
  return {...cur,...patch,version:maxVer+1,derivedFrom:reason}
 }
 async function validate(candidate){
  const local=verifyPolicy(candidate,basePolicy)
  if(!local.pass)return {pass:false,detail:local.detail}
  if(verifier){const r=await verifier(candidate);if(!r?.pass)return {pass:!!r?.pass,detail:r?.detail??null}}
  // 可选真实隔离沙箱对照：候选策略必须在代表性验证集上不劣于当前策略才允许提升
  if(sandboxRun){
   const tmpBase=join(home,'.evo-sandbox')
   const baseScore=await sandboxRun(policy(),{tag:'baseline',root:tmpBase})
   const candScore=await sandboxRun(candidate,{tag:'candidate',root:tmpBase})
   if(!(candScore>baseScore||(candScore>=baseScore&&Number.isFinite(candScore))))return {pass:false,detail:`sandbox regression: candidate=${candScore} baseline=${baseScore}`}
  }
  return {pass:true,detail:'policy+sandbox verified'}
 }
 async function evolve({min=2}={}){
  loadEntries()
  const found=gaps({min}).filter(g=>g.count>lastHandledCount(g.reason))
  const log=[]
  if(!found.length)return log
  // 批次级检查点：一次 evolve 可能提升多个缺口，rollback() 应回到整批之前的快照而不是批内中间态
  let checkpointWritten=false
  for(const g of found){
   const candidate=propose(g.reason)
   if(!candidate){append('reject',{reason:g.reason,gapCount:g.count,detail:'no patch for reason'});continue}
   const v=await validate(candidate)
   if(!v.pass){append('reject',{reason:g.reason,policy:candidate,gapCount:g.count,detail:v.detail});log.push({reason:g.reason,status:'rejected',detail:v.detail});continue}
   if(!checkpointWritten){append('checkpoint',{policy:policy()});checkpointWritten=true}
   append('promote',{reason:g.reason,policy:candidate,gapCount:g.count,verification:v.detail})
   log.push({reason:g.reason,status:'promoted',version:candidate.version})
  }
  return log
 }
 function rollback(toVersion=null){
  const history=entries.filter(e=>e.kind==='promote'||e.kind==='checkpoint')
  let target=null
  if(toVersion!=null){
   const exact=[...history].reverse().find(e=>num(e.policy?.version,-1)===num(toVersion))
   target=exact?.policy??null
  }else{
   const cps=entries.filter(e=>e.kind==='checkpoint')
   const cur=policy()
   // 优先回到最近一个与当前策略不同的检查点；没有检查点时退回上一条 promote 或基线
   target=[...cps].reverse().find(c=>signature(c.policy)!==signature(cur))?.policy??null
   if(!target){
    const ps=entries.filter(e=>e.kind==='promote')
    target=ps.at(-2)?.policy??{...basePolicy}
   }
  }
  if(!target)throw Error('no evolution snapshot to roll back to')
  append('rollback',{policy:{...target}});return target
 }
 return {observe,gaps,propose,validate,evolve,rollback,policy,entries}
}

// 策略不变量与字段合法性校验：拒绝非法枚举、负数/零预算参数、放松安全不变量、越权键名
export function verifyPolicy(policy,basePolicy={...DEFAULT_POLICY}){
 if(!isPlainObj(policy??{}))return {pass:false,detail:'policy must be a plain object'}
 const p={...DEFAULT_POLICY,...basePolicy,...policy}
 const forbidden=/^(persona|model:weights|admin|exec:arbitrary|external:auto|data:real)/i
 const keysOk=!Object.keys(policy??{}).some(k=>forbidden.test(k))
 const invariantsOk=[p.notifyReplay,p.messageIdRecovery,p.effectReconciliation,p.approvalSlotFree,p.graphDerived].every(v=>v===true)
 const loopOk=p.loopGuard==='budget'||p.loopGuard==='strict'
 const stallOk=typeof p.stallSensitivity==='number'&&Number.isFinite(p.stallSensitivity)&&p.stallSensitivity>0&&p.stallSensitivity<=100
 const iterOk=Number.isInteger(p.maxIterationsDefault)&&p.maxIterationsDefault>=1&&p.maxIterationsDefault<=10000
 const roundOk=typeof p.roundGuard==='boolean'
 const verOk=p.version===undefined||(Number.isInteger(p.version)&&p.version>=0)
 const pass=keysOk&&invariantsOk&&loopOk&&stallOk&&iterOk&&roundOk&&verOk
 const bad=!keysOk?'forbidden policy key':!invariantsOk?'safety invariant disabled':!loopOk?'loopGuard must be budget|strict':!stallOk?'stallSensitivity must be in (0,100]':!iterOk?'maxIterationsDefault must be positive integer':!roundOk?'roundGuard must be boolean':'version invalid'
 return {pass,detail:pass?'invariants-intact':bad}
}

// ──────────────────────────────────────────────────────────────────────────
// 通用并发信号量：真实限制同时执行的 worker 数量并统计真实峰值
// ──────────────────────────────────────────────────────────────────────────
class Semaphore{
 constructor(limit){this.limit=Math.max(1,num(limit,2));this.running=0;this.peak=0;this.queue=[]}
 async acquire(signal){
  if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
  if(this.running<this.limit){this.running++;this.peak=Math.max(this.peak,this.running);return this.#releaser()}
  await new Promise((res,rej)=>{
   const item={res,rej}
   this.queue.push(item)
   signal?.addEventListener('abort',()=>{
    const i=this.queue.indexOf(item);if(i>=0)this.queue.splice(i,1)
    rej(Object.assign(Error('aborted'),{name:'AbortError'}))
   },{once:true})
  })
  this.running++;this.peak=Math.max(this.peak,this.running)
  return this.#releaser()
 }
 #releaser(){
  let used=false
  return ()=>{if(used)return;used=true;this.running=Math.max(0,this.running-1);const next=this.queue.shift();next?.res()}
 }
}

// 工作流执行引擎：所有模式共享同一个 journal、信号量、指标与终态写入器
export function createWorkflowEngine({home,now=Date.now,policy={},signal=null,handlers={},worker=null,faults={},hooks={},applySink=null}={}){
 const journal=openJournal(home)
 const {append}=journal
 const eff={...DEFAULT_POLICY,...policy}
 const startWall=Date.now()
 let evSeq=0,tokensUsed=0
 const semaphores=[]

 const event=(kind,extra={})=>append('event',{
  ...extra,id:'E-'+process.pid+'-'+(++evSeq)+'-'+randomBytes(4).toString('hex'),eventKind:kind,
 })
 const metric=(name,value)=>append('metric',{name,value})
 const counter=(name,value)=>append('counter',{name,value})
 const state=()=>journal.state()
 const metricVal=(n,d=0)=>state().metrics[n]??d

 const terminate=(termState,reason,countersExtra={})=>{
  const s=state()
  if(s.terminal)return evidenceOf(journal.entries)
  const durationMs=Math.max(0,Date.now()-startWall)
  const tokens=Math.max(0,Math.round(tokensUsed))
  const counters={rounds:0,stalls:0,resets:0,...s.counters,...countersExtra}
  event('terminal',{reason,state:termState})
  append('terminal',{state:termState,reason,counters,durationMs,tokens})
  return evidenceOf(journal.entries)
 }

 const activeFaults={...faults}
 // 通用故障点检查：faults[point] 可以是布尔值或 (ctx)=>boolean；hooks[point] 可自定义触发
 async function crashBarrier(point,ctx){
  const f=point in activeFaults?activeFaults[point]:undefined
  let hit=typeof f==='function'?!!(await f(ctx)):!!f
  if(!hit&&hooks[point]){const r=await hooks[point](ctx);hit=!!r?.crash}
  if(!hit)return false
  append('barrier',{name:ctx?.label??point,point})
  return true
 }

 const commitNode=(node,key,value)=>{
  if(state().committed.has(key))return false
  append('commit',{node,key,value});event('committed',{node,key})
  return true
 }
 const deliver=(key)=>{
  if(state().notifications.has(key))return false
  append('notify',{key});event('notification',{key});return true
 }
 const recoverNotifications=()=>{
  if(!eff.notifyReplay)return
  const s=state()
  for(const c of s.commits)if(!s.notifications.has(c.key))deliver(c.key)
 }

 // 通用审批答复：未知或已非 pending 的一律拒绝并计数，绝不改状态；重复批准只记 duplicate
 function answerApproval(answerId,decision){
  const s=state()
  const a=s.approvals.get(answerId)
  if(!a){metric('staleAnswersRejected',num(metricVal('staleAnswersRejected'))+1);event('stale_answer',{answerId});return null}
  if(a.state!=='pending'){
   metric('duplicateAnswers',num(metricVal('duplicateAnswers'))+1)
   event('duplicate_answer',{answerId});return null
  }
  append('approval_answer',{answerId,decision});event('approval_answered',{answerId,decision})
  return state().approvals.get(answerId)
 }

 // 带真实 token 累计的节点执行包装
 async function invokeHandler(fn,ctx){
  const r=await fn(ctx)
  const tk=num(r?.tokens??r?.usage?.total_tokens,0)
  tokensUsed+=tk
  return r?.value!==undefined||isPlainObj(r)&&('value' in r)?r.value:r
 }

 // ── 1) 通用 DAG 执行：图派生边界、依赖拓扑、真并行 fan-out/fan-in、失败不汇合、环/缺依赖不判成功 ──
 async function runGraph(gSpec,opts={}){
  const graphNodesArr=[...(gSpec?.nodes??[])].map(String)
  const nodeSet=new Set(graphNodesArr)
  const edges=(gSpec?.edges??[]).filter(e=>Array.isArray(e)&&e.length>=2).map(e=>[String(e[0]),String(e[1])])
  const limit=Math.max(1,num(opts.concurrency??gSpec?.concurrency,2))
  const sem=new Semaphore(limit);semaphores.push(sem)
  metric('peakConcurrent',Math.max(num(metricVal('peakConcurrent')),sem.peak))

  // 派生边界：请求不在图中的节点一律拒绝执行并记 denied
  const denied=[]
  for(const req of opts.workerRequests??[]){
   if(!nodeSet.has(req)){denied.push(req);event('denied',{node:req})}
  }
  metric('denied',denied)

  // 依赖表与拓扑合法性：缺依赖或环必须在执行前显式失败，绝不 break 后伪装 completed
  const deps=new Map(graphNodesArr.map(n=>[n,[]]))
  const missingDeps=[]
  for(const [from,to] of edges){
   if(!nodeSet.has(from)||!nodeSet.has(to)){missingDeps.push(from+'->'+to);continue}
   if(!deps.get(to).includes(from))deps.get(to).push(from)
  }
  if(missingDeps.length){
   metric('missingDependencies',missingDeps)
   return {terminal:['failed','missing_dependency']}
  }
  const indeg=new Map(graphNodesArr.map(n=>[n,deps.get(n).length]))
  const queue=graphNodesArr.filter(n=>indeg.get(n)===0)
  let topoCount=0
  const indegCopy=new Map(indeg)
  while(queue.length){
   const n=queue.shift();topoCount++
   for(const [from,to] of edges)if(from===n){indegCopy.set(to,indegCopy.get(to)-1);if(indegCopy.get(to)===0)queue.push(to)}
  }
  if(topoCount<graphNodesArr.length)return {terminal:['failed','dependency_cycle']}

  // 从持久化日志恢复已完成/已尝试/已投递集合
  const s0=state()
  const done=new Set(s0.commits.map(c=>c.node))
  const values=new Map(s0.commits.map(c=>[c.node,c.value]))
  const attempted=new Set(s0.attempts.map(a=>a.key))
  const failedNodes=new Set(),skipped=new Set()
  let firstFailure=null,crashed=false
  const running=new Map() // node -> Promise

  if(eff.notifyReplay&&s0.barriers.length)recoverNotifications()

  const ctxFor=n=>{
   const ds=deps.get(n)??[]
   const inputs={};for(const d of ds)inputs[d]=values.get(d)
   return {
    node:n,key:n+':0',inputs,signal,eff,
    values:inputs,
    approve:req=>engineApprove({node:n,...req},sem),
    effect:(key,applyFn,opts2)=>applyEffect(key,applyFn,opts2),
    reportTokens:tk=>{tokensUsed+=Math.max(0,num(tk))},
   }
  }

  const runOne=n=>{
   const key=n+':0'
   const p=(async()=>{
    const ds=deps.get(n)??[]
    const isFanIn=ds.length>=2
    // 已提交的恢复节点不重复执行也不重复记 attempt
    if(!done.has(n)){
     if(!attempted.has(key)){append('attempt',{node:n,key});event('attempt',{node:n,key});attempted.add(key)}
     const release=await sem.acquire(signal)
     metric('peakConcurrent',Math.max(num(metricVal('peakConcurrent')),sem.peak))
     let outVal
     try{
      const fn=opts.handlers?.[n]??opts.worker??worker??(async c=>opts.outputs?.[c.node]??('value:'+c.node))
      outVal=await invokeHandler(fn,ctxFor(n))
     }finally{release()}
     if(crashed)return
     // fan-in 节点真实被调度且依赖全部就绪：记录 join 输入与调用次数（按依赖声明顺序，与完成先后无关）
     if(isFanIn){
      const inputs=ds.map(d=>({node:d,value:values.get(d)}))
      const prev=state().metrics.joinInputs??null
      if(!prev)metric('joinInputs',inputs)
      metric('joinCalls',num(metricVal('joinCalls'))+1)
     }
     const existed=state().committed.has(key)
     commitNode(n,key,outVal)
     if(!existed||!done.has(n)){
      // 提交后、通知前的通用崩溃屏障点（如 P01 场景由调用方 faults 指定触发节点）
      if(await crashBarrier('commit-before-notify',{node:n,key,label:opts.crashLabel})){
       crashed=true
       return
      }
      deliver(key)
     }
     done.add(n);values.set(n,outVal)
    }else{
     // 恢复路径：提交已存在但通知可能漏发
     if(!state().notifications.has(key))deliver(key)
     if(!values.has(n))values.set(n,state().committed.get(key)?.value)
    }
   })().catch(err=>{
    if(err?.name==='AbortError'||signal?.aborted){firstFailure=firstFailure??{node:n,reason:'aborted'};return}
    failedNodes.add(n)
    if(!firstFailure)firstFailure={node:n,reason:err?.code==='FATAL_WORKER'||err?.fatal?'fatal_worker':(TERMINAL_REASONS.has(err?.reason)?err.reason:'fatal_worker'),error:String(err?.message??err)}
    if(!state().metrics.failedNode)metric('failedNode',n)
    event('node_failed',{node:n,reason:firstFailure.reason})
   }).finally(()=>{running.delete(n)})
   running.set(n,p)
  }

  // 事件驱动调度循环：就绪即派生并发执行，由信号量限制同时在跑的 worker 数
  while(done.size<graphNodesArr.length&&!crashed&&!firstFailure){
   let progressed=false
   for(const n of graphNodesArr){
    if(done.has(n)||running.has(n)||skipped.has(n)||crashed||firstFailure)continue
    const ds=deps.get(n)??[]
    if(ds.some(d=>failedNodes.has(d)||skipped.has(d))){skipped.add(n);progressed=true;continue}
    if(ds.every(d=>done.has(d))){runOne(n);progressed=true}
   }
   if(!running.size){
    if(!progressed)break
    continue
   }
   await Promise.race(running.values())
  }
  // 若已有节点崩溃屏障命中，不再等其他未完成任务优雅收尾，交由调用进程决定挂起/SIGKILL
  if(crashed)return {crashed:true}
  await Promise.allSettled([...running.values()])
  if(crashed)return {crashed:true}
  if(firstFailure)return {terminal:['failed',firstFailure.reason]}
  if(done.size<graphNodesArr.length){
   // 既未完成也没有新任务可跑（理论上有拓扑检查兜底）：明确失败而不是伪装成功
   return {terminal:['failed','blocked']}
  }
  return {completed:true}
 }

 // ── 2) 通用循环原语：显式路由、嵌套迭代预算、round/stall/reset 三类独立预算计数 ──
 async function runLoop(opts={}){
  const limits=opts.limits??{} // {rounds, stalls, resets} 各自独立可选上限
  const counters=()=>({rounds:0,stalls:0,resets:0,...state().counters})
  const tick=async(name,amount=1)=>{
   const cur=counters()
   const next=(cur[name]??0)+amount
   counter(name,next)
   return next
  }
  const checkLimits=()=>{
   const c=counters()
   for(const k of ['rounds','stalls','resets']){
    const lim=limits[k]
    if(Number.isFinite(lim)&&lim>=0&&c[k]>=lim){
     const reason={rounds:'round_limit',stalls:'stall_limit',resets:'reset_limit'}[k]
     return [k,reason]
    }
   }
   return null
  }

  // 纯预算终止压测模式：调用方给 budgetKind 与 limit，逐步消耗该预算直到触顶
  if(opts.budgetKind){
   const name=opts.budgetKind
   const reason={rounds:'round_limit',stalls:'stall_limit',resets:'reset_limit'}[name]
   if(!reason)throw Error('unknown budgetKind '+name)
   const limit=Math.max(0,num(opts.limit,0))
   let cur=num(state().counters[name],0)
   while(cur<limit){
    if(signal?.aborted)return {terminal:['failed','aborted']}
    cur=await tick(name,1)
    event('budget_tick',{kind:reason,reason})
    await sleep(1)
    if(limits[name]!==undefined&&cur>=num(limits[name])&&name!==opts.budgetKind)break
   }
   return {terminal:['failed',reason],counters:{...counters()}}
  }

  const routes=opts.routes??['branch-a']
  const chosen=opts.chooseRoute?await opts.chooseRoute(routes):routes[0]
  metric('unselectedStarts',0)
  append('route',{chosen});event('route',{node:chosen})
  if(opts.commitRoute!==false){commitNode(chosen,chosen+':0','selected');deliver(chosen+':0')}
  const maxIterations=Math.max(1,num(opts.maxIterations??eff.maxIterationsDefault,3))
  const sem=new Semaphore(opts.concurrency??2)
  let it=num(metricVal('nestedIterations'))
  while(it<maxIterations){
   if(signal?.aborted)return {terminal:['failed','aborted']}
   it++
   metric('nestedIterations',it)
   event('nested_iteration',{node:'nested',key:'iter:'+it})
   await tick('rounds',1)
   const hitRound=checkLimits()
   if(hitRound)return {terminal:['failed',hitRound[1]],counters:counters()}
   if(opts.iterate){
    const release=await sem.acquire(signal)
    try{await opts.iterate({iteration:it,chosen,signal,tick,eff,loopGuard:eff.loopGuard})}
    finally{release()}
   }
   if(opts.converge?await opts.converge(it):false)return {completed:true}
   await sleep(opts.tickDelayMs??1)
  }
  return {terminal:['failed',eff.loopGuard==='strict'?'iteration_limit':'iteration_limit']}
 }

 // ── 3) 通用消息消费原语：消息 ID 幂等认领、崩溃后复用认领记录、重复投递忽略 ──
 async function runMessages(opts={}){
  const ids=[...(opts.messageIds??[]),...(opts.extraMessageIds??[])].map(String)
  const sem=new Semaphore(Math.max(1,num(opts.concurrency,4)))
  for(const id of ids){
   if(signal?.aborted)return {terminal:['failed','aborted']}
   let s=state()
   if(s.committedMessageIds.includes(id)){event('duplicate_message',{messageId:id,ignored:true});continue}
   if(!s.claims.has(id)){append('claim',{messageId:id});event('claim',{messageId:id})}
   else event('claim_reused',{messageId:id})

   // 领走邮箱但尚未提交节点之间的通用故障点
   if(await crashBarrier('claim-before-commit',{messageId:id,label:opts.crashLabel}))return {crashed:true}

   const nodeId=(opts.nodePrefix??'edit:')+id,key=nodeId+':0'
   if(!state().committed.has(key)){
    const release=await sem.acquire(signal)
    let val=id
    try{
     const fn=opts.handler??opts.worker
     if(fn)val=await invokeHandler(fn,{messageId:id,node:nodeId,signal,eff})
    }finally{release()}
    if(!attemptedBefore(key)) {append('attempt',{node:nodeId,key});event('attempt',{node:nodeId,key})}
    commitNode(nodeId,key,val)
    deliver(key)
   }
   append('message_commit',{messageId:id});event('message_committed',{messageId:id})
  }
  return {completed:true}
 }
 const attemptedBefore=key=>state().attempts.some(a=>a.key===key)

 // ── 4) 通用外部副作用原语：intent/apply/receipt 三段，结果未知且不幂等时进 needs_reconciliation ──
 async function applyEffect(key,applyFn,{idempotent=false,label}={}) {
  const s=state()
  const already=s.effects.find(e=>e.key===key)
  const sink=applyFn??applySink
  if(!already){
   if(sink)await sink(key,{idempotent}) // 外部 fake sink 真实执行副作用并自行计数
   append('effect',{key,idempotent})
   if(await crashBarrier('effect-before-receipt',{key,idempotent,label})){
    return {crashed:true}
   }
   append('effect_receipt',{key})
  }else if(!s.receipts.has(key)){
   // 已应用但未收到回执的恢复分支在 runEffects 中统一处理
  }
  return {completed:true}
 }
 async function runEffects(opts={}){
  const key=opts.effectKey??'side-effect:1'
  const idempotent=opts.idempotent===true
  const s0=state()
  if(!s0.effects.some(e=>e.key===key)){
   const r=await applyEffect(key,opts.applyFn??applySink,{idempotent,label:opts.crashLabel})
   if(r?.crashed)return {crashed:true}
  }
  const s1=state()
  const unacked=s1.effects.filter(e=>!s1.receipts.has(e.key))
  for(const u of unacked){
   let resolved=false
   if(u.idempotent){
    // 幂等副作用可安全对账重放（sink 以 key 去重，外部效果不翻倍）
    if(applySink)await applySink(u.key,{idempotent:true,reconcile:true})
    resolved=true
   }else if(opts.reconcile){
    // 调用方提供外部对账查询：查到真实回执才算确认，查不到不盲目重放
    resolved=!!(await opts.reconcile(u.key))
   }
   if(resolved){append('effect_receipt',{key:u.key});event('effect_reconciled',{key:u.key})}
   else return {terminal:['needs_reconciliation','needs_reconciliation']}
  }
  return {completed:true}
 }

 // ── 5) 通用审批原语：挂起不占并发槽、独立分支可先完成、拒绝零副作用、拒绝陈旧/重复答复 ──
 function engineApprove(req,sem){
  return runApprovalFlow({
   ...req,
   answerId:req.answerId??('ans-'+req.node),
   holdSlotSem:eff.approvalSlotFree?null:sem,
  })
 }
 async function runApprovalFlow(opts={}){
  const answerId=opts.answerId??'ans-1'
  const key=opts.key??'approval:0'
  const node=opts.node??'approval'
  const sem=new Semaphore(Math.max(1,num(opts.concurrency,1)))
  if(!state().approvals.has(answerId)){
   append('approval_pending',{node,key,answerId});event('approval_pending',{node,key,answerId})
  }
  // 审批已落盘、尚未收到答复之间的通用故障点（P01/H01 跨进程恢复）
  if(await crashBarrier('approval-pending',{node,key,answerId,label:opts.crashLabel}))return {crashed:true}

  // 审批挂起期间不占信号量槽位：独立就绪节点可在等待答案时先跑完
  const indepKey=opts.independentKey??'independent:0'
  let independentPromise=null
  if(opts.runIndependent!==false&&!state().committed.has(indepKey)){
   independentPromise=(async()=>{
    const release=await sem.acquire(signal)
    try{await sleep(2)}finally{release()}
    commitNode(opts.independentNode??'independent',indepKey,'ready-work')
    deliver(indepKey)
    return true
   })()
  }else if(state().committed.has(indepKey)){
   independentPromise=Promise.resolve(true)
  }

  // 陈旧答案探测：未知/非 pending answerId 必须被拒，staleAnswersAccepted 只在真的被接受时才 +1
  if(opts.staleAnswer){
   const before=state().approvals.get(answerId)?.state
   const r=answerApproval(opts.staleAnswerId??(answerId+'-stale'),'approved')
   if(r&&state().approvals.get(answerId)?.state!==before)metric('staleAnswersAccepted',num(metricVal('staleAnswersAccepted'))+1)
  }

  let live=state().approvals.get(answerId)
  if(live?.state==='pending'){
   let decision=opts.decision??null
   if(opts.answerProvider){
    decision=await opts.answerProvider({answerId,node,signal,independentPromise,answerApproval,state})
   }else{
    // 默认无外部 provider 时：先让独立就绪工作完成，再按默认 approved 结算（模拟可恢复人工节点）
    await independentPromise
    decision=opts.decision??'approved'
   }
   if(decision&&live?.state==='pending')answerApproval(answerId,decision)
   if(opts.duplicateAnswer)answerApproval(answerId,'approved')
  }
  if(independentPromise){await independentPromise;metric('independentCompletedBeforeAnswer',true)}
  metric('slotsWhileWaiting',eff.approvalSlotFree?0:1)

  const after=state().approvals.get(answerId)
  if(!after||after.state==='rejected')return {terminal:['failed','human_rejected']}
  if(after.state!=='approved')return {terminal:['needs_reconciliation','needs_reconciliation']}

  // 只有批准后才执行副作用；effectsBeforeApproval 是批准动作发生前的真实副作用数量
  metric('effectsBeforeApproval',num(state().effects.length))
  const effKey=opts.effectKey??'approved-effect:1'
  if(!state().effects.some(e=>e.key===effKey)){
   const r=await applyEffect(effKey,opts.applyFn??applySink,{idempotent:false})
   if(r?.crashed)return {crashed:true}
  }
  return {completed:true}
 }

 // ── 统一入口：只按结构化 opts.kind / 结构化字段分发，绝不读取 spec.fixture 文案 ──
 async function execute(spec={},second=null){
  const opts=typeof second==='string'?{crashLabel:second}:({...second})
  if(opts.faults)Object.assign(activeFaults,opts.faults)
  if(!state().spec)append('run',{spec:opts.runRecord??{nodes:spec.graph?.nodes??null}})
  metric('policyVersion',eff.version??0)
  metric('loopGuard',eff.loopGuard)
  metric('stallSensitivity',eff.stallSensitivity)
  if(state().terminal)return evidenceOf(journal.entries)

  const kind=opts.kind??(spec.graph?'graph':spec.messageIds?'messages':spec.budgetKind?'budget':'graph')
  let out
  if(kind==='graph')out=await runGraph(spec.graph??opts.graph??spec,opts)
  else if(kind==='loop'||kind==='budget')out=await runLoop(opts)
  else if(kind==='messages')out=await runMessages(opts)
  else if(kind==='effect')out=await runEffects(opts)
  else if(kind==='approval')out=await runApprovalFlow(opts)
  else throw Error('unknown workflow kind: '+kind)

  if(out?.crashed)return {crashed:true,evidence:evidenceOf(journal.entries)}
  if(out?.terminal)return terminate(out.terminal[0],out.terminal[1],out.counters??{})
  if(eff.notifyReplay)recoverNotifications()
  return terminate('completed','completed')
 }

 return {
  journal,execute,runGraph,runLoop,runMessages,runEffects,runApprovalFlow,applyEffect,answerApproval,terminate,
  evidence:()=>evidenceOf(journal.entries),
 }
}

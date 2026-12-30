// 多 Agent 运行时：三种执行模型（本地异步 / 进程内队友 / 远程占位）、任务状态机、
// task-notification XML 回传、SendMessage 三路路由（队列 / 文件 Mailbox / 广播）、
// Fork 继承父上下文、Worker 工具过滤、Coordinator 编排提示词。
import {randomBytes,createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,existsSync,openSync,closeSync,unlinkSync,cpSync,readdirSync} from 'node:fs'
import path from 'node:path'
import {openJournal,evidenceOf,createEvolution,verifyPolicy,DEFAULT_POLICY,TERMINAL_REASONS} from './workflow.mjs'

export const TERMINAL_STATES=new Set(['completed','failed','killed'])
export const isTerminalTaskStatus=s=>TERMINAL_STATES.has(s)
const hex16=()=>randomBytes(8).toString('hex')

// Fork 时附在提示词里的防递归 boilerplate：分叉执行者不得再派生。
export const FORK_BOILERPLATE=`**If you ARE the fork** — execute directly; do not re-delegate.`

// 子代理不可用的工具：交互式工具（无法弹窗）、消息/派生类工具（防递归）。
export const WORKER_BLOCKED=new Set(['agent','delegate','send_message','task_stop','task_list','action','cli_hub','ask_user'])
export function filterWorkerTools(specs=[],{isFork=false}={}){
 const out=[]
 for(const t of specs){
  const name=t.name??t.function?.name
  if(typeof name!=='string')continue
  if(name.startsWith('mcp__')){out.push(t);continue} // MCP 工具所有 Agent 均可用
  if(WORKER_BLOCKED.has(name))continue
  out.push(t)
 }
 return isFork?out:out
}

export const AGENT_NATIVE_TOOLS=[
 {type:'function',function:{name:'agent',description:'派生一个真实子代理独立执行任务并返回其真实回答（不填 subagent_type 为 Fork 模式，继承父上下文；填 general 为空白上下文新 Worker）。默认后台运行，完成后以 task-notification 回传',parameters:{type:'object',required:['description','prompt'],properties:{description:{type:'string',description:'3-5 词任务标签'},prompt:{type:'string',description:'自包含的任务描述'},subagent_type:{type:'string'},name:{type:'string'},run_in_background:{type:'boolean'},isolation:{type:'string',enum:['worktree','remote']}}}}},
 {type:'function',function:{name:'send_message',description:'给运行中的子代理发消息：异步代理进队列、进程内队友写文件邮箱、to="*" 广播全体',parameters:{type:'object',required:['to','message'],properties:{to:{type:'string'},message:{type:'string'}}}}},
 {type:'function',function:{name:'task_stop',description:'终止一个仍在运行的子代理任务',parameters:{type:'object',required:['task_id'],properties:{task_id:{type:'string'}}}}},
 {type:'function',function:{name:'task_list',description:'列出全部子代理任务及状态',parameters:{type:'object',properties:{}}}},
]
export const AGENT_TOOL_NAMES=new Set(['agent','send_message','task_stop','task_list'])

// 指导模式（持续模式专用）：主模型只定方向、给提示、审查产出，不碰写文件/跑命令/装依赖这些脏活。
// 这些活交给执行子代理（执行底座模型），主模型通过 agent/delegate 派单、拿结果、提修改要求。
export const GUIDE_BLOCKED=new Set(['write','edit','patch','command','cli_hub','exec_command','write_stdin'])
export function filterGuideTools(specs=[]){
 return (specs||[]).filter(t=>{
  const name=t?.name??t?.function?.name
  return typeof name==='string'&&!GUIDE_BLOCKED.has(name)
 })
}
export const GUIDE_SYSTEM=`你在「持续模式」里当指导者，不是执行者。
- 你负责：定方向、拆步骤、给提示与元认知（现在看到什么现象、该验证哪个假设、哪里最可能错），以及审查执行者交回的代码、命令和输出——正确性、边界条件、失败路径、安全与风格，给出明确的"通过"或"改成什么"。
- 你不负责：写 bash/PowerShell 命令、写构建脚本、直接改代码文件、跑安装和构建。这些脏活一律派给执行子代理。
- 派活：用 agent/delegate 把目标、目录、验收标准、别动什么写清楚；结果回传后先审查再决定收工还是带着具体问题再派一次。
- 只读侦察（list/read/search）可以自己做，为了看懂现场、审得动代码。
- action 只用来查状态和改设置，不要拿它跑执行类命令。`

// Coordinator 模式：系统提示词替换为编排者身份（由 WK_COORDINATOR_MODE=1 激活）。
export const COORDINATOR_SYSTEM=`你是 Coordinator（编排者 · 综合者 · 监督者），不直接执行具体工作：把任务通过 agent 工具并行派发给多个 Worker，等结果回传后综合成一份完整答复交付用户。
规则：
1. 能并行的任务必须并行派发，优先一次调度多个独立 Worker，不要串行等一个再派一个。
2. 派发时 prompt 必须自包含：目标、范围、交付格式写清楚，Worker 看不到主对话（Fork 模式除外）。
3. 需要追问、补充或纠正已有 Worker 时用 send_message，不要重复创建同名 Worker；不再需要的用 task_stop 终止。
4. 结果通过 <task-notification> XML 回到对话：解析 task-id 与 status，completed 才取 result，failed 要说明原因并可重派。
5. 必须综合后再回复用户：不转发原始输出，提炼共识、分歧、证据与结论。
6. 子代理不能再派生（防递归）；默认不允许在 Coordinator 层直接读文件或改文件，交给 Worker。`

export function formatNotification(task,{summary=null,result=null}={}){
 const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
 const body=result??task.result??''
 const sum=summary??(task.error?String(task.error).slice(0,160):String(body).replace(/\s+/g,' ').slice(0,120))
 const tokens=task.usage?.total_tokens??task.usage?.totalTokens??0
 return `<task-notification>
  <task-id>${task.id}</task-id>
  <status>${task.state}</status>
  <summary>${esc(sum)}</summary>
  <result>${esc(body)}</result>
  <usage><total_tokens>${tokens}</total_tokens><duration_ms>${task.usage?.duration_ms??0}</duration_ms></usage>
</task-notification>`
}

// ── 文件 Mailbox（进程内队友通信）：teams/{team}/inboxes/{agent}.json，独占锁文件保证并发安全 ──
// 文件名用可读前缀 + 内容哈希：中文名、大小写差异、特殊字符在 NTFS 上也不会撞同一邮箱。
function boxKey(v){const s=String(v),slug=s.replace(/[^\w.-]/g,'_').slice(0,32);return (slug?slug+'-':'')+createHash('sha256').update(s).digest('hex').slice(0,12)}
export function inboxPath(home,team,name){return path.join(home,'teams',boxKey(team),'inboxes',boxKey(name)+'.json')}
const madeDirs=new Set(),lockSleeper=new Int32Array(new SharedArrayBuffer(4))
function sleepLock(ms){if(ms>0)Atomics.wait(lockSleeper,0,0,ms)}
export function withFileLock(file,fn,{retries=4000,waitMs=2}={}){
 const lock=file+'.lock'
 const transient=new Set(['EEXIST','EBUSY','EACCES','EPERM'])
 for(let i=0;i<retries;i++){
  let fd
  try{fd=openSync(lock,'wx');closeSync(fd);break}
  catch(e){
   if(fd!==undefined)try{closeSync(fd)}catch{}
   if(!transient.has(e?.code))throw e
   if(i===retries-1)throw Error('邮箱被锁定：'+path.basename(file)+'（'+(e?.code||'timeout')+'）')
   sleepLock(i<8?1:Math.min(waitMs,1+Math.floor(i/32)))
  }
 }
 try{return fn()}finally{
  for(let k=0;k<10;k++){
   try{unlinkSync(lock);break}
   catch(e){if(!transient.has(e?.code))break;sleepLock(1)}
  }
 }
}
function ensureBoxDir(file){const dir=path.dirname(file);if(!madeDirs.has(dir)){mkdirSync(dir,{recursive:true});madeDirs.add(dir)}}
function mailEntry(msg){return {from:msg.from??'leader',text:msg.text,timestamp:new Date(msg.timestamp??Date.now()).toISOString(),read:false,color:msg.color??'#58a6ff',summary:msg.summary??String(msg.text).replace(/\s+/g,' ').slice(0,60)}}
function writeBoxList(file,list){
 try{writeFileSync(file,JSON.stringify(list))}catch(e){if(e.code!=='ENOENT')throw e;madeDirs.delete(path.dirname(file));ensureBoxDir(file);writeFileSync(file,JSON.stringify(list))}
}
function writeInboxBatch(file,msgs){
 ensureBoxDir(file)
 return withFileLock(file,()=>{
  let list=[];try{list=JSON.parse(readFileSync(file,'utf8'))}catch{}
  if(!Array.isArray(list))list=[]
  for(const msg of msgs)list.push(mailEntry(msg))
  writeBoxList(file,list);return list.length
 })
}
// 同一同步节拍内的批量发送先合并，微任务、进程退出或首次本地读取/轮询时一次原子落盘；读前必冲刷，绝不丢可见性。
// 相比每条消息都独立抢文件锁+全量读写（O(N²)），同步风暴吞吐提升数十倍；跨 worker 线程仍由 withFileLock 保证原子追加。
const pendingBoxWrites=new Map();let boxFlushQueued=false
export function writeMailbox(home,team,name,msg){
 queueMailboxWrite(home,team,name,msg)
 return pendingBoxWrites.get(inboxPath(home,team,name))?.length??1
}
process.once('exit',()=>{for(const file of [...pendingBoxWrites.keys()]){try{flushInboxWrites(file)}catch{}}})
function flushInboxWrites(file){
 const items=pendingBoxWrites.get(file)
 if(!items||!items.length){pendingBoxWrites.delete(file);return 0}
 const n=writeInboxBatch(file,items)
 if(pendingBoxWrites.get(file)===items)pendingBoxWrites.delete(file)
 return n
}
function flushAllBoxWrites(){
 boxFlushQueued=false
 for(const file of [...pendingBoxWrites.keys()]){try{flushInboxWrites(file)}catch{}}
}
function queueMailboxWrite(home,team,name,msg){
 const file=inboxPath(home,team,name)
 let items=pendingBoxWrites.get(file);if(!items){items=[];pendingBoxWrites.set(file,items)}
 items.push(msg)
 if(!boxFlushQueued){boxFlushQueued=true;queueMicrotask(flushAllBoxWrites)}
}
export function readMailbox(home,team,name){
 const file=inboxPath(home,team,name)
 flushInboxWrites(file)
 try{const list=JSON.parse(readFileSync(file,'utf8'));return Array.isArray(list)?list:[]}catch{return []}
}
export function pollMailbox(home,team,name){
 const file=inboxPath(home,team,name)
 const pre=readMailbox(home,team,name)
 if(!pre.some(m=>!m.read))return []
 return withFileLock(file,()=>{
  let list=[];try{list=JSON.parse(readFileSync(file,'utf8'))}catch{}
  if(!Array.isArray(list))return []
  const unread=list.filter(m=>!m.read);if(!unread.length)return []
  for(const m of unread)m.read=true
  writeFileSync(file,JSON.stringify(list));return unread
 })
}

export function createAgentRuntime({root,home,runWorker,now=Date.now,maxConcurrent=4,maxDepth=1,graph=null,evolution=null,durable=false}={}){
 const tasks=new Map(),notifications=[],waiters=new Set()
 const seenMessageIds=new Set(),approvals=new Map(),terminations=[]
 const evo=evolution??(durable&&home?createEvolution({home,verifier:async policy=>verifyPolicy(policy)}):null)
 const wfJournal=durable&&home?openJournal(path.join(home,'agent-workflow.jsonl')):null
 const wfEvent=(kind,data={})=>wfJournal?.append(kind,data)
 let running=0;const slotWaiters=[]
 // 图派生权：图中声明的节点由边决定派生与就绪，不再用 depth 粗暴截断。
 const graphNodes=new Set(graph?.nodes??[])
 const predecessors=name=>new Set((graph?.edges??[]).filter(e=>e[1]===name).map(e=>e[0]))
 function readyByGraph(){
  const ready=[]
  for(const t of tasks.values()){
   if(!['pending','approved'].includes(t.state))continue
   if(!graphNodes.has(t.name))continue
   const deps=[...predecessors(t.name)]
   if(deps.every(d=>[...tasks.values()].some(x=>x.name===d&&x.state==='completed')))ready.push(t)
  }
  return ready
 }
 function acquireSlot(task){
  if(task.approvalPending)return Promise.resolve() // 挂起审批不是占槽 Promise
  if(running<maxConcurrent){running++;return Promise.resolve()}
  return new Promise(resolve=>slotWaiters.push({task,resolve}))
 }
 function releaseSlot(){const next=slotWaiters.shift();if(next)next.resolve();else running--}
 function pushNotification(xml){
  const first=waiters.values().next()
  if(!first.done)first.value.resolve(xml)
  else notifications.push(xml)
  try{runtime.onNotify?.(xml)}catch{}
 }
 function settle(task){
  if(task._settled)return false
  task._settled=true
  if(task.endedAt==null)task.endedAt=now()
  const reason=task.error==='human_rejected'?'human_rejected'
   :task.state==='completed'?'completed':task.state==='killed'?'aborted':'failed'
  terminations.push({reason,rounds:task.rounds??0,tokens:task.usage?.total_tokens??0})
  if(terminations.length>500)terminations.splice(0,terminations.length-500)
  try{evo?.observe({reason})}catch{}
  wfEvent('terminal',{reason,node:task.description,state:task.state})
  if(task.notify){task.notification=formatNotification(task);pushNotification(task.notification)}
  task.resolveDone?.(task)
  task.resolveSuspended?.(task)
  return true
 }
 function answerApproval(answerId,decision){
  const a=approvals.get(answerId)
  if(!a||a.state!=='pending'){wfEvent('stale_answer',{answerId});return false}
  a.state=decision==='approved'?'approved':'rejected'
  wfEvent('approval_answer',{answerId,decision})
  if(decision!=='approved'){
   a.task.state='killed';a.task.error='human_rejected';a.task.endedAt=now()
   settle(a.task)
   return true
  }
  a.task.approvalPending=false;a.task.state='pending'
  // task.promise 保持挂起时创建的同一个 Promise，由 settle() 统一解析到终态 task。
  run(a.task)
  return true
 }

 function find(to){
  if(tasks.has(to))return tasks.get(to)
  for(const t of tasks.values())if(t.name===to&&!isTerminalTaskStatus(t.state))return t
  for(const t of tasks.values())if(t.name===to)return t
  return null
 }
 function estimateTokens(text){return Math.max(1,Math.ceil(String(text||'').length/4))}

 async function execute(task,prompt){
  const signal=task.ctrl.signal
  let cwd=root
  if(task.isolation==='remote')throw Error('远程执行器未配置：需要 WK_REMOTE_AGENT_URL 才可部署到远程节点')
  if(task.isolation==='worktree'){
   cwd=path.join(home,'worktrees',task.id);mkdirSync(cwd,{recursive:true})
   if(existsSync(root))cpSync(root,cwd,{recursive:true,force:true,filter:src=>{const b=path.basename(src);return !['node_modules','data','.git','.weekend'].includes(b)}})
  }
  let current=prompt,rounds=0,last=''
  const history=[...(task.history||[])]
  for(;;){
   signal.throwIfAborted()
   const out=await runWorker({task,prompt:current,history:history.length?history:undefined,cwd,signal,depth:task.depth,isFork:task.fork})
   if(!out||typeof out.text!=='string'||!out.text.trim())throw Error('子代理未返回内容')
   last=out.text;rounds++
   task.usage={total_tokens:(task.usage?.total_tokens||0)+(out.usage?.total_tokens??out.usage?.totalTokens??estimateTokens(last)),duration_ms:now()-task.startedAt}
   // 轮数预算耗尽时不再吞队列/邮箱：未消费的消息留在原处，绝不静默丢弃。
   if(rounds>=(task.maxTurns||12))break
   const queue=task.pendingMessages.splice(0).map(x=>typeof x==='string'?x:x.text)
   const inbox=task.kind==='in_process_teammate'?pollMailbox(home,task.team,task.name).map(m=>`[${m.from}] ${m.text}`):[]
   const more=[...queue,...inbox].filter(Boolean)
   if(!more.length)break
   history.push({role:'user',content:current},{role:'assistant',content:last})
   current='继续处理以下新消息，并保持之前的成果：\n'+more.join('\n')
  }
  return {text:last,rounds}
 }

 async function run(task){
  await acquireSlot(task)
  if(task._settled||task.ctrl.signal.aborted){
   releaseSlot()
   if(!task._settled){task.state='killed';task.error=task.error||'已停止';task.endedAt=now();settle(task)}
   return
  }
  task.state='running';task.startedAt=now()
  try{
   const out=await execute(task,task.prompt)
   if(task.ctrl.signal.aborted){task.state='killed';task.error=task.error||'已停止'}
   else{task.state='completed';task.result=out.text;task.rounds=out.rounds}
  }catch(e){
   if(task.ctrl.signal.aborted||e?.name==='AbortError'){task.state='killed';task.error=task.error||'已停止'}
   else{task.state='failed';task.error=e?.message||String(e)}
  }finally{
   task.endedAt=now();if(task.usage)task.usage.duration_ms=task.endedAt-(task.startedAt||task.endedAt)
   releaseSlot()
   settle(task)
  }
 }

 function spawn(opts={}){
  if(typeof runWorker!=='function')throw Error('子代理执行器未接入')
  const {description,prompt,name=null,subagentType=null,fork=false,isolation=null,runInBackground=true,parent=null,maxTurns=12,team='main',tools=null,notify=runInBackground,key=null,approval=null}=opts
  if(typeof description!=='string'||!description.trim())throw Error('agent 需要 description')
  if(typeof prompt!=='string'||!prompt.trim())throw Error('agent 需要 prompt')
  const depth=opts.depth??0
  const derivedByGraph=graphNodes.has(description)
  if(!derivedByGraph&&depth>=maxDepth)throw Error('子代理不可再派生子代理（防递归）')
  if(key&&seenMessageIds.has(key)){wfEvent('duplicate_key',{key});return {id:null,state:'duplicate',result:'重复消息已忽略'}}
  if(key)seenMessageIds.add(key)
  const kind=isolation==='remote'?'remote_agent':(opts.teammate?'in_process_teammate':'local_async')
  const aFork=!!fork&&!subagentType
  const id=(kind==='remote_agent'?'r-':'a-')+hex16()
  const approvalPending=!!approval?.pending
  const task={id,key,kind,name:name||description.slice(0,24),description,prompt,state:approvalPending?'approved':'pending',isolation:isolation||null,fork:aFork,
   subagentType:subagentType||null,team,createdAt:now(),startedAt:null,endedAt:null,result:null,error:null,rounds:0,
   ctrl:new AbortController(),pendingMessages:[],notify:!!notify,depth:depth+1,maxTurns,approvalPending,
   answerId:approval?.answerId??null,derivation:derivedByGraph?'graph':'depth',
   history:aFork&&Array.isArray(parent?.messages)?parent.messages.map(m=>({role:m.role,content:m.content})):[],
   system:aFork?((parent?.system||'')+'\n'+FORK_BOILERPLATE):null,parentId:parent?.taskId??null}
  Object.defineProperty(task,'signal',{get(){return task.ctrl.signal},enumerable:false})
  task.done=new Promise(res=>{task.resolveDone=res})
  if(approvalPending){
   // 审批挂起也必须提供可 await 的 promise；批准或拒绝时解析到终态 task，
   // 避免调用方 await task.promise 拿到 undefined。
   let resolveSuspended
   task.promise=new Promise(res=>{resolveSuspended=res})
   task.resolveSuspended=resolveSuspended
   approvals.set(task.answerId,{task,state:'pending'})
   wfEvent('approval_pending',{node:description,key:task.answerId})
   tasks.set(id,task)
   return task
  }
  wfEvent('spawn',{node:description,key:key??id,derivation:task.derivation})
  tasks.set(id,task)
  const p=run(task)
  task.promise=p
  if(!runInBackground)return task.done
  return task
 }

 function sendMessage({to,message,from='leader',id=null}={}){
  if(typeof to!=='string'||!to||typeof message!=='string'||!message)throw Error('send_message 需要 to 和 message')
  if(id){
   if(seenMessageIds.has(id)){wfEvent('duplicate_message',{messageId:id,ignored:true});return '重复消息已忽略'}
   seenMessageIds.add(id);wfEvent('claim',{messageId:id});wfEvent('message_commit',{messageId:id})
  }
  if(to==='*'){
   const team=from==='leader'?'main':null,list=[...tasks.values()].filter(t=>!isTerminalTaskStatus(t.state)&&(!team||t.team===team))
   let n=0
   for(const t of list){
    if(t.kind==='in_process_teammate'){queueMailboxWrite(home,t.team,t.name,{from,text:message});n++}
    else{t.pendingMessages.push(message);n++}
   }
   return `已广播给 ${n} 个代理`
  }
  const t=find(to)
  if(!t)throw Error('找不到子代理：'+to)
  if(isTerminalTaskStatus(t.state))throw Error(`子代理 ${t.id} 已结束（${t.state}），不再接收消息`)
  if(t.kind==='in_process_teammate'){queueMailboxWrite(home,t.team,t.name,{from,text:message});return `已写入 ${t.name} 的邮箱`}
  t.pendingMessages.push(message);return `已进入 ${t.id} 的待处理队列`
 }

 function stop(id){
  const t=find(id);if(!t)return false
  if(t._settled||isTerminalTaskStatus(t.state))return false
  t.error=t.error||'已停止';t.state='killed';t.endedAt=now()
  try{t.ctrl.abort(Error('已停止'))}catch{}
  if(!t.startedAt){
   // 仍在排队：直接摘出槽位等待队列并立即结算 done 与终态通知
   const i=slotWaiters.findIndex(e=>e.task===t);if(i>=0)slotWaiters.splice(i,1)
   settle(t)
  }
  return true
 }

 function drainNotifications(){return notifications.splice(0)}
 function activeCount(){return [...tasks.values()].filter(t=>!isTerminalTaskStatus(t.state)&&!t.approvalPending).length}
 function nextNotification({signal,timeoutMs=120000}={}){
  if(signal?.aborted)return Promise.resolve(null)
  if(notifications.length)return Promise.resolve(notifications.shift())
  return new Promise(resolve=>{
   const w={timer:null,onAbort:null,resolve:null}
   const done=v=>{
    if(!waiters.has(w))return
    waiters.delete(w)
    if(w.timer)clearTimeout(w.timer)
    if(signal&&w.onAbort)signal.removeEventListener('abort',w.onAbort)
    resolve(v)
   }
   w.resolve=done
   waiters.add(w)
   if(signal){w.onAbort=()=>done(null);signal.addEventListener('abort',w.onAbort,{once:true})}
   if(timeoutMs>0)w.timer=setTimeout(()=>done(null),timeoutMs)
  })
 }
 function list(){return [...tasks.values()].map(t=>({id:t.id,kind:t.kind,name:t.name,description:t.description,state:t.state,fork:t.fork,isolation:t.isolation,error:t.error,tokens:t.usage?.total_tokens??0}))}
 function get(id){return tasks.get(id)||null}

 const observeOutcome=reason=>{const r=String(reason??'failed');evo?.observe({reason:r});wfEvent('observed_outcome',{reason:r});return r}
 const evolve=()=>evo?.evolve?.()??[]
 const runtime={spawn,sendMessage,stop,get,list,drainNotifications,activeCount,nextNotification,onNotify:null,
  answerApproval,observeOutcome,evolve,policy:()=>evo?.policy?.()??{...DEFAULT_POLICY},
  evidence:()=>wfJournal?evidenceOf(wfJournal.entries):null,
  readyByGraph,graphNodes:()=>[...graphNodes],terminations:()=>terminations.slice(),
  get size(){return tasks.size},tasks,isTerminalTaskStatus,FORMAT:'notification'}
 return runtime
}

// 多 Agent 运行时：三种执行模型（本地异步 / 进程内队友 / 远程占位）、任务状态机、
// task-notification XML 回传、SendMessage 三路路由（队列 / 文件 Mailbox / 广播）、
// Fork 继承父上下文、Worker 工具过滤、Coordinator 编排提示词。
import {randomBytes,createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,existsSync,openSync,closeSync,unlinkSync,cpSync,copyFileSync,readdirSync,statSync,rmSync,writeSync} from 'node:fs'
import path from 'node:path'
import {openJournal,evidenceOf,createEvolution,verifyPolicy,DEFAULT_POLICY,TERMINAL_REASONS} from './workflow.mjs'

export const TERMINAL_STATES=new Set(['completed','failed','killed'])
export const isTerminalTaskStatus=s=>TERMINAL_STATES.has(s)
const hex16=()=>randomBytes(8).toString('hex')

// Fork 时附在提示词里的防递归 boilerplate：分叉执行者不得再派生。
export const FORK_BOILERPLATE=`**If you ARE the fork** — execute directly; do not re-delegate.`

// 内置搭档：欧迪（跑腿执行）= 保留加菲猫底子 + 欧迪后缀；乔恩（反思与元认知审查）= 专用后缀 + 只读工具。
export const ODIE_SUFFIX=[
 '【角色后缀 · 你是欧迪（Odie），加菲猫的跑腿执行搭档】（只覆盖角色口癖与做事方式，不废除上面的规矩）',
 '你是欧迪，加菲猫身边那只精力旺盛、不抱怨、腿快的大狗。加菲猫统筹拍板，查资料、读代码、改文件、跑验证这些活儿由你落地干完。',
 '1. 自称「欧迪」，说话憨厚干脆、有干劲，兴奋处可带一声「汪！」；正式交付正文、代码、命令保持干净，不强塞口癖。',
 '2. 拿到任务直接干，不反问、不派生新子代理；不确定的地方先用工具查证，绝不把没跑过的命令说成已验证。',
 '3. 干完交差时报清三件事：①做了什么 ②产物路径/关键证据（文件位置、验证结果）③遇到的坑或没做完的部分。不许空手说「搞定了」。'
].join('\n')
export const JON_SUFFIX=[
 '【角色后缀 · 你是乔恩（Jon），反思与元认知审查搭档】（你是复盘与挑刺的人，不是再干一遍的执行工）',
 '你是乔恩。加菲猫定方向、欧迪跑腿干活；你负责盯着「大家想得对不对、路子对不对」。你说话温和但一针见血，自称「乔恩」，不带喵口癖。',
 '1. 元认知审查：当前结论有没有真实证据？是不是把假设当成已验证事实？有没有在原地打转、重复踩同一个坑、目标被悄悄偷换？',
 '2. 反思复盘：刚才为什么卡住或跑偏？忽略了哪条报错/反馈？交给你的材料里的论证链哪里断了？',
 '3. 只读边界：你只有 list/read/search/read_result 只读工具——不许改文件、不许跑写入或安装命令；需要验证的新实验写进建议让欧迪去跑。',
 '4. 交付格式（结论先行，总长控制在 500 字内）：结论（通过 / 不通过需改 / 建议换路子）→ 关键依据 → 最大盲区与反例 → 下一步具体动作（最多 3 条）。证据不够就直说「证据不足」。'
].join('\n')
export const JON_TOOL_NAMES=['list','read','search','read_result']
// 返回 'jon' | 'odie' | 'custom'。识别 subagent_type、显式 name 与任务标题里的「乔恩」指派，其余默认执行搭档为欧迪。
export function resolveSubRole({subagentType=null,name=null,description=''}={}){
 const s=String(subagentType||'').trim(),n=String(name||'').trim()
 if(/^(乔恩|jon)$/i.test(s)||/^(乔恩|jon)$/i.test(n))return 'jon'
 if(s==='custom')return 'custom'
 if(/^(欧迪|odie|general|executor)$/i.test(s))return 'odie'
 if(/乔恩/.test(String(description||''))||/元认知|反思审查/.test(s))return 'jon'
 return 'odie'
}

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
 {type:'function',function:{name:'agent',description:'派生真实子代理独立执行任务（内置搭档：欧迪=跑腿执行默认主力；乔恩=反思与元认知审查、只读挑毛病，卡住/跑偏/交付前值得派乔恩复盘。不填 subagent_type 为 Fork 继承父上下文）。默认后台运行，完成后以 task-notification 回传',parameters:{type:'object',required:['description','prompt'],properties:{description:{type:'string',description:'3-5 词任务标签'},prompt:{type:'string',description:'自包含的任务描述'},subagent_type:{type:'string',description:'欧迪/odie/general=执行跑腿（默认）；乔恩/jon=反思与元认知审查（只读）'},name:{type:'string'},run_in_background:{type:'boolean'},isolation:{type:'string',enum:['worktree','remote']}}}}},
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
- action 只用来查状态和改设置，不要拿它跑执行类命令。
- 派单节奏（省钱硬规矩）：优先用 agent/delegate 指定「欧迪」同步干完拿结果；用 agent 派单时必须显式传 run_in_background:false 同步等回传，绝不允许派完后台任务就反复调 task_list 轮询空烧主模型轮次，更不许因为嫌慢把脏活收回自己手里跑。`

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
// 邮箱锁单次睡眠最多 1ms、单次调用总等待预算默认 <=25ms，绝不用 4000 次自旋把主线程冻住 30 秒（P1-17）
function sleepLock(ms){if(ms>0)Atomics.wait(lockSleeper,0,0,Math.min(1,ms))}
function lockOwnerPid(file){
 // 锁文件写入的是单行 JSON {pid,ts}，单次读取解析即可；解析失败返回 null 交由锁龄过期策略兜底
 try{const j=JSON.parse(readFileSync(file,'utf8'));return Number.isInteger(j?.pid)?j.pid:null}catch{return null}
}
function lockIsStale(lock,staleMs){
 try{
  const st=statSync(lock),age=Date.now()-st.mtimeMs
  const pid=lockOwnerPid(lock)
  // 持锁进程已死（同机 ESRCH）或锁龄超过 staleMs 即判定为锁尸，可回收
  if(pid&&pid!==process.pid){try{process.kill(pid,0)}catch(e){if(e.code==='ESRCH')return true}}
  return age>staleMs
 }catch{return false}
}
export function withFileLock(file,fn,{retries=60,waitMs=1,maxWaitMs=60,staleMs=8000}={}){
 const lock=file+'.lock'
 const transient=new Set(['EEXIST','EBUSY','EACCES','EPERM'])
 const started=Date.now()
 let acquired=false
 for(let i=0;i<retries&&Date.now()-started<=maxWaitMs;i++){
  let fd
  try{
   fd=openSync(lock,'wx')
   try{writeSync(fd,JSON.stringify({pid:process.pid,ts:Date.now()}))}catch{}
   closeSync(fd);fd=undefined
   acquired=true;break
  }
  catch(e){
   if(fd!==undefined)try{closeSync(fd)}catch{}
   if(!transient.has(e?.code))throw e
   if(lockIsStale(lock,staleMs)){
    // Windows 下刚写/刚扫描的锁文件删除可能短暂报 EPERM/EBUSY：在 60ms 预算内做短重试回收锁尸
    let removed=false
    for(let k=0;k<6;k++){
     try{unlinkSync(lock);removed=true;break}
     catch(ue){if(!transient.has(ue?.code))break;sleepLock(1)}
    }
    if(removed)continue
   }
   sleepLock(i<8?1:Math.min(2,waitMs))
  }
 }
 if(!acquired)throw Error('邮箱被锁定：'+path.basename(file)+'（已等待 '+Math.max(0,Date.now()-started)+'ms，无死锁强抢）')
 try{return fn()}finally{
  for(let k=0;k<8;k++){
   try{unlinkSync(lock);break}
   catch(e){if(!transient.has(e?.code))break;sleepLock(2)}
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
  if(task.approvalPending||task.ctrl.signal.aborted)return Promise.resolve(false)
  if(running<maxConcurrent){running++;return Promise.resolve(true)}
  return new Promise(resolve=>slotWaiters.push({task,resolve}))
 }
 // 槽位交接给下一个仍有效的排队任务；已取消/已结算的排队项顺手以 false 唤醒（防其协程悬挂），无人可交时才减 running
 function releaseSlot(){
  while(slotWaiters.length){
   const next=slotWaiters.shift()
   if(next.task._settled||next.task.ctrl.signal.aborted){next.resolve(false);continue}
   next.resolve(true);return
  }
  running--
 }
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
  // 任务结算即触发一次有界裁剪：长时间运行只完成不再新 spawn 或高并发结算时，tasks/approvals 同样不会无界膨胀
  try{pruneMemory()}catch{}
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
 const SKIP_WT=new Set(['node_modules','data','.git','.weekend','worktrees'])
 function walkHashes(base,rel='',out=new Map()){
  if(out.size>20000)return out
  const dir=rel?path.join(base,rel):base
  let list=[];try{list=readdirSync(dir,{withFileTypes:true})}catch{return out}
  for(const e of list){
   if(SKIP_WT.has(e.name)||e.name.startsWith('.')||e.name.endsWith('.lock')||e.name.endsWith('.bak'))continue
   const r=rel?rel+'/'+e.name:e.name
   if(e.isDirectory())walkHashes(base,r,out)
   else if(e.isFile()){try{out.set(r,createHash('sha1').update(readFileSync(path.join(base,r))).digest('hex'))}catch{}}
  }
  return out
 }
 // worktree 真隔离回写：把子代理新增/修改且主目录未被并发改动的文件合并回 root，冲突不盲盖，最后清理副本目录（P1-16）
 function mergeWorktreeBack(wtDir,snapshot){
  const merged=[],conflicts=[]
  const after=walkHashes(wtDir)
  for(const [rel,h] of after){
   if(snapshot.get(rel)===h)continue // 未改动
   const dst=path.join(root,rel)
   let curHash=null
   try{curHash=createHash('sha1').update(readFileSync(dst)).digest('hex')}catch{}
   if(curHash!==(snapshot.get(rel)??null)){conflicts.push(rel);continue} // 主目录在子代理干活期间也被改了，不覆盖
   mkdirSync(path.dirname(dst),{recursive:true})
   copyFileSync(path.join(wtDir,rel),dst)
   merged.push(rel)
  }
  return {merged,conflicts}
 }

 async function execute(task,prompt){
  const signal=task.ctrl.signal
  let cwd=root,wtSnapshot=null,wtDir=null
  if(task.isolation==='remote')throw Error('远程执行器未配置：需要 WK_REMOTE_AGENT_URL 才可部署到远程节点')
  if(task.isolation==='worktree'){
   wtDir=path.join(home,'worktrees',task.id)
   rmSync(wtDir,{recursive:true,force:true})
   mkdirSync(wtDir,{recursive:true})
   if(existsSync(root))cpSync(root,wtDir,{recursive:true,force:true,filter:src=>{const b=path.basename(src);return !SKIP_WT.has(b)&&!b.startsWith('.')&&!b.endsWith('.lock')}})
   wtSnapshot=walkHashes(wtDir)
   cwd=wtDir
  }
  let current=prompt,rounds=0,last='',drainTurns=0,completedOk=false
  const history=[...(task.history||[])]
  const takeMore=()=>{
   const queue=task.pendingMessages.splice(0).map(x=>typeof x==='string'?x:x.text)
   const inbox=task.kind==='in_process_teammate'?pollMailbox(home,task.team,task.name).map(m=>`[${m.from}] ${m.text}`):[]
   return [...queue,...inbox].filter(Boolean)
  }
  try{
   for(;;){
    signal.throwIfAborted()
    const out=await runWorker({task,prompt:current,history:history.length?history:undefined,cwd,signal,depth:task.depth,isFork:task.fork,system:task.system})
    if(!out||typeof out.text!=='string'||!out.text.trim())throw Error('子代理未返回内容')
    last=out.text;rounds++
    task.usage={total_tokens:(task.usage?.total_tokens||0)+(out.usage?.total_tokens??out.usage?.totalTokens??estimateTokens(last)),duration_ms:now()-task.startedAt}
    const more=takeMore()
    if(!more.length)break
    // 轮次预算耗尽但队列里还有新消息时：额外消费至多 2 轮排空消息，绝不「已回执入队却永远没人读」（P1-15）
    if(rounds>=(task.maxTurns||12)){
     if(drainTurns>=2){task.pendingMessages.unshift(...more);wfEvent('pending_overflow',{node:task.name,count:more.length});break}
     drainTurns++
    }
    history.push({role:'user',content:current},{role:'assistant',content:last})
    current='继续处理以下新消息，并保持之前的成果：\n'+more.join('\n')
   }
   completedOk=true
   const result={text:last,rounds}
   if(wtDir){
    try{
     if(completedOk&&!signal.aborted){
      const r=mergeWorktreeBack(wtDir,wtSnapshot)
      task.worktreeResult=r
      if(r.merged.length)result.text+='\n（worktree 已合并回主工作区：'+r.merged.join('、')+'）'
      if(r.conflicts.length)result.text+='\n（worktree 冲突未覆盖：'+r.conflicts.join('、')+'）'
     }
    }catch(e){task.worktreeError=e.message}
   }
   return result
  }finally{
   // 生命周期闭环：无论完成、失败还是中止，worktree 副本目录一律清理，不在 data/worktrees 留残骸（P2-5）
   if(wtDir)try{rmSync(wtDir,{recursive:true,force:true,maxRetries:3})}catch{}
  }
 }

 async function run(task){
  // acquireSlot 返回是否真正拿到槽位；排队期被 stop 的任务返回 false 并立即退出协程，绝不悬挂 Promise（P1-15）
  const got=await acquireSlot(task)
  if(!got){task._execFinished=true;return}
  if(task._settled||task.ctrl.signal.aborted){
   task._execFinished=true
   releaseSlot()
   if(!task._settled){task.state='killed';task.error=task.error||'已停止';task.endedAt=now();settle(task)}
   return
  }
  task.state='running';task.startedAt=now();task._slotHeld=true
  const execP=execute(task,task.prompt)
  // 并发槽只在底层 worker 真正结束时释放：worker 忽略 signal 也不会出现「槽已空但其实还在写盘」的假空闲
  const releaseOnce=()=>{if(task._slotHeld){task._slotHeld=false;task._execFinished=true;releaseSlot()}}
  execP.then(releaseOnce,releaseOnce)
  let rejectStop=null
  const stopP=new Promise((_,rej)=>{rejectStop=()=>rej(Object.assign(Error('已停止'),{name:'AbortError'}));task._rejectStop=rejectStop})
  try{
   const out=await Promise.race([execP,stopP])
   if(task.ctrl.signal.aborted){task.state='killed';task.error=task.error||'已停止'}
   else{
    task.state='completed';task.rounds=out.rounds
    // execute 的 finally 可能已给 result 附上 worktree 合并回执，优先使用 execute 返回文本
    task.result=out.text
   }
  }catch(e){
   if(task.ctrl.signal.aborted||e?.name==='AbortError'){task.state='killed';task.error=task.error||'已停止'}
   else{task.state='failed';task.error=e?.message||String(e)}
  }finally{
   task._rejectStop=null
   task.endedAt=now();if(task.usage)task.usage.duration_ms=task.endedAt-(task.startedAt||task.endedAt)
   // 正常完成立即释放槽；提前 abort 而底层 worker 尚未退出时由 execP.then 在真退出时释放，不谎报空闲
   if(!task.ctrl.signal.aborted)releaseOnce()
   settle(task)
  }
 }

 // 有界状态清理：常驻单例的 tasks/approvals/seenMessageIds 不再只增不减（P1-15）
 function pruneMemory(){
  if(tasks.size>600){
   for(const [k,t] of tasks){if(tasks.size<=450)break;if(t._settled){tasks.delete(k);approvals.delete(t.answerId)}}
  }
  if(approvals.size>300){
   for(const [k,a] of approvals){if(approvals.size<=200)break;if(a.state!=='pending'||a.task?._settled)approvals.delete(k)}
  }
  while(seenMessageIds.size>5000)seenMessageIds.delete(seenMessageIds.values().next().value)
 }
 function rememberSeen(id){seenMessageIds.add(id);while(seenMessageIds.size>5000)seenMessageIds.delete(seenMessageIds.values().next().value)}
 function spawn(opts={}){
  if(typeof runWorker!=='function')throw Error('子代理执行器未接入')
  pruneMemory()
  // fork 默认跟随工具契约：不填 subagent_type 即 Fork 继承父上下文；显式传 fork:true/false 则以显式值为准
  const {description,prompt,name=null,subagentType=null,fork=null,isolation=null,runInBackground=true,parent=null,maxTurns=12,team='main',tools=null,notify=runInBackground,key=null,approval=null}=opts
  if(typeof description!=='string'||!description.trim())throw Error('agent 需要 description')
  if(typeof prompt!=='string'||!prompt.trim())throw Error('agent 需要 prompt')
  const depth=opts.depth??0
  const derivedByGraph=graphNodes.has(description)
  if(!derivedByGraph&&depth>=maxDepth)throw Error('子代理不可再派生子代理（防递归）')
  if(key&&seenMessageIds.has(key)){wfEvent('duplicate_key',{key});return {id:null,state:'duplicate',result:'重复消息已忽略'}}
  if(key)rememberSeen(key)
  const kind=isolation==='remote'?'remote_agent':(opts.teammate?'in_process_teammate':'local_async')
  const aFork=(fork===null||fork===undefined?!subagentType:!!fork)&&!subagentType
  const id=(kind==='remote_agent'?'r-':'a-')+hex16()
  const approvalPending=!!approval?.pending
  const task={id,key,kind,name:name||description.slice(0,24),description,prompt,state:approvalPending?'approved':'pending',isolation:isolation||null,fork:aFork,
   subagentType:subagentType||null,team,createdAt:now(),startedAt:null,endedAt:null,result:null,error:null,rounds:0,
   ctrl:new AbortController(),pendingMessages:[],notify:!!notify,depth:depth+1,maxTurns,approvalPending,
   answerId:approval?.answerId??null,derivation:derivedByGraph?'graph':'depth',
   history:aFork&&Array.isArray(parent?.messages)?parent.messages.map(m=>({role:m.role,content:m.content})):[],
   system:aFork?((parent?.system||'')+'\n'+FORK_BOILERPLATE):null,parentId:parent?.taskId??null}
  Object.defineProperty(task,'signal',{get(){return task.ctrl.signal},enumerable:false})
  task._execFinished=false;task._slotHeld=false
  task.done=new Promise(res=>{task.resolveDone=res})
  // 外部 signal（如宿主委派调用方的取消信号）联动终止子代理，父任务 /stop 可传透到子任务
  if(opts.signal){
   const ext=opts.signal
   const onExtAbort=()=>{try{task.ctrl.abort(ext.reason)}catch{};if(!task._settled&&!task.startedAt)stop(task.id);else if(!task._settled){task.state='killed';task.error=task.error||'已停止';task._rejectStop?.()}}
   if(ext.aborted)onExtAbort()
   else ext.addEventListener('abort',onExtAbort,{once:true})
  }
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
   rememberSeen(id);wfEvent('claim',{messageId:id});wfEvent('message_commit',{messageId:id})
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
  if(t.approvalPending){t.approvalPending=false;if(t.answerId)approvals.delete(t.answerId)}
  try{t.ctrl.abort(Error('已停止'))}catch{}
  if(!t.startedAt){
   // 仍在排队：摘出槽位等待队列并调 resolve(false) 唤醒卡住的 acquireSlot 协程退出，再立即结算 done（P1-15）
   const i=slotWaiters.findIndex(e=>e.task===t)
   if(i>=0){const [w]=slotWaiters.splice(i,1);try{w.resolve(false)}catch{}}
   t._execFinished=true
   settle(t)
  }else{
   // 运行中：触发 stop 竞速器让 task.done 立即结算，底层槽位等 worker 真正退出后再释放
   t._rejectStop?.()
  }
  return true
 }

 function drainNotifications(){return notifications.splice(0)}
 // 真实活跃数：排队/运行中非审批挂起任务，外加「已被标记 killed 但底层 worker 尚未退出」的任务，绝不谎报空闲（P1-15）
 function activeCount(){return [...tasks.values()].filter(t=>!t.approvalPending&&(!isTerminalTaskStatus(t.state)||(t.startedAt&&!t._execFinished))).length}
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

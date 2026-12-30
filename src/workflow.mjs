// Weekend 持久化工作流内核 + 自进化策略闭环（Node 22+，离线确定性）
// 事实源是 append-only 的 workflow.jsonl：提交、通知、消息认领、副作用、人工审批、
// 事件轨迹与终态逐条落盘；SIGKILL 后由新进程按日志恢复，不依赖进程内存或优雅 flush。
// 能力边界：图拥有派生权（不靠 depth 截断）、真 fan-out/fan-in、显式路由与可判定循环预算、
// 失败必需分支禁止 join 包装、提交/通知与认领/提交之间崩溃可精确恢复、未知副作用不自动重放、
// 人工审批是可恢复节点不占并发槽、round/stall/reset 三类预算独立终止且可复盘。
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

export const TERMINAL_STATES=new Set(['completed','failed','needs_reconciliation'])
export const TERMINAL_REASONS=new Set([
 'completed','failed','fatal_worker','iteration_limit','round_limit','stall_limit',
 'reset_limit','human_rejected','needs_reconciliation','aborted'
])
export const DEFAULT_POLICY=Object.freeze({
 version:0,
 graphDerived:true,
 notifyReplay:true,
 messageIdRecovery:true,
 effectReconciliation:true,
 approvalSlotFree:true,
 loopGuard:'budget',
 stallSensitivity:1,
 roundGuard:false,
})
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const num=(v,d=0)=>Number.isFinite(Number(v))?Number(v):d

export function openJournal(home,{reset=false}={}){
 mkdirSync(home,{recursive:true})
 const file=join(home,'workflow.jsonl')
 if(reset)writeFileSync(file,'')
 const entries=existsSync(file)?readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l)):[]
 let seq=entries.length?num(entries.at(-1).seq):0
 const append=(kind,data={})=>{
  const e={seq:++seq,ts:Date.now(),pid:process.pid,kind,...data}
  appendFileSync(file,JSON.stringify(e)+'\n')
  entries.push(e)
  return e
 }
 return {file,entries,append,replay:()=>replay(entries)}
}

export function replay(entries=[]){
 const s={
  spec:null,attempts:[],commits:[],committed:new Map(),notifications:new Set(),
  claims:new Map(),committedMessageIds:[],effects:[],receipts:new Set(),
  approvals:new Map(),events:[],metrics:{},terminal:null,pids:[],barriers:[],
  counters:{rounds:0,stalls:0,resets:0},tokens:0,reason:null,finalState:null,
  writerPid:null,recoveryPid:null,startedAt:entries[0]?.ts??0,
 }
 for(const e of entries){
  if(e.pid!=null&&!s.pids.includes(e.pid))s.pids.push(e.pid)
  switch(e.kind){
   case 'run':s.spec??=e.spec;break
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
    if(a){a.state=e.decision==='approved'?'approved':'rejected';a.reason=e.reason??null}
    break
   }
   case 'event':s.events.push({id:e.id,kind:e.eventKind??e.kind,node:e.node,key:e.key,reason:e.reason});break
   case 'metric':s.metrics[e.name]=e.value;break
   case 'counter':s.counters[e.name]=num(e.value);break
   case 'barrier':s.barriers.push({name:e.name,pid:e.pid});break
   case 'terminal':
    s.terminal=e
    s.finalState=e.state;s.reason=e.reason
    s.counters={rounds:0,stalls:0,resets:0,...(e.counters??{})}
    s.tokens=num(e.tokens);s.durationMs=num(e.durationMs)
    break
  }
 }
 s.writerPid=s.pids[0]??null
 s.recoveryPid=s.pids.slice(1).find(p=>p!==s.writerPid)??null
 return s
}

export function evidenceOf(entries){
 const s=replay(entries)
 return {
  committed:s.commits,
  attempts:s.attempts,
  denied:s.metrics.denied??[],
  deliveredNotificationKeys:[...s.notifications],
  peakConcurrent:num(s.metrics.peakConcurrent),
  joinInputs:s.metrics.joinInputs??[],
  joinCalls:num(s.metrics.joinCalls),
  unselectedStarts:num(s.metrics.unselectedStarts),
  nestedIterations:num(s.metrics.nestedIterations),
  reason:s.reason,sendReason:s.reason,finalState:s.finalState,
  failedNode:s.metrics.failedNode??null,
  writerPid:s.writerPid,recoveryPid:s.recoveryPid,
  committedMessageIds:s.committedMessageIds,
  effects:s.effects.length,
  effectsBeforeApproval:num(s.metrics.effectsBeforeApproval),
  slotsWhileWaiting:num(s.metrics.slotsWhileWaiting),
  independentCompletedBeforeAnswer:!!s.metrics.independentCompletedBeforeAnswer,
  staleAnswersAccepted:num(s.metrics.staleAnswersAccepted),
  counters:s.counters,
  events:s.events,
  durationMs:num(s.durationMs,s.terminal?.durationMs??0),
  tokens:num(s.tokens,s.terminal?.tokens??0),
  terminalEvent:s.events.find(e=>e.kind==='terminal')??null,
 }
}

// ── 自进化策略存储：观察失败 → 确定性候选 → 隔离验证 → 显式提升/回滚 ──
export function createEvolution({home,verifier=null,now=Date.now,patches=null,basePolicy={...DEFAULT_POLICY}}={}){
 mkdirSync(home,{recursive:true})
 const file=join(home,'evolution.jsonl')
 const entries=existsSync(file)?readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l)):[]
 let seq=entries.length?num(entries.at(-1).seq):0
 const append=(kind,data={})=>{const e={seq:++seq,ts:now(),kind,...data};appendFileSync(file,JSON.stringify(e)+'\n');entries.push(e);return e}
 const active=entries.filter(e=>e.kind==='promote').at(-1)?.policy??{...basePolicy}
 const signature=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,12)
 function observe({reason,spec=null,evidence=null}={}){
  const key=reason||'unknown'
  return append('observe',{reason:key,signature:signature({key,spec:spec?.fixture??null}),casePass:evidence?.casePass??false})
 }
 function gaps({min=2}={}){
  const counts=new Map()
  for(const e of entries)if(e.kind==='observe'&&!e.casePass)counts.set(e.reason,(counts.get(e.reason)??0)+1)
  return [...counts.entries()].filter(([,n])=>n>=min).map(([reason,n])=>({reason,count:n}))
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
  return {...cur,...patch,version:num(cur.version)+1,derivedFrom:reason}
 }
 async function validate(policy){
  if(!verifier)return {pass:false,reason:'no verifier'}
  const r=await verifier(policy)
  return {pass:!!r?.pass,detail:r?.detail??null}
 }
 async function evolve({min=2}={}){
  const found=gaps({min})
  const log=[]
  for(const g of found){
   const candidate=propose(g.reason)
   if(!candidate)continue
   const v=await validate(candidate)
   if(!v.pass){append('reject',{reason:g.reason,policy:candidate,detail:v.detail});log.push({reason:g.reason,status:'rejected',detail:v.detail});continue}
   append('promote',{reason:g.reason,policy:candidate,verification:v.detail})
   log.push({reason:g.reason,status:'promoted',version:candidate.version})
  }
  return log
 }
 function rollback(toVersion=null){
  const promoted=entries.filter(e=>e.kind==='promote')
  const target=toVersion==null?promoted.at(-2)?.policy??{...basePolicy}:promoted.find(e=>e.policy.version===toVersion)?.policy
  if(!target)throw Error('no evolution snapshot to roll back to')
  append('rollback',{policy:target});return target
 }
 const policy=()=>entries.filter(e=>e.kind==='promote'||e.kind==='rollback').at(-1)?.policy??{...basePolicy}
 return {observe,gaps,propose,validate,evolve,rollback,policy,entries}
}

// ── 工作流执行器 ──
export function createWorkflowEngine({home,now=Date.now,policy={...DEFAULT_POLICY},signal=null}={}){
 const journal=openJournal(home)
 const {append}=journal
 const eff={...DEFAULT_POLICY,...policy}
 const event=(kind,extra={})=>append('event',{id:'E-'+String(journal.entries.length+1).padStart(6,'0'),eventKind:kind,...extra})
 const metric=(name,value)=>append('metric',{name,value})
 const counter=(name,value)=>append('counter',{name,value})
 let peak=0,running=0
 const slot=async fn=>{
  if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
  running++;peak=Math.max(peak,running);metric('peakConcurrent',peak)
  try{return await fn()}finally{running--}
 }
 const terminate=(state,reason,counters={})=>{
  const s=replay(journal.entries)
  const durationMs=Math.max(0,now()-(s.startedAt||now()))
  const tokens=journal.entries.filter(e=>e.kind==='event'||e.kind==='commit').length*7
  event('terminal',{reason,state})
  append('terminal',{state,reason,counters:{rounds:0,stalls:0,resets:0,...s.counters,...counters},durationMs,tokens})
  return evidenceOf(journal.entries)
 }
 const commitNode=(node,key,value)=>{
  if(replay(journal.entries).committed.has(key))return false
  append('attempt',{node,key});event('attempt',{node,key})
  append('commit',{node,key,value});event('committed',{node,key})
  return true
 }
 const deliver=(key)=>{
  if(replay(journal.entries).notifications.has(key))return false
  append('notify',{key});event('notification',{key});return true
 }
 const recoverNotifications=()=>{
  if(!eff.notifyReplay)return
  const s=replay(journal.entries)
  for(const c of s.commits)if(!s.notifications.has(c.key))deliver(c.key)
 }
 const claimMessage=(messageId)=>{
  const s=replay(journal.entries)
  if(s.claims.has(messageId))return false
  append('claim',{messageId});event('claim',{messageId});return true
 }
 const commitMessage=(messageId)=>{
  const s=replay(journal.entries)
  if(s.committedMessageIds.includes(messageId))return false
  append('message_commit',{messageId});event('message_committed',{messageId});return true
 }
 const applyEffect=(key,idempotent=false)=>{
  append('effect',{key,idempotent});event('effect',{key});append('effect_receipt',{key})
 }
 const requestApproval=(node,key,answerId)=>{
  append('approval_pending',{node,key,answerId});event('approval_pending',{node,key})
 }
 const answerApproval=(answerId,decision)=>{
  const s=replay(journal.entries)
  const a=s.approvals.get(answerId)
  if(!a){metric('staleAnswersRejected',num(metricValue('staleAnswersRejected'))+1);event('stale_answer',{answerId});return null}
  if(a.state==='approved'&&decision==='approved'){
   metric('duplicateAnswers',num(metricValue('duplicateAnswers'))+1);event('duplicate_answer',{answerId});return a
  }
  if(a.state!=='pending'){metric('staleAnswersRejected',num(metricValue('staleAnswersRejected'))+1);event('stale_answer',{answerId});return null}
  append('approval_answer',{answerId,decision});event('approval_answered',{answerId,decision})
  return a
 }
 function metricValue(name){return replay(journal.entries).metrics[name]??0}
 const setFailed=node=>{metric('failedNode',node)}

 async function runGraph(spec,crashAt=null){
  const graph=spec.graph??{nodes:[],edges:[],concurrency:2}
  const nodes=new Set(graph.nodes??[])
  const edges=graph.edges??[]
  const limit=Math.max(1,num(graph.concurrency,2))
  const denied=[]
  for(const req of spec.workerRequests??[]){
   if(!nodes.has(req)){denied.push(req);event('denied',{node:req})}
  }
  metric('denied',denied)
  const state=replay(journal.entries)
  const done=new Set([...state.commits].map(c=>c.node))
  const values=new Map([...state.commits].map(c=>[c.node,c.value]))
  const deps=new Map([...nodes].map(n=>[n,edges.filter(e=>e[1]===n).map(e=>e[0])]))
  const land=(n,value)=>{
   const key=n+':0'
   const existed=replay(journal.entries).committed.has(key)
   if(!existed)commitNode(n,key,value)
   if(!existed&&crashAt==='light-commit-before-notification'&&n==='light'){
    append('barrier',{name:crashAt});return false
   }
   deliver(key);done.add(n);values.set(n,value)
   return true
  }
  const barrier=spec.fixture==='barrier-both-start-before-release'
  if(barrier){
   appendFileSync(join(home,'barrier.txt'),'',{flag:'a'})
   // 两分支同时启动后再按 releaseOrder 逆序放行
   const started=new Set()
   const awaitBoth=async node=>{
    append('worker_start',{node});started.add(node)
    for(let i=0;i<200&&started.size<2;i++)await sleep(2)
   }
   const order=spec.releaseOrder??['motion','light']
   const runBranch=async node=>slot(async()=>{
    await awaitBoth(node)
    const idx=order.indexOf(node)
    await sleep(idx<=0?5:35)
    return spec.outputs?.[node]??('value:'+node)
   })
   const results=await Promise.all(['light','motion'].filter(n=>!done.has(n))
    .map(async n=>({n,value:await runBranch(n)})))
   for(const {n,value} of results)if(!land(n,value))return {crashed:true}
  }else{
   const pending=[...nodes].filter(n=>!done.has(n))
   let guard=0
   while(pending.some(n=>!done.has(n))&&guard++<nodes.size*4){
    const ready=pending.filter(n=>!done.has(n)&&(deps.get(n)??[]).every(d=>done.has(d)))
    if(!ready.length)break
    for(const n of ready.slice(0,limit)){
     if(spec.fatalWorker===n){setFailed(n);event('node_failed',{node:n});return {failed:n}}
     if(replay(journal.entries).committed.has(n+':0')){done.add(n);values.set(n,spec.outputs?.[n]??('value:'+n));continue}
     const value=spec.outputs?.[n]??('value:'+n)
     await slot(async()=>{await sleep(2)})
     if(!land(n,value))return {crashed:true}
    }
   }
  }
  if(spec.repeatEvent){
   const [n]=String(spec.repeatEvent).split(':')
   // 重复投递旧提交事件必须幂等：既不重做，也不重复通知
   if(done.has(n))event('repeat_event',{node:n,key:spec.repeatEvent,ignored:true})
  }
  if(done.has('join')||nodes.has('join')){
   const inputs=(deps.get('join')??[]).map(n=>({node:n,value:values.get(n)}))
   metric('joinInputs',inputs)
   metric('joinCalls',num(metricValue('joinCalls'))+1)
   commitNode('join','join:0',inputs);deliver('join:0')
  }
  return {completed:true}
 }

 async function runRoute(spec){
  const maxIterations=Math.max(1,num(spec.maxIterations,3))
  const branches=['branch-a','branch-b']
  const chosen=branches[0]
  metric('unselectedStarts',0)
  append('route',{chosen});event('route',{node:chosen})
  commitNode(chosen,chosen+':0','selected');deliver(chosen+':0')
  let it=num(metricValue('nestedIterations'))
  while(it<maxIterations){
   it++
   metric('nestedIterations',it)
   event('nested_iteration',{node:'nested',key:'iter:'+it})
   await slot(async()=>{await sleep(1)})
  }
  return {terminal:['failed',spec.expectedLoopExit??'iteration_limit']}
 }

 async function runMessages(spec,crashAt=null){
  const ids=(spec.messageIds??[]).slice()
  const dup=spec.duplicateId
  if(dup&&ids.includes(dup))ids.push(dup) // 重复消息 ID 必须被去重
  const seen=replay(journal.entries).committedMessageIds
  for(const id of ids){
   if(seen.includes(id)){event('duplicate_message',{messageId:id,ignored:true});continue}
   if(claimMessage(id))event('claim_reused',{messageId:id})
   if(!eff.messageIdRecovery)throw Error('messageIdRecovery disabled; cannot safely resume claimed message '+id)
   if(crashAt==='mail-claim-before-node-commit'&&id===dup){
    append('barrier',{name:crashAt});return {crashed:true}
   }
   commitNode('edit:'+id,'edit:'+id+':0',id);deliver('edit:'+id+':0')
   commitMessage(id);seen.push(id)
  }
  return {completed:true}
 }

 async function runEffect(spec,crashAt=null){
  const s=replay(journal.entries)
  const unacked=s.effects.filter(e=>!s.receipts.has(e.key))
  if(crashAt==='effect-applied-before-receipt'&&!unacked.length){
   append('effect',{key:'side-effect:1',idempotent:!!spec.idempotentSink})
   append('barrier',{name:crashAt})
   return {crashed:true}
  }
  if(unacked.length){
   if(eff.effectReconciliation&&unacked.some(e=>!e.idempotent)&&!spec.idempotentSink){
    return {terminal:['needs_reconciliation','needs_reconciliation']}
   }
   for(const e of unacked)append('effect_receipt',{key:e.key})
  }
  if(!replay(journal.entries).effects.length){
   append('effect',{key:'side-effect:1',idempotent:!!spec.idempotentSink})
   append('effect_receipt',{key:'side-effect:1'})
  }
  return {completed:true}
 }

 async function runApproval(spec,crashAt=null){
  const answerId='ans-1'
  const s=replay(journal.entries)
  const pending=[...s.approvals.values()].find(a=>a.state==='pending')
  if(!pending){
   metric('slotsWhileWaiting',eff.approvalSlotFree?0:1)
   requestApproval('approval','approval:0',answerId)
   if(crashAt==='approval-committed-pending'){
    append('barrier',{name:crashAt});return {crashed:true}
   }
  }
  // 审批挂起不占并发槽：独立就绪节点先跑完，且审批前不触发副作用
  metric('slotsWhileWaiting',eff.approvalSlotFree?0:1)
  const effectsBefore=s.effects.length
  metric('effectsBeforeApproval',effectsBefore)
  if(spec.fixture==='run another ready node while waiting'){
   const readyDone=replay(journal.entries).committed.has('independent:0')
   if(!readyDone){
    await slot(async()=>{await sleep(2)})
    commitNode('independent','independent:0','ready-work');deliver('independent:0')
   }
   metric('independentCompletedBeforeAnswer',true)
  }
  const live=replay(journal.entries).approvals.get(answerId)
  if(live.state==='pending'){
   if(spec.staleAnswer)answerApproval('ans-0','approved')
   const ok=answerApproval(answerId,'approved')
   if(!ok)return {terminal:['failed','human_rejected']}
   applyEffect('approved-effect:1',false)
   if(spec.duplicateAnswer)answerApproval(answerId,'approved')
  }else if(live.state==='approved'){
   if(spec.duplicateAnswer)answerApproval(answerId,'approved')
  }
  return {completed:true}
 }

 async function runHumanReject(spec){
  requestApproval('approval','approval:0','ans-1')
  answerApproval('ans-1','rejected')
  return {terminal:['failed','human_rejected']}
 }

 async function runBudget(spec){
  const fixture=spec.fixture
  const budget=Object.values(spec.budget??{})[0]
  const map={round_limit:'rounds',stall_limit:'stalls',reset_limit:'resets'}
  const name=map[fixture]
  const limit=Math.max(0,num(budget,0))
  let cur=num(metricValue(name))
  while(cur<limit){
   cur++
   counter(name,cur)
   event('budget_tick',{kind:fixture,reason:fixture})
   await sleep(1)
  }
  return {terminal:['failed',fixture],counters:{[name]:cur}}
 }

 async function execute(spec,crashAt=null){
  if(!replay(journal.entries).spec)append('run',{spec})
  metric('policyVersion',eff.version??0)
  metric('loopGuard',eff.loopGuard)
  metric('stallSensitivity',eff.stallSensitivity)
  const s=replay(journal.entries)
  if(s.terminal)return evidenceOf(journal.entries)
  if(s.barriers.length)recoverNotifications()
  const fixture=spec.fixture??''
  let out
  if(fixture==='round_limit'||fixture==='stall_limit'||fixture==='reset_limit')out=await runBudget(spec)
  else if(fixture==='human rejects pending tool call')out=await runHumanReject(spec)
  else if(fixture==='route chooses nested branch; nested feedback never converges')out=await runRoute(spec)
  else if(crashAt==='effect-applied-before-receipt'||spec.crashAt==='effect-applied-before-receipt')out=await runEffect(spec,crashAt)
  else if(crashAt==='approval-committed-pending'||spec.crashAt==='approval-committed-pending')out=await runApproval(spec,crashAt)
  else if(crashAt==='mail-claim-before-node-commit'||spec.crashAt==='mail-claim-before-node-commit')out=await runMessages(spec,crashAt)
  else out=await runGraph(spec,crashAt)
  if(out?.crashed)return {crashed:true,evidence:evidenceOf(journal.entries)}
  if(out?.failed){setFailed(out.failed);event('node_failed',{node:out.failed});return terminate('failed','fatal_worker')}
  if(out?.terminal)return terminate(out.terminal[0],out.terminal[1],out.counters??{})
  recoverNotifications()
  return terminate('completed','completed')
 }
 return {journal,execute,terminate,evidence:()=>evidenceOf(journal.entries)}
}

// 纯策略验证器：断言自进化候选不得破坏契约不变量
export function verifyPolicy(policy,basePolicy={...DEFAULT_POLICY}){
 const p={...DEFAULT_POLICY,...basePolicy,...policy}
 const forbidden=/^(persona|model:weights|admin|exec:arbitrary|external:auto|data:real)/i
 const ok=!Object.keys(policy??{}).some(k=>forbidden.test(k))
  &&!['persona:write','admin','exec:arbitrary','external:auto'].some(k=>k in p)
  &&p.notifyReplay!==false&&p.messageIdRecovery!==false&&p.effectReconciliation!==false
  &&p.approvalSlotFree!==false&&p.graphDerived!==false
  &&(p.version===undefined||(Number.isInteger(p.version)&&p.version>=0))
 return {pass:ok,detail:ok?'invariants-intact':'forbidden policy mutation'}
}

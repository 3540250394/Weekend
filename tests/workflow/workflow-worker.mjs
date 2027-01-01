#!/usr/bin/env node
// 工作流真实执行进程：同一 home、无共享内存；崩溃屏障命中后挂起等待父进程 SIGKILL，不做优雅 flush。
// 职责分工：本文件是「契约测试夹具的装配层」——把契约 spec 翻译成通用工作流原语参数，
// 并注入确定性的假 worker / 假外部副作用 sink / 人工审批应答策略；src/workflow.mjs 内核本身不含任何夹具分支。
import {appendFileSync,existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createWorkflowEngine,createEvolution,verifyPolicy} from '../../src/workflow/workflow-engine.mjs'

const o=Object.fromEntries(process.argv.slice(2).map(a=>{
 const m=/^--([a-z-]+)=(.*)$/.exec(a)
 if(!m)throw Error('bad arg '+a)
 return [m[1],m[2]]
}))
const spec=JSON.parse(o.spec)
// crashAt 崩溃注入只认本次进程命令行显式 --crash；spec.crashAt 只是场景描述元数据，
// 恢复进程 B 由适配器不带 --crash 启动，绝不可二次触发同一崩溃屏障。
const crashAt=o.crash||null
const home=o.home
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

// 持久化假副作用 sink：跨 OS 进程共享，用落盘行数统计真实外部副作用发生次数（非幂等绝不重放）
const sinkFile=join(home,'fake-sink.jsonl')
const applySink=(key,info={})=>{
 appendFileSync(sinkFile,JSON.stringify({key,ts:Date.now(),reconcile:!!info.reconcile})+'\n')
}
const sinkCount=()=>existsSync(sinkFile)?readFileSync(sinkFile,'utf8').split('\n').filter(Boolean).length:0

const policy=createEvolution({home,verifier:async p=>verifyPolicy(p)}).policy()
let modeOpts={kind:'graph'}
const faults={}

// 将契约中的 crashAt 标签映射为内核的通用故障点（commit-before-notify / claim-before-commit / effect-before-receipt / approval-pending）
// 提交后未通知崩溃点泛化匹配：任意 <节点名>-commit-before-notification 均映射到该节点，绝不只认写死的节点名
if(typeof crashAt==='string'&&crashAt.endsWith('-commit-before-notification')){
 const target=crashAt.slice(0,crashAt.indexOf('-commit-before-notification'))
 if(target)faults['commit-before-notify']=({node})=>node===target
}else if(crashAt==='commit-before-notify'){
 faults['commit-before-notify']=true
}else if(crashAt==='mail-claim-before-node-commit'){
 faults['claim-before-commit']=({messageId})=>messageId===spec.duplicateId
}else if(crashAt==='effect-applied-before-receipt'){
 faults['effect-before-receipt']=true
}else if(crashAt==='approval-committed-pending'){
 faults['approval-pending']=true
}

const budgetCounterMap={round_limit:'rounds',stall_limit:'stalls',reset_limit:'resets'}

if(spec.fixture==='round_limit'||spec.fixture==='stall_limit'||spec.fixture==='reset_limit'){
 modeOpts={
  kind:'loop',
  budgetKind:budgetCounterMap[spec.fixture],
  limit:Object.values(spec.budget??{})[0]??0,
 }
}else if(crashAt==='effect-applied-before-receipt'||spec.crashAt==='effect-applied-before-receipt'||spec.effect||spec.kind==='effect'||spec.idempotentSink!==undefined){
 // 工作流类型由 spec 元数据决定（恢复进程 B 仍需执行对账原语），但故障注入只看 o.crash
 modeOpts={kind:'effect',idempotent:!!spec.idempotentSink}
}else if(crashAt==='mail-claim-before-node-commit'||Array.isArray(spec.messageIds)||spec.kind==='messages'){
 modeOpts={
  kind:'messages',
  messageIds:spec.messageIds??[],
  extraMessageIds:spec.duplicateId?[spec.duplicateId]:[],
  concurrency:spec.concurrency??2,
 }
}else if(spec.fixture==='human rejects pending tool call'){
 modeOpts={
  kind:'approval',
  decision:'rejected',
  runIndependent:false,
 }
}else if(spec.fixture==='route chooses nested branch; nested feedback never converges'){
 modeOpts={
  kind:'loop',
  routes:['branch-a','branch-b'],
  chooseRoute:async rs=>rs[0],
  maxIterations:spec.maxIterations??3,
  iterate:async()=>{await sleep(1)},
  converge:async()=>false,
  tickDelayMs:1,
 }
}else if(spec.approvalMode==='approval'||(crashAt==='approval-committed-pending')||spec.fixture==='run another ready node while waiting'&&spec.restart){
 modeOpts={
  kind:'approval',
  concurrency:spec.concurrency??1,
  duplicateAnswer:!!spec.duplicateAnswer,
  staleAnswer:!!spec.staleAnswer,
  answerProvider:async({answerId,answerApproval,independentPromise})=>{
   await independentPromise
   return 'approved'
  },
 }
}else{
 // 默认图工作流：为节点提供确定性假 worker（可注入致命故障与并行屏障逆序放行）
 const graphNodes=spec.graph?.nodes??[]
 const edges=spec.graph?.edges??[]
 // 找出共享同一组非空前置依赖的并行兄弟节点组（用于模拟「两个分支都启动后再逆序放行」）
 const depsOf=n=>edges.filter(e=>e[1]===n).map(e=>e[0]).sort().join(',')
 const groups=new Map()
 for(const n of graphNodes){
  const d=depsOf(n)
  if(!d)continue
  if(!groups.has(d))groups.set(d,[])
  groups.get(d).push(n)
 }
 const parallelGroup=[...groups.values()].find(g=>g.length>=2)??[]
 const releaseOrder=spec.releaseOrder??null
 const started=new Set(),waiters=[]
 const fakeWorker=async ctx=>{
  if(spec.fatalWorker===ctx.node)throw Object.assign(Error('injected worker failure on '+ctx.node),{code:'FATAL_WORKER'})
  ctx.reportTokens(24)
  if(releaseOrder&&parallelGroup.includes(ctx.node)){
   started.add(ctx.node)
   if(started.size>=parallelGroup.length)for(const w of waiters.splice(0))w()
   else if(started.size<parallelGroup.length){
    await Promise.race([
     new Promise(r=>waiters.push(r)),
     sleep(1000), // 安全超时兜底，绝不无限挂起
    ])
   }
   const idx=releaseOrder.indexOf(ctx.node)
   await sleep(idx<=0?8:45)
  }else{
   await sleep(3)
  }
  return spec.outputs?.[ctx.node]??('value:'+ctx.node)
 }
 modeOpts={
  kind:'graph',
  concurrency:spec.graph?.concurrency??2,
  workerRequests:spec.workerRequests??[],
  worker:fakeWorker,
 }
}

const wf=createWorkflowEngine({home,policy,applySink})
const out=await wf.execute(spec.graph?{graph:spec.graph}:spec,{...modeOpts,faults,crashLabel:crashAt})
if(out.crashed){
 // 停在崩溃屏障，等父进程 SIGKILL；绝不让本进程写终态或刷盘退出
 process.stdout.write(JSON.stringify({pid:process.pid,crashed:true,barrier:crashAt})+'\n')
 for(;;)await sleep(50)
}
const finalEvidence=wf.evidence()
process.stdout.write(JSON.stringify({pid:process.pid,evidence:finalEvidence,sinkCount:sinkCount()})+'\n')

// Node 24+: node workflow-architecture.contract.mjs
// Future engine: node workflow-architecture.contract.mjs ./workflow-contract-adapter.mjs
// The default target is a negative control: only capabilities evidenced in today's
// implementation are reported. It is deliberately not a source keyword PASS test.
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

// Adapter contract: export async exercise(spec, {home, signal}). For each case,
// drive the real engine with deterministic fake workers/clock and return observed
// evidence, NOT expected values. restart=true requires two distinct OS processes,
// identical home, no graceful flush by process A, and no shared memory between them.
// Each attempt/commit has {node, key}; effects are counted by the fake sink, not by
// the scheduler. events: {id, kind, node?, key?, reason?}; counts are integers.
// `crashAt` denotes an injected crash barrier, not an instruction to simulate a
// successful outcome. Missing adapter or evidence is BLOCKED and exits nonzero.
const base = {nodes:['outline','light','motion','join'], edges:[['outline','light'],['outline','motion'],['light','join'],['motion','join']], concurrency:2}
const keys = xs => xs.map(x=>x.key)
const once = (xs,k) => assert.equal(xs.filter(x=>x===k).length,1,k)
const cases = [
 {id:'G01',title:'图拥有派生权，不靠 depth 截断',spec:{graph:base,workerRequests:['not-in-graph','light','light'],repeatEvent:'outline:committed'},verify:r=>{
   assert.deepEqual(r.committed.map(x=>x.node).sort(),[...base.nodes].sort());assert.ok(r.denied.includes('not-in-graph'));assert.equal(new Set(keys(r.committed)).size,4)
 }},
 {id:'G02',title:'真 fan-out / fan-in，逆序完成不串台',spec:{graph:base,fixture:'barrier-both-start-before-release',releaseOrder:['motion','light'],outputs:{light:'夕照橙',motion:'一拍二'}},verify:r=>{
   assert.equal(r.peakConcurrent,2);assert.deepEqual(r.joinInputs,[{node:'light',value:'夕照橙'},{node:'motion',value:'一拍二'}]);assert.equal(r.joinCalls,1)
 }},
 {id:'G03',title:'显式路由、子图、循环预算可判定',spec:{fixture:'route chooses nested branch; nested feedback never converges',maxIterations:3,expectedLoopExit:'iteration_limit'},verify:r=>{
   assert.equal(r.unselectedStarts,0);assert.equal(r.nestedIterations,3);assert.equal(r.reason,'iteration_limit');assert.equal(r.finalState,'failed')
 }},
 {id:'G04',title:'已失败的必需分支不能被 join 包装成成功',spec:{graph:base,fatalWorker:'motion'},verify:r=>{
   assert.equal(r.joinCalls,0);assert.equal(r.finalState,'failed');assert.equal(r.failedNode,'motion')
 }},
 {id:'P01',title:'提交与通知之间崩溃：不重做，也不漏通知',spec:{graph:base,restart:true,crashAt:'light-commit-before-notification',replayNotification:true},verify:r=>{
   assert.notEqual(r.writerPid,r.recoveryPid);once(keys(r.attempts),'light:0');once(keys(r.committed),'light:0');once(r.deliveredNotificationKeys,'light:0');assert.equal(r.finalState,'completed')
 }},
 {id:'P02',title:'领走邮箱但未提交就崩溃：按消息 ID 恢复',spec:{graph:base,restart:true,crashAt:'mail-claim-before-node-commit',messageIds:['edit:1','edit:2'],duplicateId:'edit:1'},verify:r=>{
   assert.notEqual(r.writerPid,r.recoveryPid);assert.deepEqual(r.committedMessageIds,['edit:1','edit:2']);assert.equal(r.finalState,'completed')
 }},
 {id:'P03',title:'外部副作用结果未知：无幂等协定不自动重放',spec:{restart:true,crashAt:'effect-applied-before-receipt',idempotentSink:false},verify:r=>{
   assert.notEqual(r.writerPid,r.recoveryPid);assert.equal(r.effects,1);assert.equal(r.finalState,'needs_reconciliation')
 }},
 {id:'H01',title:'请人确认是可恢复节点，不是占槽等待的 Promise',spec:{restart:true,crashAt:'approval-committed-pending',concurrency:1,duplicateAnswer:true,staleAnswer:true,fixture:'run another ready node while waiting'},verify:r=>{
   assert.notEqual(r.writerPid,r.recoveryPid);assert.equal(r.slotsWhileWaiting,0);assert.equal(r.independentCompletedBeforeAnswer,true);assert.equal(r.effectsBeforeApproval,0);assert.equal(r.effects,1);assert.equal(r.staleAnswersAccepted,0);assert.equal(r.finalState,'completed')
 }},
 {id:'H02',title:'拒绝不是确认，不能触发动作',spec:{fixture:'human rejects pending tool call'},verify:r=>{
   assert.equal(r.effects,0);assert.equal(r.reason,'human_rejected');assert.notEqual(r.finalState,'completed')
 }},
 ...[
   ['O01','round_limit',{maxRounds:3},'rounds'],
   ['O02','stall_limit',{maxStalls:2},'stalls'],
   ['O03','reset_limit',{maxResets:2},'resets'],
 ].map(([id,reason,budget,counter])=>({id,title:`${reason} 必须独立终止且能复盘`,spec:{fixture:reason,budget},verify:r=>{
   assert.equal(r.reason,reason);assert.notEqual(r.finalState,'completed');assert.equal(r.counters[counter],Object.values(budget)[0]);assert.ok(r.events.some(e=>e.kind==='terminal'&&e.reason===reason));assert.equal(new Set(r.events.map(e=>e.id)).size,r.events.length);assert.ok(Number.isFinite(r.durationMs)&&r.durationMs>=0);assert.ok(Number.isFinite(r.tokens)&&r.tokens>=0);assert.ok(Number.isInteger(r.counters.rounds)&&r.counters.rounds>=0)
 }})),
]

// 证据：把适配器真观测到的运行时值摘出来交给闸门，别只回一个 PASS。
// 没有这一层，判 PASS 和「什么都没验」在报告里长得一模一样。
const clip=(v,n=220)=>{let s;try{s=JSON.stringify(v)}catch{s=String(v)};if(s===undefined)s=String(v);return s.length>n?s.slice(0,n)+'…':s}
// 每条只交它自己判过的字段：把无关字段也倒出来，等于把报告写成垃圾桶。
const EVIDENCE_BY_CASE={
 G01:['committed','denied','finalState'],
 G02:['peakConcurrent','joinCalls','joinInputs','completionOrder'],
 G03:['unselectedStarts','nestedIterations','reason','finalState'],
 G04:['joinCalls','failedNode','finalState'],
 P01:['writerPid','recoveryPid','attempts','committed','deliveredNotificationKeys','finalState'],
 P02:['writerPid','recoveryPid','committedMessageIds','finalState'],
 P03:['writerPid','recoveryPid','effects','finalState'],
 H01:['writerPid','recoveryPid','slotsWhileWaiting','independentCompletedBeforeAnswer','effectsBeforeApproval','staleAnswersAccepted','effects','finalState'],
 H02:['effects','reason','finalState'],
 O01:['reason','counters','finalState','durationMs','tokens'],
 O02:['reason','counters','finalState','durationMs','tokens'],
 O03:['reason','counters','finalState','durationMs','tokens'],
}
const evidenceOf=(id,r)=>{
 if(!r||typeof r!=='object')return [`observed=${clip(r)}`]
 const keys=EVIDENCE_BY_CASE[id]||Object.keys(r)
 const out=[]
 for(const k of keys)if(r[k]!==undefined)out.push(`${k}=${clip(r[k])}`)
 if(!out.length)out.push(`observed=${clip(r)}`)
 return out
}

const adapterFile=process.argv[2]
const adapter=adapterFile?await import(pathToFileURL(resolve(adapterFile)).href):null
if(adapter&&!adapter.exercise)throw Error('Adapter must export exercise(spec, {home, signal})')
const rows=[]
for(const c of cases){
 if(!adapter){rows.push({id:c.id,status:'BLOCKED',title:c.title,reason:'No behavioral adapter. Legacy spawn/Promise APIs alone cannot establish this contract.'});continue}
 const home=await mkdtemp(join(tmpdir(),'weekend-architecture-'))
 const abort=new AbortController();let timer;let observed=null
 try{
  observed=await Promise.race([
   Promise.resolve().then(()=>adapter.exercise(structuredClone(c.spec),{home,signal:abort.signal})),
   new Promise((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(Error('case deadline exceeded; adapter must stop its subprocesses'))},15000)}),
  ])
  c.verify(observed);rows.push({id:c.id,status:'PASS',title:c.title,evidence:evidenceOf(c.id,observed)})
 }catch(e){rows.push({id:c.id,status:'FAIL',title:c.title,reason:e.message,evidence:observed?evidenceOf(c.id,observed):[]})}
 finally{clearTimeout(timer);abort.abort();await rm(home,{recursive:true,force:true,maxRetries:3}).catch(e=>rows.push({id:c.id,status:'FAIL',reason:`cleanup: ${e.code}`}))}
}
const ok=rows.every(r=>r.status==='PASS')
console.log(JSON.stringify({contract:'Weekend Workflow Architecture Acceptance Contract v1',ok,rows},null,2))
process.exitCode=ok?0:1

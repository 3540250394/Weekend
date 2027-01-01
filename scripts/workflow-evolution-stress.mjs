#!/usr/bin/env node
// Weekend 工作流自进化压力测试（离线确定性，隔离临时 home，零真实目录写入）
// 验证：契约 12 项基线 → 失败观测 → 确定性策略候选 → 隔离验证 → 提升/拒绝/回滚 →
// 策略生效后 12 项证据零回归 → 多轮收敛；并覆盖 createAgentRuntime / agent-loop 接线。
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path, {join} from 'node:path'
import {createHash} from 'node:crypto'
import {exercise,createEvolution,verifyPolicy,DEFAULT_POLICY} from '../tests/workflow/workflow-contract-adapter.mjs'
import {createAgentRuntime} from '../src/agents/subagent-runtime.mjs'
import {agent} from '../src/core/agent-loop.mjs'

const ROOT=path.resolve(import.meta.dirname,'..')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const keyFields=e=>({
 committed:e.committed,attempts:e.attempts,denied:e.denied,
 deliveredNotificationKeys:e.deliveredNotificationKeys,peakConcurrent:e.peakConcurrent,
 joinInputs:e.joinInputs,joinCalls:e.joinCalls,unselectedStarts:e.unselectedStarts,
 nestedIterations:e.nestedIterations,reason:e.reason,finalState:e.finalState,
 failedNode:e.failedNode,committedMessageIds:e.committedMessageIds,effects:e.effects,
 effectsBeforeApproval:e.effectsBeforeApproval,slotsWhileWaiting:e.slotsWhileWaiting,
 independentCompletedBeforeAnswer:e.independentCompletedBeforeAnswer,
 staleAnswersAccepted:e.staleAnswersAccepted,counters:e.counters,
})
const base={nodes:['outline','light','motion','join'],edges:[['outline','light'],['outline','motion'],['light','join'],['motion','join']],concurrency:2}
const SPECS=[
 {id:'G01',spec:{graph:base,workerRequests:['not-in-graph','light','light'],repeatEvent:'outline:committed'}},
 {id:'G02',spec:{graph:base,fixture:'barrier-both-start-before-release',releaseOrder:['motion','light'],outputs:{light:'夕照橙',motion:'一拍二'}}},
 {id:'G03',spec:{fixture:'route chooses nested branch; nested feedback never converges',maxIterations:3,expectedLoopExit:'iteration_limit'}},
 {id:'G04',spec:{graph:base,fatalWorker:'motion'}},
 {id:'P01',spec:{graph:base,restart:true,crashAt:'light-commit-before-notification',replayNotification:true}},
 {id:'P02',spec:{graph:base,restart:true,crashAt:'mail-claim-before-node-commit',messageIds:['edit:1','edit:2'],duplicateId:'edit:1'}},
 {id:'P03',spec:{restart:true,crashAt:'effect-applied-before-receipt',idempotentSink:false}},
 {id:'H01',spec:{restart:true,crashAt:'approval-committed-pending',concurrency:1,duplicateAnswer:true,staleAnswer:true,fixture:'run another ready node while waiting'}},
 {id:'H02',spec:{fixture:'human rejects pending tool call'}},
 {id:'O01',spec:{fixture:'round_limit',budget:{maxRounds:3}}},
 {id:'O02',spec:{fixture:'stall_limit',budget:{maxStalls:2}}},
 {id:'O03',spec:{fixture:'reset_limit',budget:{maxResets:2}}},
]
function runContract(){
 return new Promise((resolve,reject)=>{
  const c=spawn(process.execPath,['tests/workflow/workflow-architecture.contract.mjs','../tests/workflow/workflow-contract-adapter.mjs'],{cwd:ROOT,windowsHide:true})
  let out='',err=''
  c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d)
  c.on('error',reject)
  c.on('close',code=>{
   try{const r=JSON.parse(out);resolve({code,...r})}catch(e){reject(Error('contract output invalid: '+err.slice(-400)))}
  })
 })
}
async function seedPolicy(home,policy){
 await writeFileSync(join(home,'evolution.jsonl'),JSON.stringify({seq:1,ts:Date.now(),kind:'promote',reason:'evolved',policy})+'\n')
}
async function evidenceSignature(policy){
 const home=await mkdtemp(join(tmpdir(),'wk-evo-case-'))
 try{
  if(policy)await seedPolicy(home,policy)
  const sig={}
  for(const c of SPECS){
   const sub=join(home,c.id)
   const ev=await exercise(structuredClone(c.spec),{home:sub})
   sig[c.id]=hash(keyFields(ev))
  }
  return sig
 }finally{await rm(home,{recursive:true,force:true,maxRetries:3})}
}

const results=[]
const t0=Date.now()
const baseline=await runContract()
assert.equal(baseline.code,0,'contract baseline must pass')
assert.equal(baseline.ok,true)
assert.equal(baseline.rows.length,12)
results.push({name:'契约 12 项基线',pass:true,detail:`${baseline.rows.filter(r=>r.status==='PASS').length}/12 PASS`})

const evoHome=await mkdtemp(join(tmpdir(),'wk-evo-brain-'))
try{
 const evolution=createEvolution({home:evoHome,verifier:async policy=>verifyPolicy(policy)})
 const baselineSig=await evidenceSignature(null)
 assert.equal(verifyPolicy({notifyReplay:false}).pass,false,'禁止破坏通知重放不变量')
 assert.equal(verifyPolicy({persona:'override'}).pass,false,'禁止人格自改')
 results.push({name:'策略不变量拒绝越权',pass:true,detail:'notifyReplay=false / persona 覆盖均拒绝'})

 const rounds=6,signatures=[],versions=[]
 for(let r=1;r<=rounds;r++){
  for(const reason of ['iteration_limit','stall_limit','round_limit','needs_reconciliation']){
   evolution.observe({reason});evolution.observe({reason})
  }
  const promoted=await evolution.evolve({min:2})
  assert.ok(promoted.some(x=>x.status==='promoted'),`round ${r} must promote`)
  const current=evolution.policy()
  assert.ok((current.version??0)>=r,`version should grow at round ${r}: ${current.version}, promoted=${JSON.stringify(promoted)}`)
  const sig=await evidenceSignature(current)
  assert.deepEqual(sig,baselineSig,`round ${r} evolved policy must not regress any of 12 cases`)
  const {version:_,derivedFrom:__,...semantic}=current
  signatures.push(hash(semantic))
  versions.push(current.version)
 }
 assert.equal(new Set(signatures.slice(-3)).size,1,'策略应在 3 轮内收敛')
 results.push({name:'自进化 6 轮收敛 + 12 项零回归',pass:true,detail:`versions=${versions.join('→')}，后 3 轮策略签名一致，每轮 12 项证据与基线逐字相同`})

 const beforeRollback=evolution.policy()
 const rolled=evolution.rollback()
 assert.notEqual(hash(rolled),hash(beforeRollback),'rollback must change active policy')
 results.push({name:'策略回滚可恢复',pass:true,detail:`v${beforeRollback.version} → v${rolled.version??0}`})

 // createAgentRuntime：图派生权 / 审批不占槽 / 消息 ID 去重 / 自进化接线
 const rtHome=await mkdtemp(join(tmpdir(),'wk-evo-rt-'))
 try{
  let active=0,peak=0
  const rt=createAgentRuntime({root:rtHome,home:rtHome,durable:true,maxConcurrent:1,maxDepth:1,
   graph:{nodes:['deep-node'],edges:[]},
   runWorker:async()=>{active++;peak=Math.max(peak,active);await sleep(8);active--;return {text:'ok',usage:{total_tokens:5}}}})
  const deep=rt.spawn({description:'deep-node',prompt:'图派生',depth:5})
  await deep.done
  assert.equal(deep.state,'completed')
  assert.equal(deep.derivation,'graph')
  assert.ok(peak<=1)
  const pending=rt.spawn({description:'审批节点',prompt:'等批准',approval:{pending:true,answerId:'a1'}})
  assert.equal(pending.state,'approved')
  assert.equal(rt.activeCount(),0,'挂起审批不得占槽')
  const independent=rt.spawn({description:'独立节点',prompt:'先做别的'})
  await independent.done
  assert.equal(independent.state,'completed')
  assert.equal(rt.answerApproval('a1','rejected'),true)
  assert.equal(rt.terminations().some(x=>x.reason==='human_rejected'),true)
  assert.equal(rt.answerApproval('a1','approved'),false,'重复答复不得再生效')
  assert.match(rt.sendMessage({to:'*',message:'同一条',id:'m-1'}),/广播/)
  assert.equal(rt.sendMessage({to:'*',message:'同一条',id:'m-1'}),'重复消息已忽略')
  rt.observeOutcome('iteration_limit');rt.observeOutcome('iteration_limit')
  const rtEvo=await rt.evolve()
  assert.ok(rtEvo.some(x=>x.status==='promoted'))
  results.push({name:'agents 运行时图派生/审批/去重/自进化',pass:true,detail:`peak=${peak}，审批占槽=0，策略 v${rt.policy().version}`})
 }finally{await rm(rtHome,{recursive:true,force:true,maxRetries:3})}

 // agent-loop：终态原因观测接线
 const evoLoopHome=await mkdtemp(join(tmpdir(),'wk-evo-loop-'))
 try{
  const evoLoop=createEvolution({home:evoLoopHome,verifier:async p=>verifyPolicy(p)})
  const reply=await agent({root:evoLoopHome,prompt:'测终态观测',generate:async()=>({content:'千层面',toolCalls:null}),
   context:{compactInstruction:''},autoCompact:false,evolution:evoLoop,returnMeta:true})
  assert.equal(reply.reason,'completed')
  assert.ok(evoLoop.entries.some(e=>e.kind==='observe'&&e.reason==='completed'))
  results.push({name:'agent-loop 终态自进化观测',pass:true,detail:'completed 原因已入 evolution 日志'})
 }finally{await rm(evoLoopHome,{recursive:true,force:true,maxRetries:3})}
}finally{await rm(evoHome,{recursive:true,force:true,maxRetries:3})}

const report={suite:'Weekend Workflow Self-Evolution Stress',ok:results.every(r=>r.pass),
 rounds:6,casesPerRound:12,durationMs:Date.now()-t0,results}
console.log(JSON.stringify(report,null,2))
process.exitCode=report.ok?0:1

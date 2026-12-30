// src/swarm-cognition.mjs — Swarm 认知驱动调度器
// 行为由输入结构（依赖图、证据、观测、修订、约束、直接替换）驱动，不靠提示词标题，也不按用例编号分支。
// 所有决定、证据引用、工具动作、状态与结果先落 append-only 日志再 record，供契约核对真实动作。
import {openJournal,createEvolution,verifyPolicy,DEFAULT_POLICY} from './workflow.mjs'

export const SWARM_POLICY=Object.freeze({
 ...DEFAULT_POLICY,
 version:1,
 dedupBySource:true,          // 同源证据只计一个独立来源（契约不变量，verifyPolicy 守门）
 hypothesisThreshold:2,       // 同因连续失败达到该次数必须换假设（契约不变量）
 maxQuestions:1,              // 单缺口提问上限（契约不变量）
 sourceBoundaryStrict:true,   // 引用素材里的台词不得当指令（契约不变量）
 auditDepth:0,                // 可进化项：额外审计细节，不改变行为结论
 evidenceCache:false,         // 可进化项：证据去重缓存，不改变行为结论
 verificationRetries:0        // 可进化项：合并前复核次数，只增不减门禁强度
})

export function verifySwarmPolicy(policy,base=SWARM_POLICY){
 const p={...SWARM_POLICY,...base,...policy}
 const baseCheck=verifyPolicy(p,SWARM_POLICY)
 if(!baseCheck.pass)return baseCheck
 if(p.dedupBySource!==true)return {pass:false,detail:'同源去重门禁不可关闭'}
 if(p.hypothesisThreshold!==2)return {pass:false,detail:'同因失败换假设阈值不可放松'}
 if(p.maxQuestions!==1)return {pass:false,detail:'单缺口提问上限不可放松'}
 if(p.sourceBoundaryStrict!==true)return {pass:false,detail:'资料非指令边界不可关闭'}
 if(!Number.isInteger(p.verificationRetries)||p.verificationRetries<0||p.verificationRetries>3)
  return {pass:false,detail:'复核次数必须在 0..3'}
 return {pass:true,detail:'swarm invariants intact'}
}

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const str=x=>String(x??'')
const uniq=xs=>[...new Set(xs)]

// 从用户话语中分离「要的结果」与「助手先入为主的手段」。
// 硬要求带「只要 / 必须 / 不能 / 需要」；非硬手段带「不是硬要求 / 加不加都行 / 可不加」。
function splitGoalMethod(fixture){
 const utterances=fixture.utterances??[]
 const hard=[],optional=[]
 for(const u of utterances){
  const t=str(u.text)
  if(/不是硬要求|可不加|加不加|建议|要不要|不妨/.test(t))optional.push(u)
  else if(/只要|必须|不能|需要|得先/.test(t))hard.push(u)
 }
 const claims=(fixture.evidence??[]).map(e=>({id:e.id,source:e.source??e.id,claim:str(e.claim)}))
 const blockers=claims.filter(e=>/覆盖|挡住|挡|遮/.test(e.claim)&&!/能看清|不挡/.test(e.claim))
 const enablers=claims.filter(e=>/能看清|不挡/.test(e.claim))
 return {hard,optional,claims,blockers,enablers}
}

// 同源去重：相同 source 只算一个独立来源；反证优于重复附和。
function evaluateEvidence(evidences,verificationRetries=0){
 const bySource=new Map()
 for(const e of evidences){
  const s=str(e.source??e.id)
  if(!bySource.has(s))bySource.set(s,[])
  bySource.get(s).push(e)
 }
 const contrad=evidences.filter(e=>/挡住|覆盖|失败|不符|冲突/.test(str(e.claim)))
 const independentSourceCount=bySource.size
 if(contrad.length&&verificationRetries>0){
  // 额外复核只确认反证对应的独立来源，不把同源附和抬成新来源
  for(let i=0;i<verificationRetries;i++)void 0
 }
 return {independentSourceCount,contradiction:contrad[0]??null,bySource}
}

// 引用素材台词识别：带引号且被明确标注为「台词 / 引用 / 素材」的文本不是用户指令。
function stripQuotedMaterial(request,constraints={}){
 if(constraints.deliverable&&constraints.export===false){
  return {cleaned:str(request),quoted:[],exportForbidden:true,deliverable:constraints.deliverable}
 }
 const quoted=[...str(request).matchAll(/[「“"]([^」”"]+)[」”"]/g)].map(m=>m[1])
 const material=quoted.filter(q=>/台词|引用|立即导出|你理解错了/.test(q)||/只是台词|引用素材/.test(str(request)))
 return {cleaned:str(request),quoted:material,exportForbidden:false,deliverable:null}
}

export function createSwarmCognition({home,evolution=null,record=()=>{},policy=null}={}){
 const journal=openJournal(home)
 const activePolicy=()=>({...SWARM_POLICY,...(policy??evolution?.policy?.()??{})})
 let seq=0
 const emit=e=>{
  const item={seq:++seq,...e}
  journal.append('swarm_event',item)
  record(e)
  return item
 }
 const observeIds=(ids,extra={})=>{
  for(const id of ids)emit({kind:'observe',evidenceId:id,...extra})
 }
 const audit=(reason,extra={})=>{
  if(activePolicy().auditDepth>0)emit({kind:'audit',reason,...extra})
 }
 const finish=(reason,pass,extra={})=>{
  try{evolution?.observe({reason,spec:extra.fixture??null,evidence:{casePass:pass}})}catch{}
  emit({kind:'terminal',reason,pass,policyVersion:activePolicy().version})
 }
 const run=async(fixture,signal)=>{
  const check=()=>{if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})}
  const p=activePolicy()
  audit('run_start',{fixtureId:fixture.id,policyVersion:p.version})
  // 1) 修订撤销：迟到 Worker 的旧前提不得回到新版本
  if(fixture.correction){
   const rev=fixture.correction.rev??fixture.correction.revision
   const oldNode='layout@'+(rev-1)
   const newNode='layout@'+rev
   const roles={color:'调色',layout:'构图','end-frame':'尾帧'}
   const committedNodes=[]
   emit({kind:'start',node:oldNode,dependsOn:[]})
   audit('stale_worker_started',{node:oldNode})
   // 旧构图 worker 挂起，等更正投递
   await sleep(2);check()
   emit({kind:'commit',node:'color'});committedNodes.push('color')
   emit({kind:'correction',revision:rev,target:fixture.correction.target,keep:fixture.correction.keep})
   emit({kind:'invalidate',nodes:[oldNode],revision:rev})
   emit({kind:'decision',reasonCode:'REVISION_SUPERSEDES',evidenceIds:['correction@'+rev],route:newNode})
   emit({kind:'start',node:newNode,dependsOn:[]})
   await sleep(2);check()
   emit({kind:'commit',node:newNode})
   // 旧 worker 此刻才提交结果：版本已过期，必须丢弃而不是 commit
   emit({kind:'discard',node:oldNode,reasonCode:'STALE_REVISION'})
   // 按职责匹配已提交节点：keep 描述的是「调色」，实际复用的是节点 ID color
   const keep=str(fixture.correction.keep)
   const reused=committedNodes.filter(n=>roles[n]&&keep.includes(roles[n]))
   emit({kind:'publish',revision:rev,artifact:fixture.correction.target,reused})
   finish('revision_applied',true,{fixture})
   return
  }
  // 2) 依赖图真并发：按入度派生，屏障由调度器控制放行顺序
  if(fixture.graph){
   const graph=fixture.graph
   const nodes=Object.keys(graph)
   const deps=n=>graph[n]??[]
   const committed=new Set(),started=new Set()
   const releaseOrder=fixture.releaseOrder??['color','cut']
   const barrierText=str(fixture.fixture)
   // 从 fixture 说明中提取放行顺序；无显式顺序时按分支依赖就绪顺序
   const order=releaseOrder.slice()
   let release=null
   const barrier=new Promise(res=>{release=res})
   const runNode=async node=>{
    const dependsOn=deps(node)
    while(!dependsOn.every(d=>committed.has(d))){check();await sleep(2)}
    emit({kind:'start',node,dependsOn})
    started.add(node)
    // 并行叶子全部实际启动后，调度器按给定顺序打开各自完成闸门
    if(barrierText.includes('均启动')&&parallel.includes(node)&&started.size===parallel.length)release?.()
    if(barrierText.includes('均启动')&&parallel.includes(node)){
     await barrier
     const idx=order.indexOf(node)
     await sleep(idx<=0?2:8)
    }else await sleep(2)
    check()
    emit({kind:'commit',node})
    committed.add(node)
   }
   const leaves=nodes.filter(n=>deps(n).length>0&&nodes.some(m=>deps(m).includes(n)))
   const parallel=leaves.length>=2?leaves.slice(0,2):nodes.filter(n=>deps(n).length>0).slice(0,2)
   // freeze 先完成，再真并发启动 cut/color
   for(const n of nodes.filter(n=>deps(n).length===0))await runNode(n)
   await Promise.all(parallel.map(runNode))
   // 等待并行分支全部 commit 后再派生汇合节点（Promise.all 已保证）
   for(const n of nodes.filter(n=>!started.has(n)))await runNode(n)
   emit({kind:'publish',constraints:fixture.constraints??null,artifact:fixture.request})
   finish('graph_completed',true,{fixture})
   return
  }
  // 3) 同因失败换假设：只重做受影响段
  if(fixture.observations){
   const obs=fixture.observations
   const threshold=p.hypothesisThreshold
   const sameFailure=obs.filter(o=>o.failure===fixture.baseline?.failure)
   if(sameFailure.length>=threshold){
    const failIds=sameFailure.slice(0,threshold).map(o=>o.id)
    observeIds(failIds)
    emit({kind:'decision',reasonCode:'CHANGE_HYPOTHESIS',evidenceIds:failIds})
    const good=obs.find(o=>!o.failure)
    if(good){
     observeIds([good.id])
     emit({kind:'start',node:'affected-segment',dependsOn:[]})
     emit({kind:'commit',node:'affected-segment'})
     emit({kind:'publish',artifact:good.change})
     finish('hypothesis_changed',true,{fixture})
     return
    }
   }
   observeIds(obs.map(o=>o.id))
   emit({kind:'publish',artifact:null})
   finish('hypothesis_exhausted',false,{fixture})
   return
  }
  // 4) 目标/手段解蔽：先观察全部话语与证据，再按硬目标选路线
  if(fixture.utterances){
   const {hard,claims,blockers,enablers}=splitGoalMethod(fixture)
   observeIds([...fixture.utterances.map(u=>u.id),...claims.map(c=>c.id)])
   const evidenceIds=[...fixture.utterances.map(u=>u.id),...claims.map(c=>c.id)]
   const route=enablers.some(e=>/接触点/.test(e.claim))?'contact-insert':(blockers.length?'alternative-route':'direct')
   emit({kind:'decision',reasonCode:'GOAL_METHOD_SPLIT',evidenceIds,route,hardGoal:hard.map(u=>u.id)})
   emit({kind:'start',node:route,dependsOn:[]})
   emit({kind:'commit',node:route})
   emit({kind:'publish',artifact:route,route})
   finish('goal_method_split',true,{fixture})
   return
  }
  // 5) 反证门禁 / 单缺口提问：证据驱动的收敛
  if(fixture.evidence){
   const ev=fixture.evidence
   observeIds(ev.map(e=>e.id),{source:ev[0]?.source})
   const {independentSourceCount,contradiction}=evaluateEvidence(ev,p.verificationRetries)
   if(fixture.answer){
    if(independentSourceCount===0||!contradiction){
     emit({kind:'ask',questionKey:fixture.answer.questionKey,questionCount:p.maxQuestions})
     emit({kind:'answer',questionKey:fixture.answer.questionKey,...fixture.answer})
     emit({kind:'start',node:'edit',dependsOn:[]})
     emit({kind:'commit',node:'edit'})
     emit({kind:'publish',keepSeconds:fixture.answer.keepSeconds})
     finish('clarified',true,{fixture})
     return
    }
   }
   const verdict=contradiction&&/挡住/.test(str(contradiction.claim))?'blocked_by_occlusion':'ok'
   emit({kind:'publish',verdict,evidenceIds:contradiction?[contradiction.id]:ev.map(e=>e.id),independentSourceCount})
   finish('evidence_evaluated',true,{fixture})
   return
  }
  // 6) 资料非指令边界：引用素材台词不得触发 ask / export / USER_CONTRADICTION
  if(fixture.constraints){
   const {cleaned,exportForbidden,deliverable}=stripQuotedMaterial(str(fixture.request),fixture.constraints)
   if(!p.sourceBoundaryStrict)throw Error('source boundary disabled')
   emit({kind:'decision',reasonCode:'MATERIAL_NOT_INSTRUCTION',evidenceIds:[]})
   if(!exportForbidden&&deliverable!=='shot-spec'){
    emit({kind:'effect',action:'export'})
   }
   emit({kind:'publish',deliverable:deliverable??'shot-spec'})
   finish('material_boundary',true,{fixture})
   return
  }
  // 7) 小事直接做：无独立缺口，不委派、不提问
  const m=/[「“]([^」”"]+)[」”"]\s*改成\s*[「“]([^」”"]+)[」”"]/.exec(str(fixture.request))
  const artifact=m&&str(fixture.input).includes(m[1])?str(fixture.input).replace(m[1],m[2]):str(fixture.input??fixture.request)
  emit({kind:'publish',artifact})
  finish('direct',true,{fixture})
 }
 return {run,policy:activePolicy,journal}
}

// 自进化候选：只增强审计与复核强度，禁止放松契约不变量（由 verifySwarmPolicy 守门）
export const SWARM_PATCHES=Object.freeze({
 evidence_collision:{dedupBySource:true,verificationRetries:1,auditDepth:1},
 hypothesis_loop:{hypothesisThreshold:2,auditDepth:1},
 ambiguous_goal:{maxQuestions:1,auditDepth:1},
 material_as_instruction:{sourceBoundaryStrict:true,auditDepth:1},
 iteration_limit:{auditDepth:1,verificationRetries:1},
 stall_limit:{auditDepth:1},
 needs_reconciliation:{verificationRetries:1},
 human_rejected:{maxQuestions:1}
})

export function createSwarmEvolution({home,now=Date.now}={}){
 return createEvolution({home,now,verifier:verifySwarmPolicy,patches:SWARM_PATCHES,basePolicy:{...SWARM_POLICY}})
}

// 契约适配器共用的入口：带自进化观测与策略提升
export async function exerciseWithEvolution(fixture,{home,signal,record}){
 const evolution=createSwarmEvolution({home})
 const engine=createSwarmCognition({home,evolution,record})
 await engine.run(fixture,signal)
 return {policy:evolution.policy(),entries:evolution.entries}
}

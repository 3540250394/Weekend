// Swarm 认知自进化压测：多轮契约零回归 + 策略提升/生效/收敛/回滚 + 违规候选拦截
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createSwarmEvolution,createSwarmCognition,verifySwarmPolicy,SWARM_POLICY} from './src/swarm-cognition.mjs'

const root=process.cwd(),t0=Date.now(),results=[]
const check=(name,pass,detail='')=>{results.push({name,pass,detail});if(!pass)process.exitCode=1;console.log((pass?'PASS ':'FAIL ')+name+(detail?' | '+detail:''))}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const sig=home=>{
 const file=join(home,'workflow.jsonl')
 return readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l))
  .filter(e=>e.kind!=='audit'&&e.kind!=='terminal')
  .map(e=>`${e.kind}:${e.node??''}:${e.reasonCode??''}:${e.artifact??''}:${e.verdict??''}`).join('|')
}
function runContract(){
 const p=spawnSync(process.execPath,['swarm-cognition.contract.mjs','./swarm-cognition-adapter.mjs'],{cwd:root,encoding:'utf8',timeout:60000})
 const d=JSON.parse(p.stdout)
 const signs={}
 for(const r of d.results)signs[r.id]=sig(r.home)
 return {ok:p.status===0,results:d.results,signs}
}
const home=mkdtempSync(join(tmpdir(),'swarm-evo-'))
const evo=createSwarmEvolution({home})
const baseline=runContract()
check('契约基线 8/8 PASS',baseline.ok&&baseline.results.every(r=>r.status==='PASS'),
  `${baseline.results.filter(r=>r.status==='PASS').length}/${baseline.results.length}`)

// 违规候选必须被策略验证器拒绝
const forbidden=[
 {dedupBySource:false},{hypothesisThreshold:3},{maxQuestions:2},
 {sourceBoundaryStrict:false},{notifyReplay:false},{persona:'override'}
]
let denied=0
for(const patch of forbidden){const v=verifySwarmPolicy({...evo.policy(),...patch});if(!v.pass)denied++}
check('违规候选全部拦截',denied===forbidden.length,`${denied}/${forbidden.length} 被拒`)

// 多轮受控失败观测 → 策略提升 → 契约零回归
const reasons=['evidence_collision','hypothesis_loop','ambiguous_goal','material_as_instruction','needs_reconciliation']
const versions=[],semantic=[]
for(let round=1;round<=5;round++){
 for(const reason of reasons){evo.observe({reason});evo.observe({reason})}
 const promoted=await evo.evolve({min:2})
 const version=evo.policy().version
 versions.push(version)
 const contract=runContract()
 const regressions=[]
 for(const [id,s] of Object.entries(baseline.signs))if(contract.signs[id]!==s)regressions.push(id)
 check(`第 ${round} 轮：策略提升且契约 8 项零回归`,
  contract.ok&&regressions.length===0&&version>(versions[round-2]??0),
  `v${version}，提升 ${promoted.length} 项，回归 ${regressions.length}`)
 semantic.push(JSON.stringify(Object.values(contract.signs)))
}
const converged=new Set(semantic.slice(-3)).size===1
check('后 3 轮语义行为收敛',converged,`签名集合 ${new Set(semantic.slice(-3)).size}`)

// 策略真实生效：auditDepth>0 时给出审计事件；回滚后审计事件归零
const probeFixture={id:'PROBE',request:'把标题里的「落日狂相」改成「落日狂想」，其他不动。',input:'《落日狂相》'}
const runProbe=async ev=>{
 const evs=[]
 const engine=createSwarmCognition({home:mkdtempSync(join(tmpdir(),'swarm-probe-')),evolution:ev,record:e=>evs.push(e)})
 await engine.run(probeFixture,new AbortController().signal)
 return evs
}
const promotedEvents=await runProbe(evo)
const fresh=createSwarmEvolution({home:mkdtempSync(join(tmpdir(),'swarm-fresh-'))})
const freshEvents=await runProbe(fresh)
check('策略生效：提升后产生审计事件，基线无审计',
  evo.policy().auditDepth>0&&promotedEvents.some(e=>e.kind==='audit')&&!freshEvents.some(e=>e.kind==='audit'),
  `auditDepth=${evo.policy().auditDepth}，提升后 audit=${promotedEvents.filter(e=>e.kind==='audit').length}，基线 audit=${freshEvents.filter(e=>e.kind==='audit').length}`)
const beforeRollback=evo.policy().version
const rolled=evo.rollback()
check('回滚生效：版本回退到上一策略快照',rolled.version<beforeRollback&&evo.policy().version===rolled.version,
  `v${beforeRollback} → v${rolled.version}`)

console.log(JSON.stringify({ok:results.every(r=>r.pass),durationMs:Date.now()-t0,versions,
 results},null,2))
rmSync(home,{recursive:true,force:true})

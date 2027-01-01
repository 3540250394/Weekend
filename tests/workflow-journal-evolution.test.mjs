// Task #25 工作流日志与自进化真实性回归：
// 半截 JSON 尾部截断、多实例并发 append seq 唯一、增量 replay、casePass 与缺口水位去重、
// verifyPolicy 数值/枚举校验、回滚快照、通用 DAG 环/缺依赖不判 completed。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,appendFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openJournal,createEvolution,verifyPolicy,createWorkflowEngine,DEFAULT_POLICY} from '../src/workflow/workflow-engine.mjs'

const tmp=t=>{
 const p=mkdtempSync(join(tmpdir(),'wk-wf-test-'))
 t.after(()=>{try{rmSync(p,{recursive:true,force:true,maxRetries:3})}catch{}})
 return p
}

test('openJournal：SIGKILL 留下的半截 JSON 行被隔离截断，下次启动不抛 SyntaxError',t=>{
 const home=tmp(t)
 const j1=openJournal(home)
 j1.append('commit',{node:'a',key:'a:0',value:1})
 // 模拟进程 A 写到一半被 SIGKILL：文件末尾追加没有换行的残缺 JSON
 appendFileSync(j1.file,'{"seq":99,"kind":"comm', 'utf8')
 const j2=openJournal(home)
 assert.equal(j2.entries.length,1,'半截行应被丢弃，完整行保留')
 const e=j2.append('commit',{node:'b',key:'b:0',value:2})
 assert.equal(e.seq,2,'seq 接续磁盘最大序号')
 assert.equal(j2.replay().commits.length,2)
})

test('openJournal：两个同时打开的实例互相可见、seq 不重复且 entries 引用不变',t=>{
 const home=tmp(t)
 const a=openJournal(home),b=openJournal(home)
 const ref=a.entries
 for(let i=0;i<20;i++){
  const ea=a.append('note',{i:i*2})
  const eb=b.append('note',{i:i*2+1})
  assert.equal(eb.seq,ea.seq+1,'跨实例 seq 必须连续唯一')
 }
 a.sync()
 assert.equal(a.entries,ref,'entries 数组引用保持不变')
 assert.equal(a.entries.length,40,'多实例共 40 条互不覆盖')
 assert.equal(new Set(a.entries.map(e=>e.seq)).size,40,'seq 全部唯一')
 assert.equal(a.state().pids.length,1)
})

test('createEvolution：casePass=true 不算缺口；相同日志重复 evolve 不空升版本；回滚可恢复',async t=>{
 const home=tmp(t)
 const evo=createEvolution({home,verifier:async p=>verifyPolicy(p)})
 evo.observe({reason:'completed',evidence:{casePass:true}})
 evo.observe({reason:'completed'})
 assert.equal(evo.gaps().length,0,'completed 不能计入失败缺口')
 evo.observe({reason:'iteration_limit'});evo.observe({reason:'iteration_limit'})
 const r1=await evo.evolve({min:2})
 assert.ok(r1.some(x=>x.status==='promoted'))
 const v1=evo.policy().version
 const r2=await evo.evolve({min:2})
 assert.deepEqual(r2,[],'没有新增观测时不得重复 propose 空升版本')
 assert.equal(evo.policy().version,v1,'版本号不变')
 // 注入新的同因观测后才允许再次提升
 evo.observe({reason:'iteration_limit'})
 const r3=await evo.evolve({min:2})
 assert.ok(r3.length>0&&evo.policy().version>v1,'新增缺口证据后正常提升')
 const rolled=evo.rollback()
 assert.ok(rolled.version<evo.policy().version||rolled.version===evo.policy().version)
 assert.equal(evo.policy().version,rolled.version)
})

test('verifyPolicy：拒绝非法枚举与负数阈值，拦截安全不变量放松',()=>{
 assert.equal(verifyPolicy({loopGuard:'banana',maxIterationsDefault:-999,stallSensitivity:-5}).pass,false)
 assert.equal(verifyPolicy({stallSensitivity:0}).pass,false)
 assert.equal(verifyPolicy({maxIterationsDefault:0}).pass,false)
 assert.equal(verifyPolicy({notifyReplay:false}).pass,false)
 assert.equal(verifyPolicy({effectReconciliation:false}).pass,false)
 assert.equal(verifyPolicy({persona:'override'}).pass,false)
 assert.equal(verifyPolicy({loopGuard:'strict',maxIterationsDefault:5,stallSensitivity:2}).pass,true)
})

test('通用 DAG：环依赖与缺失依赖返回非 completed；自定义 handler 真执行且扇入按依赖顺序收值',async t=>{
 const cycHome=tmp(t)
 const wfCyc=createWorkflowEngine({home:cycHome})
 const rCyc=await wfCyc.execute({graph:{nodes:['a','b'],edges:[['a','b'],['b','a']],concurrency:2}})
 assert.notEqual(rCyc.finalState,'completed')
 assert.equal(rCyc.reason,'dependency_cycle')

 const missHome=tmp(t)
 const wfMiss=createWorkflowEngine({home:missHome})
 const rMiss=await wfMiss.execute({graph:{nodes:['a'],edges:[['ghost','a']],concurrency:1}})
 assert.equal(rMiss.finalState,'failed')
 assert.equal(rMiss.reason,'missing_dependency')

 const dagHome=tmp(t)
 const wf=createWorkflowEngine({home:dagHome})
 const executed=[]
 const r=await wf.execute({graph:{nodes:['src','left','right','merge'],edges:[['src','left'],['src','right'],['left','merge'],['right','merge']],concurrency:2}},{
  worker:async ctx=>{
   executed.push(ctx.node)
   await new Promise(res=>setTimeout(res,ctx.node==='left'?25:5))
   return ctx.node==='src'?'seed':ctx.node==='left'?'L':ctx.node==='right'?'R':ctx.inputs.left+ctx.inputs.right
  },
 })
 assert.equal(r.finalState,'completed')
 assert.deepEqual(r.joinInputs,[{node:'left',value:'L'},{node:'right',value:'R'}])
 assert.equal(r.joinCalls,1)
 assert.ok(r.peakConcurrent===2,'左右分支真并行执行')
 assert.ok(executed.includes('merge'))
})

// Task #24 子代理运行时专项回归：排队 stop 释放协程、忽略 signal 的 worker 不假空闲、
// 邮箱锁无长自旋且有锁尸回收、worktree 真回写并清理、末轮消息不滞留。
// 每个用例使用独立临时目录并通过 t.after 强制清理，不污染真实 home 或仓库目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {createAgentRuntime,withFileLock,inboxPath,resolveSubRole,ODIE_SUFFIX,JON_SUFFIX,JON_TOOL_NAMES} from '../src/agents/subagent-runtime.mjs'

const tmp=t=>{
 const p=mkdtempSync(join(tmpdir(),'wk-t24-'))
 t.after(()=>{try{rmSync(p,{recursive:true,force:true})}catch{}})
 return p
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

test('反证在 Worker 交卷前进入任务白板并只投递给指定同组节点',async t=>{
 const home=tmp(t),scope=new AbortController().signal,other=new AbortController().signal
 let release,ready,report
 const hold=new Promise(r=>{release=r}),started=new Promise(r=>{ready=r})
 const rt=createAgentRuntime({root:home,home,maxConcurrent:4,runWorker:async({task,reportInspiration,readInspiration})=>{
  if(task.name==='B'){report=reportInspiration;ready()}
  await hold
  return {text:JSON.stringify(readInspiration())}
 }})
 const spawn=(name,signal=scope)=>rt.spawn({description:name,name,prompt:'核对边界',signal})
 const jobs=[spawn('A'),spawn('C'),spawn('A',other),spawn('B')]
 try{
  await started
  const entry={kind:'contradiction',topic:'断言',short:'断言已变',evidence:'测试第 45 行不再检查文件名',impact:'显示层方案要重审',verify:'单跑该测试',next:'先核对第 45 行',targets:['A']}
  assert.match(report(JSON.stringify(entry)),/同步给 1 个/)
  assert.match(report(JSON.stringify(entry)),/相同证据/)
  assert.equal(rt.readInspiration(scope)[0].source,jobs[3].id)
  assert.deepEqual(rt.readInspiration(other),[])
 }finally{release()}
 const [a,c,foreign]=await Promise.all(jobs.map(x=>x.done))
 assert.match(a.result,/第 45 行/)
 assert.equal(c.result,'[]')
 assert.equal(foreign.result,'[]')
})

test('P1-15：并发槽占满时 stop 排队任务，其 run 协程与 done 都会结算不悬挂',async t=>{
 const home=tmp(t)
 let releaseFirst
 const gate=new Promise(r=>{releaseFirst=r})
 const rt=createAgentRuntime({root:home,home,maxConcurrent:1,runWorker:async({task})=>{if(task.prompt.includes('1'))await gate;return {text:task.prompt}}})
 const t1=rt.spawn({description:'t1',prompt:'job1'})
 await sleep(10)
 const t2=rt.spawn({description:'t2',prompt:'job2'})
 const t3=rt.spawn({description:'t3',prompt:'job3'})
 assert.equal(rt.stop(t2.id),true)
 const d2=await Promise.race([t2.done,sleep(200).then(()=>null)])
 assert.ok(d2&&d2.state==='killed','排队被 stop 的 t2 done 必须立即结算')
 assert.equal(rt.stop(t3.id),true)
 releaseFirst()
 await Promise.race([
  Promise.all([t1.promise,t2.promise,t3.promise]),
  sleep(500).then(()=>{throw Error('排队任务 run 协程悬挂未返回')}),
 ])
 assert.equal(t3.state,'killed')
})

test('P1-15：worker 忽略 signal 时 stop 立即结算 done，但 worker 未退出前 activeCount 不谎报 0',async t=>{
 const home=tmp(t)
 let finishWorker
 const workerDone=new Promise(r=>{finishWorker=r})
 let started=0
 const rt=createAgentRuntime({root:home,home,runWorker:async()=>{started++;await workerDone;return {text:'late'}}})
 const task=rt.spawn({description:'ignore-signal',prompt:'go'})
 while(!started)await sleep(5)
 assert.equal(rt.stop(task.id),true)
 const done=await Promise.race([task.done,sleep(200).then(()=>null)])
 assert.ok(done,'忽略 signal 的 worker 也不能让 task.done 永远挂起')
 assert.ok(rt.activeCount()>=1,'底层 worker 尚未退出前 activeCount 不应谎报为 0')
 finishWorker()
 await sleep(20)
 assert.equal(rt.activeCount(),0,'worker 真退出后 activeCount 归 0')
})

test('P1-15：末轮 maxTurns 边界到达的新消息仍会被消费而不是永远留在 pendingMessages',async t=>{
 const home=tmp(t)
 const seen=[]
 const rt=createAgentRuntime({root:home,home,runWorker:async({prompt})=>{
  seen.push(prompt)
  await sleep(15)
  return {text:'ans:'+prompt}
 }})
 const task=rt.spawn({description:'m',prompt:'round1',maxTurns:1})
 rt.sendMessage({to:task.id,message:'末轮补充'})
 await task.done
 assert.ok(seen.some(p=>p.includes('末轮补充')),'末轮收到的队列消息必须被处理')
 assert.equal(task.pendingMessages.length,0)
})

test('P1-16：worktree 隔离真把修改合并回主目录并清理副本',async t=>{
 const home=tmp(t)
 const work=join(home,'ws'),dataHome=join(home,'hd')
 mkdirSync(work,{recursive:true})
 mkdirSync(dataHome,{recursive:true})
 writeFileSync(join(work,'a.txt'),'before')
 const rt=createAgentRuntime({root:work,home:dataHome,runWorker:async({cwd})=>{
  assert.notEqual(cwd,work,'子代理确实在 worktree 副本里干活')
  writeFileSync(join(cwd,'a.txt'),'after')
  writeFileSync(join(cwd,'new.txt'),'brand-new')
  return {text:'改完了'}
 }})
 const task=rt.spawn({description:'wt',prompt:'edit',isolation:'worktree'})
 await task.done
 assert.equal(task.state,'completed')
 assert.equal(readFileSync(join(work,'a.txt'),'utf8'),'after','worktree 修改已合并回主工作区')
 assert.equal(readFileSync(join(work,'new.txt'),'utf8'),'brand-new','worktree 新文件已合并回主工作区')
 assert.equal(existsSync(join(dataHome,'worktrees',task.id)),false,'worktree 副本已清理')
})

test('P1-17：邮箱锁残留锁尸自动回收，不持锁时正常读写且单次阻塞不超过 150ms',t=>{
 const home=tmp(t)
 const file=inboxPath(home,'main','bot')
 mkdirSync(dirname(file),{recursive:true})
 writeFileSync(file,'[]')
 // 伪造一个持有死 PID（99999999 不可能存活）且超龄的 .lock 文件
 const lock=file+'.lock'
 writeFileSync(lock,JSON.stringify({pid:99999999,ts:Date.now()-60000}))
 const old=new Date(Date.now()-60000)
 utimesSync(lock,old,old)
 const t0=performance.now()
 const out=withFileLock(file,()=>{writeFileSync(file,JSON.stringify([{text:'ok'}]));return 'done'})
 const ms=performance.now()-t0
 assert.equal(out,'done')
 assert.ok(ms<150,'锁操作不得长时间冻结主线程，实测 '+ms.toFixed(1)+'ms')
 assert.equal(existsSync(lock),false,'释放后锁文件不残留')
})

test('内置搭档角色识别：欧迪=跑腿执行后缀，乔恩=反思元认知只读审查',()=>{
 assert.equal(resolveSubRole({subagentType:'odie'}),'odie')
 assert.equal(resolveSubRole({subagentType:'欧迪'}),'odie')
 assert.equal(resolveSubRole({subagentType:'general'}),'odie')
 assert.equal(resolveSubRole({subagentType:null}),'odie')
 assert.equal(resolveSubRole({subagentType:'乔恩'}),'jon')
 assert.equal(resolveSubRole({subagentType:'jon'}),'jon')
 assert.equal(resolveSubRole({name:'乔恩'}),'jon')
 assert.equal(resolveSubRole({subagentType:'custom'}),'custom')
 assert.ok(ODIE_SUFFIX.includes('欧迪')&&ODIE_SUFFIX.includes('Odie'))
 assert.ok(JON_SUFFIX.includes('元认知')&&JON_SUFFIX.includes('反思')&&JON_SUFFIX.includes('只读'))
 assert.deepEqual(JON_TOOL_NAMES,['list','read','search','read_result'])
})


test('预取消结算、审批 ID 唯一、图节点获批仍等待依赖并保留 Fork 工具字段',async t=>{
 const home=tmp(t),seen=[]
 const rt=createAgentRuntime({root:home,home,graph:{nodes:['A','B'],edges:[['A','B']]},runWorker:async ({task,history})=>{seen.push(task.name);if(task.name==='B')assert.equal(history[1].tool_call_id,'c1');return {text:'ok'}}})
 const ctrl=new AbortController();ctrl.abort()
 const stopped=rt.spawn({description:'cancel',prompt:'x',signal:ctrl.signal,approval:{pending:true,answerId:'reuse'}})
 assert.equal((await stopped.done).state,'killed')
 assert.throws(()=>rt.spawn({description:'bad',prompt:'x',approval:{pending:true}}),/审批 ID/)
 const b=rt.spawn({description:'说明',name:'B',prompt:'x',fork:true,subagentType:'odie',parent:{messages:[{role:'assistant',content:'',tool_calls:[{id:'c1'}]},{role:'tool',content:'ok',tool_call_id:'c1'}]},approval:{pending:true,answerId:'reuse'}})
 assert.throws(()=>rt.spawn({description:'duplicate',prompt:'x',approval:{pending:true,answerId:'reuse'}}),/审批 ID/)
 assert.equal(rt.answerApproval('reuse','approved'),true)
 await Promise.resolve();assert.deepEqual(seen,[])
 const a=rt.spawn({description:'A',prompt:'x'})
 assert.equal((await a.done).state,'completed');assert.equal((await b.done).state,'completed');assert.deepEqual(seen,['A','B'])
})


test('排空超限不得报完成，800 字便签完整入账',async t=>{
 const home=tmp(t),ctrl=new AbortController();let rt
 rt=createAgentRuntime({root:home,home,runWorker:async ({task,reportInspiration})=>{
  if(!rt.readInspirationTrace(ctrl.signal).length)reportInspiration('甲'.repeat(800))
  rt.sendMessage({to:task.id,message:'还需处理'})
  return {text:'尚未完成'}
 }})
 const task=rt.spawn({description:'排空',prompt:'核对',maxTurns:1,signal:ctrl.signal})
 assert.equal((await task.done).state,'failed')
 assert.match(task.error,/补充消息未处理/)
 assert.equal(rt.readInspirationTrace(ctrl.signal)[0].evidence.length,800)
})

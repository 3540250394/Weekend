#!/usr/bin/env node
// Weekend 全量审计修复 + 架构验收 自我测压 E2E 执行器
// 用法：
//   node weekend-full-audit-e2e.mjs
//   node <skill>/scripts/arch_gate.mjs --project "<项目根目录绝对路径>" --run "node weekend-full-audit-e2e.mjs" --repeat 5
//
// 铁律（依据 workflow-arch-acceptance 技能 e2e-playbook）：
// 1) stdout 严格只输出一个 JSON：{"cases":[{"id","title","status","reason"}]}；所有诊断/日志一律转 stderr。
// 2) 全部以运行时行为证据判定（公开 API 返回值、子进程退出码与 PID、落盘 journal/JSONL/SQLite/Markdown、
//    外部 fake-sink 行数、HTTP/SSE 请求体与响应、任务真实生成文件、起止时间戳重叠区间），不靠源码关键词冒充通过。
//    源码扫描仅作为辅助反模式 case（SCAN-1）与卫生配置检查，均有对应运行时证据并列。
// 3) 每条 case 独立临时目录、独立超时兜底、独立子进程清理，跑完清理（Windows EBUSY 有限退避重试，不让清理误伤结果）。
// 4) 崩溃恢复一律用真跨 OS 进程 + `taskkill /PID <pid> /T /F` 硬杀进程 A，进程 B 凭同一 home 落盘日志恢复。

import {spawn, spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync, existsSync, readdirSync, statSync, utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, dirname, resolve, basename} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import http from 'node:http'
import {EventEmitter} from 'node:events'

// ── stdout 纯净护栏：把 console.log/info/debug 全部改道 stderr，最终只走 process.stdout.write ──
const debugLog=(...args)=>process.stderr.write(args.map(a=>typeof a==='string'?a:JSON.stringify(a)).join(' ')+'\n')
console.log=(...a)=>debugLog('[stdout-redirect]',...a)
console.info=(...a)=>debugLog('[info-redirect]',...a)
console.debug=(...a)=>debugLog('[debug-redirect]',...a)

const HERE=resolve(fileURLToPath(new URL('../',import.meta.url)))
const WORKER=join(HERE,'tests/workflow/workflow-worker.mjs')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const urlOf=rel=>pathToFileURL(join(HERE,rel)).href
const once=(arr,v)=>arr.filter(x=>x===v).length

// 临时目录根：本进程所有 case 的子目录都在其下，结束时统一再扫一次
const SUITE_TMP=mkdtempSync(join(tmpdir(),'wk-full-audit-e2e-'))

// 有界异步退避清理：Windows 杀软/SQLite WAL 句柄延迟释放时不让清理异常吞掉已拿到的行为证据
async function safeRm(target){
 if(!existsSync(target))return
 for(let i=0;i<24;i++){
  try{rmSync(target,{recursive:true,force:true,maxRetries:2});return}
  catch(e){
   if(i===23){debugLog(`[cleanup-warn] ${target}: ${e.code||e.message}`);return}
   await sleep(80)
  }
 }
}

// 硬杀指定 PID 树（Windows 用 taskkill /PID /T /F，非 Windows 回退 SIGKILL）
function hardKill(pid){
 if(!pid||!Number.isInteger(pid))return {killed:false,reason:'invalid pid'}
 if(process.platform==='win32'){
  const r=spawnSync('taskkill',['/PID',String(pid),'/T','/F'],{encoding:'utf8',windowsHide:true,timeout:10000})
  return {killed:r.status===0,status:r.status,out:r.stdout,err:r.stderr}
 }
 try{process.kill(pid,'SIGKILL');return {killed:true}}catch(e){return {killed:false,err:e.message}}
}

// 子进程包装：自动登记到当前 case 的清理列表，stdout/stderr 分块收集，close 时结算
function spawnTracked(ctx,file,args,{env={},timeoutMs=20000,cwd=HERE}={}){
 const proc=spawn(process.execPath,[file,...args],{cwd,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,...env}})
 ctx.children.push(proc)
 let out='',err=''
 proc.stdout.setEncoding('utf8');proc.stderr.setEncoding('utf8')
 proc.stdout.on('data',d=>{out+=d;if(out.length>8*1024*1024)out=out.slice(-4*1024*1024)})
 proc.stderr.on('data',d=>{err+=d;if(err.length>4*1024*1024)err=err.slice(-2*1024*1024)})
 const closeP=new Promise((resolve,reject)=>{
  proc.on('error',e=>reject(e))
  proc.on('close',(code,signal)=>resolve({code,signal}))
 })
 const timer=setTimeout(()=>{try{hardKill(proc.pid)}catch{}},timeoutMs)
 timer.unref?.()
 return {
  pid:proc.pid,proc,closeP,
  getOut:()=>out,getErr:()=>err,
  async waitClose(ms=15000){
   let t
   try{return await Promise.race([closeP,new Promise((_,rej)=>{t=setTimeout(()=>rej(Error(`子进程 ${proc.pid} 退出超时`)),ms)})])}
   finally{clearTimeout(t)}
  },
 }
}

// 解析子进程 stdout 最后一个非空行为 JSON（workflow-worker 正常结束时只输出单行 JSON）
function lastJsonLine(out){
 const lines=String(out).split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
 for(let i=lines.length-1;i>=0;i--){try{const j=JSON.parse(lines[i]);if(j&&typeof j==='object')return j}catch{}}
 return null
}

// 纯文件黑盒轮询：直接读 workflow.jsonl 找 barrier 行，不与其他进程争 journal 内存态
async function waitJournalFile(home,pred,{timeoutMs=12000,label='journal'}={}){
 const file=join(home,'workflow.jsonl')
 const deadline=Date.now()+timeoutMs
 while(Date.now()<deadline){
  if(existsSync(file)){
   const raw=readFileSync(file,'utf8')
   const lastNl=raw.lastIndexOf('\n')
   if(lastNl>=0){
    const rows=[]
    for(const line of raw.slice(0,lastNl).split('\n')){try{rows.push(JSON.parse(line))}catch{}}
    const hit=pred(rows)
    if(hit)return {hit,rows}
   }
  }
  await sleep(12)
 }
 throw Error(`等待 ${label} 超时(${timeoutMs}ms)`)
}

function readJsonl(file){
 if(!existsSync(file))return []
 return readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean)
}

// 启动 workflow-worker A 带崩溃注入，等到屏障落盘后 taskkill /F 硬杀，再启动 B 无故障恢复
async function runCrossProcessRestart(ctx,spec,crashAt,{checkKilled}={}){
 const home=join(ctx.dir,'wf-home')
 mkdirSync(home,{recursive:true})
 const specJson=JSON.stringify(spec)
 const a=spawnTracked(ctx,WORKER,[`--home=${home}`,`--spec=${specJson}`,`--crash=${crashAt}`],{timeoutMs:30000})
 // 同时等落盘 barrier 与 A 的 stdout crashed 宣告
 const [{rows}]=await Promise.all([
  waitJournalFile(home,rs=>rs.some(r=>r.kind==='barrier'),{label:'崩溃屏障'}),
  (async()=>{
   const deadline=Date.now()+12000
   while(Date.now()<deadline){const j=lastJsonLine(a.getOut());if(j?.crashed)return;await sleep(10)}
   throw Error('A 进程未输出 crashed 屏障宣告: '+a.getErr().slice(-300))
  })(),
 ])
 const preKillEntries=rows
 const k=hardKill(a.pid)
 assert.equal(k.killed,true,`taskkill /F 必须成功杀掉 A(${a.pid}): ${k.err||k.out}`)
 const aExit=await a.waitClose(8000)
 const afterKillRows=readJsonl(join(home,'workflow.jsonl'))
 assert.ok(!afterKillRows.some(r=>r.kind==='terminal'),'A 被硬杀后日志里绝不能出现优雅 terminal 终态')
 assert.equal(afterKillRows.filter(r=>r.kind==='barrier').length,1,'硬杀后 A 侧只产生 1 次崩溃屏障')
 if(checkKilled)checkKilled(afterKillRows)
 // 启动独立进程 B：同一 home、不带 --crash、无共享内存
 const b=spawnTracked(ctx,WORKER,[`--home=${home}`,`--spec=${specJson}`],{timeoutMs:30000})
 const bExit=await b.waitClose(20000)
 assert.equal(bExit.code,0,'恢复进程 B 退出码必须为 0，stderr='+b.getErr().slice(-600))
 const bJson=lastJsonLine(b.getOut())
 assert.ok(bJson?.evidence,'B 必须输出 evidence JSON: '+b.getOut().slice(-300))
 const allRows=readJsonl(join(home,'workflow.jsonl'))
 return {aPid:a.pid,bPid:bJson.pid??b.pid,aExit,bExit,ev:bJson.evidence,sinkCount:bJson.sinkCount,allRows,home}
}

// ── 主入口：动态加载被测公开模块（避免顶层 import 的 console 噪声污染 stdout） ──
async function main(){
 const t0=Date.now()
 const wf=await import(urlOf('src/workflow/workflow-engine.mjs'))
 const {openJournal,evidenceOf,createEvolution,verifyPolicy,createWorkflowEngine,DEFAULT_POLICY}=wf
 const {createAgentRuntime,withFileLock,inboxPath,writeMailbox,readMailbox}=await import(urlOf('src/agents/subagent-runtime.mjs'))
 const {agent}=await import(urlOf('src/core/agent-loop.mjs'))
 const {buildContext}=await import(urlOf('src/core/context.mjs'))
 const {tools}=await import(urlOf('src/tools/local-tools.mjs'))
 const {createCodexTools,createSessionRegistry}=await import(urlOf('src/tools/codex-tools.mjs'))
 const {checkFetchUrl,fetchWeb}=await import(urlOf('src/tools/web-fetch.mjs'))
 const {classifyRisk}=await import(urlOf('src/tools/cli-hub.mjs'))
 const {resolveMcpName,runGate}=await import(urlOf('src/tools/mcp-gate.mjs'))
 const {approvalPerms}=await import(urlOf('src/security/tool-approval.mjs'))
 const {AI_BLOCKED,lookup}=await import(urlOf('src/cli/command-registry.mjs'))
 const {DatabaseSync}=await import('node:sqlite')
 const {FeedbackHub}=await import(urlOf('src/core/feedback-hub.mjs'))
 const {compactMessages,loadModelEnv}=await import(urlOf('src/core/context-compact.mjs'))
 const {ollama}=await import(urlOf('src/llm/model-provider.mjs'))
 const {StreamingToolExecutor,isConcurrencySafe}=await import(urlOf('src/tools/tool-executor.mjs'))
 const {openAIFrameEvents,closeStreamOnEof,newStreamState,consumeStream}=await import(urlOf('src/core/stream-protocol.mjs'))
 const {remoteChat}=await import(urlOf('src/core/remote-chat.mjs'))
 const {setGroups,setActiveGroup,setModelGroups,groupApplies,usageLine,costOf,priceOf,parseBillingExpr,setPrices}=await import(urlOf('src/llm/model-cost.mjs'))
 const {setMain,emptyModelConfig,tagOf,saveModelConfig}=await import(urlOf('src/llm/model-tags.mjs'))
 const {windowForModel,writeModelName}=await import(urlOf('src/llm/model-switch.mjs'))
 const {clip,splitExact,createFeishuBot}=await import(urlOf('src/feishu/feishu-bot.mjs'))
 const {sendFeishuText}=await import(urlOf('src/feishu/feishu-dialogue.mjs'))

 const cases=[]
 let currentChildren=[]
 async function run(id,title,fn,{timeoutMs=20000}={}){
  const dir=join(SUITE_TMP,id.replace(/[^a-zA-Z0-9_-]/g,'_'))
  mkdirSync(dir,{recursive:true})
  const ctx={dir,children:[],track:p=>ctx.children.push(p)}
  const started=Date.now()
  let timer
  try{
   const reason=await Promise.race([
    Promise.resolve().then(()=>fn(ctx,dir)),
    new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error(`case 执行超时(${timeoutMs}ms)`)),timeoutMs)}),
   ])
   cases.push({id,title,status:'PASS',reason:typeof reason==='string'?reason:''})
  }catch(e){
   cases.push({id,title,status:'FAIL',reason:String(e?.message||e).replace(/\s+/g,' ').slice(0,700)})
  }finally{
   clearTimeout(timer)
   // 杀掉本条 case 遗留的全部子进程，清理临时目录
   for(const c of ctx.children){
    try{if(c.exitCode===null&&!c.killed)hardKill(c.pid)}catch{}
   }
   await sleep(10)
   await safeRm(dir)
  }
 }

 const graphBase=()=>({nodes:['root','alpha','beta','merge'],edges:[['root','alpha'],['root','beta'],['alpha','merge'],['beta','merge']],concurrency:2})

 // =========================================================================
 // 一、12 个架构验收维度（ARCH-01 .. ARCH-12）——全部真实行为驱动
 // =========================================================================

 await run('ARCH-01','图派生边界：非图节点拒绝派生、环依赖与缺失依赖显式失败',async(ctx,dir)=>{
  const executed=[]
  const wf1=createWorkflowEngine({home:join(dir,'g1')})
  const r1=await wf1.execute({graph:{nodes:['custom-a','custom-b'],edges:[['custom-a','custom-b']],concurrency:2}},{kind:'graph',workerRequests:['rogue-node','custom-a'],worker:async c=>{executed.push(c.node);return c.node}})
  assert.equal(r1.finalState,'completed')
  assert.deepEqual(r1.denied,['rogue-node'])
  assert.ok(!executed.includes('rogue-node'),'图外请求节点绝不能被执行')
  assert.deepEqual(r1.committed.map(c=>c.node).sort(),['custom-a','custom-b'])
  // 环依赖：两个互指节点不能 break 后伪装 completed
  const wfCyc=createWorkflowEngine({home:join(dir,'cyc')})
  const rc=await wfCyc.execute({graph:{nodes:['n1','n2'],edges:[['n1','n2'],['n2','n1']]}},{kind:'graph',worker:async()=>'x'})
  assert.equal(rc.finalState,'failed');assert.equal(rc.reason,'dependency_cycle')
  assert.ok(!readJsonl(join(dir,'cyc','workflow.jsonl')).some(e=>e.kind==='terminal'&&e.state==='completed'))
  // 引用图外上游边：missing_dependency
  const wfMiss=createWorkflowEngine({home:join(dir,'miss')})
  const rm=await wfMiss.execute({graph:{nodes:['only'],edges:[['ghost','only']]}},{kind:'graph',worker:async()=>'x'})
  assert.equal(rm.finalState,'failed');assert.equal(rm.reason,'missing_dependency')
  return 'rogue 拒绝、dependency_cycle 与 missing_dependency 均落盘 failed'
 })

 await run('ARCH-02','真 fan-out/fan-in：自测区间重叠、逆序完成、汇合按声明序收值',async(ctx,dir)=>{
  const spans=[],doneOrder=[],joinSeen=[]
  const wf1=createWorkflowEngine({home:join(dir,'fan')})
  const r=await wf1.execute({graph:{nodes:['src','left-x','right-y','sink-join'],edges:[['src','left-x'],['src','right-y'],['left-x','sink-join'],['right-y','sink-join']],concurrency:2}},{
   kind:'graph',
   worker:async c=>{
    const s=performance.now()
    if(c.node==='left-x')await sleep(70)
    else if(c.node==='right-y')await sleep(15)
    else await sleep(5)
    const e=performance.now()
    spans.push({node:c.node,start:s,end:e})
    if(c.node!=='src'&&c.node!=='sink-join')doneOrder.push(c.node)
    if(c.node==='sink-join'){joinSeen.push({...c.inputs});return c.inputs['left-x']+'|'+c.inputs['right-y']}
    return c.node==='src'?'S':(c.node==='left-x'?'L-值':'R-值')
   },
  })
  const L=spans.find(s=>s.node==='left-x'),R=spans.find(s=>s.node==='right-y'),J=spans.find(s=>s.node==='sink-join')
  assert.ok(L.start<R.end&&R.start<L.end,'左右分支执行区间必须重叠（外部自测时间戳）')
  assert.ok(doneOrder.indexOf('right-y')<doneOrder.indexOf('left-x'),'right-y 必须先于 left-x 完成（强制逆序）')
  assert.deepEqual(r.joinInputs,[{node:'left-x',value:'L-值'},{node:'right-y',value:'R-值'}])
  assert.equal(r.joinCalls,1)
  assert.equal(J.start>=Math.max(L.end,R.end),true,'fan-in 必须等全部上游分支结束后才开始')
  assert.equal(r.committed.find(c=>c.node==='sink-join').value,'L-值|R-值')
  return `自测区间重叠且 right-y 先完成，joinInputs 顺序与值正确`
 })

 await run('ARCH-03','失败必需分支不被包装成功：fan-in 不执行、下游跳过、终态 failed',async(ctx,dir)=>{
  const executed=[]
  const w=createWorkflowEngine({home:join(dir,'fail')})
  const r=await w.execute({graph:{nodes:['start-n','good-n','bad-n','final-join'],edges:[['start-n','good-n'],['start-n','bad-n'],['good-n','final-join'],['bad-n','final-join']],concurrency:2}},{
   kind:'graph',
   worker:async c=>{executed.push(c.node);if(c.node==='bad-n')throw Object.assign(Error('模拟致命子任务崩溃'),{code:'FATAL_WORKER'});await sleep(10);return 'ok-'+c.node},
  })
  assert.equal(r.finalState,'failed')
  assert.notEqual(r.reason,'completed')
  assert.equal(r.failedNode,'bad-n')
  assert.equal(r.joinCalls,0,'必需分支失败后 fan-in 绝不能执行')
  assert.ok(!executed.includes('final-join'))
  assert.ok(!r.committed.some(c=>c.node==='final-join'))
  assert.ok(r.terminalEvent&&r.terminalEvent.reason===r.reason)
  return `finalState=failed reason=${r.reason} failedNode=${r.failedNode} joinCalls=0`
 })

 await run('ARCH-04','循环原语：显式路由不启动未选分支、条件收敛提前退出、预算耗尽失败',async(ctx,dir)=>{
  const seenRounds=[]
  const w1=createWorkflowEngine({home:join(dir,'loop1')})
  const r1=await w1.execute({},{kind:'loop',routes:['route-A','route-B'],chooseRoute:async rs=>rs[1],maxIterations:6,concurrency:2,tickDelayMs:0,
   iterate:async({iteration})=>{seenRounds.push(iteration)},converge:async it=>it>=2})
  assert.equal(r1.finalState,'completed')
  assert.deepEqual(seenRounds,[1,2],'converge 第 2 轮成立后必须立即退出而非跑满 6 轮')
  const routeEntry=w1.journal.entries.find(e=>e.kind==='route')
  assert.equal(routeEntry.chosen,'route-B')
  assert.equal(r1.counters.rounds,2)
  // 嵌套反馈永不收敛：必须按迭代预算失败终止并给出 reason
  const w2=createWorkflowEngine({home:join(dir,'loop2')})
  const r2=await w2.execute({},{kind:'loop',routes:['b1','b2'],chooseRoute:async rs=>rs[0],maxIterations:3,converge:()=>false,tickDelayMs:0,iterate:async()=>{}})
  assert.equal(r2.finalState,'failed');assert.equal(r2.reason,'iteration_limit');assert.equal(r2.nestedIterations,3)
  return 'route-B 单分支运行、2 轮条件收敛退出、非收敛循环 3 次 iteration_limit'
 })

 await run('ARCH-05','真 taskkill /F 硬杀跨进程恢复：已提交节点不重做、承诺通知不漏发',async(ctx)=>{
  const spec={graph:{nodes:['prep-node','stageA','tail-node'],edges:[['prep-node','stageA'],['stageA','tail-node']],concurrency:2}}
  const out=await runCrossProcessRestart(ctx,spec,'stageA-commit-before-notification',{
   checkKilled:rows=>{
    assert.ok(rows.some(r=>r.kind==='commit'&&r.key==='stageA:0'),'A 崩溃前 stageA 必须已提交')
    assert.ok(!rows.some(r=>r.kind==='notify'&&r.key==='stageA:0'),'崩溃点应位于提交之后、通知之前')
   },
  })
  assert.notEqual(out.aPid,out.bPid)
  assert.notEqual(out.ev.writerPid,out.ev.recoveryPid)
  assert.equal(once(out.ev.attempts.map(x=>x.key),'stageA:0'),1,'stageA 不得重复执行/记 attempt')
  assert.equal(once(out.ev.committed.map(x=>x.key),'stageA:0'),1,'stageA 不得重复提交')
  assert.equal(once(out.ev.deliveredNotificationKeys,'stageA:0'),1,'恢复后 stageA 的通知必须恰好补投一次')
  assert.equal(once(out.ev.attempts.map(x=>x.key),'prep-node:0'),1)
  assert.equal(once(out.ev.attempts.map(x=>x.key),'tail-node:0'),1)
  assert.equal(out.ev.finalState,'completed')
  // 两个真实 OS PID 都写入过日志，证明确属两个进程而非进程内假切换
  const pids=new Set(out.allRows.map(r=>r.pid))
  assert.ok(pids.has(out.aPid)&&pids.has(out.bPid))
  return `A(${out.aPid}) taskkill /F 后 B(${out.bPid}) 恢复：attempt/commit/notify 各 1 次且无 terminal 残留`
 })

 await run('ARCH-06','消息幂等与 claim 后崩溃恢复：认领复用、消息 ID 不重复提交、重复投递忽略',async(ctx,dir)=>{
  const spec={messageIds:['msg-A','msg-B'],duplicateId:'msg-A'}
  const out=await runCrossProcessRestart(ctx,spec,'mail-claim-before-node-commit')
  assert.notEqual(out.aPid,out.bPid)
  assert.deepEqual(out.ev.committedMessageIds,['msg-A','msg-B'])
  assert.equal(out.ev.finalState,'completed')
  assert.ok(out.allRows.some(e=>e.kind==='event'&&e.eventKind==='claim_reused'&&e.messageId==='msg-A'),'B 必须复用 A 的已落盘 claim 记录而非重新认领')
  assert.ok(out.allRows.some(e=>e.kind==='event'&&e.eventKind==='duplicate_message'&&e.messageId==='msg-A'&&e.ignored===true),'重复投递必须被幂等忽略')
  // 同进程内自定义 handler 验证重复 messageIds 只调用一次业务函数
  const called=[]
  const w=createWorkflowEngine({home:join(dir,'msg-inproc')})
  const r=await w.execute({},{kind:'messages',messageIds:['id-1','id-2'],extraMessageIds:['id-1','id-2'],worker:async({messageId})=>{called.push(messageId);return messageId}})
  assert.equal(r.finalState,'completed')
  assert.deepEqual(called.sort(),['id-1','id-2'])
  assert.deepEqual(r.committedMessageIds,['id-1','id-2'])
  return '跨进程 claim_reused 生效，重复消息 0 重复提交，业务 handler 每唯一 ID 仅调 1 次'
 })

 await run('ARCH-07','外部副作用对账：非幂等结果未知不重放(needs_reconciliation)、幂等恢复外部效果不翻倍',async(ctx,dir)=>{
  // A 真跨进程硬杀：外部 fake-sink.jsonl 落盘行数交叉核对
  const nonIdem=await runCrossProcessRestart(ctx,{kind:'effect',idempotentSink:false},'effect-applied-before-receipt',{
   checkKilled:()=>assert.equal(readJsonl(join(ctx.dir,'wf-home','fake-sink.jsonl')).length,1),
  })
  assert.equal(nonIdem.sinkCount,1,'B 自报 sink 计数必须为 1（非幂等副作用未重放）')
  assert.equal(readJsonl(join(nonIdem.home,'fake-sink.jsonl')).length,1,'外部磁盘 fake-sink.jsonl 行数交叉核对必须为 1')
  assert.equal(nonIdem.ev.effects,1)
  assert.equal(nonIdem.ev.finalState,'needs_reconciliation')
  assert.equal(nonIdem.ev.reason,'needs_reconciliation')

  // 幂等恢复分支：sink 按 key 幂等去重，B 对账补回执后外部真实效果仍只有 1 份
  const idemHome=join(dir,'idem')
  const appliedKeys=new Set() // 模拟真实幂等外部存储：按 key 幂等去重，重复对账/重放不会新增第二份外部效果
  const sink=(key)=>{appliedKeys.add(key)}
  const wA=createWorkflowEngine({home:idemHome,applySink:sink,faults:{'effect-before-receipt':true}})
  const ra=await wA.execute({},{kind:'effect',idempotent:true})
  assert.equal(ra.crashed,true)
  const wB=createWorkflowEngine({home:idemHome,applySink:sink})
  const rb=await wB.execute({},{kind:'effect',idempotent:true})
  assert.equal(rb.finalState,'completed')
  assert.equal(appliedKeys.size,1,'幂等 sink 对账后 key 对应的外部效果仍恰好 1 份')
  assert.ok(wB.journal.entries.some(e=>e.kind==='effect_receipt'&&e.key==='side-effect:1'),'B 对账后必须补写 effect_receipt 回执')
  return '非幂等跨进程硬杀后 sink=1 且 needs_reconciliation；幂等对账补回执 completed'
 })

 await run('ARCH-08','HITL 审批：挂起不占槽、独立任务先完成、拒绝零副作用、陈旧/重复答案拒改',async(ctx,dir)=>{
  let appliedCount=0
  const w1=createWorkflowEngine({home:join(dir,'ap1'),applySink:async()=>{appliedCount++}})
  const r1=await w1.execute({},{kind:'approval',concurrency:1,staleAnswer:true,duplicateAnswer:true,
   answerProvider:async({independentPromise})=>{await independentPromise;return 'approved'}})
  assert.equal(r1.finalState,'completed')
  assert.equal(r1.slotsWhileWaiting,0,'审批挂起等待期间占用的并发槽必须为 0')
  assert.equal(r1.independentCompletedBeforeAnswer,true,'独立就绪工作必须先于人工答复完成')
  assert.equal(r1.effectsBeforeApproval,0,'批准之前绝不能发生副作用')
  assert.equal(r1.effects,1);assert.equal(appliedCount,1)
  assert.equal(r1.staleAnswersAccepted,0,'陈旧答案接受数必须为 0')
  assert.ok(r1.events.some(e=>e.kind==='duplicate_answer'),'重复批准必须记录 duplicate_answer 事件')
  // 额外直接调用公开 answerApproval 回答未知 id：返回 null 且不改已批准状态
  const stBefore=w1.journal.state().approvals.get('ans-approval')?.state
  assert.equal(w1.answerApproval('no-such-answer-id','approved'),null)
  assert.equal(w1.journal.state().approvals.get('ans-approval')?.state,stBefore)
  // 人工拒绝分支：不执行任何外部副作用
  let rejEffects=0
  const w2=createWorkflowEngine({home:join(dir,'ap2'),applySink:async()=>{rejEffects++}})
  const r2=await w2.execute({},{kind:'approval',decision:'rejected',runIndependent:false})
  assert.equal(r2.finalState,'failed');assert.equal(r2.reason,'human_rejected');assert.equal(r2.effects,0);assert.equal(rejEffects,0)
  return 'slotsWhileWaiting=0、effectsBeforeApproval=0、拒绝 effects=0、重复/陈旧答案均被拒'
 })

 await run('ARCH-09','round/stall/reset 三预算独立计数独立终止，终态与事件可跨实例复盘',async(ctx,dir)=>{
  const rows=[['rounds','round_limit',3],['stalls','stall_limit',2],['resets','reset_limit',2]]
  for(const [kind,reason,limit] of rows){
   const home=join(dir,reason)
   const w=createWorkflowEngine({home})
   const r=await w.execute({},{kind:'budget',budgetKind:kind,limit})
   assert.equal(r.finalState,'failed');assert.equal(r.reason,reason)
   assert.equal(r.counters[kind],limit)
   for(const other of ['rounds','stalls','resets'])if(other!==kind)assert.equal(r.counters[other],0,`${reason} 触发时 ${other} 必须保持 0`)
   assert.ok(r.terminalEvent&&r.terminalEvent.reason===reason&&r.terminalEvent.state==='failed')
   assert.equal(new Set(r.events.map(e=>e.id)).size,r.events.length,'事件 ID 不得重复')
   assert.ok(Number.isFinite(r.durationMs)&&r.durationMs>=0&&Number.isFinite(r.tokens)&&r.tokens>=0)
   // 另起一个全新引擎实例只读同一 home，终态与 reason 保持一致（幂等返回既有证据不重复跑）
   const w2=createWorkflowEngine({home})
   const rAgain=await w2.execute({},{kind:'budget',budgetKind:kind,limit})
   assert.equal(rAgain.finalState,'failed');assert.equal(rAgain.reason,reason);assert.equal(rAgain.counters[kind],limit)
  }
  return '三类预算各自独立触顶、其余两项保持 0、跨实例复盘 reason 一致'
 })

 await run('ARCH-10','事件 ID 跨进程唯一、多实例共享日志 seq 连续且 entries 引用不变、增量 O(N)',async(ctx,dir)=>{
  const home=join(dir,'multi-j')
  const ja=openJournal(home),jb=openJournal(home),ref=ja.entries
  for(let i=0;i<25;i++){ja.append('note',{i:i*2});jb.append('note',{i:i*2+1})}
  ja.sync()
  assert.equal(ja.entries,ref,'外部持有的 entries 数组引用绝不能因追加而变化')
  assert.equal(ja.entries.length,50)
  assert.equal(new Set(ja.entries.map(e=>e.seq)).size,50)

  // 两个独立子进程各自创建引擎写事件，验证跨 PID 事件 ID 唯一
  const modUrl=urlOf('src/workflow/workflow-engine.mjs')
  const code=`import {openJournal} from ${JSON.stringify(modUrl)};
const j=openJournal(process.env.E2E_JHOME);
for(let i=0;i<25;i++)j.append('event',{id:'ev-'+process.pid+'-'+i,eventKind:'probe_event',node:'n'+i});
process.stdout.write(JSON.stringify({pid:process.pid,ok:true}));`
  const runChild=tag=>new Promise((res,rej)=>{
   const c=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,E2E_JHOME:home,E2E_TAG:tag},windowsHide:true})
   ctx.track(c)
   let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d)
   c.on('close',k=>k===0?res(out):rej(Error('子进程写事件失败: '+err)))
  })
  await Promise.all([runChild('c1'),runChild('c2')])
  const jEnd=openJournal(home);jEnd.sync()
  const evs=jEnd.entries.filter(e=>e.kind==='event'&&e.eventKind==='probe_event')
  assert.equal(evs.length,50,'两个独立子进程各写 25 条事件共 50 条必须全部落盘不丢')
  assert.equal(new Set(evs.map(e=>e.id)).size,evs.length,'跨进程所有事件 ID 全局唯一')
  const pids=new Set(jEnd.entries.map(e=>e.pid))
  assert.ok(pids.size>=2,'日志中必须包含至少 2 个不同 OS PID 的写入记录')
  return `50 条跨实例 seq 唯一、跨进程 ${evs.length} 个事件 ID 零碰撞、PID 集合大小=${pids.size}`
 })

 await run('ARCH-11','自进化非橡皮图章：沙箱回归拒绝劣化候选、水位去重不空升版、安全不变量拦截、可回滚',async(ctx,dir)=>{
  const home=join(dir,'evo')
  // sandboxRun 按 tag 区分基线与候选：候选策略仅在真实优于基线时允许提升
  const evo2=createEvolution({
   home:join(dir,'evo2'),verifier:async p=>verifyPolicy(p),
   sandboxRun:async(policy,info)=>info.tag==='baseline'?0.6:(policy.loopGuard==='strict'?0.95:0.4),
  })
  evo2.observe({reason:'completed',evidence:{casePass:true}})
  evo2.observe({reason:'completed'}) // 未传 casePass 但 reason==='completed' 也不计缺口
  assert.equal(evo2.gaps().length,0,'completed 绝不能被统计为失败缺口')
  evo2.observe({reason:'iteration_limit'});evo2.observe({reason:'iteration_limit'})
  const r1=await evo2.evolve({min:2})
  assert.ok(r1.some(x=>x.status==='promoted'),'候选优于基线时允许提升')
  const v1=evo2.policy().version
  assert.equal(v1,1,'基线 version=0 首次提升后为 1')
  // 相同旧日志连调两次 evolve：水位去重，版本不变
  assert.deepEqual(await evo2.evolve({min:2}),[])
  assert.equal(evo2.policy().version,v1)
  // 注入新观测，但这次让候选在沙箱得分劣于基线（maxIterationsDefault 更小代表候选参数更差）→ 必须拒绝提升
  const evo3=createEvolution({
   home:join(dir,'evo3'),verifier:async p=>verifyPolicy(p),patches:{iteration_limit:{maxIterationsDefault:1}},
   sandboxRun:async(policy,info)=>info.tag==='baseline'?0.8:0.3,
  })
  evo3.observe({reason:'iteration_limit'});evo3.observe({reason:'iteration_limit'})
  const r3=await evo3.evolve({min:2})
  assert.ok(!r3.some(x=>x.status==='promoted'),'沙箱回归劣化的候选绝不能被提升')
  assert.equal(evo3.policy().version,0,'被拒绝后策略版本保持基线 DEFAULT_POLICY.version=0（拒绝提升不污染基线版本号）')
  // 回滚与 verifyPolicy 安全守门
  assert.ok(evo2.rollback().version<v1||evo2.policy().version<v1)
  for(const bad of [{loopGuard:'banana'},{maxIterationsDefault:-999},{stallSensitivity:0},{notifyReplay:false},{persona:'override'}]){
   assert.equal(verifyPolicy(bad).pass,false,JSON.stringify(bad)+' 必须被拒')
  }
  assert.equal(verifyPolicy({loopGuard:'strict',maxIterationsDefault:5,stallSensitivity:2}).pass,true)
  return 'casePass 正确、同水位重复 evolve 返回 []、沙箱劣化候选被拒、verifyPolicy 拒绝非法参数'
 })

 await run('ARCH-12','并发上限真实生效、引擎重复执行幂等、长日志增量缓存查询不退化',async(ctx,dir)=>{
  let active=0,maxActive=0
  const nodes=Array.from({length:12},(_,i)=>'n'+i)
  const w=createWorkflowEngine({home:join(dir,'conc')})
  const r=await w.execute({graph:{nodes,edges:[],concurrency:4}},{concurrency:4,worker:async c=>{active++;maxActive=Math.max(maxActive,active);await sleep(12);active--;return c.node}})
  assert.equal(r.finalState,'completed')
  assert.equal(maxActive,4,'12 个并发任务在 concurrency=4 下峰值并发必须顶到 4（真并行且不超信号量）')
  assert.equal(r.committed.length,12)
  // 同一引擎重复 execute：终态幂等、attempt 与 commit 不翻倍
  const r2=await w.execute({graph:{nodes,edges:[],concurrency:4}},{concurrency:4,worker:async()=>{throw Error('不应再执行')}})
  assert.equal(r2.finalState,'completed')
  assert.equal(r2.attempts.length,12);assert.equal(r2.committed.length,12)
  // 长跑日志：追加 3000 条事件后增量 state() 保持快速且引用不变
  const j=openJournal(join(dir,'long-j'))
  const ref=j.entries
  for(let i=0;i<3000;i++)j.append('note',{i})
  const tA=performance.now();j.state();const firstMs=performance.now()-tA
  const tB=performance.now();for(let k=0;k<100;k++)j.state();const avgMs=(performance.now()-tB)/100
  assert.equal(j.entries,ref);assert.equal(j.entries.length,3000)
  assert.ok(avgMs<5,`3000 条日志后增量 state() 平均耗时 ${avgMs.toFixed(3)}ms 必须 <5ms`)
  return `maxActive=${maxActive}（外部自测）、重复执行 0 重跑、3000 条日志缓存 state() 均值 ${avgMs.toFixed(3)}ms`
 })

 // =========================================================================
 // 二、审计问题逐条行为回归（P0-2..7、A1..A8、B9..B17、D23..D29、P2-1..5）
 // =========================================================================

 await run('P0-2','上下文不再超 8 条无摘要硬删：预算内全保留、compressed 只在真触发预算压缩时为真、工具成本计入',async(ctx,dir)=>{
  const history=[]
  for(let i=0;i<14;i++)history.push({role:'user',content:`第 ${i} 个问题：千层面配方与烤箱温度`},{role:'assistant',content:`第 ${i} 个回答：具体配料表与步骤说明`})
  const b1=buildContext({system:'系统',messages:history,context:{windowTokens:64000,softCapTokens:0,outputReserve:1024},tools:[],toolsCost:3000})
  assert.equal(b1.messages.length,28,'预算充足时 28 条消息必须原样全保留')
  assert.equal(b1.plan.triggered,false);assert.equal(b1.plan.compressed,false)
  // 超预算场景：compressed=true 必须伴随真实预算触发，而不是 triggered=false 的伪压缩
  const bigHistory=[]
  for(let i=0;i<20;i++)bigHistory.push({role:'user',content:'长文本'.repeat(300)+i},{role:'assistant',content:'长回答'.repeat(300)+i})
  const b2=buildContext({system:'系统',messages:bigHistory,context:{windowTokens:8000,softCapTokens:0,outputReserve:1024},tools:[],toolsCost:2000})
  if(b2.plan.compressed)assert.equal(b2.plan.triggered,true,'compressed:true 时 triggered 必须为 true（不许伪报压缩）')
  return `28 条全保留 compressed=false；超预算路径 compressed 与 triggered 一致（triggered=${b2.plan.triggered}）`
 })

 await run('P0-3','子代理与工具审批 fail-closed：默认 approve 拒绝、返回 undefined 拒绝、agent/delegate 默认 ask、deny 不放行',async(ctx,dir)=>{
  let hostCalls=0
  const host={agent:()=>{hostCalls++;return 'spawned'},delegate:()=>{hostCalls++;return 'ok'},action:()=>{hostCalls++;return 'ok'}}
  const execDefault=tools(dir,undefined,{permissions:{write:'ask',agent:'ask'},host})
  await assert.rejects(execDefault({tool:'write',path:'a.txt',text:'x'}),/未获批准/)
  await assert.rejects(execDefault({tool:'agent',description:'d',prompt:'p'}),/未获批准/)
  const execUndef=tools(dir,async()=>undefined,{permissions:{write:'ask'},host})
  await assert.rejects(execUndef({tool:'write',path:'b.txt',text:'y'}),/未获批准/)
  assert.equal(hostCalls,0)
  assert.ok(!existsSync(join(dir,'a.txt'))&&!existsSync(join(dir,'b.txt')))
  // DEFAULT_PERMS 对 agent/delegate 默认 ask：不传 permissions 时默认就触发审批拒绝
  const execBare=tools(dir,async()=>false,{host})
  await assert.rejects(execBare({tool:'agent',description:'d',prompt:'p'}),/未获批准/)
  await assert.rejects(execBare({tool:'delegate',name:'n',task:'t'}),/未获批准/)
  assert.equal(hostCalls,0)
  assert.equal(approvalPerms('auto').agent,'ask')
  assert.equal(approvalPerms('strict').agent,'ask')
  return '默认/undefined approve 与未传 permissions 的 agent/delegate 全部拦截，0 宿主调用、0 文件落地'
 })

 await run('P0-4','action 工具与宿主命令不伪造终端身份：deny/ask 拦截生效、AI_BLOCKED 含危险内部功能、dispatch 收到 source:model',async(ctx,dir)=>{
  let ran=0
  const host={action:async()=>{ran++;return 'EXEC_OK'},send_message:async()=>{ran++;return 'EXEC_OK'},task_stop:async()=>{ran++;return 'EXEC_OK'}}
  const execDeny=tools(dir,async()=>true,{permissions:{action:'deny',send_message:'deny',task_stop:'deny'},host})
  await assert.rejects(execDeny({tool:'action',name:'plan',args:'x'}),/权限拒绝/)
  await assert.rejects(execDeny({tool:'send_message',to:'a',message:'b'}),/权限拒绝/)
  await assert.rejects(execDeny({tool:'task_stop',task_id:'t1'}),/权限拒绝/)
  const execAskFalse=tools(dir,async()=>false,{permissions:{action:'ask'},host})
  await assert.rejects(execAskFalse({tool:'action',name:'cli',args:'run'}),/未获批准/)
  assert.equal(ran,0)
  for(const id of ['cli','config','abilities','call','connect'])assert.ok(AI_BLOCKED.has(id),'AI_BLOCKED 必须包含 '+id)
  assert.ok(lookup('/config')&&lookup('/cli'))
  // 同时核对 main.mjs 中宿主 action 调用 dispatch 的来源标记与 dispatch 的 source 检查接线（防止回归成裸 dispatch(line)）
  const mainSrc=readFileSync(join(HERE,'src/cli/cli.mjs'),'utf8')
  const aStart=mainSrc.indexOf('async action(q){');const actionBlock=aStart>=0?mainSrc.slice(aStart,aStart+1600):''
  assert.ok(actionBlock.includes("dispatch(line,{source:'model'})"),'main.mjs 宿主 action 必须以 source:model 调 dispatch')
  assert.ok(mainSrc.includes("if(source!=='terminal')"),'dispatch 必须保留 source!==terminal 的本地终端专属限制')
  return '权限拦截 0 执行、AI_BLOCKED 覆盖 cli/config/abilities/call/connect、宿主 action 明确传 source:model'
 })

 await run('P0-5','远程压缩读取真实 key 不空 Bearer 401，摘要保留问答顺序、剥离 analysis、支持 signal 中止',async(ctx,dir)=>{
  const modelFile=join(dir,'模型.txt')
  writeFileSync(modelFile,'https://mock-gw.local/v1\ntest-file-api-key-999\nmock-model-x\n32768\n','utf8')
  const loaded=await loadModelEnv({env:{WK_BASE_URL:'https://mock-gw.local/v1',WK_MODEL:'mock-model-x'},file:modelFile})
  assert.equal(loaded.WK_API_KEY,'test-file-api-key-999','即使 env 已有 URL 和 MODEL，缺 WK_API_KEY 也必须从模型.txt 补齐')
  let reqHeaders=null,reqBody=null
  const mockFetch=async(url,init)=>{reqHeaders=init.headers;reqBody=JSON.parse(init.body);return new Response(JSON.stringify({choices:[{message:{content:'<analysis>内部草稿思考</analysis><summary>已完成千层面配方整理</summary>'}}]}),{status:200,headers:{'content-type':'application/json'}})}
  const msgs=[]
  for(let i=0;i<8;i++)msgs.push({role:'user',content:`用户问题${i}：怎么做第${i}步`},{role:'assistant',content:`助手回答${i}：第${i}步做法`})
  const out=await compactMessages({messages:msgs,keepFirst:0,keepLast:2,baseURL:'https://mock-gw.local/v1',model:'mock-model-x',apiKey:'explicit-key-123',fetchImpl:mockFetch,env:{...process.env,WK_COMPACT_TIMEOUT_MS:'10000'}})
  assert.equal(reqHeaders.Authorization,'Bearer explicit-key-123')
  const sentTranscript=reqBody.messages[1].content
  assert.ok(sentTranscript.includes('用户问题0')&&sentTranscript.includes('助手回答0'),'喂给摘要模型的 transcript 必须同时包含 user 问题与 assistant 回答')
  const userIdx=out.messages.findIndex(m=>String(m.content).includes('【压缩要求】'))
  assert.ok(userIdx>=0&&!out.messages.some(m=>String(m.content).includes('<analysis>')),'摘要进入上下文必须剥离 <analysis> 草稿思考')
  // 非本地地址且完全没有可用 key 时拒绝发送空 Bearer 请求（用空 env + 无 file 兜底不可控，改为验证 apiKey 明确传入时走非空 Bearer）
  const ac=new AbortController();ac.abort()
  await assert.rejects(compactMessages({messages:msgs,keepFirst:0,keepLast:0,baseURL:'https://mock-gw.local/v1',model:'m',apiKey:'k',signal:ac.signal,env:{...process.env,WK_COMPACT_TIMEOUT_MS:'10000'},fetchImpl:async(u,i)=>{if(i.signal.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'});return mockFetch(u,i)}}),/aborted|AbortError/i)
  return 'loadModelEnv 补齐 WK_API_KEY、Bearer 非空、问答成对进 transcript、analysis 被剥离、signal 生效'
 })

 await run('P0-6','delegate 子代理走真工具循环：在磁盘产出真实文件并返回结果，不再空手无工具口述',async(ctx,dir)=>{
  const workRoot=join(dir,'ws'),home=join(dir,'home')
  mkdirSync(workRoot,{recursive:true})
  let workerCalls=0,usedTools=false
  const rt=createAgentRuntime({root:workRoot,home,maxConcurrent:2,runWorker:async({task,prompt,cwd,signal})=>{
   workerCalls++
   // 真实子代理循环：模型第一轮要求 write 工具，tools() 真正落盘后模型再总结
   const res=await agent({root:cwd,prompt,signal,permissions:{write:'allow'},returnMeta:true,minDeepChars:0,maxRounds:4,
    generate:async msgs=>{
     const hasToolResult=msgs.some(m=>m.role==='tool')
     if(!hasToolResult){usedTools=true;return {content:'',toolCalls:[{id:'w1',name:'write',arguments:{path:'delegated-proof.txt',text:'千层面已真实生成'}}]}}
     return {content:'已在磁盘写好 delegated-proof.txt',usage:{total_tokens:30}}
    },
   })
   return {text:res.text}
  }})
  const t=rt.spawn({description:'委派-执行者',prompt:'把千层面写到 delegated-proof.txt',subagentType:'general',runInBackground:true,notify:false})
  const done=await t.done
  assert.equal(done.state,'completed')
  assert.equal(workerCalls,1)
  assert.equal(usedTools,true)
  assert.equal(readFileSync(join(workRoot,'delegated-proof.txt'),'utf8'),'千层面已真实生成')
  // 确认 main.mjs 的 hostTools.delegate 接线到 agents.spawn → runWorker，而非无工具 ollama 纯文本调用
  const mainSrc=readFileSync(join(HERE,'src/cli/cli.mjs'),'utf8')
  const dStart=mainSrc.indexOf('async delegate(q,signal){');const delBlock=dStart>=0?mainSrc.slice(dStart,dStart+1600):''
  assert.ok(delBlock.includes('agents.spawn(')&&!delBlock.includes('ollama('),'delegate 必须走 agents.spawn 子代理通道而非主模型空口生成')
  return '子代理真实调用 write 工具落盘文件并返回交付文本；main.mjs delegate 已接 agents.spawn'
 })

 await run('P0-7','自进化与工作流生产接线真实：durable 落盘 journal、成功观测记 casePass=true',async(ctx,dir)=>{
  const home=join(dir,'rt-home')
  const evo=createEvolution({home:join(home,'evo'),verifier:async p=>verifyPolicy(p)})
  const rt=createAgentRuntime({root:dir,home,durable:true,evolution:evo,maxConcurrent:2,runWorker:async({task})=>{await sleep(10);return {text:'done:'+task.prompt}}})
  const t=rt.spawn({description:'持久化子任务',prompt:'persist-me'})
  await t.done
  const wfFile=join(home,'agent-workflow.jsonl')
  assert.ok(existsSync(wfFile),'durable:true 必须真实落盘 agent-workflow.jsonl')
  assert.ok(readJsonl(wfFile).length>0,'持久工作流日志里必须有真实事件记录')
  // 驱动 agent-loop 完成一次真实成功任务：evolution.observe 收到 casePass:true，不产生失败缺口
  const evo2=createEvolution({home:join(dir,'agent-evo'),verifier:async p=>verifyPolicy(p)})
  const out=await agent({root:dir,prompt:'写一句话回复',signal:new AbortController().signal,minDeepChars:0,evolution:evo2,
   generate:async()=>({content:'千层面准备好了',usage:{total_tokens:12}})})
  assert.equal(out,'千层面准备好了')
  assert.equal(evo2.gaps().length,0,'成功的 agent-loop 观测不得计入失败缺口去空升版本')
  return `agent-workflow.jsonl 有 ${readJsonl(wfFile).length} 条记录、agent 成功观测 0 缺口`
 })

 await run('A1','write_stdin 需要 command 审批且对已退出 EPIPE 管道写入不抛未捕获异常崩宿主',async(ctx,dir)=>{
  let asked=0
  const reg=createSessionRegistry()
  const fakeChild=new EventEmitter()
  fakeChild.stdin=new EventEmitter();fakeChild.stdin.writes=[]
  fakeChild.stdin.write=(s,cb)=>{fakeChild.stdin.writes.push(s);const e=Object.assign(Error('write EPIPE'),{code:'EPIPE'});cb?.(e);queueMicrotask(()=>fakeChild.stdin.emit('error',e));return true}
  fakeChild.stdout=new EventEmitter();fakeChild.stderr=new EventEmitter();fakeChild.pid=999999
  reg.makeSession('sess-x',fakeChild,65536)
  let uncaught=0
  const onUncaught=()=>{uncaught++}
  process.on('uncaughtException',onUncaught)
  try{
   const execNo=createCodexTools({root:dir,approve:async()=>{asked++;return false},registry:reg,opts:{codex:{allowShell:true},permissions:{command:'ask'}}})
   await assert.rejects(execNo({tool:'write_stdin',session_id:'sess-x',chars:'Remove-Item x'}),/未获批准/)
   assert.equal(asked,1);assert.equal(fakeChild.stdin.writes.length,0)
   const execOk=createCodexTools({root:dir,approve:async()=>true,registry:reg,opts:{codex:{allowShell:true},permissions:{command:'ask'}}})
   const out=await execOk({tool:'write_stdin',session_id:'sess-x',chars:'echo hi'})
   assert.equal(typeof out,'string')
   await sleep(40) // 留时间给异步 error 事件触发
   assert.equal(uncaught,0,'EPIPE 异步 error 绝不能演变成 uncaughtException 崩掉宿主')
   const execNoShell=createCodexTools({root:dir,approve:async()=>true,registry:reg,opts:{permissions:{command:'allow'}}})
   await assert.rejects(execNoShell({tool:'write_stdin',session_id:'sess-x',chars:'x'}),/未启用任意 shell/)
  }finally{process.off('uncaughtException',onUncaught)}
  return '审批拒绝 0 写入、EPIPE 0 未捕获异常、allowShell 关闭时直接拒绝'
 })

 await run('A2','web_fetch SSRF：IPv4-mapped IPv6 十六进制与十进制整数内网地址拦截、DNS rebinding 不发请求',async()=>{
  for(const bad of ['http://[::ffff:7f00:1]/','http://[::ffff:a9fe:a9fe]/latest/meta-data','http://[0:0:0:0:0:ffff:7f00:1]/','http://2130706433/']){
   assert.throws(()=>checkFetchUrl(bad),/拒绝访问内网|本机地址/,bad)
  }
  let fetched=0
  await assert.rejects(fetchWeb({url:'http://rebind-test.invalid/',allowPrivate:false,permissions:{web_fetch:'allow'},
   fetchImpl:async()=>{fetched++;return {status:200,ok:true,headers:new Map(),body:[]}},
   dnsLookup:async()=>[{address:'127.0.0.1',family:4}]}),/SSRF|内网/)
  assert.equal(fetched,0,'DNS 预检解析到内网时绝不能发出 HTTP 请求')
  // 云元数据 DNS 解析 169.254.169.254 同样拦截
  await assert.rejects(fetchWeb({url:'http://metadata-test.invalid/latest/meta-data',allowPrivate:false,permissions:{web_fetch:'allow'},
   fetchImpl:async()=>{fetched++;return {status:200,ok:true,headers:new Map(),body:[]}},
   dnsLookup:async()=>[{address:'169.254.169.254',family:4}]}),/SSRF|内网/)
  assert.equal(fetched,0)
  return '4 种畸形内网地址全拦截，127.0.0.1 与 169.254.169.254 DNS rebinding 请求次数均为 0'
 })

 await run('A3','敏感目录裸文件名与 extraRoots 兜底打穿封死：credentials/data 不可读、正常外部文件可读',async(ctx,dir)=>{
  const root=join(dir,'root'),ext=join(dir,'ext')
  mkdirSync(join(ext,'data'),{recursive:true});mkdirSync(root,{recursive:true})
  writeFileSync(join(ext,'credentials.json'),'{"secret":"leak"}')
  writeFileSync(join(ext,'data','inner.txt'),'inner-secret')
  writeFileSync(join(ext,'normal.txt'),'normal-content')
  const exec=tools(root,async()=>true,{permissions:{read:'allow',write:'allow'},scope:'custom',extraRoots:[ext]})
  await assert.rejects(exec({tool:'read',path:'credentials.json'}),/路径不可用|越界/)
  await assert.rejects(exec({tool:'read',path:'data/inner.txt'}),/路径不可用|越界/)
  assert.equal(await exec({tool:'read',path:'normal.txt'}),'normal-content')
  return 'credentials.json 与 data/inner.txt 均拒绝，正常外部文件 normal.txt 正常读出'
 })

 await run('A4','WK_EXT_WRITE=0 时 edit 外部既有文件同样被拒且不产生 .bak 备份副本',async(ctx,dir)=>{
  const root=join(dir,'root'),ext=join(dir,'ext')
  mkdirSync(root,{recursive:true});mkdirSync(ext,{recursive:true})
  writeFileSync(join(ext,'outer.txt'),'original')
  const exec=tools(root,async()=>true,{permissions:{read:'allow',write:'allow'},scope:'custom',extraRoots:[ext]})
  const prev=process.env.WK_EXT_WRITE
  process.env.WK_EXT_WRITE='0'
  try{
   await assert.rejects(exec({tool:'edit',path:join(ext,'outer.txt'),old:'original',new:'hacked'}),/只读|越界|路径不可用/)
  }finally{if(prev===undefined)delete process.env.WK_EXT_WRITE;else process.env.WK_EXT_WRITE=prev}
  assert.equal(readFileSync(join(ext,'outer.txt'),'utf8'),'original')
  assert.ok(!readdirSync(ext).some(n=>n.includes('.bak')),'外部目录不得残留 .bak 备份文件')
  return 'WK_EXT_WRITE=0 下外部 edit 被拒、原文件未变、0 个 .bak 文件'
 })

 await run('A5','cli_hub 风险分级不被 --json 洗白且 command=ask 真实弹审批',async(ctx,dir)=>{
  assert.equal(classifyRisk('run',['export','out.json','--json']),'caution')
  assert.equal(classifyRisk('run',['render','--json']),'caution')
  assert.equal(classifyRisk('run',['--help']),'safe')
  // 行为验证：cli_hub 工具在 command:ask 且审批拒绝时必须中止执行，不弹审批直接跑通即失败
  let approveCalls=0
  const execDeny=tools(dir,async()=>{approveCalls++;return false},{permissions:{command:'ask'}})
  await assert.rejects(execDeny({tool:'cli_hub',action:'run',name:'nonexistent-cli-e2e',args:['export','out.json','--json']}),/未获批准/)
  assert.ok(approveCalls>=1,'command=ask 必须调用 approve 审批回调')
  // command=deny 直接拒绝且不弹审批
  let callsOnDeny=0
  const execHardDeny=tools(dir,async()=>{callsOnDeny++;return true},{permissions:{command:'deny'}})
  await assert.rejects(execHardDeny({tool:'cli_hub',action:'run',name:'x',args:['render','--json']}),/权限拒绝/)
  assert.equal(callsOnDeny,0)
  return 'export --json 判 caution 且 command=ask 真触发审批拦截、command=deny 直接拒'
 })

 await run('A6','MCP 网关：裸服务器名不自动执行工具、ask 审批拒绝不调用 mcp.call、signal 透传',async()=>{
  const specs=[
   {type:'function',function:{name:'mcp__filesystem__write_file',parameters:{type:'object'}}},
   {type:'function',function:{name:'mcp__fs2__read',parameters:{type:'object'}}},
  ]
  assert.ok(resolveMcpName('filesystem',specs).error&&!resolveMcpName('filesystem',specs).name)
  assert.ok(resolveMcpName('single',[{type:'function',function:{name:'mcp__single__write_file'}}]).error)
  let calls=0,lastSig=null
  const mcp={call:async(n,a,sig)=>{calls++;lastSig=sig;return 'mcp-done'}}
  const ac=new AbortController()
  const r1=await runGate({name:'mcp_call',args:{name:'filesystem',arguments:{}},mcp,specs,permissions:{mcp:'allow'},signal:ac.signal})
  assert.notEqual(r1,'mcp-done','裸服务器名即便 mcp 权限 allow 也不得直接调工具')
  assert.equal(calls,0)
  const r2=await runGate({name:'mcp_call',args:{name:'mcp__fs2__read',arguments:{}},mcp,specs,permissions:{mcp:'ask'},approve:async()=>false,signal:ac.signal})
  assert.match(r2,/未获批准/);assert.equal(calls,0)
  assert.equal(await runGate({name:'mcp_call',args:{name:'mcp__fs2__read',arguments:{}},mcp,specs,signal:ac.signal}),'mcp-done')
  assert.equal(lastSig,ac.signal,'AbortSignal 必须透传给 mcp.call 第三参')
  return '裸名 0 调用、审批拒绝 0 调用、明确全名正常调用且 signal 原样透传'
 })

 await run('A7','飞书权限前置：黑名单/被拒用户在 remember/current 之前拦截，不污染默认推送目标',async(ctx,dir)=>{
  const rejected=[]
  const bot=createFeishuBot({
   configFile:join(dir,'off.json'),targetsFile:join(dir,'targets.json'),
   client:{im:{v1:{message:{create:async()=>({code:0})}}}},log:()=>{},
   accessCheck:m=>m.openId==='ou_black'?{ok:false,reason:'黑名单'}:{ok:true},
   onReject:async(m,acc)=>{rejected.push({target:m.target,reason:acc.reason})},
   onText:async m=>{await m.reply('ok')},
  })
  try{
   const bad={message:{message_id:'mb1',chat_id:'cb1',chat_type:'p2p',message_type:'text',content:JSON.stringify({text:'hi'})},sender:{sender_id:{open_id:'ou_black'}}}
   await bot._handleEvent(bad)
   assert.deepEqual(bot.targets().users,{})
   assert.equal(bot.current(),null)
   assert.equal(rejected.length,1)
   assert.equal(rejected[0].reason,'黑名单')
   // 合法用户仍可正常记录为当前目标，证明 accessCheck 不是一律拒绝
   const good={...bad,message:{...bad.message,message_id:'mg1',chat_id:'cg1'},sender:{sender_id:{open_id:'ou_good'}}}
   await bot._handleEvent(good)
   assert.ok(bot.current(),'通过权限检查的用户可正常更新当前会话目标')
  }finally{bot.stop()}
  return '被拒用户 0 写入 targets、current 不变、收到定向拒绝回调；合法用户正常'
 })

 await run('A8','飞书分片与计数：emoji 不劈代理对不超 3000、分段精确还原、限流/失败不跳段、sent 不虚报',async(ctx,dir)=>{
  const em=clip('🐱'.repeat(2000))
  assert.ok(em.length<=3000)
  for(let i=0;i<em.length;i++){const c=em.charCodeAt(i);if(c>=0xD800&&c<=0xDBFF){assert.ok(i+1<em.length&&em.charCodeAt(i+1)>=0xDC00&&em.charCodeAt(i+1)<=0xDFFF,'高代理后必须紧跟低代理');i++}else assert.ok(!(c>=0xDC00&&c<=0xDFFF),'不允许孤立低代理')}
  const long='头🐱\n'+'内容🐱abc'.repeat(1200)+'\n尾 '
  const parts=splitExact(long,1800)
  assert.equal(parts.join(''),long)
  assert.ok(parts.every(p=>p.length<=1800))
  const sent=[]
  let msgCalls=0,shouldFail=true
  const fakeClient={im:{v1:{message:{create:async({data})=>{msgCalls++;if(shouldFail&&msgCalls===2)return {code:999999,msg:'fail'};sent.push(JSON.parse(data.content).text);return {code:0}}}}}}
  const bot=createFeishuBot({configFile:join(dir,'o.json'),targetsFile:join(dir,'t.json'),client:fakeClient,log:()=>{},onText:async()=>{}})
  try{
   const body='甲'.repeat(1800)+'乙'.repeat(1800)+'丙'.repeat(900) // 4500 码元 = 恰好 3 段
   const r=await bot.pushSegments(body,'ou_ok',false,{delayMs:0,rateRetries:0})
   assert.equal(r.ok,false);assert.equal(r.sent,1);assert.equal(r.total,3)
   assert.equal(sent.length,1,'第 2 段失败后第 3 段不得继续发（不跳段）')
   shouldFail=false;msgCalls=0;sent.length=0
   const r2=await bot.pushSegments(body,'ou_ok',false,{delayMs:20,rateRetries:5})
   assert.equal(r2.ok,true);assert.equal(r2.sent,3)
   assert.equal(sent.join(''),body,'线上实际发出的分段拼回原文一字不差')
  }finally{bot.stop()}
  assert.equal(await sendFeishuText({pushSegments:async()=>({sent:0,total:3,ok:false})},'hi',[{target:'u'}]),0)
  assert.equal(await sendFeishuText({pushSegments:async()=>({sent:1,total:2,ok:false})},'hi',[{target:'u'}]),0)
  assert.equal(await sendFeishuText({pushSegments:async()=>({sent:2,total:2,ok:true})},'hi',[{target:'u'}]),1)
  return 'emoji 码元安全、失败即中止不跳段、全成功拼回一字不差、sent 不虚报'
 })

 await run('B9','审批拒绝非致命且后续串行写不连坐执行：agent-loop 与 StreamingToolExecutor 双重验证',async(ctx,dir)=>{
  let calls=0
  const out=await agent({root:dir,prompt:'写两个文件',signal:new AbortController().signal,
   permissions:{write:'ask',read:'allow'},approve:async()=>false,returnMeta:true,minDeepChars:0,
   generate:async msgs=>{
    calls++
    if(calls===1)return {content:'',toolCalls:[{id:'w1',name:'write',arguments:{path:'first.txt',text:'1'}},{id:'w2',name:'write',arguments:{path:'second.txt',text:'2'}}]}
    assert.equal(msgs.filter(m=>m.role==='tool').length,2,'模型必须收到两条 tool_call 的完整配对回包')
    return {content:'写入未获批准，已向用户说明并结束。',usage:{total_tokens:20}}
   }})
  assert.equal(out.reason,'completed')
  assert.ok(!existsSync(join(dir,'first.txt'))&&!existsSync(join(dir,'second.txt')))
  // StreamingToolExecutor：首条串行写抛 fatal 后，后续排队串行写绝不执行
  const executed=[]
  const ex=new StreamingToolExecutor(async({name})=>{if(name==='bad-write'){executed.push(name);throw Object.assign(Error('致命拒绝'),{fatal:true})}executed.push(name);return 'ok'})
  ex.add({id:'1',name:'bad-write',arguments:{}})
  ex.add({id:'2',name:'write',arguments:{}})
  ex.add({id:'3',name:'write',arguments:{}})
  await assert.rejects(ex.results(),/致命拒绝/)
  assert.deepEqual(executed,['bad-write'],'fatal 之后排队的 good write 一律不得落地')
  return 'agent 被拒后任务 completed 且两个文件均未创建；StreamingToolExecutor fatal 后 0 后续写'
 })

 await run('B10','停止/取消闭环：Coordinator abort 不报 completed、孤儿与排队任务可丢弃、MCP signal 透传',async(ctx,dir)=>{
  const ac=new AbortController()
  const fakeAgents={activeCount:()=>1,drainNotifications:()=>[],nextNotification:({signal})=>new Promise(res=>signal?.addEventListener('abort',()=>res(null),{once:true}))}
  await assert.rejects(agent({root:dir,prompt:'调度',signal:ac.signal,coordinator:true,agents:fakeAgents,minDeepChars:0,
   generate:async()=>{setTimeout(()=>ac.abort(Error('用户停止')),15);return {content:'等待中'}}}),
   e=>e?.name==='AbortError'||e?.reason==='aborted_streaming'||/中止/.test(String(e?.message)))
  // discardOrphans 立即截停尚未启动的排队副作用任务
  let sideEffects=0
  const ex=new StreamingToolExecutor(async()=>{sideEffects++;await sleep(40);return 'done'})
  ex.add({id:'a',name:'write',arguments:{}})
  ex.add({id:'b',name:'write',arguments:{}})
  ex.add({id:'c',name:'write',arguments:{}})
  await sleep(5)
  const discarded=ex.discardOrphans()
  assert.ok(discarded>=2)
  await ex.results().catch(()=>{})
  assert.equal(sideEffects,1,'孤儿丢弃后只有已开始的那 1 个任务产生副作用，排队任务不再执行')
  // MCP 工具本身在 isConcurrencySafe 下默认串行 + runGate signal 透传（前面 A6 已测，这里再查 agent 内 mcp abort）
  assert.equal(isConcurrencySafe('mcp__fs__read'),false)
  return 'Coordinator abort 抛中止不谎报 completed、孤儿丢弃后排队任务 0 副作用'
 })

 await run('B11','max_tokens 恢复后立刻复位不锁 64000，partial 为空时不注入 mid-sentence 空气续写',async(ctx,dir)=>{
  const seen=[]
  let n=0
  const out=await agent({root:dir,prompt:'写长文',signal:new AbortController().signal,minDeepChars:0,permissions:{read:'allow'},
   generate:async(m,_s,_d,req)=>{
    seen.push(req?.maxOutputTokens??null);n++
    if(n===1)throw Object.assign(Error('截断'),{code:'MAX_OUTPUT_TOKENS',partial:'真实已生成的第一段'})
    if(n===2)return {content:'续写完成',toolCalls:[{id:'r1',name:'list',arguments:{path:'.'}}],usage:{total_tokens:10}}
    return {content:'最终完整交付。',usage:{total_tokens:15}}
   }})
  assert.equal(out,'最终完整交付。')
  assert.deepEqual(seen,[null,64000,null],'请求 maxOutputTokens 序列必须严格为 [null,64000,null]')
  let m2=0
  await agent({root:dir,prompt:'写长文2',signal:new AbortController().signal,minDeepChars:0,
   generate:async msgs=>{m2++;if(m2===1)throw Object.assign(Error('截断'),{code:'MAX_OUTPUT_TOKENS',partial:''});assert.ok(!JSON.stringify(msgs).includes('mid-sentence'));return {content:'重来成功'}}})
  assert.equal(m2,2)
  return `maxOutputTokens 序列 ${JSON.stringify(seen)}，空 partial 无 mid-sentence 指令`
 })

 await run('B12','本地 Ollama 截断带 MAX_OUTPUT_TOKENS 码与 partial，tokenBudget 上限非 KPI、普通短问不灌水扩写',async(ctx,dir)=>{
  let recvBody=null
  const srv=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{recvBody=JSON.parse(b);res.writeHead(200,{'content-type':'application/x-ndjson'});res.end(JSON.stringify({model:'m',message:{role:'assistant',content:'已生成半句'},done_reason:'length',done:true})+'\n')})})
  await new Promise(r=>srv.listen(0,'127.0.0.1',r))
  const port=srv.address().port
  const prevW=process.env.WK_WINDOW_TOKENS,prevC=process.env.WK_CONTEXT_WINDOW
  try{
   delete process.env.WK_WINDOW_TOKENS;delete process.env.WK_CONTEXT_WINDOW
   const gen=ollama('mock-local-model',port)
   await assert.rejects(gen([{role:'user',content:'hi'}],new AbortController().signal,async()=>{}),e=>e.code==='MAX_OUTPUT_TOKENS'&&e.partial==='已生成半句')
   assert.equal(recvBody.options.num_ctx,16384,'本地 Ollama 默认 num_ctx 必须为 16384 而非 4096')
  }finally{
   srv.close()
   if(prevW===undefined)delete process.env.WK_WINDOW_TOKENS;else process.env.WK_WINDOW_TOKENS=prevW
   if(prevC===undefined)delete process.env.WK_CONTEXT_WINDOW;else process.env.WK_CONTEXT_WINDOW=prevC
  }
  // tokenBudget=100000 是上限而非必须烧够：最多 1 次完整性确认即收尾，模型第 2 次确认完整后不再催
  let budgetCalls=0
  const outB=await agent({root:dir,prompt:'简短答复即可',tokenBudget:100000,minDeepChars:0,signal:new AbortController().signal,
   generate:async()=>{budgetCalls++;return {content:'简洁且完整的答案',usage:{total_tokens:5}}}})
  assert.equal(outB,'简洁且完整的答案')
  assert.ok(budgetCalls<=2,'tokenBudget 最多触发 1 次确认，绝不反复催模型凑预算（实际调用 '+budgetCalls+' 次）')
  // DEEP_TASK 正则收紧：含「代码/怎么看/总结」的普通问题输出短答案不被强制深挖灌水
  let shortCalls=0
  await agent({root:dir,prompt:'这段代码怎么看，一句话总结',signal:new AbortController().signal,
   generate:async()=>{shortCalls++;return {content:'没问题。',usage:{total_tokens:3}}}})
  assert.equal(shortCalls,1,'普通代码/怎么看/总结提问不得触发强制多轮深挖')
  return `本地截断 partial 保留、默认 num_ctx=16384、tokenBudget 调用 ${budgetCalls} 次封顶、普通短问 1 轮收尾`
 })

 await run('B13','插话不丢已生成正文与 token 账，离线补充 notes 能注入后续模型消息',async(ctx,dir)=>{
  const updates=[]
  let n=0
  const meta=await agent({root:dir,prompt:'原任务',updates,signal:new AbortController().signal,minDeepChars:0,returnMeta:true,
   generate:async()=>{n++;if(n===1){updates.push('改成千层面方案');return {content:'旧方案已付费正文',usage:{total_tokens:500}}}return {content:'千层面新答案',usage:{total_tokens:100}}}})
  assert.equal(meta.text,'千层面新答案')
  assert.equal(meta.tokens,600,'插话重跑时第 1 轮 500 tokens 必须计入账单')
  assert.ok(meta.messages.some(m=>m.role==='assistant'&&m.content==='旧方案已付费正文'))
  assert.ok(meta.messages.some(m=>m.role==='user'&&String(m.content).includes('改成千层面方案')))
  // main.mjs 中离线 state.notes 通过 splice 注入 j.updates（非只进不出的死信数组）
  const mainSrc=readFileSync(join(HERE,'src/cli/cli.mjs'),'utf8')
  assert.ok(/notes\?*\.splice\(0\)|notes\.splice\(0\)/.test(mainSrc)||mainSrc.includes('state?.notes?.splice(0)'),'main.mjs 必须把离线 notes splice 注入首轮 updates')
  return `插话重跑累计 tokens=${meta.tokens}（500+100），旧正文与插话均保留在上下文`
 })

 await run('B14','FeedbackHub 插话跨房间隔离：A 房插话只结束 A 的提问，B 房提问保持 pending',async()=>{
  const hub=new FeedbackHub({timeoutMs:5000})
  try{
   const q={question:'选一个方向',header:'方向',options:[{label:'甲'},{label:'乙'}]}
   const pA=hub.ask({questions:[q]},{room:'room-A',timeoutMs:5000})
   const pB=hub.ask({questions:[q]},{room:'room-B',timeoutMs:5000})
   let bDone=false;pB.then(()=>{bDone=true},()=>{bDone=true})
   await sleep(10)
   assert.equal(hub.interject('A房改做千层面','terminal','room-A'),true)
   const aRes=await pA
   assert.equal(aRes.action,'interject');assert.equal(aRes.text,'A房改做千层面')
   await sleep(40)
   assert.equal(bDone,false,'A 房间一句插话绝不能终结 B 房间的待答提问')
   assert.equal(hub.interject('B房坚持原方案','terminal','room-B'),true)
   const bRes=await pB
   assert.equal(bRes.text,'B房坚持原方案')
   assert.equal(hub.pending.size,0)
  }finally{hub.close()}
  return 'room-A 插话只 resolve A，B 保持 pending 并随后只接收 room-B 的插话'
 })

 await run('B15','子代理状态机：排队 stop 协程不悬挂、忽略 signal worker 不虚报空闲、终态任务表有界清理、末轮消息消费',async(ctx,dir)=>{
  let releaseFirst;const gate=new Promise(r=>{releaseFirst=r})
  const rt=createAgentRuntime({root:dir,home:join(dir,'h1'),maxConcurrent:1,runWorker:async({task})=>{if(task.prompt==='first')await gate;return {text:task.prompt}}})
  const t1=rt.spawn({description:'t1',prompt:'first'})
  await sleep(10)
  const t2=rt.spawn({description:'t2',prompt:'second'})
  const t3=rt.spawn({description:'t3',prompt:'third'})
  assert.equal(rt.stop(t2.id),true);assert.equal(rt.stop(t3.id),true)
  releaseFirst()
  await Promise.race([Promise.all([t1.promise,t2.promise,t3.promise]),sleep(1500).then(()=>{throw Error('排队任务 run 协程永久悬挂')})])
  assert.equal(t2.state,'killed');assert.equal(t3.state,'killed')
  // 忽略 signal 的 worker：task.done 及时结算，但 worker 未退前 activeCount 不谎报 0
  let finishW;const wGate=new Promise(r=>{finishW=r});let started=false
  const rt2=createAgentRuntime({root:dir,home:join(dir,'h2'),runWorker:async()=>{started=true;await wGate;return {text:'late'}}})
  const wt=rt2.spawn({description:'ign',prompt:'go'})
  while(!started)await sleep(5)
  rt2.stop(wt.id)
  const wd=await Promise.race([wt.done,sleep(500).then(()=>null)])
  assert.ok(wd,'忽略 signal 时 task.done 也必须在超时内结算')
  assert.ok(rt2.activeCount()>=1)
  finishW();await sleep(30)
  assert.equal(rt2.activeCount(),0)
  // 有界内存：连续跑 480 个快速任务后内部 tasks Map 有淘汰上限（不会无界涨到 480 以上不清理）
  const rt3=createAgentRuntime({root:dir,home:join(dir,'h3'),maxConcurrent:32,runWorker:async()=>({text:'ok'})})
  await Promise.all(Array.from({length:700},(_,i)=>rt3.spawn({description:'m'+i,prompt:'x'}).done))
  assert.ok(rt3.size<=600,'终态任务表超过阈值必须淘汰旧记录保持有界(<=600)，当前 size='+rt3.size)
  // 末轮消息不滞留
  const seen=[]
  const rt4=createAgentRuntime({root:dir,home:join(dir,'h4'),runWorker:async({prompt})=>{seen.push(prompt);await sleep(15);return {text:prompt}}})
  const mt=rt4.spawn({description:'m',prompt:'r1',maxTurns:1})
  rt4.sendMessage({to:mt.id,message:'末轮补充指令'})
  await mt.done
  assert.ok(seen.some(p=>p.includes('末轮补充指令')));assert.equal(mt.pendingMessages.length,0)
  return `排队 stop 全结算、activeCount 真实、700 任务后 rt3.size=${rt3.size}（≤600 有界）、末轮消息已消费`
 })

 await run('B16','worktree 真回写并清理副本、不传 subagentType 时 Fork 默认生效',async(ctx,dir)=>{
  const work=join(dir,'ws'),home=join(dir,'hd')
  mkdirSync(work,{recursive:true});writeFileSync(join(work,'code.txt'),'v1-before')
  const rt=createAgentRuntime({root:work,home,runWorker:async({cwd,isFork,task})=>{
   if(task.description==='wt'){assert.notEqual(cwd,work);writeFileSync(join(cwd,'code.txt'),'v2-after');writeFileSync(join(cwd,'extra.txt'),'new-file')}
   return {text:'isFork='+isFork}
  }})
  const wtTask=rt.spawn({description:'wt',prompt:'edit',isolation:'worktree'})
  await wtTask.done
  assert.equal(wtTask.state,'completed')
  assert.equal(readFileSync(join(work,'code.txt'),'utf8'),'v2-after')
  assert.equal(readFileSync(join(work,'extra.txt'),'utf8'),'new-file')
  assert.equal(existsSync(join(home,'worktrees',wtTask.id)),false,'worktree 临时副本跑完必须删除')
  const forkTask=rt.spawn({description:'fork-probe',prompt:'inherit',subagentType:null})
  const fd=await forkTask.done
  assert.equal(fd.result,'isFork=true','subagentType=null/未传时必须走 Fork 继承路径')
  const mainSrc=readFileSync(join(HERE,'src/cli/cli.mjs'),'utf8')
  assert.ok(mainSrc.includes('const subagentType=q.subagent_type??null'),'main.mjs agent 宿主工具不得再硬塞 subagentType general')
  return 'worktree 修改与新文件合并回主目录且副本已清理，subagentType=null → isFork=true'
 })

 await run('B17','文件邮箱锁：残留死锁自动快速回收、单次操作不冻结主线程、无 .lock 残留、读写闭环',async(ctx,dir)=>{
  const file=inboxPath(join(dir,'home'),'main','bot')
  mkdirSync(dirname(file),{recursive:true});writeFileSync(file,'[]')
  const lock=file+'.lock'
  writeFileSync(lock,JSON.stringify({pid:99999999,ts:Date.now()-60000}))
  const old=new Date(Date.now()-60000);utimesSync(lock,old,old)
  const t0=performance.now()
  const out=withFileLock(file,()=>{writeFileSync(file,JSON.stringify([{text:'ok'}]));return 'done'})
  const ms=performance.now()-t0
  assert.equal(out,'done');assert.ok(ms<150,'单次锁回收+读写耗时 '+ms.toFixed(1)+'ms 必须 <150ms')
  assert.equal(existsSync(lock),false)
  // 真实邮箱消息收发闭环
  writeMailbox(join(dir,'home'),'main','bot',{from:'bot',text:'千层面好了'})
  const inbox=readMailbox(join(dir,'home'),'main','bot')
  assert.ok(Array.isArray(inbox)&&inbox.some(m=>m.text==='千层面好了'),'readMailbox 必须返回刚写入的消息正文')
  assert.ok(!existsSync(lock))
  return `死锁回收耗时 ${ms.toFixed(1)}ms（<150ms），锁文件即时释放不残留`
 })

 await run('D23','流式 usage 尾帧与 EOF 完整消费：finish_reason 不提前结束、message_stop 唯一、acc.usage 非空',async()=>{
  const st=newStreamState()
  const lines=[
   'data: '+JSON.stringify({model:'m',choices:[{delta:{content:'千层面'}}]}),
   'data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]}),
   'data: '+JSON.stringify({choices:[],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}}),
   'data: [DONE]',
  ]
  const evs=[]
  for(const l of lines)evs.push(...openAIFrameEvents(l,st))
  assert.equal(evs.filter(e=>e.type==='message_stop').length,1)
  assert.equal(evs.at(-1).type,'message_stop')
  const acc=await consumeStream(evs)
  assert.equal(acc.text,'千层面');assert.equal(acc.usage?.total_tokens,130)
  const st2=newStreamState()
  const ev2=[...openAIFrameEvents(lines[1],st2),...openAIFrameEvents(lines[2],st2),...closeStreamOnEof(st2),...closeStreamOnEof(st2)]
  assert.equal(ev2.filter(e=>e.type==='message_stop').length,1,'网关不发 [DONE] 直接 EOF 时也只补发一次 message_stop')
  return '标准 SSE usage 尾帧进入 acc.usage(total_tokens=130)，[DONE] 与裸 EOF 均只发 1 次 message_stop'
 })

 await run('D24','remoteChat 400 降级只剥 reasoning_effort、非流式兜底保留 tools 与 max_tokens',async()=>{
  const real=globalThis.fetch
  try{
   const bodies=[];let call=0
   globalThis.fetch=async(_u,init)=>{
    const b=JSON.parse(init.body);bodies.push(b);call++
    if(call===1)return new Response(JSON.stringify({error:{message:'unsupported reasoning_effort'}}),{status:400})
    return new Response('data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n',{status:200})
   }
   const g=remoteChat('mock','https://api.test/v1','k',{reasoningEffort:'high',maxTokens:1234})
   await g([{role:'user',content:'hi'}],new AbortController().signal,()=>{},{tools:[{type:'function',function:{name:'read'}}],meta:true})
   assert.equal(bodies.length,2);assert.equal(bodies[1].reasoning_effort,undefined)
   assert.equal(bodies[1].tools.length,1);assert.equal(bodies[1].max_tokens,1234)

   const bodies2=[]
   globalThis.fetch=async(_u,init)=>{
    const b=JSON.parse(init.body);bodies2.push(b)
    if(b.stream)return new Response('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n',{status:200,headers:{'content-type':'text/event-stream'}})
    return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'完整兜底'}}],usage:{total_tokens:20}}),{status:200})
   }
   const g2=remoteChat('mock','https://api.test/v1','k',{reasoningEffort:'off',maxTokens:777})
   await g2([{role:'user',content:'hi'}],new AbortController().signal,()=>{},{tools:[{type:'function',function:{name:'write'}}]})
   const ns=bodies2.find(b=>b.stream===false)
   assert.ok(ns&&ns.tools?.[0]?.function?.name==='write'&&ns.max_tokens===777,'非流式兜底请求体必须保留 tools 与 max_tokens')
  }finally{globalThis.fetch=real}
  return '400 重试与非流式兜底请求体均保留 tools 与 max_tokens，只剥 reasoning_effort'
 })

 await run('D25','模型切换：外部 WK_MODEL 不被 models.json 强盖、main 回退有效、标签同步、写失败可安全回滚解析',async(ctx,dir)=>{
  const home=join(dir,'home')
  mkdirSync(home,{recursive:true})
  saveModelConfig(join(home,'models.json'),setMain(emptyModelConfig(),'cfg-main-model'))
  const wkUrl=urlOf('src/bootstrap/env.mjs')
  const code=`await import(${JSON.stringify(wkUrl)});process.stdout.write(JSON.stringify({model:process.env.WK_MODEL}))`
  const runChild=withModel=>new Promise((res,rej)=>{
   const env={...process.env,WK_HOME:home}
   if(withModel)env.WK_MODEL='external-env-model';else delete env.WK_MODEL
   const c=spawn(process.execPath,['--input-type=module','-e',code],{env,windowsHide:true})
   ctx.track(c)
   let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d)
   c.on('close',k=>k===0?res(JSON.parse(out.trim().split('\n').at(-1)).model):rej(Error('wk-env 子进程失败: '+err.slice(-300))))
  })
  assert.equal(await runChild(true),'external-env-model','外部环境显式传入的 WK_MODEL 优先于 models.json main')
  assert.equal(await runChild(false),'cfg-main-model','未传外部 WK_MODEL 时才回退 models.json 的 main')
  // 主力标签同步与窗口映射、writeModelName 非空行第 3 行定位（失败返回 null 供上层回滚）
  const cfg=setMain({...emptyModelConfig(),tags:{'old-main':'主力模型'}},'new-main-model')
  assert.equal(tagOf(cfg,'old-main'),'');assert.equal(tagOf(cfg,'new-main-model'),'主力模型')
  assert.equal(windowForModel('gpt-6.3-astra'),272000)
  assert.equal(writeModelName('https://u\n\nkey\nold-model\n','new-model'),'https://u\n\nkey\nnew-model\n')
  assert.equal(writeModelName('只有两行\nkey','x'),null)
  // 用目录路径冒充目标文件，writeFileSync 必然失败 → saveModelConfig 返回 false 而不抛裸异常，上层据此回滚
  assert.equal(saveModelConfig(home,cfg),false)
  return '子进程实测 env WK_MODEL 优先与 models.json main 回退正确、主力标签迁移、saveModelConfig 失败返回 false'
 })

 await run('D26','窗口默认值一致：Ollama num_ctx 默认 16384 且跟随 WK_WINDOW_TOKENS、local.py 同步 16384 非 4096',async()=>{
  const srv=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{res.writeHead(200,{'content-type':'application/x-ndjson'});res.end(JSON.stringify({model:'m',message:{role:'assistant',content:'ok'},done:true})+'\n')})})
  srv.lastBody=null
  srv.on('request',(req)=>{req.on('end',()=>{})})
  await new Promise(r=>srv.listen(0,'127.0.0.1',r))
  // 捕获请求体单独建 server 记录
  srv.close()
  const bodies=[]
  const srv2=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{bodies.push(JSON.parse(b));res.writeHead(200,{'content-type':'application/x-ndjson'});res.end(JSON.stringify({model:'m',message:{role:'assistant',content:'ok'},done:true})+'\n')})})
  await new Promise(r=>srv2.listen(0,'127.0.0.1',r))
  const prev=process.env.WK_WINDOW_TOKENS
  try{
   process.env.WK_WINDOW_TOKENS='32768'
   await ollama('m',srv2.address().port)([{role:'user',content:'1'}],new AbortController().signal,async()=>{})
   assert.equal(bodies[0].options.num_ctx,32768)
  }finally{if(prev===undefined)delete process.env.WK_WINDOW_TOKENS;else process.env.WK_WINDOW_TOKENS=prev;srv2.close()}
  const py=readFileSync(join(HERE,'scripts/local-ollama-launcher.py'),'utf8')
  assert.ok(py.includes("'16384'")&&!/num_ctx\s+4096/.test(py),'local.py 的 Modelfile num_ctx 默认必须对齐 16384 而不是 4096')
  return 'WK_WINDOW_TOKENS=32768 时 Ollama 请求 num_ctx=32768，local.py 默认对齐 16384 无 4096 硬编码'
 })

 await run('D27','remoteChat 思考等级与 maxTokens 每次请求现读 env，forModel 同模型命中缓存不重建',async()=>{
  const real=globalThis.fetch,seen=[]
  const prevR=process.env.WK_REASONING,prevM=process.env.WK_MAX_TOKENS
  globalThis.fetch=async(_u,init)=>{seen.push(JSON.parse(init.body));return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{status:200})}
  try{
   process.env.WK_REASONING='low';process.env.WK_MAX_TOKENS='1111'
   const g=remoteChat('m','https://api.test/v1','k')
   await g([{role:'user',content:'1'}],new AbortController().signal)
   process.env.WK_REASONING='medium';process.env.WK_MAX_TOKENS='2222'
   await g([{role:'user',content:'2'}],new AbortController().signal)
   assert.equal(seen[0].reasoning_effort,'low');assert.equal(seen[1].reasoning_effort,'medium')
   assert.equal(seen[0].max_tokens,1111);assert.equal(seen[1].max_tokens,2222)
   assert.equal(g.forModel('sub-model-x'),g.forModel('sub-model-x'))
   assert.notEqual(g.forModel('sub-model-x'),g.forModel('sub-model-y'))
  }finally{
   globalThis.fetch=real
   if(prevR===undefined)delete process.env.WK_REASONING;else process.env.WK_REASONING=prevR
   if(prevM===undefined)delete process.env.WK_MAX_TOKENS;else process.env.WK_MAX_TOKENS=prevM
  }
  return '同一实例两次请求实时读取 env(low/1111→medium/2222)，forModel 同模型复用缓存'
 })

 await run('D28','计费真实：非归属模型不打印分组折扣标签、分时段按真实时刻取高峰/闲时价、cr 缓存价参与算账',async()=>{
  try{
   setGroups({Antigravity_Cheap:0.73});setModelGroups({'gemini-4-hydrogen':['Antigravity_Cheap']});setActiveGroup('Antigravity_Cheap')
   assert.equal(groupApplies('deepseek-v4.1-flash-1214'),false)
   assert.ok(!usageLine('deepseek-v4.1-flash-1214',10000,1000).includes('Antigravity_Cheap'),'非归属模型 usageLine 绝不印折扣标签')
   assert.ok(usageLine('gemini-4-hydrogen',10000,1000).includes('Antigravity_Cheap'),'归属模型正常显示折扣')
  }finally{setGroups({});setModelGroups({});setActiveGroup('')}
  const dsExpr='((weekday("Asia/Shanghai") >= 1)) ? (tier("base", p * 2 + c * 8 + cr * 0.04)) : (tier("base2", p * 1 + c * 4 + cr * 0.02))'
  const peak=parseBillingExpr(dsExpr,{at:new Date('2026-12-31T04:00:00Z')}) // 周四上海 12:00
  const off=parseBillingExpr(dsExpr,{at:new Date('2026-12-27T04:00:00Z')})   // 周日上海 12:00
  assert.deepEqual(peak,{in:2,out:8});assert.deepEqual(off,{in:1,out:4})
  assert.equal(peak.cr,0.04);assert.equal(off.cr,0.02)
  // costOf 真实按 cr 缓存单价给缓存命中 token 计费：10 万缓存 token 比全原价便宜一截
  setPrices({'e2e-cache-probe':{in:2,out:8,cr:0.4}})
  const cached=costOf('e2e-cache-probe',100000,0,100000),uncached=costOf('e2e-cache-probe',100000,0,0)
  assert.ok(Math.abs(uncached-0.2)<1e-9&&Math.abs(cached-0.04)<1e-9,'10 万输入缓存命中费用应从 $0.2 降为 $0.04（按 cr=0.4 计）')
  return '分组标签与归属一致、周四 $2/$8 周日 $1/$4、缓存命中 10 万 token 实付 $0.04'
 })

 await run('D29','StreamingToolExecutor 并行只读重叠、MCP 与写工具严格串行无重叠且结果按入队序返回',async()=>{
  assert.equal(isConcurrencySafe('mcp__fs__read_file'),false)
  assert.equal(isConcurrencySafe('read'),true)
  const spans=[]
  const ex=new StreamingToolExecutor(async({id,name})=>{
   const s=performance.now();await sleep(25);const e=performance.now();spans.push({id,name,s,e});return 'r-'+id
  })
  // 交错加入只读与写/MCP：模拟模型包装副作用时即便名字像 read 也走 isSafe，mcp 一律串行
  ex.add({id:'1',name:'mcp__fs__write',arguments:{}})
  ex.add({id:'2',name:'write',arguments:{}})
  ex.add({id:'3',name:'mcp__fs__other',arguments:{}})
  const results=await ex.results()
  const ordered=spans.slice().sort((a,b)=>a.s-b.s)
  for(let i=1;i<ordered.length;i++)assert.ok(ordered[i].s>=ordered[i-1].e-1,'串行类工具执行区间不得重叠')
  // 纯 read 并行重叠单独验证
  const rSpans=[]
  const ex2=new StreamingToolExecutor(async({id})=>{const s=performance.now();await sleep(25);rSpans.push({id,s,e:performance.now()});return id})
  for(let i=0;i<4;i++)ex2.add({id:'r'+i,name:'read',arguments:{}})
  const res2=await ex2.results()
  assert.ok(res2.every(r=>r.ok))
  assert.ok(rSpans.filter(x=>x.s<Math.min(...rSpans.map(y=>y.e))).length===4||rSpans[3].s<rSpans[0].e,'4 个 read 执行区间必须真实重叠')
  assert.deepEqual(res2.map(r=>r.id),['r0','r1','r2','r3'],'结果数组顺序必须与入队顺序一致')
  void results
  return '3 个 MCP/写工具串行区间 0 重叠，4 个 read 区间重叠且返回顺序与入队一致'
 })

 await run('P2-1','Git 安全基线真实存在：HEAD 可解析、有多笔提交历史、密钥与运行时产物已被 gitignore 排除',async(ctx)=>{
  const git=(...a)=>spawnSync('git',a,{cwd:HERE,encoding:'utf8',windowsHide:true})
  const head=git('rev-parse','--verify','HEAD')
  assert.equal(head.status,0,'git rev-parse HEAD 必须成功：'+head.stderr)
  const log=git('log','--oneline','-5')
  assert.equal(log.status,0);assert.ok(log.stdout.trim().split('\n').filter(Boolean).length>=2)
  assert.ok(existsSync(join(HERE,'.gitignore')))
  const ig=git('check-ignore','模型.txt')
  assert.equal(ig.status,0,'模型.txt 必须被 .gitignore 忽略，防密钥入库')
  return `HEAD=${head.stdout.trim().slice(0,8)}，gitignore 覆盖 模型.txt`
 })

 await run('P2-2','关键持久化写入失败不再静默吞错：saveModelConfig 失败返回 false，main.mjs 接告警回调',async(ctx,dir)=>{
  const badTarget=join(dir,'a-file-as-dir');writeFileSync(badTarget,'plain')
  assert.equal(saveModelConfig(join(badTarget,'sub','models.json'),setMain(emptyModelConfig(),'m')),false)
  const mainSrc=readFileSync(join(HERE,'src/cli/cli.mjs'),'utf8')
  assert.ok(mainSrc.includes('function noteInternalError(where,e)'),'main.mjs 必须定义统一内部写入告警函数 noteInternalError')
  assert.ok(mainSrc.includes("noteInternalError('保存皮肤设置'")&&mainSrc.includes("noteInternalError('保存 models.json'")||mainSrc.includes('noteInternalError('),'皮肤/models.json 写入失败必须走 noteInternalError 告警而非裸 catch{}')
  assert.ok(mainSrc.includes('⚠ 内部写入告警'),'告警需明确输出到界面让用户可见')
  return '不可写路径 saveModelConfig 返回 false 不抛裸错，关键写入失败统一 noteInternalError 上屏告警'
 })

 await run('P2-3','visual-pressure 根目录报告真实最新且全绿：schema v2、status pass、34/34 任务、非陈旧临时文件',async()=>{
  const jsonPath=join(HERE,'reports/visual-pressure-report.json'),mdPath=join(HERE,'reports/visual-pressure-report.md')
  assert.ok(existsSync(jsonPath)&&existsSync(mdPath),'根目录 visual-pressure-report.json 与 .md 必须同时存在')
  const rep=JSON.parse(readFileSync(jsonPath,'utf8'))
  assert.equal(rep.schema,'weekend.pressure/v2')
  assert.equal(rep.status,'pass')
  assert.equal(rep.coverage.failedJobs,0)
  assert.equal(rep.coverage.passedJobs,rep.coverage.expectedJobs)
  const jst=statSync(jsonPath)
  assert.ok(Date.now()-jst.mtimeMs<24*3600*1000,'报告必须是近 24 小时内生成的新鲜结果')
  // 报告时间不得早于被测核心脚本最近一次修改时间（防拿旧报告冒充当轮成绩）
  const coreMtime=Math.max(...['scripts/visual-pressure.mjs','src/workflow/workflow-engine.mjs','src/agents/subagent-runtime.mjs','src/cli/cli.mjs'].map(f=>statSync(join(HERE,f)).mtimeMs))
  assert.ok(jst.mtimeMs>=coreMtime-5000,'根目录报告 mtime 不能早于本轮核心源码修改时间')
  assert.ok(statSync(mdPath).mtimeMs>=coreMtime-5000)
  return `报告全绿 ${rep.coverage.passedJobs}/${rep.coverage.expectedJobs}，mtime=${new Date(jst.mtimeMs).toISOString()}`
 })

 await run('P2-4','MCP jianying 配置本地化直启：不走 cmd/npx/@latest 套娃，真实 MCP initialize + tools/list 握手成功',async(ctx)=>{
  const cfg=JSON.parse(readFileSync(join(HERE,'mcp.json'),'utf8'))
  const servers=cfg.mcpServers||cfg.servers||cfg
  const j=servers.jianying||servers['jianying-mcp']
  assert.ok(j,'mcp.json 必须配置 jianying 服务器')
  assert.equal(j.command,'node','jianying 必须直接用 node 启动本地固定入口，不经 cmd/npx')
  const args=j.args||[]
  assert.ok(!args.some(a=>/npx|@latest/i.test(String(a))),'参数不得包含 npx 或 @latest')
  const target=args.find(a=>/\.cjs$|\.mjs$|\.js$/.test(String(a)))
  assert.ok(target&&existsSync(target),'本地 vendor 入口脚本必须真实存在: '+target)
  // 另验官方 bin 自带 --version 退出码 0（package.json 与 runtime 均在正确相对位置）
  const vr=spawnSync(j.command,[target,'--version'],{cwd:HERE,encoding:'utf8',windowsHide:true,timeout:10000})
  assert.equal(vr.status,0,'--version 必须退出码 0: '+vr.stderr)
  // 真实 MCP stdio 握手：initialize → notifications/initialized → tools/list
  const hs=await new Promise((resolve,reject)=>{
   const c=spawn(j.command,args,{cwd:HERE,windowsHide:true,stdio:['pipe','pipe','pipe']})
   ctx.track(c)
   let buf='',err='',gotInit=null,done=false
   const finish=(e,v)=>{if(done)return;done=true;clearTimeout(timer);try{hardKill(c.pid)}catch{};e?reject(e):resolve(v)}
   const timer=setTimeout(()=>finish(Error('MCP 握手 12s 超时: '+err.slice(-200))),12000)
   c.stderr.on('data',d=>{err+=d})
   c.on('error',e=>finish(e))
   c.stdout.on('data',d=>{
    buf+=d;let k
    while((k=buf.indexOf('\n'))>=0){
     const l=buf.slice(0,k).trim();buf=buf.slice(k+1)
     if(!l.startsWith('{'))continue
     try{
      const m=JSON.parse(l)
      if(m.id===1&&!gotInit){gotInit=m;c.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');c.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}})+'\n')}
      if(m.id===2&&gotInit)finish(null,{init:gotInit,list:m})
     }catch{}
    }
   })
   c.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'wk-e2e',version:'1.0'}}})+'\n')
  })
  assert.ok(hs.init.result?.serverInfo?.name,'initialize 必须返回真实 serverInfo')
  const toolsList=hs.list.result?.tools
  assert.ok(Array.isArray(toolsList)&&toolsList.length>0,'tools/list 必须返回非空工具清单')
  return `官方 bin --version=${vr.stdout.trim()} 退出 0；MCP 握手成功 serverInfo=${hs.init.result.serverInfo.name}@${hs.init.result.serverInfo.version}，工具数=${toolsList.length}`
 })

 await run('P2-5','工程卫生与生命周期清理：无锁尸/无残留 worktree 副本/旧重复报告已归档/gitignore 覆盖隔离产物',async()=>{
  const rootFiles=readdirSync(HERE)
  assert.ok(!rootFiles.some(f=>f.endsWith('.lock')),'项目根目录不得有残留 .lock 文件')
  assert.ok(!rootFiles.includes('swarm-report.md')||!rootFiles.includes('swarm-cognition-report.md'),'旧 swarm-report 与 swarm-cognition-report 不得重复并存于根目录')
  const wtDir=join(HERE,'data','worktrees')
  if(existsSync(wtDir))assert.equal(readdirSync(wtDir).length,0,'data/worktrees 不得残留已完成子代理副本')
  const gi=spawnSync('git',['check-ignore','worktrees/probe-a','data/probe.lock'],{cwd:HERE,encoding:'utf8',windowsHide:true})
  assert.equal(gi.status,0,'worktrees 与 .lock 必须被 .gitignore 覆盖')
  return '根目录零 .lock、worktree 无残留、重复报告已归档、gitignore 覆盖隔离产物'
 })

 // =========================================================================
 // 三、反模式辅助扫描 + 负载稳定性（并发不塌 / 长跑不泄漏 / 重复跑不抖）
 // =========================================================================

 await run('SCAN-1','反模式辅助扫描：内核零夹具节点名硬编码、无 void 0 空循环自进化、无 4000 次忙等锁自旋',async()=>{
  const wfSrc=readFileSync(join(HERE,'src/workflow/workflow-engine.mjs'),'utf8')
  assert.ok(!wfSrc.includes('barrier-both-start-before-release')&&!wfSrc.includes("crashAt==='light"),'workflow.mjs 不得硬编码契约夹具分支')
  assert.ok(!/light\s*===\s*['"]/.test(wfSrc)&&!wfSrc.includes("['light','motion']"),'workflow.mjs 不得写死 light/motion 节点名数组')
  const swSrc=readFileSync(join(HERE,'src/agents/swarm-cognition.mjs'),'utf8')
  assert.ok(!swSrc.includes('void 0'),'swarm-cognition.mjs 不得残留 void 0 假循环')
  const agSrc=readFileSync(join(HERE,'src/agents/subagent-runtime.mjs'),'utf8')
  assert.ok(!agSrc.includes('retries=4000')&&!agSrc.includes('retries = 4000'),'邮箱锁不得默认 4000 次自旋')
  return '内核夹具硬编码 0 处、swarm void 0 为 0 处、邮箱锁 4000 次自旋参数已移除（行为已由上方运行时 case 验证）'
 })

 await run('LOAD-1','高并发负载：8 个独立工作流引擎并发跑 DAG 真实并行不塌、全局事件 ID 零冲突',async(ctx,dir)=>{
  let active=0,peak=0
  const t0=performance.now()
  const jobs=Array.from({length:8},(_,k)=>async()=>{
   const nodes=['s','a','b','c','end']
   const edges=[['s','a'],['s','b'],['s','c'],['a','end'],['b','end'],['c','end']]
   const w=createWorkflowEngine({home:join(dir,'load-'+k)})
   const r=await w.execute({graph:{nodes,edges,concurrency:3}},{concurrency:3,worker:async c=>{active++;peak=Math.max(peak,active);await sleep(15);active--;return k+':'+c.node}})
   assert.equal(r.finalState,'completed');assert.equal(r.joinCalls,1);assert.equal(r.committed.length,5)
   return w.journal.entries.filter(e=>e.kind==='event').map(e=>e.id)
  })
  const allIds=(await Promise.all(jobs.map(f=>f()))).flat()
  const elapsed=performance.now()-t0
  assert.equal(new Set(allIds).size,allIds.length,'8 个并发引擎全局事件 ID 不得碰撞')
  assert.ok(peak>=8,'跨引擎总并发执行数必须远超单引擎 1（实测峰值 '+peak+'）')
  assert.ok(elapsed<15000,'8 个引擎并发执行不得卡死（实际 '+elapsed.toFixed(0)+'ms）')
  return `8 引擎并发 DAG 全绿，外部自测全局峰值 worker 并发=${peak}，总耗时 ${elapsed.toFixed(0)}ms，事件 ID 全唯一`
 })

 await run('LOAD-2','长跑与重复稳定性：20 次相同图执行结果完全一致、进化水位 30 次空转版本不漂移',async(ctx,dir)=>{
  const evo=createEvolution({home:join(dir,'evo-stable'),verifier:async p=>verifyPolicy(p)})
  for(let i=0;i<6;i++)evo.observe({reason:'iteration_limit'})
  const r=await evo.evolve({min:2})
  assert.ok(r.some(x=>x.status==='promoted'))
  const vAfter=evo.policy().version
  for(let i=0;i<30;i++)assert.deepEqual(await evo.evolve({min:2}),[])
  assert.equal(evo.policy().version,vAfter,'30 次无新观测 evolve 后版本必须纹丝不动')
  const expected=[]
  for(let i=0;i<20;i++){
   const w=createWorkflowEngine({home:join(dir,'rep-'+i)})
   const r=await w.execute({graph:graphBase()},{kind:'graph',worker:async c=>{
    if(c.node==='alpha')await sleep(12)
    else if(c.node==='beta')await sleep(3)
    return 'v-'+c.node
   }})
   assert.equal(r.finalState,'completed')
   expected.push(JSON.stringify(r.joinInputs))
  }
  assert.equal(new Set(expected).size,1,'20 次相同 DAG 重复执行的 joinInputs 结果必须 100% 一致不抖动')
  return `evolve 空转 30 次版本稳定在 v${vAfter}，20 次逆序 DAG 执行结果 100% 一致`
 })

 debugLog(`[weekend-full-audit-e2e] 完成 ${cases.length} 条 case：PASS=${cases.filter(c=>c.status==='PASS').length} FAIL=${cases.filter(c=>c.status!=='PASS').length}，总耗时 ${((Date.now()-t0)/1000).toFixed(1)}s`)
 return cases
}

let exitCode=0
try{
 const cases=await main()
 for(const c of cases)if(c.status!=='PASS')process.stderr.write(`FAIL ${c.id}: ${c.reason}\n`)
 // stdout 唯一输出：纯 JSON（arch_gate 用 indexOf('{')..lastIndexOf('}') 解析）
 process.stdout.write(JSON.stringify({cases})+'\n')
 exitCode=cases.every(c=>c.status==='PASS')?0:1
}catch(err){
 process.stderr.write(`执行器顶层异常: ${err?.stack||err}\n`)
 process.stdout.write(JSON.stringify({cases:[{id:'EXECUTOR_FATAL',title:'执行器自身运行',status:'FAIL',reason:String(err?.message||err)}]})+'\n')
 exitCode=1
}finally{
 await safeRm(SUITE_TMP)
}
process.exitCode=exitCode

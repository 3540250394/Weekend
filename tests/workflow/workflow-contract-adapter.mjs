// Weekend Workflow Architecture Acceptance Contract v1 行为适配器
// 用真实持久化工作流内核（src/workflow.mjs）在隔离 home 中驱动确定性假 worker/时钟；
// restart=true 时启动两个独立 OS 进程，A 在崩溃屏障被 SIGKILL，B 仅靠同一 home 的
// append-only 日志恢复。返回的是日志重放得到的真实观测证据，不是期望值。
import {spawn} from 'node:child_process'
import path, {join} from 'node:path'
import {openJournal,evidenceOf,createEvolution,verifyPolicy,DEFAULT_POLICY} from '../../src/workflow/workflow-engine.mjs'

const HERE=path.resolve(import.meta.dirname,'..','..')
const WORKER=join(HERE,'tests/workflow/workflow-worker.mjs')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

function child(args,{signal,timeoutMs=12000}={}){
 let proc=null
 const p=new Promise((resolve,reject)=>{
  let out='',err='',done=false
  const c=spawn(process.execPath,[WORKER,...args],{cwd:HERE,windowsHide:true,stdio:['ignore','pipe','pipe']})
  proc=c
  const timer=setTimeout(()=>{finish(Error('worker deadline exceeded'));try{c.kill('SIGKILL')}catch{}},timeoutMs)
  const onAbort=()=>{finish(Object.assign(Error('aborted'),{name:'AbortError'}));try{c.kill('SIGKILL')}catch{}}
  signal?.addEventListener('abort',onAbort,{once:true})
  c.stdout.on('data',d=>out+=d)
  c.stderr.on('data',d=>err+=d)
  c.on('error',e=>finish(e))
  c.on('close',code=>finish(null,{code,out,err}))
  function finish(e,res){
   if(done)return
   done=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort)
   if(e)reject(e)
   else if(res.code!==0){
    let msg=res.err.slice(-900)
    try{if(msg.includes('%'))msg=decodeURIComponent(msg)}catch{}
    reject(Error('worker exit '+res.code+': '+msg))
   }
   else resolve(res)
  }
 })
 p.proc=proc
 p.kill=()=>{try{proc?.kill('SIGKILL')}catch{}}
 return p
}

async function waitBarrier(home,{signal,timeoutMs=10000}={}){
 const deadline=Date.now()+timeoutMs
 const j=openJournal(home)
 while(Date.now()<deadline){
  if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
  j.sync()
  if(j.entries.some(e=>e.kind==='barrier'&&e.name))return true
  await sleep(5)
 }
 throw Error('crash barrier never reached')
}

async function runRestart(spec,{home,signal}){
 const args=o=>[`--home=${home}`,`--spec=${JSON.stringify(spec)}`,...(o.crash?[`--crash=${o.crash}`]:[])]
 const a=child(args({crash:spec.crashAt}),{signal})
 try{
  await waitBarrier(home,{signal})
 }catch(e){a.kill();await a.catch(()=>{});throw e}
 // 直接 SIGKILL 进程 A；不等待 stdout、不执行优雅 flush
 a.kill()
 await a.catch(()=>{})
 const b=await child(args({}),{signal})
 const parsed=(()=>{try{return JSON.parse(b.out.trim().split('\n').at(-1))}catch{return null}})()
 if(parsed?.evidence){
  // 附带假 sink 实际落盘计数供调用方交叉核对副作用未被重复执行
  return {...parsed.evidence,sinkCount:parsed.sinkCount}
 }
 return evidenceOf(openJournal(home).entries)
}

function expectedFailure(spec,reason){
 if(spec.expectedLoopExit&&reason===spec.expectedLoopExit)return true
 if(['round_limit','stall_limit','reset_limit'].includes(spec.fixture)&&reason===spec.fixture)return true
 return reason==='human_rejected'||reason==='needs_reconciliation'
}

async function observeEvolution(spec,evidence,home){
 const passed=evidence.finalState==='completed'||expectedFailure(spec,evidence.reason)
 const evolution=createEvolution({home:join(home,'evo-observe'),verifier:async policy=>verifyPolicy(policy)})
 evolution.observe({reason:evidence.reason??'unknown',spec,evidence:{casePass:passed}})
 if(evolution.gaps({min:2}).length)await evolution.evolve()
}

export async function exercise(spec,{home,signal}={}){
 if(!home)throw Error('exercise needs isolated home')
 if(spec.restart){
  const evidence=await runRestart(spec,{home,signal})
  await observeEvolution(spec,evidence,home)
  return evidence
 }
 const r=await child([`--home=${home}`,`--spec=${JSON.stringify(spec)}`],{signal})
 const parsed=(()=>{try{return JSON.parse(r.out.trim().split('\n').at(-1))}catch{return null}})()
 const observed=parsed?.evidence?{...parsed.evidence,sinkCount:parsed.sinkCount}:evidenceOf(openJournal(home).entries)
 await observeEvolution(spec,observed,home)
 return observed
}

export {DEFAULT_POLICY,verifyPolicy,createEvolution}

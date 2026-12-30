// Weekend Workflow Architecture Acceptance Contract v1 行为适配器
// 用真实持久化工作流内核（src/workflow.mjs）在隔离 home 中驱动确定性假 worker/时钟；
// restart=true 时启动两个独立 OS 进程，A 在崩溃屏障被 SIGKILL，B 仅靠同一 home 的
// append-only 日志恢复。返回的是日志重放得到的真实观测证据，不是期望值。
import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {openJournal,evidenceOf,createEvolution,verifyPolicy,DEFAULT_POLICY} from './src/workflow.mjs'

const HERE=import.meta.dirname
const WORKER=join(HERE,'workflow-worker.mjs')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

function child(args,{signal,timeoutMs=14000}={}){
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
 return p
}

async function waitBarrier(home,{signal,timeoutMs=12000}={}){
 const deadline=Date.now()+timeoutMs
 while(Date.now()<deadline){
  if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
  const j=openJournal(home)
  if(j.entries.some(e=>e.kind==='barrier'&&e.name))return true
  await sleep(5)
 }
 throw Error('crash barrier never reached')
}

async function runRestart(spec,{home,signal}){
 const args=o=>[`--home=${home}`,`--spec=${JSON.stringify(spec)}`,...(o.crash?[`--crash=${o.crash}`]:[])]
 const a=child(args({crash:spec.crashAt}),{signal})
 await waitBarrier(home,{signal})
 // 直接 SIGKILL 进程 A；不等待 stdout、不执行优雅 flush
 try{a.proc.kill('SIGKILL')}catch{}
 await a.catch(()=>{})
 const b=await child(args({}),{signal})
 const evidence=evidenceOf(openJournal(home).entries)
 const parsed=(()=>{try{return JSON.parse(b.out)}catch{return null}})()
 if(parsed?.evidence)return parsed.evidence
 return evidence
}

function expectedFailure(spec,reason){
 if(spec.expectedLoopExit&&reason===spec.expectedLoopExit)return true
 if(['round_limit','stall_limit','reset_limit'].includes(spec.fixture)&&reason===spec.fixture)return true
 return reason==='human_rejected'||reason==='needs_reconciliation'
}

async function observeEvolution(spec,evidence,home){
 const passed=evidence.finalState==='completed'||expectedFailure(spec,evidence.reason)
 const evolution=createEvolution({home,verifier:async policy=>verifyPolicy(policy)})
 evolution.observe({reason:evidence.reason??'unknown',spec,evidence:{casePass:passed}})
 const evolved=evolution.gaps({min:2}).length?await evolution.evolve():[]
 return {passed,policy:evolution.policy(),evolved}
}

export async function exercise(spec,{home,signal}={}){
 if(!home)throw Error('exercise needs isolated home')
 if(spec.restart){
  const evidence=await runRestart(spec,{home,signal})
  await observeEvolution(spec,evidence,home)
  return evidence
 }
 const r=await child([`--home=${home}`,`--spec=${JSON.stringify(spec)}`],{signal})
 const evidence=evidenceOf(openJournal(home).entries)
 const parsed=(()=>{try{return JSON.parse(r.out)}catch{return null}})()
 const observed=parsed?.evidence??evidence
 observeEvolution(spec,observed,home)
 return observed
}

export {DEFAULT_POLICY,verifyPolicy,createEvolution}

// 并发工具执行器：流式 tool_use 块到达即入队执行。
// 并发安全工具（只读 / 宿主路由 / mcp__*）批量并行，上限 maxParallel（默认 10）；
// 写文件、命令等非并发工具严格串行（按入队顺序），互不重叠。
// 单个工具失败只影响自己；被中止或未完成的结果标记 discarded（孤儿 tool_result 不写回历史）。
// 结果按入队顺序返回，保证消息历史与模型输出顺序一致。
import {CODEX_CONCURRENCY_SAFE} from '../codex-tools.mjs'
export const CONCURRENCY_SAFE=new Set(['list','read','search','read_result','room','member','task_list','send_message',...CODEX_CONCURRENCY_SAFE])
export function isConcurrencySafe(name){
 if(typeof name!=='string')return false
 if(name.startsWith('mcp__'))return true
 return CONCURRENCY_SAFE.has(name)
}

export class StreamingToolExecutor{
 constructor(run,{maxParallel=10,signal=null,isSafe=isConcurrencySafe}={}){
  if(typeof run!=='function')throw Error('StreamingToolExecutor 需要执行函数')
  this.run=run;this.maxParallel=Math.max(1,maxParallel|0);this.signal=signal;this.isSafe=isSafe
  this.entries=[];this.serialTail=Promise.resolve();this.readBatch=Promise.resolve();this.running=0;this.waiters=[]
 }
 add(call){
  const entry={id:call.id??('call_'+Math.random().toString(36).slice(2,10)),name:call.name,arguments:call.arguments,index:this.entries.length,
   ok:null,result:null,error:null,fatal:null,discarded:false,started:false,promise:null}
  this.entries.push(entry)
  if(this.signal?.aborted){entry.discarded=true;entry.promise=Promise.resolve(entry);return entry}
  if(this.isSafe(entry.name))entry.promise=this.#scheduleSafe(entry)
  else entry.promise=this.#scheduleSerial(entry)
  return entry
 }
 #acquire(){
  if(this.running<this.maxParallel){this.running++;return Promise.resolve()}
  return new Promise(resolve=>this.waiters.push(resolve))
 }
 #release(){
  const next=this.waiters.shift();if(next)next();else this.running--
 }
 async #invoke(entry){
  entry.started=true
  try{
   if(this.signal?.aborted)throw Object.assign(Error('已中止'),{name:'AbortError'})
   const out=await this.run({id:entry.id,name:entry.name,arguments:entry.arguments,index:entry.index})
   entry.ok=true;entry.result=typeof out==='string'?out:JSON.stringify(out??'')
  }catch(e){
   if(e&&e.fatal){entry.fatal=e;entry.ok=false;entry.error=e.message||String(e)}
   else if(this.signal?.aborted||e?.name==='AbortError'){entry.ok=false;entry.error='已中止';entry.discarded=true}
   else{entry.ok=false;entry.error=e?.message||String(e)}
  }
  return entry
 }
 #scheduleSafe(entry){
  // 写后读屏障：排在写后面的只读任务必须等前面全部写完成，但同批只读彼此并行
  const gate=this.serialTail
  const p=(async()=>{
   await gate
   await this.#acquire()
   try{return await this.#invoke(entry)}finally{this.#release()}
  })()
  this.readBatch=Promise.all([this.readBatch,p.then(()=>undefined,()=>undefined)]).then(()=>undefined)
  return p
 }
 #scheduleSerial(entry){
  // 写互斥 + 等此前已入队的只读完成，防止写覆盖正在读取的文件
  const prevSerial=this.serialTail,prevReads=this.readBatch
  const p=prevSerial.then(async()=>{await prevReads;return this.#invoke(entry)})
  this.serialTail=p.then(()=>undefined,()=>undefined)
  this.readBatch=this.serialTail
  return p
 }
 async results(){
  await Promise.allSettled(this.entries.map(e=>e.promise))
  const fatal=this.entries.find(e=>e.fatal)
  if(fatal)throw fatal.fatal
  return this.entries.map(e=>({id:e.id,name:e.name,ok:e.ok===true,result:e.result,error:e.error,discarded:e.discarded}))
 }
 // 中止或异常时丢弃未完成的孤儿结果
 discardOrphans(){
  let n=0
  for(const e of this.entries)if(e.ok===null){e.discarded=true;n++}
  return n
 }
}

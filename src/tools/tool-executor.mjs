// 并发工具执行器：流式 tool_use 块到达即入队执行。
// 并发安全工具（纯只读查询）批量并行，上限 maxParallel（默认 10）；
// 写文件、命令、发消息、改房间成员、MCP 外部调用等非纯只读工具严格串行（按入队顺序），互不重叠。
// 单个普通工具失败只影响自己；遇到致命错误或中止时，尚未启动的后续串行写任务直接取消，不再落地副作用。
// 结果按入队顺序返回，保证消息历史与模型输出顺序一致。
import {CODEX_CONCURRENCY_SAFE} from './codex-tools.mjs'
export const CONCURRENCY_SAFE=new Set(['list','read','search','glob','read_result','task_list',...CODEX_CONCURRENCY_SAFE])
export function isConcurrencySafe(name){
 if(typeof name!=='string')return false
 // MCP 工具可能带写文件/执行副作用且 schema 未强制只读标注，默认走串行链（安全优先，P1-29）
 if(name.startsWith('mcp__'))return false
 return CONCURRENCY_SAFE.has(name)
}

export class StreamingToolExecutor{
 constructor(run,{maxParallel=10,signal=null,isSafe=isConcurrencySafe}={}){
  if(typeof run!=='function')throw Error('StreamingToolExecutor 需要执行函数')
  this.run=run;this.maxParallel=Math.max(1,maxParallel|0);this.signal=signal;this.isSafe=isSafe
  this.entries=[];this.serialTail=Promise.resolve();this.readBatch=Promise.resolve();this.running=0;this.waiters=[]
  // aborting=true 后不再启动任何尚未开始的工具（中止、致命错误或用户拒绝后续批次触发）
  this.aborting=!!signal?.aborted
  this.haltReason='已中止'
 }
 add(call){
  const entry={id:call.id??('call_'+Math.random().toString(36).slice(2,10)),name:call.name,arguments:call.arguments,index:this.entries.length,
   ok:null,result:null,error:null,fatal:null,discarded:false,started:false,promise:null}
  this.entries.push(entry)
  if(this.signal?.aborted||this.aborting){entry.ok=false;entry.error='已中止';entry.discarded=true;entry.promise=Promise.resolve(entry);return entry}
  if(this.isSafe(entry.name))entry.promise=this.#scheduleSafe(entry)
  else entry.promise=this.#scheduleSerial(entry)
  return entry
 }
 #shouldSkip(){
  return this.aborting||!!this.signal?.aborted
 }
 #acquire(){
  if(this.running<this.maxParallel){this.running++;return Promise.resolve()}
  return new Promise(resolve=>this.waiters.push(resolve))
 }
 #release(){
  const next=this.waiters.shift();if(next)next();else this.running--
 }
 async #invoke(entry){
  if(this.#shouldSkip()){entry.ok=false;entry.error='已中止';entry.discarded=true;return entry}
  entry.started=true
  try{
   if(this.signal?.aborted)throw Object.assign(Error('已中止'),{name:'AbortError'})
   const out=await this.run({id:entry.id,name:entry.name,arguments:entry.arguments,index:entry.index})
   entry.ok=true;entry.result=typeof out==='string'?out:JSON.stringify(out??'')
  }catch(e){
   if(e&&e.fatal){entry.fatal=e;entry.ok=false;entry.error=e.message||String(e);this.aborting=true}
   else if(this.signal?.aborted||e?.name==='AbortError'){entry.ok=false;entry.error='已中止';entry.discarded=true;if(this.signal?.aborted)this.aborting=true}
   else{entry.ok=false;entry.error=e?.message||String(e)}
  }
  return entry
 }
 #markSkipped(entry){entry.ok=false;entry.error=this.haltReason||'已中止';entry.discarded=true;return entry}
 // 非致命地截停本批次尚未启动的排队工具（如用户拒绝了其中一次写入）：已完成的保留结果，未启动的标记取消
 halt(reason='前一操作被拒绝，后续未启动操作已取消'){
  this.aborting=true
  if(reason)this.haltReason=reason
  let n=0
  for(const e of this.entries)if(e.ok===null&&!e.started){e.discarded=true;e.error=this.haltReason;n++}
  return n
 }
 #scheduleSafe(entry){
  // 写后读屏障：排在写后面的只读任务必须等前面全部写完成，但同批只读彼此并行
  const gate=this.serialTail
  const p=(async()=>{
   await gate
   if(this.#shouldSkip())return this.#markSkipped(entry)
   await this.#acquire()
   try{return await this.#invoke(entry)}finally{this.#release()}
  })()
  this.readBatch=Promise.all([this.readBatch,p.then(()=>undefined,()=>undefined)]).then(()=>undefined)
  return p
 }
 #scheduleSerial(entry){
  // 写互斥 + 等此前已入队的只读完成，防止写覆盖正在读取的文件；
  // 关键：前一环完成后先检查是否已中止/致命失败，一旦终止绝不继续执行后面排队的写操作（P1-9）。
  const prevSerial=this.serialTail,prevReads=this.readBatch
  const p=prevSerial.then(async()=>{await prevReads;if(this.#shouldSkip())return this.#markSkipped(entry);return this.#invoke(entry)})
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
 // 中止或异常时立即丢弃未完成的孤儿结果，并阻止所有尚未启动的排队任务继续执行副作用
 discardOrphans(){
  this.aborting=true
  let n=0
  for(const e of this.entries)if(e.ok===null){e.discarded=true;if(e.error===null)e.error=this.haltReason||'已中止';n++}
  return n
 }
}

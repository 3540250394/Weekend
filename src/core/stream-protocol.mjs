// 统一流式事件层：把不同供应商的 SSE / NDJSON 归一成同一组事件，上层只认事件不认协议。
// 事件序列：start → block_start → delta* → block_stop → ... → message_delta → message_stop
// 内容块类型：text（正文）/ thinking（思考，不推送给用户）/ tool_use（工具参数增量拼接）。
// 停滞 30s 被动记录，空闲 45s 主动中断切非流式：上游发 headers 后一包都不回就是卡死，别让用户干等 3 分钟；阈值可用 WK_STREAM_STALL_MS / WK_STREAM_IDLE_TIMEOUT_MS 覆盖。
import {setTimeout as delay} from 'node:timers/promises'
export const STALL_THRESHOLD_MS=+(process.env.WK_STREAM_STALL_MS||30000)||30000
export const STREAM_IDLE_TIMEOUT_MS=+(process.env.WK_STREAM_IDLE_TIMEOUT_MS||45000)||45000
// 单次回答正文字符上限：长文要一口气写几万字，不设 64K 的小闸
export const MAX_ANSWER_CHARS=+(process.env.WK_MAX_ANSWER_CHARS||600000)||600000

export function monitor({onStall=()=>{},onIdle=()=>{},stallMs=STALL_THRESHOLD_MS,idleMs=STREAM_IDLE_TIMEOUT_MS,now=Date.now}={}){
 const started=now();let last=null,firstEventMs=null,stallCount=0,totalStallTime=0,timer=null,stopped=false,armedAt=-1e9
 // 定时器回调按真实最后活跃时间校准，避免高频 token 下每帧 clearTimeout/setTimeout 造成事件循环抖动
 function arm(){
  if(stopped)return
  const t=now()
  if(timer&&t-armedAt<200)return
  if(timer)clearTimeout(timer)
  armedAt=t
  const schedule=()=>{
   timer=setTimeout(()=>{
    if(stopped)return
    const idleFor=now()-Math.max(armedAt,last??0)
    if(idleFor>=idleMs-5)onIdle({idleMs,stallCount,totalStallTime})
    else schedule()
   },Math.max(50,idleMs))
   timer.unref?.()
  }
  schedule()
 }
 function touch(){
  const t=now(),gap=last===null?t-started:t-last;last=t
  if(firstEventMs===null)firstEventMs=gap
  if(gap>stallMs){stallCount++;totalStallTime+=gap;onStall({gapMs:gap,stallCount,totalStallTime})}
  arm();return gap
 }
 function stop(){stopped=true;if(timer){clearTimeout(timer);timer=null}}
 // 只在拿到响应体、开始读流时由调用方 arm()；连接与重试阶段不误判空闲
 return {touch,arm,stop,stats:()=>({stallCount,totalStallTime,firstEventMs,elapsedMs:now()-started})}
}
// 结束原因分类：纯函数，供恢复路径共用。
export function classifyStop(reason){
 if(!reason)return null
 if(reason==='stop'||reason==='tool_calls')return null
 if(reason==='length'||reason==='max_tokens')return '模型输出被 max_tokens 截断，调高 WK_MAX_TOKENS'
 if(reason==='model_context_window_exceeded')return '上下文窗口超限，先压缩对话历史或调小 WK_WINDOW_TOKENS'
 return '模型输出未正常结束：'+reason
}
// 带指数退避的请求重试：429 限流与 5xx 才重试，4xx 参数错误直接抛，交给上层降级。
export async function withRetry(post,{retries=+(process.env.WK_STREAM_RETRIES||2)||2,signal,onRetry=()=>{}}={}){
 for(let i=0;;i++){
  signal?.throwIfAborted()
  const response=await post()
  if(response.ok||i>=retries||![429,500,502,503,504].includes(response.status))return response
  await response.body?.cancel()
  onRetry({status:response.status,attempt:i+1})
  await delay(500*2**i,undefined,{signal})
 }
}

// OpenAI 兼容 SSE → 统一事件。state 显式持有，便于流式增量解析。
// 直接返回可迭代数组而非嵌套生成器：普通正文 token 路径零额外生成器分配。
export function openAIFrameEvents(line,state){
 if(!line.startsWith('data:'))return EMPTY
 // [DONE] 统一收尾：message_stop 只发一次，并携带最终累计到的 usage（包含独立尾帧的用量）
 const data=line.slice(5).trim(),out=[]
 if(data==='[DONE]'){
  pushCloseBlocks(state,out)
  if(!state.ended){state.ended=true;out.push({type:'message_stop',usage:state.usage??null})}
  return out
 }
 let ev;try{ev=JSON.parse(data)}catch{throw Error('模型响应格式错误')}
 if(ev.error)throw Error('模型服务返回错误')
 // finish_reason 已到、流尚未收到 [DONE]：后续若再来帧，仅处理携带 usage 的统计尾帧，忽略正文噪音
 if(state.ended)return out
 const choice=ev.choices?.[0],delta=choice?.delta||{}
 if(ev.usage)state.usage=ev.usage
 if(!state.started){state.started=true;state.model=ev.model??state.model;out.push({type:'start',model:state.model,usage:state.usage})}
 const think=delta.reasoning_content||delta.reasoning
 if(think){
  openBlock(state,'thinking','thinking',out)
  yieldPush(out,{type:'delta',index:state.blocks.get('thinking').index,kind:'thinking_delta',value:think})
 }
 if(delta.content){
  closeKind(state,'tool',out)
  openBlock(state,'text','text',out)
  out.push({type:'delta',index:state.blocks.get('text').index,kind:'text_delta',value:delta.content})
 }
 if(Array.isArray(delta.tool_calls)&&delta.tool_calls.length){
  closeKind(state,'content',out)
  for(let i=0;i<delta.tool_calls.length;i++){
   const tc=delta.tool_calls[i],key='tool:'+(tc.index??i)
   openBlock(state,key,'tool_use',out,{id:tc.id,name:tc.function?.name})
   const v=tc.function?.arguments
   if(v)out.push({type:'delta',index:state.blocks.get(key).index,kind:'input_json_delta',value:v})
  }
 }
 const finish=choice?.finish_reason
 if(finish&&!state.finishSeen){
  // finish_reason 只代表生成结束，不代表 SSE 流结束：不能在这里置 ended 或发 message_stop，
  // 否则网关随后按 include_usage 发来的 choices:[] 独立 usage 尾帧会被吞掉（审计 #23）。
  pushCloseBlocks(state,out)
  state.finishSeen=true;state.stopReason=finish
  out.push({type:'message_delta',stopReason:finish,usage:state.usage})
 }else if(!choice&&ev.usage){
  // 独立 usage 尾帧（choices:[] 带 usage）：立即用 message_delta 把最新用量推给上层记账/校准
  out.push({type:'message_delta',stopReason:state.stopReason??null,usage:state.usage,usageOnly:true})
 }
 return out
}
const EMPTY=[]
function yieldPush(out,ev){out.push(ev)}
function openBlock(state,key,block,out,extra){
 if(state.blocks.has(key))return
 const index=state.seq++
 state.blocks.set(key,{index,block,...extra})
 if(key.startsWith('tool:'))state.toolCount=(state.toolCount||0)+1;else state.otherCount=(state.otherCount||0)+1
 out.push({type:'block_start',index,block,...extra})
}
function pushCloseBlocks(state,out){
 for(const [key,b] of [...state.blocks]){state.blocks.delete(key);out.push({type:'block_stop',index:b.index,block:b.block})}
 state.toolCount=0;state.otherCount=0
}
function closeKind(state,kind,out){
 if(kind==='tool'){if(!state.toolCount)return;state.toolCount=0}
 else{if(!state.otherCount)return;state.otherCount=0}
 for(const [k,b] of [...state.blocks]){
  if(kind==='tool'?k.startsWith('tool:'):!k.startsWith('tool:')){state.blocks.delete(k);out.push({type:'block_stop',index:b.index,block:b.block})}
 }
}
export function newStreamState(){return {blocks:new Map(),seq:0,started:false,ended:false,finishSeen:false,stopReason:null,usage:null,model:null,toolCount:0,otherCount:0}}
// 流 EOF 兜底关闭：部分网关在 finish_reason + usage 后直接关连接、不发 [DONE]，确保 message_stop 恰好一次
export function closeStreamOnEof(state){
 const out=[]
 pushCloseBlocks(state,out)
 if(!state.ended){state.ended=true;out.push({type:'message_stop',usage:state.usage??null})}
 return out
}

// 逐行读 SSE：直接读底层流 + TextDecoder（省掉 TextDecoderStream 管道拷贝），主动中断与帧长上限保持不变。
export async function* sseLines(body,{mon,signal}={}){
 const reader=body.getReader(),decoder=new TextDecoder('utf-8')
 let onAbort=null,aborted=false
 const waitAbort=new Promise((_,reject)=>{
  onAbort=()=>{aborted=true;try{reader.cancel().catch(()=>{})}catch{};reject(Object.assign(Error('流式空闲超时'),{code:'STREAM_IDLE'}))}
  if(signal?.aborted){queueMicrotask(onAbort);return}
  signal?.addEventListener('abort',onAbort,{once:true})
 })
 if(signal?.aborted){signal.removeEventListener('abort',onAbort);throw Object.assign(Error('流式空闲超时'),{code:'STREAM_IDLE'})}
 let buf=''
 try{
  for(;;){
   if(aborted)throw Object.assign(Error('流式空闲超时'),{code:'STREAM_IDLE'})
   const {done,value}=await Promise.race([reader.read(),waitAbort])
   if(done)break
   if(value&&value.length)buf+=decoder.decode(value,{stream:true})
   mon?.touch()
   let start=0,idx
   while((idx=buf.indexOf('\n',start))>=0){
    yield buf.slice(start,idx)
    start=idx+1
   }
   buf=start?buf.slice(start):buf
   if(buf.length>1048576)throw Error('响应帧超长')
  }
  buf+=decoder.decode()
 }finally{
  if(onAbort)signal?.removeEventListener('abort',onAbort)
  try{reader.releaseLock()}catch{}
  try{await reader.cancel()}catch{}
 }
 if(buf)yield buf
}
// 消费统一事件：正文逐字回调（打字机），思考内容只累计，工具参数增量拼接。
// 同步回调不再每 token 强制 await 微任务让出，20k token 可省下上万次微任务切换。
export async function consumeStream(events,{onText=()=>{},onToolArgs=()=>{},onEvent=()=>{}}={}){
 const acc={text:'',thinking:'',toolCalls:[],usage:null,stopReason:null,messages:[]},byIndex=new Map()
 for await(const ev of events){
  onEvent(ev)
  if(ev.type==='start')acc.usage=ev.usage
  else if(ev.type==='block_start'&&ev.block==='tool_use'){
   byIndex.set(ev.index,acc.toolCalls.length)
   acc.toolCalls.push({id:ev.id,name:ev.name,arguments:''})
  }else if(ev.type==='delta'){
   if(ev.kind==='text_delta'){acc.text+=ev.value;if(acc.text.length>MAX_ANSWER_CHARS)throw Error('回答超长');const r=onText(ev.value);if(r&&typeof r.then==='function')await r}
   else if(ev.kind==='thinking_delta')acc.thinking+=ev.value
   else if(ev.kind==='input_json_delta'){
    const pos=byIndex.get(ev.index);if(pos===undefined)continue
    const t=acc.toolCalls[pos];t.arguments+=ev.value;const r=onToolArgs(t,ev.value);if(r&&typeof r.then==='function')await r
   }
  }else if(ev.type==='block_stop')acc.messages.push({block:ev.block,index:ev.index})
  else if(ev.type==='message_delta'){if(ev.stopReason)acc.stopReason=ev.stopReason;acc.usage=ev.usage??acc.usage}
  else if(ev.type==='message_stop'){acc.usage=ev.usage??acc.usage}
 }
 return acc
}

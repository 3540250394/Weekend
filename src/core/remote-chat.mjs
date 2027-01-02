// 远程通道：思考等级 + 统一流式事件状态机 + 重试 + 空闲看门狗 + 非流式降级。
// 上层（agent-loop / studio）只接收统一的 start/block_start/delta/block_stop/message_delta/message_stop 事件。
// WK_REASONING 默认 high；WK_MAX_TOKENS 默认 16384；WK_STREAM_IDLE_TIMEOUT_MS 默认 45000。
import {monitor,withRetry,classifyStop,openAIFrameEvents,newStreamState,closeStreamOnEof,sseLines,consumeStream} from './stream-protocol.mjs'
export function remoteChat(model,base,key,options={}){
 const endpoint=new URL(String(base).replace(/\/+$/,'')+'/chat/completions')
 // model 支持传函数：每次请求现取（/model 切换后同一个实例立刻用新模型，不必重建）
 const current=()=>typeof model==='function'?String(model()||''):String(model||'')
 const loopbackOk=options.allowLoopbackHttp===true&&endpoint.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)
 if((endpoint.protocol!=='https:'&&!loopbackOk)||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!key)throw Error('模型配置无效')
 // 思考等级与输出上限每次请求现读（options 未显式锁死时跟随 env），不再把创建时快照固化给群成员实例（审计 #27）
 const effortOf=()=>options.reasoningEffort!==undefined?options.reasoningEffort:(process.env.WK_REASONING??'high')
 const maxTokensOf=()=>{const v=Number(options.maxTokens??process.env.WK_MAX_TOKENS??16384);return Number.isFinite(v)&&v>0?v:16384}
 const thinkingOf=()=>{
  const effort=effortOf(),maxTokens=maxTokensOf()
  return {...(effort&&effort!=='off'?{reasoning_effort:effort}:{}),...(Number.isFinite(maxTokens)&&maxTokens>0?{max_tokens:maxTokens}:{})}
 }
 const subCache=new Map() // forModel 实例缓存：避免群成员每次发言重复 new 闭包
 async function generate(messages,signal,onText=()=>{},req={}){
  const onEvent=typeof req.onEvent==='function'?req.onEvent:()=>{}
  const ctrl=new AbortController()
  const combined=signal?AbortSignal.any([signal,ctrl.signal]):ctrl.signal
  const firstByteTimeoutMs=Number(options.firstByteTimeoutMs??process.env.WK_RESPONSE_TIMEOUT_MS??45000)||45000
  const nonStreamTimeoutMs=Number(options.nonStreamTimeoutMs??process.env.WK_NONSTREAM_TIMEOUT_MS??180000)||180000
  let response,idleFired=false
  const mon=monitor({
   ...(Number(options.streamIdleTimeoutMs)>0?{idleMs:Number(options.streamIdleTimeoutMs)}:{}),
   onStall:info=>onEvent({type:'stall',...info}),
   onIdle:info=>{
    idleFired=true;onEvent({type:'idle',...info})
    ctrl.abort(Object.assign(Error('流式空闲超时'),{code:'STREAM_IDLE'}))
    Promise.resolve().then(()=>response?.body?.cancel()).catch(()=>{})
   }
  })
  const fromNonStream=async r=>{
   if(!r.ok){await r.body?.cancel();throw Error('模型服务 HTTP '+r.status)}
   const j=await r.json(),choice=j.choices?.[0]||{},m=choice.message||{}
   const tcs=Array.isArray(m.tool_calls)?m.tool_calls.map(t=>({id:t.id,name:t.function?.name,arguments:t.function?.arguments??''})):[]
   if(m.content)await onText(m.content)
   return {text:m.content||'',thinking:'',toolCalls:tcs,usage:j.usage??null,stopReason:choice.finish_reason,messages:[]}
  }
  try{
  const extra={...thinkingOf(),...(Number.isFinite(req.maxOutputTokens)&&req.maxOutputTokens>0?{max_tokens:req.maxOutputTokens}:{}),...(Array.isArray(req.tools)&&req.tools.length?{tools:req.tools}:{})}
  // effectiveExtra 记录当前真正可用的请求附加参数；400/422 降级只剥 reasoning_effort，绝不把 tools / max_tokens 一起丢光（审计 #24）
  let effectiveExtra={...extra}
  const post=(add,stream,sig=combined,timeoutMs=firstByteTimeoutMs)=>{
   const tctrl=new AbortController()
   let timedOut=false
   const timer=setTimeout(()=>{timedOut=true;tctrl.abort()},timeoutMs)
   timer.unref?.()
   const sig2=sig?AbortSignal.any([sig,tctrl.signal]):tctrl.signal
   return fetch(endpoint,{method:'POST',redirect:'error',signal:sig2,headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({model:current(),messages,stream,
    // 主动请求 include_usage：并要求流式状态机在独立 usage 尾帧到达后再结算 message_stop
    ...(stream?{stream_options:{include_usage:true}}:{}),...add})})
    .catch(e=>{
     if(timedOut&&!sig?.aborted)throw Object.assign(Error(`${stream?'流式':'非流式'}请求 ${Math.round(timeoutMs/1000)}s 没回响应`),{code:'MODEL_TIMEOUT'})
     throw e
    }).finally(()=>clearTimeout(timer))
  }
  const request=(add,stream,sig,timeoutMs=firstByteTimeoutMs)=>withRetry(()=>post(add,stream,sig??combined,timeoutMs),{signal:sig||combined,onRetry:info=>onEvent({type:'retry',...info})})
  let headerTimeoutErr=null
  try{response=await request(effectiveExtra,true,combined,firstByteTimeoutMs)}
  catch(e){if(e?.code==='MODEL_TIMEOUT'&&!combined.aborted)headerTimeoutErr=e;else throw e}
  if(headerTimeoutErr){
   // 上游连响应头都不回：别原地干等，直接换非流式新开一枪（保留 tools / max_tokens）。
   onEvent({type:'fallback',reason:headerTimeoutErr.message})
   const fallbackSig=signal??new AbortController().signal
   const r=await request(effectiveExtra,false,fallbackSig,nonStreamTimeoutMs)
   const acc=await fromNonStream(r)
   const stopError=classifyStop(acc.stopReason)
   if(stopError){const err=Error(stopError);err.partial=acc.text;err.stopReason=acc.stopReason;if(acc.stopReason==='length'||acc.stopReason==='max_tokens')err.code='MAX_OUTPUT_TOKENS';else if(acc.stopReason==='model_context_window_exceeded')err.code='CONTEXT_TOO_LONG';throw err}
   if(!acc.text.trim()&&!acc.toolCalls.length)throw Error('模型断流或未返回正文')
   generate.lastUsage=acc.usage
   generate.lastStream={...mon.stats(),blocks:0,stopReason:acc.stopReason,didFallBackToNonStreaming:true,toolCalls:acc.toolCalls.length}
   return req.meta?{content:acc.text,toolCalls:acc.toolCalls.length?acc.toolCalls:null,usage:acc.usage,model:current()}:acc.text
  }
  if(!response.ok){
   let detail=''
   try{detail=(await response.text()).slice(0,600)}catch{}
   // 上下文超限是请求本身太大，换参数重试没用，直接带服务端原始说明识别为 CONTEXT_TOO_LONG
   const ctxMsg=/context[_\s-]*(length|window)|prompt.{0,12}too long|too many tokens|maximum context|token.{0,16}(limit|exceed)/i.test(detail)
   // 供应商不认 reasoning_effort 返回 400/422：只剥 reasoning_effort 重试，保留 tools 与 max_tokens
   if([400,422].includes(response.status)&&effectiveExtra.reasoning_effort&&!ctxMsg){
    const stripped={...effectiveExtra};delete stripped.reasoning_effort
    response=await request(stripped,true)
    if(response.ok)effectiveExtra=stripped
    if(!response.ok){detail='';try{detail=(await response.text()).slice(0,600)}catch{}}
   }
   if(!response.ok){
    const st=response.status
    const clean=detail.replace(/\s+/g,' ').trim()
    // 预扣费失败：网关会先按「输入 + max_tokens 全额输出」预留额度，余额不够就直接 403。
    // 这不是模型坏了、也不是涨价，必须说人话，否则用户只会看到一串 HTTP 403 加英文 JSON。
    const quota=/预扣|额度|balance|insufficient|quota|credit/i.test(clean)
    const need=(clean.match(/需要预扣费额度[:：]?\s*[＄$]?([\d.]+)/)||[])[1]||''
    const left=(clean.match(/(?:剩余额度|balance)[:：]?\s*[＄$]?([\d.]+)/)||[])[1]||''
    if(st===403&&quota){
     const err=Error('额度不够：网关先按「输入 + 最大输出」预扣，余额不足就拒绝（不是模型坏了，也不是涨价）'+(need?`\n预扣需要 $${need}`:'')+(left?`，余额 $${left}`:'')+'\n办法：换便宜模型 /model deepseek-v4.1-flash-1214 --temp · 或把 WK_MAX_TOKENS 调小（默认 16384，输出单价贵的模型光预扣就要几毛）')
     err.code='INSUFFICIENT_BALANCE';err.status=st;err.detail=clean;err.need=need;err.left=left
     throw err
    }
    const err=Error('模型服务 HTTP '+st+(clean?'：'+clean.slice(0,240):''))
    if(st===413||ctxMsg)err.code='CONTEXT_TOO_LONG'
    else if(st===429||st===529)err.code='OVERLOADED'
    err.status=st;err.detail=clean;throw err
   }
  }
  let acc,fellBack=false
  mon.arm() // 看门狗只看读流阶段
  try{
   const state=newStreamState()
   async function* events(){
    for await(const line of sseLines(response.body,{mon,signal:combined})){
     if(line.startsWith('data:'))yield* openAIFrameEvents(line,state)
    }
    // 网关见过 finish_reason 但未发 [DONE] 就 EOF 时，补齐带 usage 的 message_stop；未见 finish_reason 则交断流兜底处理
    if(state.finishSeen)yield* closeStreamOnEof(state)
   }
   acc=await consumeStream(events(),{
    onText,
    onToolArgs:(t,v)=>onEvent({type:'tool_arg',name:t.name,preview:t.arguments.slice(0,120),delta:v}),
    onEvent
   })
   if(idleFired)throw Object.assign(Error('流式空闲超时'),{code:'STREAM_IDLE'})
   if(!acc.stopReason&&!combined.aborted)throw Error('模型断流，未完成') // EOF 但未见 finish_reason：走非流式兜底
  }catch(e){
   // 流断了才降级：一次性拿完整响应，不冒充流式（用户主动 abort 绝不降级重发）
   const netDrop=e?.code==='ECONNRESET'||e?.cause?.code==='ECONNRESET'||e?.code==='UND_ERR_SOCKET'||e?.message==='terminated'
   if(!(e.code==='STREAM_IDLE'||combined.aborted&&ctrl.signal.aborted||e.message==='模型断流，未完成'||netDrop&&!signal?.aborted))throw e
   mon.stop();onEvent({type:'fallback',reason:e.message})
   // 非流式兜底同样保留 tools 与 max_tokens（沿用本次已验证可用的 effectiveExtra），绝不裸聊（审计 #24）
   const r=await request(effectiveExtra,false,signal??new AbortController().signal,nonStreamTimeoutMs)
   if(!r.ok){await r.body?.cancel();throw Error('模型服务 HTTP '+r.status)}
   const j=await r.json(),choice=j.choices?.[0]||{},m=choice.message||{}
   const tcs=Array.isArray(m.tool_calls)?m.tool_calls.map(t=>({id:t.id,name:t.function?.name,arguments:t.function?.arguments??''})):[]
   if(m.content)await onText(m.content)
   acc={text:m.content||'',thinking:'',toolCalls:tcs,usage:j.usage??null,stopReason:choice.finish_reason,messages:[]}
   fellBack=true
  }finally{mon.stop()}
  const stopError=classifyStop(acc.stopReason)
  if(stopError){
   const err=Error(stopError);err.partial=acc.text;err.stopReason=acc.stopReason
   if(acc.stopReason==='length'||acc.stopReason==='max_tokens')err.code='MAX_OUTPUT_TOKENS'
   else if(acc.stopReason==='model_context_window_exceeded')err.code='CONTEXT_TOO_LONG'
   throw err
  }
  if(!acc.text.trim()&&!acc.toolCalls.length)throw Error('模型断流或未返回正文')
  generate.lastUsage=acc.usage
  generate.lastStream={...mon.stats(),blocks:acc.messages.length,stopReason:acc.stopReason,didFallBackToNonStreaming:fellBack,toolCalls:acc.toolCalls.length}
  return req.meta?{content:acc.text,toolCalls:acc.toolCalls.length?acc.toolCalls:null,usage:acc.usage,model:current()}:acc.text
  }finally{mon.stop()}
 }
 // 列模型：GET {base}/models（OpenAI 兼容），失败带状态码让人一眼看出是 key 还是额度
 async function listModels(){
  const r=await fetch(new URL(String(base).replace(/\/+$/,'')+'/models'),{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+key}})
  if(!r.ok){let d='';try{d=(await r.text()).slice(0,200)}catch{};throw Error('列模型 HTTP '+r.status+(d?'：'+d.replace(/\s+/g,' ').slice(0,120):''))}
  const j=await r.json(),arr=Array.isArray(j?.data)?j.data:Array.isArray(j?.models)?j.models:[]
  return arr.map(x=>String(x?.id||x?.name||'')).filter(Boolean)
 }
 const api=Object.assign(generate,{nativeTools:true,remote:true,baseUrl:String(base).replace(/\/+$/,''),capabilities:{stream:true,tools:true,cancel:true},listModels,
  // 同一个 base/key 绑到另一个模型名时走缓存实例；name 为函数时每次新建包装以保留动态语义
  forModel:next=>{
   if(typeof next==='function')return remoteChat(next,base,key,options)
   const k=String(next||'')
   if(subCache.has(k))return subCache.get(k)
   const inst=remoteChat(next,base,key,options)
   subCache.set(k,inst)
   return inst
  }})
 Object.defineProperty(api,'model',{enumerable:true,get:current})
 Object.defineProperties(api,{
  reasoningEffort:{enumerable:true,get:effortOf},
  maxTokens:{enumerable:true,get:maxTokensOf},
 })
 return api
}

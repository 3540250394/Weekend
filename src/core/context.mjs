// 统一上下文构建：唯一入口，覆盖普通聊天、工具回传、群成员、长文与恢复路径。
// 顺序：权限/作用域过滤 → 检索 → 预算 → 压缩 → 交给 provider。
// 分层：PIN 原文固定；KEEP 优先原文；SUMMARY 摘要带来源；INDEX 只留检索指针；RELOAD 按版本取回；DROP 仅移出本次上下文，不删历史。
// 估算：CJK/emoji 约 1 字≈1 token，ASCII 约 4 字符≈1 token；保守上界估算，不是精确 tokenizer，也不把字节当 token。
// 窗口/输出预留默认值：远程模型窗口远大于本地 Ollama，不能拿 16384 一刀切；显式环境变量与 /settings 永远优先。
export const REMOTE_DEFAULT_WINDOW=128000
export const LOCAL_DEFAULT_WINDOW=16384
export function defaultWindowTokens(env=process.env){
 const n=Number(env.WK_WINDOW_TOKENS||env.WK_CONTEXT_WINDOW||0)
 if(Number.isFinite(n)&&n>0)return Math.floor(n)
 return env.WK_REMOTE==='1'?REMOTE_DEFAULT_WINDOW:LOCAL_DEFAULT_WINDOW
}
export function defaultOutputReserve(env=process.env,windowTokens=defaultWindowTokens(env)){
 if(env.WK_REMOTE!=='1')return 1024
 const maxOut=Number(env.WK_MAX_TOKENS||16384)||16384
 // 请求里实际带了 max_tokens=16384：输入+输出必须一起放进窗口，不能只留 1024 装样子
 return Math.max(1024,Math.min(maxOut,Math.floor(windowTokens*0.25)))
}
export const DEFAULT_CONTEXT={enabled:true,triggerPct:80,targetPct:60,recentTurns:4,windowTokens:defaultWindowTokens(),outputReserve:defaultOutputReserve(),toolReserve:512,safety:256,autoCompact:true,autoCompactPct:80,compactInstruction:'',
 // 每轮发送软上限：窗口 12.8 万不等于可以每轮塞 13 万，聊天一轮一毛五纯属冤枉钱。
 // 6.4 万够日常对话和中等任务；干长活时临时 /settings 调到 120000 或设 0 关掉。
 softCapTokens:+(process.env.WK_SOFT_CAP_TOKENS??64000)||0}
export const LAYERS=['PIN','KEEP','SUMMARY','INDEX','RELOAD','DROP']
const tokStrCache=new Map(),msgTokCache=new WeakMap()
export function estimateTokens(text){
 if(!text)return 0
 const s=String(text)
 const hit=tokStrCache.get(s)
 if(hit!==undefined)return hit
 let extra=0,other=0,i=0
 const n=s.length
 while(i<n){
  const c=s.charCodeAt(i)
  let cp=c,step=1
  if(c>=0xD800&&c<=0xDBFF&&i+1<n){const c2=s.charCodeAt(i+1);if(c2>=0xDC00&&c2<=0xDFFF){cp=((c-0xD800)<<10)+(c2-0xDC00)+0x10000;step=2}}
  if((cp>=0x2e80&&cp<=0x9fff)||(cp>=0xf900&&cp<=0xfaff)||(cp>=0xff00&&cp<=0xffef)||(cp>=0x20000&&cp<=0x2fa1f)||(cp>=0x3000&&cp<=0x303f)||(cp>=0x1f300&&cp<=0x1faff))extra++
  else other++
  i+=step
 }
 const r=Math.ceil(extra+other/4)
 if(s.length<=32768){if(tokStrCache.size>=4096)tokStrCache.clear();tokStrCache.set(s,r)}
 return r
}
// 多模态 content（[{type:'text'|'image_url',...}]）：文本块按字数估，图片块按约 1200 tokens 保守估
export function contentPlainText(c){
 if(typeof c==='string')return c
 if(Array.isArray(c))return c.map(b=>b?.type==='image_url'?'[图片]':(typeof b?.text==='string'?b.text:'')).filter(Boolean).join('\n')
 return String(c??'')
}
function contentTokens(c){
 if(!Array.isArray(c))return estimateTokens(c||'')
 let n=0
 for(const b of c){
  if(b?.type==='image_url')n+=1200
  else if(typeof b?.text==='string')n+=estimateTokens(b.text)
  else if(b)n+=estimateTokens(JSON.stringify(b))
 }
 return n
}
export function estimateMessages(messages){
 let total=0
 for(const m of messages){
  if(m&&typeof m==='object'){
   const hit=msgTokCache.get(m)
   if(hit&&hit.c===m.content&&hit.tc===m.tool_calls){total+=hit.v;continue}
   let v=4+contentTokens(m.content)
   if(Array.isArray(m.tool_calls))v+=estimateTokens(JSON.stringify(m.tool_calls))
   msgTokCache.set(m,{c:m.content,tc:m.tool_calls,v})
   total+=v
  }else total+=4+estimateTokens(m?.content||'')
 }
 return total
}
// 自然语言压缩规则：先解析为可查看规则，可撤销；不直接改库。
const RULE_PATTERNS=[
 [/(?:结尾|最后(?:一次|一段)?(?:纠正|原话|原文)?)[^，,。；;]*(?:原样|逐字|完整)?保留/,{target:'tail',layer:'PIN'}],
 [/工具(?:日志|结果|输出|回传)[^，,。；;]*(?:只留|仅留|留)?(?:索引|指针|引用)/,{target:'tool',layer:'INDEX'}],
 [/工具(?:日志|结果|输出|回传)[^，,。；;]*(?:摘要|概括|总结)/,{target:'tool',layer:'SUMMARY'}],
 [/闲聊[^，,。；;]*(?:摘要|概括|总结)/,{target:'chat',layer:'SUMMARY'}],
 [/闲聊[^，,。；;]*(?:丢掉?|去掉|不要|不带|移除)/,{target:'chat',layer:'DROP'}],
]
export function parseCompressRule(text){
 if(typeof text!=='string')return null
 const t=text.trim()
 if(!/(压缩|上下文|闲聊|工具(?:日志|结果|输出))/.test(t))return null
 const rules=[]
 for(const [re,rule] of RULE_PATTERNS){const m=re.exec(t);if(m&&!rules.some(r=>r.target===rule.target))rules.push({...rule,text:m[0],enabled:true})}
 if(!rules.length)return null
 return {original:t,rules}
}
export function isToolResultMessage(m){
 if(m.role==='tool'||m.tool===true)return true
 if(m.role==='user'){const raw=m.content||'';if(typeof raw!=='string'||raw.charCodeAt(0)!==123||!raw.includes('"tool"'))return false;try{const x=JSON.parse(raw);if(x&&typeof x==='object'&&!Array.isArray(x)&&typeof x.tool==='string'&&('result'in x||'error'in x))return true}catch{}}
 return false
}
export function isToolCallMessage(m){
 if(Array.isArray(m.tool_calls)&&m.tool_calls.length)return true
 return m.role==='assistant'&&/^\s*(?:```json\s*)?\{"tool"\s*:/.test(String(m.content||''))
}
// 规则/单条覆盖 → 分层。policy.layers 按消息 id 单条覆盖；policy.rules 为已启用规则。
export function classify(msg,policy={}){
 if(msg.pin||msg.layer==='PIN'||msg.fixed)return 'PIN'
 const ov=policy.layers&&(policy.layers[msg.id]??policy.layers[msg.key])
 if(ov&&LAYERS.includes(ov))return ov
 if(msg.tail||msg.corrected||msg.latest)return 'PIN'
 const tool=isToolResultMessage(msg),call=isToolCallMessage(msg)
 const text=String(msg.content??'')
 if(/^(?:硬约束|不可改|必守|固定)[：:]/.test(text))return 'PIN'
 for(const r of policy.rules||[]){
  if(r.enabled===false)continue
  if(r.target==='tail'&&(msg.tail||msg.isTail))return r.layer
  if(r.target==='tool'&&(tool||call))return r.layer
  if(r.target==='chat'&&!tool&&!call&&msg.role==='assistant')return r.layer
  if(r.target==='chat'&&!tool&&!call&&msg.role==='user'&&r.scope==='all')return r.layer
 }
 // 默认：工具结果原样回传（受配对与预算保护）；预算压缩阶段再按旧消息降级为摘要/索引。
 return 'KEEP'
}
const keyOf=(m,i)=>m.id??m.key??`m${i}`
function toolNameOf(m){
 if(m.toolName)return m.toolName
 if(Array.isArray(m.tool_calls))return m.tool_calls.map(c=>c.function?.name??c.name).filter(Boolean).join(',')||'tool'
 try{const s=String(m.content??'');if(s.charCodeAt(0)===123){const x=JSON.parse(s);if(x?.tool)return x.tool}}catch{}
 return 'tool'
}
// 工具结果正文（旧协议 JSON 解包）便于摘要，不改变原始记录。
function toolBody(m){
 const s=String(m.content??'')
 if(s.charCodeAt(0)!==123)return s
 try{const x=JSON.parse(s);if(x&&typeof x==='object'&&typeof x.tool==='string'&&typeof x.result==='string')return x.result}catch{}
 return s
}
// 工具回包结构化元数据（packToolResult 输出）：read 的 path/offset/total/evidence 都在这里。
function toolResultMeta(m){
 const s=String(m.content??'')
 if(s.charCodeAt(0)!==123)return null
 try{const x=JSON.parse(s);return x&&typeof x==='object'&&typeof x.tool==='string'?x:null}catch{return null}
}
function summarize(content,limit){
 const s=String(content).replace(/\s+/g,' ').trim()
 return s.slice(0,limit)+(s.length>limit?'…':'')
}
// 显式层（规则/单条覆盖/固定/尾句）优先于默认；默认分类保持 KEEP，预算阶段再按需降级为摘要/索引。
export function explicitLayer(m,policy={}){
 if(m.pin||m.fixed||m.layer==='PIN')return {layer:'PIN',explicit:true}
 const ov=policy.layers&&(policy.layers[m.id]??policy.layers[m.key])
 if(ov&&LAYERS.includes(ov))return {layer:ov,explicit:true,override:true}
 if(m.layer&&LAYERS.includes(m.layer))return {layer:m.layer,explicit:true}
 if(m.tail||m.corrected||m.latest)return {layer:'PIN',explicit:true}
 const text=String(m.content??'')
 if(/^(?:硬约束|不可改|必守|固定)[：:]/.test(text))return {layer:'PIN',explicit:true}
 const tool=isToolResultMessage(m),call=isToolCallMessage(m)
 for(const r of policy.rules||[]){
  if(r.enabled===false)continue
  if(r.target==='tail'&&(m.tail||m.isTail))return {layer:r.layer,explicit:true,rule:r}
  if(r.target==='tool'&&(tool||call))return {layer:r.layer,explicit:true,rule:r}
  if(r.target==='chat'&&!tool&&!call&&m.role==='assistant'&&(m.chat!==false))return {layer:r.layer,explicit:true,rule:r}
  if(r.target==='chat'&&!tool&&!call&&m.role==='user'&&r.scope==='all')return {layer:r.layer,explicit:true,rule:r}
 }
 return {layer:'KEEP',explicit:false}
}
export function createResultStore(maxEntries=256){
 const store=new Map()
 return {put(id,version,text){const ref=`${id}@${version}`;store.set(ref,String(text));while(store.size>maxEntries)store.delete(store.keys().next().value);return ref},get(ref){return store.get(ref)??null},has(ref){return store.has(ref)},size:()=>store.size}
}
// 生成某一层的替代内容（不动原消息记录）。
export function renderLayer(m,layer,policy={},idx=0,store=null){
 const plain=contentPlainText(m.content),orig=String(m.content??'');
 // 降级为摘要/索引时把原文真存进 resultStore，ref 保证 read_result 能取回；没传 store 时只引用已有真实 m.ref，不编造指针
 const ref=m.ref||(store&&layer!=='DROP'&&layer!=='KEEP'?store.put(keyOf(m,idx),m.version??1,toolBody(m)):null)
 if(layer==='DROP')return {content:'',ref,dropped:true}
 if(layer==='INDEX'){
  if(isToolCallMessage(m))return {content:`【工具调用索引】${toolNameOf(m)} · 参数 ${plain.length} 字符${ref?' · 用 read_result 取回 '+ref:''}`,ref,indexed:true}
  return {content:`【工具结果索引】${toolNameOf(m)} · ${m.chars??toolBody(m).length} 字符${ref?' · 用 read_result 取回 '+ref:''}`,ref,indexed:true}
 }
 if(layer==='SUMMARY'){
  const limit=Number(policy.summaryChars)||240
  if(isToolResultMessage(m)){
   const meta=toolResultMeta(m)
   const tool=meta?.tool||toolNameOf(m)
   const body=toolBody(m)
   const src=ref?' · 原文引用 '+ref+'（可用 read_result 取回）':''
   // 旧版只把头 240 字当摘要、看起来像「这部分没读过」，模型就会失忆重读。
   // 对 read 改发生成「已读记录」：保留读的是哪个文件、哪段字符区间、原文在哪取回，再附开头定位摘录。
   if(tool==='read'&&meta&&(meta.offset!==undefined||meta.path)){
    const off=Number(meta.offset)||0,len=body.length,total=Number.isFinite(Number(meta.total))?Number(meta.total):(off+len)
    const seg=`${meta.path?meta.path+' ':''}字符 ${off}–${off+len}/${total}`
    return {content:`【已读记录·read】${seg}${src} · 该区间已压缩但原文未丢：禁止从零重读这段，要回看细节用 read_result 传 ref 取回，否则直接基于已读内容作答。开头定位：${summarize(body,Math.min(limit,120))}`,ref,summarized:true}
   }
   return {content:`【工具摘要·${tool}${src}】${summarize(body,limit)}`,ref,summarized:true}
  }
  return {content:`【闲聊摘要${ref?'·来源 '+ref:''}】${summarize(plain,limit)}`,ref,summarized:true}
 }
 if(layer==='RELOAD'){const got=policy.reload?.(ref,m);return {content:got!=null?got:(Array.isArray(m.content)?m.content:plain),ref,reloaded:got!=null}}
 // KEEP / 默认层：原样返回 m.content（多模态数组不能被 String() 拍成 [object Object]）
 return {content:m.content,ref}
}
// 兼容导出：对外部数组逐项应用显式层（不涉及预算）。
export function applyLayers(items,policy={}){
 return items.map((it,i)=>{const {layer}=explicitLayer(it,policy);return {...it,layer,...renderLayer(it,layer,policy,i)}})
}
function cost(m){return estimateMessages([m])}
function toProvider(m){
 const out={role:m.role,content:m.content}
 for(const k of ['name','tool_calls','tool_call_id','tool'])if(m[k]!==undefined&&m[k]!==false)out[k]=m[k]
 return out
}
// 核心构建：返回 {messages, system, meta, dropped, layered, plan}
const ctxBuildCache=new Map()
function shallowSame(a,b){
 if(a===b)return true
 if(!a||!b||typeof a!=='object'||typeof b!=='object')return false
 const ka=Object.keys(a),kb=Object.keys(b)
 if(ka.length!==kb.length)return false
 for(const k of ka)if(a[k]!==b[k])return false
 return true
}
// 带严格失效条件的构建缓存：消息对象引用、正文引用与所有参数浅相等才命中，绝不返回陈旧上下文
export function buildContext(opts={}){
 const {messages=[],system='',context,policy={},tools=[]}=opts
 for(const entry of ctxBuildCache.values()){
  if(entry.opts.system!==system||entry.opts.window!==opts.window||entry.opts.toolsCost!==opts.toolsCost||entry.opts.reason!==opts.reason)continue
  if(!shallowSame(entry.opts.context,context)||!shallowSame(entry.opts.policy,policy))continue
  if(entry.tools!==tools&&(entry.tools.length!==tools.length||entry.tools.some((t,i)=>t!==tools[i])))continue
  const prev=entry.messages
  if(prev.length!==messages.length)continue
  let same=true
  for(let i=0;i<prev.length;i++){if(prev[i]!==messages[i]||prev[i].content!==entry.contents[i]){same=false;break}}
  if(same)return {...entry.result,meta:{...entry.result.meta},plan:{...entry.result.plan}}
 }
 const result=buildContextCore(opts)
 if(ctxBuildCache.size>=16)ctxBuildCache.delete(ctxBuildCache.keys().next().value)
 ctxBuildCache.set(Symbol(),{opts:{...opts,messages:undefined,system,context,policy},tools,messages:[...messages],contents:messages.map(m=>m?.content),result})
 return result
}
function buildContextCore({system='',messages=[],context,policy={},tools=[],toolsCost=0,window,reason='request'}={}){
 const cfg={...DEFAULT_CONTEXT,...(context||{}),...(policy.config||{})}
 if(policy.enabled===false)cfg.enabled=false
 const windowLimit=Math.max(256,Number.isFinite(Number(window))?Number(window):(Number(cfg.windowTokens)>0?Number(cfg.windowTokens):defaultWindowTokens()))
 // 软上限：窗口再大也不许每轮都塞十几万——聊天不是跑批处理，一轮一毛五谁顶得住。
 // 0 表示关（只按窗口走）。取窗口与软上限里小的那个。
 const softCap=Number(cfg.softCapTokens||0)
 const limit=softCap>0?Math.min(windowLimit,Math.max(4096,softCap)):windowLimit
 let output=Math.max(0,cfg.outputReserve??defaultOutputReserve(process.env,limit))
 output=Math.min(output,Math.max(0,Math.floor(limit*0.35))) // 输出预留不得超过窗口三成，防止小窗口配置把输入预算压成 0
 let toolCost=Math.max(0,tools.length?cfg.toolReserve??512:0,toolsCost||0)
 let safety=Math.min(Math.max(0,cfg.safety??256),Math.floor(limit*0.15))
 let available=Math.max(0,limit-output-toolCost-safety)
 const sysTokens=system?4+estimateTokens(system):0
 let baseAvail=Math.max(0,available-sysTokens)
 // 1) 权限/作用域过滤
 const filtered=typeof policy.filter==='function'?messages.filter(m=>policy.filter(m)):messages
 // 2) 标注 id / 检索范围
 const all=filtered.map((m,i)=>({...m,id:keyOf(m,i),_i:i}))
 const recentTurns=Math.max(0,Number.isFinite(cfg.recentTurns)?cfg.recentTurns:4)
 const recentFrom=Math.max(0,all.length-recentTurns*2)
 const q=policy.query??null
 // 3) 分层（显式规则/单条覆盖/固定优先，其余默认 KEEP）
 const layered=all.map((m,i)=>{const e=explicitLayer(m,policy);return {...m,layer:e.layer,explicit:e.explicit,rule:e.rule}})
 // 4) 工具调用/结果配对 → 原子块；孤儿的调用或结果不会发给 provider
 const blocks=[]
 for(let i=0;i<layered.length;){
  const m=layered[i]
  if(Array.isArray(m.tool_calls)&&m.tool_calls.length){
   const ids=new Set(m.tool_calls.map(c=>c.id)),members=[m];let j=i+1
   for(;j<layered.length;j++){const x=layered[j];if(x.role==='tool'&&ids.has(x.tool_call_id))members.push(x);else break}
   blocks.push({members,i,paired:ids.size===m.tool_calls.length&&members.length===ids.size+1&&new Set(members.slice(1).map(x=>x.tool_call_id)).size===ids.size,tool:true});i=j;continue
  }
  if(isToolCallMessage(m)&&i+1<layered.length&&isToolResultMessage(layered[i+1])){
   blocks.push({members:[m,layered[i+1]],i,paired:true,tool:true});i+=2;continue
  }
  blocks.push({members:[m],i,paired:!isToolCallMessage(m)&&!isToolResultMessage(m),tool:isToolCallMessage(m)||isToolResultMessage(m)});i++
 }
 // 5) 固定项硬约束：PIN + 系统 + 工具定义 + 输出预留 + 安全余量 超窗 → 明确差额
 for(const b of blocks)if(b.paired&&b.members.some(x=>x.layer==='PIN'))for(const m of b.members)m.layer='PIN'
 const pinBlocks=blocks.filter(b=>b.paired&&b.members.every(x=>x.layer==='PIN'))
 const pinBlockSet=new Set(pinBlocks)
 const pinCost=pinBlocks.reduce((a,b)=>a+b.members.reduce((s,m)=>s+cost(m),0),0)
 const fixedCost=pinCost
 if(fixedCost+sysTokens+toolCost+output+safety>limit){
  const over=fixedCost+sysTokens+toolCost+output+safety-limit
  throw Object.assign(Error(`固定内容超出上下文窗口差额 ${over} tokens：固定原文 ${fixedCost} + 系统/工具 ${sysTokens+toolCost} + 输出预留 ${output} + 安全余量 ${safety} > 窗口 ${limit}。未发送超限请求；请缩小本轮引用/固定内容，或用 /settings set windowTokens <模型真实窗口> 调大窗口。`),{code:'CONTEXT_OVER',gap:over,pinCost:fixedCost,limit,output,systemTotal:sysTokens+toolCost})
 }
 // 6) 逐块决定候选与显式规则
 const recentIdx=new Set();for(let i=recentFrom;i<all.length;i++)recentIdx.add(i)
 const kept=new Map() // idx -> {content, ref, layer, ...}
const droppedInfo=[]
// 只有预算阶段真实降级/丢弃消息块才记为压缩；孤儿工具消息因协议配对安全剔除不算「上下文压缩」
let budgetCompressed=false
const recordDrop=(m,budget=false)=>{if(budget)budgetCompressed=true;if(m.layer==='PIN')return;droppedInfo.push({id:m.id,role:m.role,layer:m.layer,chars:String(m.content??'').length,version:m.version??1,idx:m._i??-1,costTokens:cost(m)})}
 for(const b of pinBlocks)for(const m of b.members)kept.set(m._i,{content:m.content,layer:'PIN',ref:m.ref})
 const normal=[]
 for(const b of blocks){
  if(pinBlockSet.has(b))continue
  if(!b.paired){ // 孤儿工具消息：绝不发给 provider
   b.members.forEach(recordDrop);continue
  }
  const inRecent=b.members.some(x=>recentIdx.has(x._i))
  const hasPin=b.members.some(x=>x.layer==='PIN')
  const hit=!!q&&b.members.some(x=>String(x.content??'').includes(q))
  const explicitRule=b.members.some(x=>x.explicit&&x.layer!=='KEEP'&&x.layer!=='PIN')
  const keepAlways=b.members.some(x=>x.keepAlways)
  // P0-2 修复：绝不按「超过 recentTurns*2 条」这条死条数在预算前硬删历史！
  // 所有配对完整的消息块统一进入 normal，交给第 7 步按真实 token 预算（triggerAt/targetAt/baseAvail）
  // 最新优先保留、超预算的旧工具块降级为摘要/索引、仍放不下才移出本次上下文（历史本体不删）。
  normal.push({...b,cost:b.members.reduce((a,m)=>a+cost(m),0),inRecent,hasPin,explicitRule,keepAlways})
 }
 // 7) 预算：triggerPct 触发压缩到 targetPct；最新优先；配对块整块保留或降级；仍未放下的旧内容丢弃（仅移出本次上下文）
 const intactCost=normal.reduce((a,b)=>a+b.cost,0)
 // 显式规则块先按其层渲染
 const explicitBlocks=[],freeBlocks=[]
 for(const b of normal){
  if(!b.explicitRule){freeBlocks.push(b);continue}
  if(b.members.some(x=>x.layer==='DROP')){b.members.forEach(recordDrop);continue}
  const parts=b.members.map(m=>{const r=renderLayer(m,m.layer,policy,m._i,policy.resultStore);return {...m,layer:m.layer,...r}})
  explicitBlocks.push({...b,parts,cost:parts.reduce((a,m)=>a+cost(m),0)})
 }
 // 最新块（本轮提问/最近一次工具回传）：原文优先保留。放不下时先下调保守预留（输出/工具余量/安全余量）到最低可接受值，
 // 仍放不下才把工具结果降级为摘要；真超过模型窗口才报差额。绝不因为预留过肥把本来能发的输入拒掉。
 const newest=normal.length?normal.at(-1):null
 const newestExplicit=!!newest?.explicitRule
 let used=pinCost
 let newestMode='none'
 if(newest&&!newestExplicit){
  const relaxedAvail=()=>{
   const actualTools=toolsCost||0,minOut=Math.min(output,512),minSafe=Math.min(safety,64)
   return {avail:Math.max(0,limit-sysTokens-actualTools-minOut-minSafe),actualTools,minOut,minSafe}
  }
  const tryRelax=need=>{
   if(baseAvail>=need)return true
   const r=relaxedAvail()
   if(r.avail<need||r.avail<=baseAvail)return false
   baseAvail=r.avail;available=baseAvail+sysTokens;output=r.minOut;safety=r.minSafe;toolCost=r.actualTools
   return true
  }
  if(tryRelax(pinCost+newest.cost)){newestMode='full'}
  else if(newest.tool){
   const parts=newest.members.map((m,j)=>{
    const layer=j===0&&isToolCallMessage(m)?'SUMMARY':'SUMMARY'
    const r=renderLayer(m,layer,policy,m._i,policy.resultStore);return {...m,layer,...r}
   })
   const tc=parts.reduce((a,m)=>a+cost(m),0)
   if(pinCost+tc<=baseAvail){budgetCompressed=true;parts.forEach((m,j)=>kept.set(newest.members[j]._i,m));used+=tc;newestMode='degraded'}
   else{
    const gap=pinCost+tc-baseAvail
    throw Object.assign(Error(`最新工具回传压缩后仍超出模型窗口差额 ${gap} tokens：压缩后 ${tc} + 固定内容 ${pinCost} > 可用 ${baseAvail}（窗口 ${limit}，系统/工具占用 ${sysTokens+toolCost}）。未发送必超请求；请缩小本轮输入、拆分任务，或用 /settings set windowTokens <模型真实窗口> 调大窗口。`),{code:'CONTEXT_OVER',kind:'tool',gap,budget:baseAvail,limit})
   }
  }else{
   const over=pinCost+newest.cost-baseAvail
   throw Object.assign(Error(`本轮最新内容约 ${newest.cost} tokens，加上固定内容 ${pinCost} 后超过可用预算 ${baseAvail} tokens（窗口 ${limit}，系统/工具已占 ${sysTokens+toolCost}，输出预留 ${output}）。未发送必超请求；请把本轮内容拆成更小的几段分次发送，或用 /settings set windowTokens <模型真实窗口> 调大窗口。`),{code:'CONTEXT_OVER',kind:'newest',gap:over,newest:newest.cost,budget:baseAvail,limit})
  }
 }
 const triggerAt=Math.floor(baseAvail*cfg.triggerPct/100),targetAt=Math.floor(baseAvail*cfg.targetPct/100)
 const overTrigger=cfg.enabled&&(pinCost+intactCost)>=triggerAt
 // 显式规则块按原顺序，保留到 target 或窗口内；超预算的记丢弃
 let cap=cfg.enabled?(overTrigger?targetAt:baseAvail):baseAvail
 if(cfg.enabled&&newestMode==='full')cap=Math.max(cap,pinCost+newest.cost)
 if(newestMode==='full'){newest.members.forEach(m=>kept.set(m._i,{content:m.content,layer:'KEEP',ref:m.ref}));used+=newest.cost}
 for(const b of explicitBlocks){
  if(b===newest&&!newestExplicit)continue
  if(b===newest&&newestExplicit)cap=Math.min(baseAvail,Math.max(cap,pinCost+b.cost))
  if(used+b.cost<=cap){b.parts.forEach(m=>kept.set(m._i,m));used+=b.cost}
  else b.members.forEach(m=>recordDrop(m,true))
 }
 for(const b of [...freeBlocks].reverse()){
  if(b===newest)continue
  // 普通块先试原文
  if(used+b.cost<=cap){b.members.forEach(m=>kept.set(m._i,{content:m.content,layer:'KEEP',ref:m.ref}));used+=b.cost;continue}
  // 压缩：旧工具块降级为摘要/索引（带来源 ref），只在预算内保留；旧普通消息/仍超则丢弃
  if(cfg.enabled&&b.tool){
   const parts=b.members.map((m,j)=>{
    const layer=j===0&&isToolCallMessage(m)?'INDEX':'SUMMARY'
    const r=renderLayer(m,layer,policy,m._i,policy.resultStore);return {...m,layer,...r}
   })
   const tc=parts.reduce((a,m)=>a+cost(m),0)
   if(used+tc<=cap){budgetCompressed=true;parts.forEach(m=>kept.set(m._i,m));used+=tc;continue}
  }
  b.members.forEach(m=>recordDrop(m,true))
 }
 if(!cfg.enabled&&pinCost+intactCost>baseAvail){
  const over=pinCost+intactCost-baseAvail
  throw Object.assign(Error(`上下文超过模型窗口差额 ${over} tokens（自动压缩已关闭）：未发送超限请求。请开启压缩、减少历史轮数或调大窗口。`),{code:'CONTEXT_OVER',gap:over,budget:baseAvail,limit})
 }
 // 8) 装配：PIN 在前（原顺序），其余在原顺序中展开；整块成对展开，保持工具调用/结果相邻完整
 const orderedIdx=[]
 const pinSet=new Set(pinBlocks.flatMap(b=>b.members.map(m=>m._i)))
 for(const b of blocks){
  const have=b.members.filter(m=>kept.has(m._i))
  if(!have.length||have.length!==b.members.length)continue
  for(const m of b.members)orderedIdx.push(m._i)
 }
 const finalItems=orderedIdx.map(i=>{const m=layered[i],k=kept.get(i);return {...m,...k}})
 const pinItems=finalItems.filter(m=>m.layer==='PIN'),restItems=finalItems.filter(m=>m.layer!=='PIN')
 const clean=finalItems
 // 防御：任何 role='tool' 或旧协议结果若无对应调用则移除
 const callIds=new Set()
 for(const m of clean)if(Array.isArray(m.tool_calls))for(const c of m.tool_calls)callIds.add(c.id)
 const safe=[]
 for(let i=0;i<clean.length;i++){
  const m=clean[i]
  if(m.role==='tool'&&!callIds.has(m.tool_call_id))continue
  if(m.role==='user'&&isToolResultMessage(m)&&!(clean[i-1]&&isToolCallMessage(clean[i-1])))continue
  safe.push(m)
 }
 const finalMessages=safe.map(toProvider)
 const finalCost=estimateMessages(finalMessages)+sysTokens+toolCost
 const totalBefore=estimateMessages(messages)+sysTokens+toolCost
 const plan={reason,source:policy.source||'auto',at:Date.now(),beforeTokens:totalBefore,afterTokens:finalCost,triggerPct:cfg.triggerPct,targetPct:cfg.targetPct,triggered:overTrigger,dropped:droppedInfo,
  // 丢弃汇总：给「按需摘要」用——丢得够多才值得花一次模型调用把这段压成摘要。
  droppedTokens:droppedInfo.reduce((s,d)=>s+(d.costTokens||0),0),
  droppedFrom:droppedInfo.length?Math.min(...droppedInfo.map(d=>d.idx).filter(i=>i>=0)):-1,
  droppedTo:droppedInfo.length?Math.max(...droppedInfo.map(d=>d.idx).filter(i=>i>=0))+1:-1,
  // 只有真实预算压缩/降级/预算丢弃（或超过触发水位）才标 compressed；输入里原本就是 SUMMARY 层不算新压缩
  sources:pinItems.map(m=>({id:m.id,role:m.role,layer:'PIN',chars:String(m.content??'').length})),compressed:!!(budgetCompressed||overTrigger)}
 const meta={limit,available,budget:baseAvail,systemTokens:sysTokens,toolTokens:toolCost,outputReserve:output,safety,used:finalCost,estimated:finalCost,totalEstimated:finalCost,triggerAt,targetAt,originalCount:filtered.length,keptCount:finalMessages.length,pins:pinItems.length,layers:safe.map(m=>m.layer),enabled:cfg.enabled,over:false,estimation:'rough-upper-bound'}
 return {messages:finalMessages,system,meta,dropped:droppedInfo,layered:safe,plan}
}
// 撤销/遗忘保护：撤回记忆或遗忘项 id 集合不得经摘要/索引重新注入
export function filterRevoked(items,revokedIds=new Set()){
 return items.filter(m=>!m.sourceIds||![...m.sourceIds].some(id=>revokedIds.has(id)))
}

// 手机一键使用：飞书（Lark）机器人接入，长连接 WebSocket，不用公网 IP、不用内网穿透。
// 语义照抄 CoCo 的 feishu_bot.py，改成 Node 版 + 官方 @larksuiteoapi/node-sdk：
//   - 手机私聊 / 群里 @ 机器人 → 解析文本 → onText 回调（Weekend 侧等同终端输入一行）
//   - 成果、提问、任务状态由 Weekend 侧 push/alert 推回飞书
//   - 见过的群 / 用户落盘，主动推送指名道姓发；SDK 没装 / 配置关了就静默跳过，不拖垮本体
// 配置文件：data/feishu_bot.json，兼容 {"feishu_bot":{...}} 与裸 {...} 两种写法。
import {readFileSync,writeFileSync,mkdirSync,renameSync,createReadStream,statSync} from 'node:fs'
import {basename,extname} from 'node:path'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const DATA_DIR=join(dirname(fileURLToPath(import.meta.url)),'..','..','data')
export const DEFAULT_CONFIG_FILE=join(DATA_DIR,'feishu_bot.json')
export const DEFAULT_TARGETS_FILE=join(DATA_DIR,'feishu_targets.json')
const MAX_LEN=3000            // 单条飞书文本上限
const MAX_AGE_MS=60000         // 超过 1 分钟的补推旧消息直接丢，防重启炸群
const RATE_PER_SEC=5,RATE_PER_MIN=100
const GONE_MARKS=['注销','不存在','not exist','invalid','no permission','230002','230013','99992361']

// 按 UTF-16 码元安全裁剪：长度上限 3000 按 .length 计，绝不在高代理处下刀把 emoji 劈成半个导致飞书 400（P1-8）
export function clip(text){
 const s=String(text??'').trim()
 if(s.length<=MAX_LEN)return s
 let cut=s.slice(0,MAX_LEN-1)
 const last=cut.charCodeAt(cut.length-1)
 if(last>=0xD800&&last<=0xDBFF)cut=cut.slice(0,-1)
 return cut+'…'
}
// 不 trim 原文的安全裁剪：供精确分段内部使用，保证分段拼起来与原文一字不差
function clipExactRaw(text){
 const s=String(text??'')
 if(s.length<=MAX_LEN)return s
 let cut=s.slice(0,MAX_LEN)
 const last=cut.charCodeAt(cut.length-1)
 if(last>=0xD800&&last<=0xDBFF)cut=cut.slice(0,-1)
 return cut
}
// 按「一行一条」拆成多条短消息：超长行按 UTF-16 码元预算切段，最多 maxSegs 段。
export function splitForFeishu(text,{maxLen=140,maxSegs=8}={}){
 const s=clip(text)
 const lines=s.split('\n').map(l=>l.replace(/\r/g,'').trim()).filter(Boolean)
 const parts=[]
 for(const line of lines){
  if(line.length>maxLen){for(const seg of splitExact(line,maxLen))parts.push(seg)}
  else parts.push(line)
 }
 if(parts.length>maxSegs){
  const kept=parts.slice(0,maxSegs)
  kept[maxSegs-1]+='\n…（还有 '+(parts.length-maxSegs)+' 段）'
  return kept
 }
 return parts
}
// 完整回复回传：按 UTF-16 码元预算切段（默认 ≤1800 码元，低于 3000 上限不被二次裁剪），
// 不 trim、不省略、不劈代理对，join('') 与原文一字不差（P1-8）。
export function splitExact(text,maxLen=1800){
 const s=String(text??'')
 if(!s)return []
 const budget=Math.max(2,Math.min(MAX_LEN,Math.floor(Number(maxLen)||1800)))
 const out=[]
 let i=0
 while(i<s.length){
  let end=Math.min(i+budget,s.length)
  if(end<s.length){const c=s.charCodeAt(end-1);if(c>=0xD800&&c<=0xDBFF)end--}
  if(end<=i)end=Math.min(i+2,s.length)
  out.push(s.slice(i,end))
  i=end
 }
 return out
}
export function stripMentions(text){
 return String(text??'').replace(/@_user_\d+/g,' ').replace(/\s+/g,' ').trim()
}
function walkPost(node,out){
 if(Array.isArray(node)){for(const it of node)walkPost(it,out);return}
 if(!node||typeof node!=='object')return
 for(const [k,v] of Object.entries(node)){
  if(['text','title','href','user_name','file_name'].includes(k)&&typeof v==='string'&&v)out.push(v)
  else walkPost(v,out)
 }
}
export function parseContent(messageType='',content=''){
 let obj={}
 try{obj=JSON.parse(content||'{}')}catch{}
 if(!obj||typeof obj!=='object')obj={}
 const mt=String(messageType||'').toLowerCase(),parts=[]
 if(mt==='text')parts.push(String(obj.text||''))
 else if(mt==='post')walkPost(obj,parts)
 else if(mt==='file')parts.push(`[文件] ${obj.file_name||''}`.trim())
 else if(mt==='sticker')parts.push('[表情]')
 else if(mt==='image')parts.push('[图片]')
 else if(mt==='audio')parts.push('[语音]')
 else if(mt==='media')parts.push('[视频]')
 return parts.filter(Boolean).join(' ').trim()
}
// SDK 把 v2 事件的 header 与 event 合并到同一层，这里再兼容 event 嵌套写法。
export function parseMessage(data){
 const ev=data?.event&&typeof data.event==='object'?data.event:data||{}
 const msg=ev.message||data?.message||{}
 const sender=ev.sender||data?.sender||{}
 const mentions=Array.isArray(msg.mentions)?msg.mentions:[]
 const chatType=String(msg.chat_type||'')
 const group=chatType!=='p2p'
 const openId=String(sender.sender_id?.open_id||data?.sender?.sender_id?.open_id||'')
 const chatId=String(msg.chat_id||'')
 // 补推旧消息时 header.create_time 是补推时刻，只有 message.create_time 才是原发送时刻
 const created=Number(msg.create_time||data?.create_time||ev.create_time||0)
 return {
  messageId:String(msg.message_id||''),chatId,openId,group,mentions,
  target:group?chatId:openId,
  text:group?stripMentions(parseContent(msg.message_type,msg.content)):parseContent(msg.message_type,msg.content),
  createTime:created>1e12?created:created?created*1000:0,
  messageType:String(msg.message_type||'')
 }
}
// 只留真正要处理的消息：旧消息、空消息、群里没 @ 的一律丢。
export function shouldHandle(m,{now=Date.now(),seen=new Set()}={}){
 if(!m||!m.text||!m.target)return {ok:false,reason:'空消息或缺目标'}
 if(m.messageId&&seen.has(m.messageId))return {ok:false,reason:'重复消息'}
 if(m.createTime&&now-m.createTime>MAX_AGE_MS)return {ok:false,reason:'旧消息补推，丢弃'}
 if(m.group&&!m.mentions.length)return {ok:false,reason:'群里没 @ 机器人'}
 return {ok:true}
}
// 挑推送目标：显式指定 > 最近说话的会话 > 已记录的目标（按群/私聊桶）> 没有。
export function pickTarget(target,group,{current=null,data={}}={}){
 const t=String(target||'').trim()
 if(t)return {target:t,group:!!group}
 if(current?.target)return {target:current.target,group:!!current.group}
 const pools=group?[['chats',true],['users',false]]:[['users',false],['chats',true]]
 for(const [kind,isGroup] of pools){
  const id=Object.keys(data[kind]||{})[0]
  if(id)return {target:id,group:isGroup}
 }
 return {target:'',group:!!group}
}
function readJson(file,fallback){
 try{return JSON.parse(readFileSync(file,'utf8'))}catch{return fallback}
}
function writeJson(file,value,onError=null){
 try{
  mkdirSync(dirname(file),{recursive:true})
  const tmp=file+'.tmp'
  writeFileSync(tmp,JSON.stringify(value,null,2),'utf8')
  renameSync(tmp,file)
 }catch(e){if(onError)onError('[Feishu] 写文件失败 '+file+': '+e.message)}
}
// 兼容 {"feishu_bot":{...}}（CoCo 的配置块原样）与裸 {...}；没文件 / 缺密钥都当关闭。
export function readFeishuConfig(file=DEFAULT_CONFIG_FILE){
 const raw=readJson(file,{})
 if(!raw||typeof raw!=='object')return {enabled:false}
 const c=(raw.feishu_bot&&typeof raw.feishu_bot==='object')?raw.feishu_bot:raw
 return {
  enabled:c.enabled===true,
  app_id:String(c.app_id||process.env.WK_FEISHU_APP_ID||''),
  app_secret:String(c.app_secret||process.env.WK_FEISHU_APP_SECRET||''),
  open_id:String(c.open_id||process.env.WK_FEISHU_OPEN_ID||''),
  alert:c.alert!==false
 }
}
export function writeFeishuConfig(patch,file=DEFAULT_CONFIG_FILE,onError=null){
 const raw=readJson(file,{})
 const wrapped=!!(raw&&raw.feishu_bot&&typeof raw.feishu_bot==='object')
 const c={...readFeishuConfig(file),...patch}
 writeJson(file,wrapped?{feishu_bot:c}:c,onError)
 return c
}
function mask(id){return id?String(id).slice(0,8)+'…':''}

export function createFeishuBot({configFile=DEFAULT_CONFIG_FILE,targetsFile=DEFAULT_TARGETS_FILE,onText=null,onStatus=null,onReject=null,accessCheck=null,client:initialClient=null,log=null}={}){
 const cfg=readFeishuConfig(configFile)
 let Lark=null,client=initialClient,wsClient=null
 let online=!!initialClient,current=null
 const seen=new Set(),feed=[],sendTimes=[],logs=[]
 const state={config:cfg,started:false,reason:'',lastError:'',fileBlocked:false}
 // 日志只进内存，绝不打到终端界面（TTY 会被裸 console 输出覆盖）；只有状态变化走 onStatus 一行短提示。
 function note(...a){
  const line=a.map(x=>typeof x==='string'?x:String(x)).join(' ')
  logs.push(line);if(logs.length>40)logs.shift()
  if(log)log(...a)
 }
 function emit(kind,text){
  note('[Feishu] '+text)
  try{onStatus?.({state:kind,text})}catch{}
 }
 // SDK 默认 logger 把 [info]/[warn] 直接 console 出去，会撕开 TTY 界面；换成静默 logger，错误只留内存。
 const quietLogger={
  error:msg=>{const s=(Array.isArray(msg)?msg:[msg]).map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ');state.lastError=s.slice(0,200);note('[Feishu] SDK error: '+s.slice(0,200))},
  warn:()=>{},info:()=>{},debug:()=>{},trace:()=>{}
 }
 const targets=()=>{const d=readJson(targetsFile,{})||{};return {chats:d.chats||{},users:d.users||{}}}
 function remember(kind,id){
  id=String(id||'').trim();if(!id)return
  const d=targets(),bucket=d[kind]||{}
  if(bucket[id])return
  bucket[id]={ts:new Date().toISOString()};d[kind]=bucket;writeJson(targetsFile,d,msg=>note(msg))
  note('[Feishu] 记下新目标：'+kind+'/'+id)
 }
 function forget(kind,id){
  const d=targets(),bucket=d[kind]||{}
  if(!bucket[id])return false
  delete bucket[id];d[kind]=bucket;writeJson(targetsFile,d,msg=>note(msg))
  if(current?.target===id)current=null
  note('[Feishu] 目标已失效，删掉记录：'+kind+'/'+id)
  return true
 }
 function rememberFeed(dir,text,who=''){
  const body=clip(text).slice(0,500)
  if(!body)return
  feed.push({dir,text:body,who,ts:new Date().toTimeString().slice(0,8)})
  if(feed.length>60)feed.shift()
 }
const sleepMs=ms=>new Promise(r=>setTimeout(r,ms))
function rateState(){
 const now=Date.now()
 while(sendTimes.length&&now-sendTimes[0]>60000)sendTimes.shift()
 const inSec=sendTimes.filter(t=>now-t<1000)
 if(sendTimes.length>=RATE_PER_MIN)return {ok:false,reason:'minute',waitMs:0}
 if(inSec.length>=RATE_PER_SEC)return {ok:false,reason:'second',waitMs:Math.max(30,1000-(now-inSec[0])+20)}
 sendTimes.push(now);return {ok:true}
}
// 限流可重试时做有上限的退避等待（最多 rateRetries 次，单次最多等 1200ms）；
// 触发每分钟额度上限则立即返回 false，不阻塞整串分段链。
async function acquireRateSlot(rateRetries=3){
 for(let i=0;i<=rateRetries;i++){
  const st=rateState()
  if(st.ok)return {ok:true}
  if(st.reason==='minute'||i===rateRetries)return {ok:false,reason:st.reason}
  await sleepMs(Math.min(1200,st.waitMs))
 }
 return {ok:false,reason:'rate'}
}
async function sendText(target,group,text,{exact=false,rateRetries=3}={}){
 const body=exact?clipExactRaw(text):clip(text)
 if(!client||!target||!body)return false
 const slot=await acquireRateSlot(rateRetries)
 if(!slot.ok){note('[Feishu] 发送被限流'+(slot.reason==='minute'?'（达每分钟上限）':'（退避重试后仍限流）')+'，停止该条发送');return false}
 try{
  const res=await client.im.v1.message.create({
   params:{receive_id_type:group?'chat_id':'open_id'},
   data:{receive_id:target,msg_type:'text',content:JSON.stringify({text:body})}
  })
  if(res&&res.code!==undefined&&res.code!==0){
   note('[Feishu] 发送失败：'+res.code+' - '+res.msg)
   if(GONE_MARKS.some(m=>String(res.msg||'').includes(m)))forget(group?'chats':'users',target)
   return false
  }
  rememberFeed('out',body,group?'群':'私聊')
  return true
 }catch(e){
  note('[Feishu] 发送异常：'+e.message)
  if(GONE_MARKS.some(m=>String(e.message||'').includes(m)))forget(group?'chats':'users',target)
  return false
 }
}
// 从任意线程主动发一条；留空目标自动挑「最近说话的那个会话」或第一个已记录目标。
 function push(text,target='',group=true){
  const t=clip(text)
  if(!t)return Promise.resolve(false)
  if(!online||!client){note('[Feishu] 主动推送失败：机器人未连上');return Promise.resolve(false)}
  const pick=pickTarget(target,group,{current,data:targets()})
  if(!pick.target){note('[Feishu] 主动推送失败：还没记录到目标（先在飞书里发一条消息）');return Promise.resolve(false)}
  return sendText(pick.target,pick.group,t)
 }
 // 分段发：串行 + 260ms 间隔，避开 5 条/秒限流，也保证手机上顺序不乱。
 // 但不再给消息打 [1/3] 这种编号：碎片化本身就是噪音，长内容应该打包成文件，
 // 所以这里只在超过单条上限时逐字续发，标签一律不加。
 let segChain=Promise.resolve()
async function pushSegments(text,target='',group=true,opts={}){
 const parts=splitExact(text,Number(opts.maxLen)||1800)
 if(!parts.length)return {sent:0,total:0,ok:false}
 if(!online||!client){note('[Feishu] 分段推送失败：机器人未连上');return {sent:0,total:parts.length,ok:false}}
 const pick=pickTarget(target,group,{current,data:targets()})
 if(!pick.target){note('[Feishu] 分段推送失败：还没记录到目标');return {sent:0,total:parts.length,ok:false}}
 const run=async()=>{
  let n=0
  const delay=opts.delayMs===undefined?260:Math.max(0,Number(opts.delayMs)||0)
  for(let i=0;i<parts.length;i++){
   const ok=await sendText(pick.target,pick.group,parts[i],{exact:true,rateRetries:opts.rateRetries??3})
   if(!ok){
    // 任一段最终发送失败立即中止后续段：绝不跳过失联段继续发后面的正文造成「缺块假完整」（P1-8）
    note(`[Feishu] 第 ${i+1}/${parts.length} 段发送失败，已中止剩余 ${parts.length-i-1} 段避免正文断层`)
    return {sent:n,total:parts.length,ok:false,failedIndex:i}
   }
   n++
   if(i<parts.length-1&&delay>0)await new Promise(r=>setTimeout(r,delay))
  }
  return {sent:n,total:parts.length,ok:n===parts.length}
 }
 const task=segChain.then(run,run)
 segChain=task.then(()=>{},()=>{})
 return task
}
 // 传文件：先传 im/v1/files 拿 file_key，再用 file 消息发过去。
 // 长回答打包的 .md、终端里生成的图片/文档，都走这一条路 —— 手机上点开就是原文件。
 async function pushFile(filePath,{target='',group=true,caption='',name=''}={}){
  if(!online||!client){note('[Feishu] 传文件失败：机器人未连上');return false}
  const pick=pickTarget(target,group,{current,data:targets()})
  if(!pick.target){note('[Feishu] 传文件失败：还没记录到目标');return false}
  let st=null
  try{st=statSync(filePath)}catch(e){note('[Feishu] 传文件失败：读不到 '+filePath+'：'+e.message);return false}
  const fileName=name||basename(filePath)
  const ext=extname(fileName).toLowerCase()
  const isImage=['.png','.jpg','.jpeg','.webp','.gif'].includes(ext)&&st.size<9*1024*1024
  try{
   // 说明文字等「文件真传上去了」再发：先甩一句「点开文件看」结果文件没到，比不发更糟。
   if(isImage){
    const up=await client.im.v1.image.create({data:{image_type:'message',image:createReadStream(filePath)}})
    const key=up?.image_key||up?.data?.image_key
    if(!key){note('[Feishu] 传图失败：没拿到 image_key');return false}
    if(caption)await sendText(pick.target,pick.group,caption)
    const res=await client.im.v1.message.create({params:{receive_id_type:pick.group?'chat_id':'open_id'},
     data:{receive_id:pick.target,msg_type:'image',content:JSON.stringify({image_key:key})}})
    if(res&&res.code!==undefined&&res.code!==0){note('[Feishu] 传图失败：'+res.code+' - '+res.msg);return false}
    rememberFeed('out','[图片] '+fileName,pick.group?'群':'私聊')
    return true
   }
   const up=await client.im.v1.file.create({data:{file_type:'stream',file_name:fileName,file:createReadStream(filePath)}})
   const key=up?.file_key||up?.data?.file_key
   if(!key){note('[Feishu] 传文件失败：没拿到 file_key');return false}
   if(caption)await sendText(pick.target,pick.group,caption)
   const res=await client.im.v1.message.create({params:{receive_id_type:pick.group?'chat_id':'open_id'},
    data:{receive_id:pick.target,msg_type:'file',content:JSON.stringify({file_key:key})}})
   if(res&&res.code!==undefined&&res.code!==0){note('[Feishu] 传文件失败：'+res.code+' - '+res.msg);return false}
   rememberFeed('out','[文件] '+fileName,pick.group?'群':'私聊')
   return true
  }catch(e){
   // 99991672 就是应用没开 im:resource 权限：这不是网络抖动，重试没用，直接把原因钉在日志里。
   const body=e?.response?.data||e?.raw?.response?.data
   if(body?.code===99991672){state.fileBlocked=true;note('[Feishu] 传文件被拒：应用缺 im:resource 权限，去开发者后台开通后重新发布版本')}
   note('[Feishu] 传文件异常：'+e.message)
   return false
  }
 }
 // alert=true 时，模型提问 / 任务收工 / 出错主动告诉手机；飞书自己发起的那轮由主程序压掉，免得重复。
 function alert(text){return state.config.alert?push(text):Promise.resolve(false)}
 function setAlert(on){
  state.config=writeFeishuConfig({alert:!!on},configFile,msg=>note(msg))
  return state.config.alert
 }
 function status(){
  const d=targets(),conn=wsClient?.getConnectionStatus?.()||null
  return {
   enabled:state.config.enabled,started:state.started,online,
   state:conn?.state||(online?'connected':'idle'),appId:mask(state.config.app_id),
   openId:state.config.open_id?mask(state.config.open_id):'',
   alert:state.config.alert,sdk:!!Lark,reason:state.reason,lastError:state.lastError,
   fileBlocked:!!state.fileBlocked, // 应用没开 im:resource：文件/图片发不出去，长文只能走正文
   chats:Object.keys(d.chats).length,users:Object.keys(d.users).length,
   current:current?.target?mask(current.target):'',feed:feed.slice(-8)
  }
 }
 async function start(){
  if(!state.config.enabled){state.reason='配置里 enabled=false';note('[Feishu] 未启用，跳过飞书接入');return {ok:false,reason:state.reason}}
  if(!(state.config.app_id&&state.config.app_secret)){state.reason='缺 app_id/app_secret';note('[Feishu] '+state.reason+'，跳过飞书接入');return {ok:false,reason:state.reason}}
  try{Lark=await import('@larksuiteoapi/node-sdk')}
  catch(e){state.reason='未安装 @larksuiteoapi/node-sdk';note('[Feishu] '+state.reason+'：'+e.message);return {ok:false,reason:state.reason}}
  const base={appId:state.config.app_id,appSecret:state.config.app_secret,
  loggerLevel:Lark.LoggerLevel?.error??1,logger:quietLogger}
  client=new Lark.Client(base)
  if(state.config.open_id)remember('users',state.config.open_id)
  const dispatcher=new Lark.EventDispatcher({loggerLevel:Lark.LoggerLevel?.error??1,logger:quietLogger}).register({
   'im.message.receive_v1':data=>{
    // 3 秒内返回，重活丢到下一个 tick，绝不卡住长连接事件循环。
    Promise.resolve().then(()=>onEvent(data)).catch(e=>note('[Feishu] 事件处理出错：'+e.message))
    return undefined
   }
  })
  wsClient=new Lark.WSClient({...base,autoReconnect:true,
   onReady:()=>{online=true;emit('connected','长连接已连上，手机可以直接说话了')},
   onError:e=>{online=false;state.lastError=e.message;emit('error','连接失败：'+e.message)},
   onReconnecting:()=>{online=false;emit('reconnecting','长连接断开，正在重连…')},
   onReconnected:()=>{online=true;emit('connected','长连接已恢复')}})
  state.started=true
  try{await wsClient.start({eventDispatcher:dispatcher})}
  catch(e){state.reason='启动失败：'+e.message;note('[Feishu] '+state.reason)}
  return {ok:state.started,reason:state.reason}
 }
 function stop(){
  try{wsClient?.close?.({force:true})}catch{}
  online=false;state.started=false
 }
 async function onEvent(data){
  const m=parseMessage(data)
  const verdict=shouldHandle(m,{seen})
  if(!verdict.ok)return
  if(m.messageId){seen.add(m.messageId);if(seen.size>1000)seen.delete(seen.values().next().value)}
  // 权限前置（P1-7）：黑名单/被拒用户绝不在权限检查前落盘 targets 或改写 current 默认推送目标
  if(typeof accessCheck==='function'){
   let acc=null
   try{acc=await accessCheck(m)}catch(e){acc={ok:false,reason:'权限检查异常：'+e.message}}
   if(acc&&acc.ok===false){
    note(`[Feishu] 权限拒绝（不记目标、不改当前会话）：${acc.reason||'无权限'}`)
    if(typeof onReject==='function'){try{await onReject(m,acc)}catch{}}
    return
   }
  }
  remember(m.group?'chats':'users',m.target)
  if(!m.group&&m.openId)remember('users',m.openId)
  current={target:m.target,group:m.group}
  rememberFeed('in',m.text,m.group?'群':'私聊')
  note(`[Feishu] 收到${m.group?'群':'私聊'}消息：${m.text.slice(0,60)}`)
  if(typeof onText!=='function')return
  try{await onText({...m,reply:text=>push(text,m.target,m.group)})}
  catch(e){note('[Feishu] Weekend 回调出错：'+e.message);push('出错：'+e.message,m.target,m.group).catch(()=>{})}
 }
 return {start,stop,push,pushSegments,pushFile,alert,setAlert,status,targets,rememberFeed,logs:()=>logs.slice(),
  get config(){return state.config},get online(){return online},
  isOnline:()=>online,current:()=>current,_handleEvent:onEvent}
}

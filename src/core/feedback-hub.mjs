// 常驻实时反馈 Hub：一个 HTTP server（仅 127.0.0.1）+ SSE 下行 + POST 上行，token/sessionId 双校验。
// 问题不再每问一次起一个临时端口；终端与网页双通道抢答，同一道题先提交者生效，另一端收到 closed 自动收起。
import http from 'node:http'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {deckHtml,parseIntent,canRun} from '../cli/action-deck.mjs'

const MAX_BODY=128*1024
const MAX_QUESTIONS=4
const MAX_OPTIONS=8

export function normalizeAskPayload(input){
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('提问参数必须是对象')
 const rawItems=Array.isArray(input.questions)&&input.questions.length?input.questions:[input]
 if(rawItems.length<1||rawItems.length>MAX_QUESTIONS)throw Error(`一次提问需要 1-${MAX_QUESTIONS} 个问题`)
 return rawItems.map((q,i)=>{
  if(!q||typeof q!=='object')throw Error(`第 ${i+1} 题格式错误`)
  const question=String(q.question??'').trim()
  if(!question)throw Error(`第 ${i+1} 题缺少 question`)
  const rawOpts=q.options===undefined?[]:q.options
  if(!Array.isArray(rawOpts))throw Error(`第 ${i+1} 题 options 必须是数组`)
  if(rawOpts.length>MAX_OPTIONS)throw Error(`第 ${i+1} 题选项最多 ${MAX_OPTIONS} 个`)
  const seen=new Set(),options=[]
  for(const o of rawOpts){
   const opt=typeof o==='string'?{label:o,description:''}:{label:String(o?.label??'').trim(),description:String(o?.description??'').trim(),...(o?.preview?{preview:String(o.preview)}:{})}
   if(!opt.label)throw Error(`第 ${i+1} 题存在空 label 选项`)
   if(seen.has(opt.label))continue
   seen.add(opt.label);options.push(opt)
  }
  const header=String(q.header??'').trim()||Array.from(question).slice(0,12).join('')
  return {header,question,multiSelect:!!q.multiSelect,options}
 })
}

function readBody(req){
 return new Promise((resolve,reject)=>{
  let size=0,chunks=[]
  req.on('data',c=>{
   size+=c.length
   if(size>MAX_BODY){reject(Object.assign(Error('请求体过大'),{statusCode:413}));req.destroy();return}
   chunks.push(c)
  })
  req.on('end',()=>{
   const s=Buffer.concat(chunks).toString('utf8')
   if(!s)return resolve({})
   try{resolve(JSON.parse(s))}catch{reject(Object.assign(Error('JSON 格式错误'),{statusCode:400}))}
  })
  req.on('error',reject)
 })
}

function sendJson(res,status,obj){
 const body=JSON.stringify(obj)
 res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'})
 res.end(body)
}

// 派活台页面的 Vue 运行时：直接吃项目里已装的全局构建（含模板编译器），不额外起构建链。
let vueCache=null
function vueGlobal(){
 if(vueCache!==null)return vueCache
 try{vueCache=readFileSync(new URL('../../node_modules/vue/dist/vue.global.prod.js',import.meta.url),'utf8')}
 catch{vueCache=''}
 return vueCache
}

export class FeedbackHub extends EventEmitter{
 constructor({sessionId=randomUUID(),timeoutMs=600000}={}){
  super()
  this.token=randomUUID()
  this.sessionId=sessionId
  this.timeoutMs=timeoutMs
  this.clients=new Set()
  this.pending=new Map()
  this.port=0
  this.server=http.createServer((req,res)=>{this.handle(req,res).catch(e=>{if(!res.writableEnded)sendJson(res,e.statusCode||500,{error:e.message||'服务器错误'})})})
  this.server.on('connection',s=>{s.setNoDelay?.(true);s.unref?.()})
  this.heartbeat=setInterval(()=>{for(const res of this.clients){try{res.write(': ping\n\n')}catch{}}},15000)
  this.heartbeat.unref?.()
 }
 get url(){return this.port?`http://127.0.0.1:${this.port}/?token=${this.token}`:''}
 async start(){
  if(this.port)return this.url
  await new Promise((resolve,reject)=>{
   const onErr=e=>{this.server.off('listening',onListen);reject(e)}
   const onListen=()=>{this.server.off('error',onErr);resolve()}
   this.server.once('error',onErr)
   this.server.once('listening',onListen)
   this.server.listen(0,'127.0.0.1')
  })
  this.port=this.server.address().port
  this.server.unref?.()
  return this.url
 }
 close(){
  if(this._closePromise)return this._closePromise
  this._closePromise=this._doClose().finally(()=>{this._closePromise=null})
  return this._closePromise
 }
 async _doClose(){
  clearInterval(this.heartbeat)
  for(const req of [...this.pending.values()])this._finish(req,{action:'cancel',reason:'shutdown'},'shutdown')
  for(const res of this.clients){try{res.end()}catch{}}
  this.clients.clear()
  if(!this.port)return
  const port=this.port;this.port=0
  await new Promise(resolve=>{
   try{this.server.close(()=>resolve())}catch{resolve();return}
   // 主动断开 SSE 与 fetch keep-alive 残留连接，避免 server.close 回调永久悬挂
   try{this.server.closeIdleConnections?.()}catch{}
   try{this.server.closeAllConnections?.()}catch{}
  })
 }
 push(obj){
  const line=`data: ${JSON.stringify(obj)}\n\n`
  for(const res of [...this.clients]){try{res.write(line)}catch{this.clients.delete(res)}}
 }
 checkAuth(req,res,url){
  const tok=req.method==='GET'?url.searchParams.get('token'):null
  if(req.method==='GET'&&tok!==this.token){sendJson(res,403,{error:'forbidden'});return false}
  // 防跨站 CSRF：浏览器跨源 POST 带 Origin 时必须是本面板源（token 是第一道防线，这里是第二道）
  const origin=req.headers.origin
  if(origin&&origin!==`http://127.0.0.1:${this.port}`&&origin!==`http://localhost:${this.port}`){sendJson(res,403,{error:'origin forbidden'});return false}
  return true
 }
 async handle(req,res){
  const url=new URL(req.url||'/',`http://127.0.0.1:${this.port}`)
  if(req.method==='OPTIONS'){res.writeHead(405).end();return}
  if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/panel')){
   if(!this.checkAuth(req,res,url))return
   res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'})
   res.end(panelHtml(this.token,this.sessionId));return
  }
  // ── 派活台：说人话 → 猫复述 → 填进终端或就地执行 ──
  if(req.method==='GET'&&url.pathname==='/deck'){
   if(!this.checkAuth(req,res,url))return
   res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'})
   res.end(deckHtml(this.token,this.sessionId));return
  }
  if(req.method==='GET'&&url.pathname==='/deck/vue.js'){
   if(!this.checkAuth(req,res,url))return
   const js=vueGlobal()
   if(!js)return sendJson(res,404,{error:'找不到 node_modules/vue/dist/vue.global.prod.js'})
   res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'max-age=86400','x-content-type-options':'nosniff'})
   res.end(js);return
  }
  if(req.method==='GET'&&url.pathname==='/deck/state'){
   if(!this.checkAuth(req,res,url))return
   const s=typeof this.deckState==='function'?this.deckState()||{}:{}
   return sendJson(res,200,{room:s.room||'私聊',mode:s.mode||'本地记录',memory:Number(s.memory)||0,feishu:!!s.feishu,panelUrl:'/panel?token='+encodeURIComponent(this.token)})
  }
  if(req.method==='POST'&&url.pathname==='/deck/parse'){
   if(!this.checkAuth(req,res,url))return
   const body=await readBody(req)
   if(body.token!==this.token||body.sessionId!==this.sessionId)return sendJson(res,403,{error:'token/sessionId 不匹配'})
   const text=String(body.text||'').slice(0,400)
   return sendJson(res,200,{ok:true,candidates:parseIntent(text).map(({words,score,...a})=>a)})
  }
  if(req.method==='POST'&&url.pathname==='/deck/run'){
   if(!this.checkAuth(req,res,url))return
   const body=await readBody(req)
   if(body.token!==this.token||body.sessionId!==this.sessionId)return sendJson(res,403,{error:'token/sessionId 不匹配'})
   const cmd=String(body.cmd||'').trim().slice(0,300)
   if(!canRun(cmd))return sendJson(res,400,{error:'这条不在这里执行：需要真实按键的交互命令只能在终端里点'})
   if(typeof this.onDeckRun!=='function')return sendJson(res,503,{error:'终端没接上执行口'})
   try{const out=await this.onDeckRun(cmd);return sendJson(res,200,{ok:true,text:String(out||'')})}
   catch(e){return sendJson(res,e.statusCode||400,{error:e.message||'执行失败'})}
  }
  if(req.method==='POST'&&url.pathname==='/deck/type'){
   if(!this.checkAuth(req,res,url))return
   const body=await readBody(req)
   if(body.token!==this.token||body.sessionId!==this.sessionId)return sendJson(res,403,{error:'token/sessionId 不匹配'})
   const cmd=String(body.cmd||'').trim().slice(0,300)
   if(!cmd)return sendJson(res,400,{error:'内容为空'})
   if(typeof this.onDeckType!=='function')return sendJson(res,503,{error:'终端没接上输入口'})
   try{return sendJson(res,200,{ok:!!this.onDeckType(cmd)})}
   catch(e){return sendJson(res,400,{error:e.message||'填不进去'})}
  }
  if(req.method==='GET'&&url.pathname==='/events'){
   if(!this.checkAuth(req,res,url))return
   res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-transform',connection:'keep-alive','x-accel-buffering':'no'})
   res.write(`data: ${JSON.stringify({type:'hello',sessionId:this.sessionId,pending:this.pendingSnapshot()})}\n\n`)
   this.clients.add(res)
   req.on('close',()=>{this.clients.delete(res)})
   return
  }
  if(req.method==='GET'&&url.pathname==='/api/state'){
   if(!this.checkAuth(req,res,url))return
   sendJson(res,200,{ok:true,sessionId:this.sessionId,pending:this.pendingSnapshot()});return
  }
  if(req.method==='POST'&&url.pathname==='/answer'){
   if(!this.checkAuth(req,res,url))return
   const body=await readBody(req)
   if(body.token!==this.token||body.sessionId!==this.sessionId)return sendJson(res,403,{error:'token/sessionId 不匹配'})
   try{const out=this.answerLocal(String(body.id||''),body);return sendJson(res,200,out)}
   catch(e){return sendJson(res,e.statusCode||400,{error:e.message})}
  }
  if(req.method==='POST'&&url.pathname==='/inject'){
   if(!this.checkAuth(req,res,url))return
   const body=await readBody(req)
   if(body.token!==this.token||body.sessionId!==this.sessionId)return sendJson(res,403,{error:'token/sessionId 不匹配'})
   const text=String(body.text||'').trim()
   if(!text)return sendJson(res,400,{error:'内容不能为空'})
   if(text.length>8000)return sendJson(res,400,{error:'内容过长（最多 8000 字）'})
   const kind=body.kind==='note'?'note':'instruction'
   const ev={type:'inject_ack',ok:true,kind,text:text.slice(0,200)}
   this.push(ev)
   this.emit('inject',{text,kind,at:Date.now()})
   return sendJson(res,200,{ok:true,kind})
  }
  sendJson(res,404,{error:'not found'})
 }
 pendingSnapshot(){
  const out=[]
  for(const req of this.pending.values()){
   if(req.done)continue
   const item=req.items[req.index]
   out.push({id:req.id,sessionId:this.sessionId,room:req.room,index:req.index,total:req.items.length,item,header:item.header,question:item.question,multiSelect:item.multiSelect,options:item.options,queue:req.items.map(x=>x.question),expiresAt:req.expiresAt})
  }
  return out
 }
 _present(req){
  const item=req.items[req.index]
  const payload={id:req.id,sessionId:this.sessionId,room:req.room,index:req.index,total:req.items.length,item,header:item.header,question:item.question,multiSelect:item.multiSelect,options:item.options,queue:req.items.map(x=>x.question),expiresAt:req.expiresAt}
  this.push({type:'question',id:req.id,sessionId:this.sessionId,room:req.room,index:req.index,total:req.items.length,header:item.header,question:item.question,multiSelect:item.multiSelect,options:item.options,queue:req.items.map(x=>x.question),expiresAt:req.expiresAt})
  this.emit('present',payload)
 }
 ask(payload,{signal,timeoutMs,room=null}={}){
  const items=normalizeAskPayload(payload)
  if(signal?.aborted)return Promise.reject(Object.assign(Error('已中止'),{name:'AbortError'}))
  const id='q-'+randomUUID().slice(0,8)
  const ms=Number(timeoutMs)>0?Number(timeoutMs):this.timeoutMs
  return new Promise((resolve,reject)=>{
   const req={id,room,items,index:0,answers:[],notes:[],resolve,reject,done:false,timer:null,expiresAt:ms?Date.now()+ms:undefined}
   if(ms){req.timer=setTimeout(()=>this._finish(req,{action:'timeout'},'timeout'),ms);req.timer.unref?.()}
   const onAbort=()=>{if(!req.done){req.done=true;this._cleanup(req);this.pending.delete(id);this.push({type:'closed',id,room:req.room,reason:'aborted'});this.emit('closed',{id,room:req.room,reason:'aborted'});reject(Object.assign(Error('已中止'),{name:'AbortError'}))}}
   req.onAbort=()=>{signal?.removeEventListener('abort',onAbort)}
   if(signal)signal.addEventListener('abort',onAbort,{once:true})
   this.pending.set(id,req)
   this._present(req)
  })
 }
 _cleanup(req){
  clearTimeout(req.timer)
  req.onAbort?.()
 }
 _finish(req,value,reason,source='web'){
  if(req.done)return false
  req.done=true
  this._cleanup(req)
  this.pending.delete(req.id)
  this.push({type:'closed',id:req.id,room:req.room,reason})
  this.emit('closed',{id:req.id,room:req.room,reason,source})
  req.resolve(value)
  return true
 }
 answerLocal(id,body={}){
  const req=this.pending.get(String(id))
  if(!req||req.done){const e=Error('该问题已结束或已被另一端回答');e.statusCode=409;throw e}
  if(body.index!==undefined&&Number(body.index)!==req.index){const e=Error('题目序号已变化，请按当前题回答');e.statusCode=409;throw e}
  const action=['accept','cancel','decline'].includes(body.action)?body.action:'accept'
  if(action==='cancel'){
   this._finish(req,{action:'cancel',answers:req.answers,message:'用户取消了这次提问，不要重复追问同一个问题。'},'cancelled',body.source||'web')
   return {ok:true,done:true,action:'cancel'}
  }
  const item=req.items[req.index]
  const notes=String(body.notes||'').trim().slice(0,4000)
  if(action==='decline'){
   req.answers.push({header:item.header,question:item.question,skipped:true,notes,source:body.source||'web'})
  }else{
   const other=String(body.other||'').trim().slice(0,4000)
   let ans=[]
   if(Array.isArray(body.answer))ans=body.answer.map(x=>String(x).trim()).filter(Boolean)
   else if(body.answer!==undefined&&String(body.answer).trim()!=='')ans=[String(body.answer).trim()]
   if(item.options.length&&ans.length){
    const labels=new Set(item.options.map(o=>o.label))
    const bad=ans.filter(a=>!labels.has(a))
    if(bad.length&& !other){const e=Error('答案不在选项中：'+bad.join('、')+'（自定义回答请放 other）');e.statusCode=400;throw e}
    if(other)ans=ans.filter(a=>labels.has(a))
   }
   if(!item.multiSelect&&ans.length>1)ans=[ans[0]]
   if(!ans.length&&!other){const e=Error('请选择一个选项，或在自定义框里写回答');e.statusCode=400;throw e}
   req.answers.push({header:item.header,question:item.question,answer:item.multiSelect?ans:ans[0]||'',...(other?{other}:{}),...(notes?{notes}:{}),source:body.source||'web'})
  }
  const last=req.answers[req.answers.length-1]
  const summary=formatSingleAnswer(last)
  this.push({type:'item_answered',id:req.id,index:req.index,answer:summary,source:body.source||'web'})
  this.emit('answered',{id:req.id,room:req.room,index:req.index,total:req.items.length,summary,answer:last,source:body.source||'web'})
  req.index++
  if(req.index>=req.items.length){
   this._finish(req,{action:'accept',answers:req.answers},'answered',body.source||'web')
   return {ok:true,done:true,action:'accept'}
  }
  this._present(req)
  return {ok:true,done:false,index:req.index,action:action}
 }
 // 用户在提问未答时直接插话（终端 /chahua 或面板 instruction）：立刻结束当前提问，把插话内容作为答复送回模型，避免模型卡在 await ask
 // room 传入时只结束该房间的待答提问，绝不跨房间串台（A 房间一句插话把 B 房间的 ask_user 终结掉，P1-14）
 interject(text,source='terminal',room=undefined){
  const t=String(text||'').trim()
  if(!t||!this.pending.size)return false
  const targets=[...this.pending.values()].filter(req=>room===undefined||!req.room||req.room===room)
  if(!targets.length)return false
  for(const req of targets)this._finish(req,{action:'interject',text:t,answers:req.answers,message:'用户没有逐项勾选，而是直接发来插话/补充指令；请优先按这条插话调整并继续。'},'interject',source)
  return true
 }
 formatForModel(result){
  if(result.action==='interject')return JSON.stringify({action:'interject',instruction:result.text,note:result.message,previousAnswers:result.answers},null,2)
  if(result.action==='cancel')return JSON.stringify({action:'cancel',note:result.message,previousAnswers:result.answers},null,2)
  if(result.action==='timeout')return JSON.stringify({action:'timeout',note:'用户暂时未作答（已超时）。请给出合理默认方案或稍后再确认，不要反复追问。'},null,2)
  const answers=result.answers.map(a=>{
   let val=''
   if(a.skipped)val='（用户跳过）'
   else{
    const chosen=Array.isArray(a.answer)?a.answer.join('、'):String(a.answer||'')
    if(a.other)val=chosen?`${a.other}（已选：${chosen}）`:a.other
    else val=chosen
   }
   return {question:a.question,answer:val,...(a.notes?{notes:a.notes}:{}),...((a.other||a.notes)?{priorityNote:'用户自定义内容/见解优先级高于默认判断'}:{})}
  })
  return JSON.stringify({action:'accept',answers,note:'用户已作答；answer/other/notes 均为用户真实输入，notes 与 other 是用户的直接见解，优先级高于你的默认假设。'},null,2)
 }
}

export function formatSingleAnswer(a){
 if(a.skipped)return `（跳过${a.notes?` · 见解：${a.notes}`:''}）`
 const parts=[]
 if(a.answer!=='')parts.push(Array.isArray(a.answer)?a.answer.join('、'):String(a.answer))
 if(a.other)parts.push(`自定义：${a.other}`)
 if(a.notes)parts.push(`见解：${a.notes}`)
 return parts.join(' · ')||'（空）'
}

function panelHtml(token,sessionId){
 return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekend 实时反馈面板</title>
<style>
:root{color-scheme:dark;--bg:#141210;--card:#1f1b17;--line:#3a3128;--fg:#f4ece1;--muted:#b7a894;--accent:#f39c12;--green:#4ade80;--red:#f87171}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{position:sticky;top:0;background:rgba(20,18,16,.95);border-bottom:1px solid var(--line);padding:12px 20px;display:flex;align-items:center;justify-content:space-between;z-index:5}
h1{font-size:17px;margin:0;color:var(--accent)}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--red);margin-right:6px}.dot.on{background:var(--green)}
main{max-width:860px;margin:0 auto;padding:20px 16px 60px}.muted{color:var(--muted);font-size:13px}
.box,.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:16px}
.card.active{border-color:var(--accent);box-shadow:0 0 0 1px rgba(243,156,18,.2)}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;background:#33291d;color:var(--accent);font-size:12px;margin-right:8px}
.opt{display:block;width:100%;text-align:left;margin:8px 0;padding:11px 13px;border-radius:9px;border:1px solid var(--line);background:#27221d;color:var(--fg);cursor:pointer;font:inherit}
.opt:hover{border-color:var(--accent)}.opt.sel{border-color:var(--accent);background:#3a2b14}
.opt small{display:block;color:var(--muted);margin-top:3px}
input[type=text],textarea{width:100%;background:#141210;color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:inherit;margin-top:6px}
textarea{min-height:74px;resize:vertical}
label.field{display:block;margin-top:12px;font-size:13px;color:var(--muted)}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}
button.btn{padding:9px 16px;border-radius:8px;border:1px solid var(--line);background:#2c251d;color:var(--fg);cursor:pointer;font:inherit}
button.primary{background:var(--accent);border-color:var(--accent);color:#1a1205;font-weight:700}
button.danger{color:var(--red)}button:hover{filter:brightness(1.1)}
#toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#2c251d;border:1px solid var(--accent);padding:8px 16px;border-radius:999px;display:none;max-width:90vw}
.queue{padding:10px 14px;border-left:3px solid var(--line);margin:4px 0;color:var(--muted);font-size:13px}.queue.cur{border-left-color:var(--accent);color:var(--fg)}
</style></head>
<body><header><h1>🐱 Weekend 实时反馈面板</h1><div class="muted"><a href="/deck?token=${encodeURIComponent(token)}" style="color:#f39c12;text-decoration:none">派活台 ↗</a> · <span id="dot" class="dot"></span><span id="conn">连接中…</span> · 会话 ${sessionId.slice(0,8)}</div></header>
<main>
<div class="box">
 <div style="font-weight:700;color:var(--accent)">直接插话 / 加自己的见解</div>
 <div class="muted">不用等加菲猫提问：指令会立刻打断当前等待、插队进正在跑的模型；备注只进入上下文。</div>
 <textarea id="injectText" placeholder="例如：先别写架构，加一张时序图；或者把第 2 步换成吃千层面…"></textarea>
 <div class="row"><button class="btn primary" onclick="sendInject('instruction')">作为指令插话</button><button class="btn" onclick="sendInject('note')">只作备注注入上下文</button></div>
</div>
<div id="statusLine" class="muted" style="margin:8px 2px"></div>
<div id="cards"><div class="box muted" id="empty">当前没有待回答的问题。加菲猫需要你拍板时，问题卡片会实时出现在这里。</div></div>
</main><div id="toast"></div>
<script>
const TOKEN=${JSON.stringify(token)},SESSION=${JSON.stringify(sessionId)};
let pending=new Map(),sel=new Map();
const $=s=>document.querySelector(s);
function toast(t){const el=$('#toast');el.textContent=t;el.style.display='block';clearTimeout(toast.t);toast.t=setTimeout(()=>el.style.display='none',3200)}
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:TOKEN,sessionId:SESSION,...body})});const j=await r.json().catch(()=>({}));if(!r.ok){toast(j.error||('请求失败 '+r.status));if(r.status===409){pending.delete(body.id);render()}throw Error(j.error||'failed')}return j}
function stateOf(id){if(!sel.has(id))sel.set(id,{checks:new Set(),answer:'',other:'',notes:''});return sel.get(id)}
function render(){
 const wrap=$('#cards');wrap.innerHTML='';
 if(!pending.size){wrap.innerHTML='<div class="box muted" id="empty">当前没有待回答的问题。加菲猫需要你拍板时，问题卡片会实时出现在这里。</div>';return}
 for(const [id,q] of pending){
  const st=stateOf(id),card=document.createElement('div');card.className='card active';
  const multi=!!q.multiSelect,opts=Array.isArray(q.options)?q.options:[];
  let h='<div><span class="badge">'+esc(q.header||'选择')+'</span><span class="muted">第 '+(q.index+1)+' / '+q.total+' 题 · 编号 '+esc(id)+'</span></div><h2 style="font-size:17px;margin:10px 0">'+esc(q.question)+'</h2>';
  opts.forEach((o,i)=>{const on=multi?st.checks.has(o.label):st.answer===o.label;h+='<button class="opt'+(on?' sel':'')+'" data-act="opt" data-label="'+escAttr(o.label)+'">'+esc((multi?'['+(on?'x':' ')+'] ':'')+(i+1)+'. '+o.label)+(o.description?'<small>'+esc(o.description)+'</small>':'')+'</button>'});
  h+='<label class="field">自定义回答（Other，不选选项直接写也行）<input type="text" data-role="other" value="'+escAttr(st.other)+'" placeholder="写下你的答案…"></label>';
  h+='<label class="field">补充见解 notes（会优先于我的默认判断）<input type="text" data-role="notes" value="'+escAttr(st.notes)+'" placeholder="比如：预算别超 200，味道优先…"></label>';
  h+='<div class="row"><button class="btn primary" data-act="submit">提交本题回答</button><button class="btn" data-act="decline">跳过本题</button><button class="btn danger" data-act="cancel">取消这次提问</button></div>';
  card.innerHTML=h;
  card.onclick=e=>{
   const b=e.target.closest('[data-act]');if(!b)return;const act=b.dataset.act;
   if(act==='opt'){
    const label=b.dataset.label;
    if(multi){if(st.checks.has(label))st.checks.delete(label);else st.checks.add(label)}else{st.answer=st.answer===label?'':label}
    render();return;
   }
   st.other=card.querySelector('[data-role=other]').value;
   st.notes=card.querySelector('[data-role=notes]').value;
   if(act==='submit'){
    const answer=multi?[...st.checks]:st.answer;
    post('/answer',{id,index:q.index,action:'accept',answer,other:st.other,notes:st.notes}).then(()=>{if(!pending.size||pending.get(id)===undefined){}toast('回答已发回终端')}).catch(()=>{});
   }else if(act==='decline'){post('/answer',{id,index:q.index,action:'decline',notes:st.notes}).then(()=>toast('已跳过本题')).catch(()=>{})}
   else if(act==='cancel'){post('/answer',{id,action:'cancel'}).then(()=>toast('已取消本次提问')).catch(()=>{})}
  };
  card.oninput=e=>{const r=e.target.dataset.role;if(r==='other')st.other=e.target.value;if(r==='notes')st.notes=e.target.value};
  wrap.appendChild(card);
 }
}
function esc(s){return String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}
function escAttr(s){return esc(s).replace(/"/g,'&quot;')}
async function sendInject(kind){
 const text=$('#injectText').value.trim();if(!text)return toast('先写点内容');
 await post('/inject',{text,kind});$('#injectText').value='';toast(kind==='note'?'备注已注入上下文':'插话已发给终端和加菲猫');
}
function connect(){
 const es=new EventSource('/events?token='+encodeURIComponent(TOKEN));
 es.onopen=()=>{$('#dot').classList.add('on');$('#conn').textContent='实时已连接'};
 es.onerror=()=>{$('#dot').classList.remove('on');$('#conn').textContent='重连中…'};
 es.onmessage=ev=>{
  let m;try{m=JSON.parse(ev.data)}catch{return}
  if(m.type==='hello'){pending=new Map((m.pending||[]).map(q=>[q.id,q]));sel.clear();render()}
  else if(m.type==='question'){
   const prev=pending.get(m.id);
   if(prev&&prev.index!==m.index){sel.delete(m.id)}
   pending.set(m.id,m);render();
  }else if(m.type==='status'){$('#statusLine').textContent=m.text||''}
  else if(m.type==='item_answered'){$('#statusLine').textContent='✓ '+m.id+' → '+m.answer+'（来源：'+(m.source==='web'?'网页':'终端')+'）'}
  else if(m.type==='closed'){
   if(pending.has(m.id))pending.delete(m.id);
   sel.delete(m.id);
   $('#statusLine').textContent='问题 '+m.id+' 已结束（'+m.reason+'）';
   render();
  }
 };
}
connect();render();
</script></body></html>`
}

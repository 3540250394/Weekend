// 飞书端侧助理内核：盯状态、到点提醒、定期复盘、助理指令。
// 和「手机对话 CLI」的区别：不把终端输出倒给手机，只在异常/进度/复盘时主动开口。
// 依赖全部注入（bot / collect / generate / now），纯逻辑可离线单测，绝不裸 console 打 TTY。
import {readFileSync,writeFileSync,mkdirSync,renameSync,appendFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const DATA_DIR=join(dirname(fileURLToPath(import.meta.url)),'..','data')
export const DEFAULT_STATE_FILE=join(DATA_DIR,'feishu_assistant.json')
export const DEFAULT_REFLECT_LOG=join(DATA_DIR,'feishu_reflections.jsonl')

export const DEFAULT_CONFIG={
 watch:true,             // 主动盯梢总开关
 echo:false,             // 是否把终端输出原样回显到手机；默认关
 mirror:true,            // 终端「任务进度」精简同步；不是全量回显，只留精华
 mirrorMs:1200,          // 进度镜像节流窗口
 heartbeatMs:30000,      // 巡检周期
 stuckMs:600000,         // 任务跑多久算卡住
 stuckRepeatMs:1800000,  // 同一卡住提醒的最短间隔
 questionMs:180000,      // 提问等多久没拍板算晾着
 idleGoalMs:3600000,     // 有目标但多久没动静算停滞
 reflectEveryMs:1800000, // 复盘最短间隔
 reflectMinTurns:4,      // 至少新增几条聊天才复盘
 quietHours:'',          // 免打扰时段，如 "23:00-08:00"
 maxPushesPerHour:30,    // 主动推送上限（按真实分段条数计），防刷屏
 longAsFile:900,         // 超过这个字数就不再在聊天里铺开，打包成 .md 文件发过去
 pushDir:'',             // 打包文件落盘目录；留空用 data/push
}

function readState(file){
 try{const v=JSON.parse(readFileSync(file,'utf8'));return v&&typeof v==='object'?v:{}}catch{return {}}
}
function writeState(file,v,onError=null){
 try{
  mkdirSync(dirname(file),{recursive:true})
  const tmp=file+'.tmp'
  writeFileSync(tmp,JSON.stringify(v,null,2),'utf8')
  renameSync(tmp,file)
 }catch(e){if(onError)onError('写助理状态失败：'+e.message)}
}
export function readAssistantConfig(file=DEFAULT_STATE_FILE){
 const raw=readState(file),c={}
 for(const k of Object.keys(DEFAULT_CONFIG)){
  const v=raw[k]
  c[k]=v===undefined?DEFAULT_CONFIG[k]:typeof DEFAULT_CONFIG[k]==='boolean'?v===true||v==='true':typeof DEFAULT_CONFIG[k]==='number'?(Number(v)>0?Number(v):DEFAULT_CONFIG[k]):String(v)
 }
 return c
}

const clipLine=(s,n=70)=>{
 const t=String(s??'').replace(/\s+/g,' ').trim()
 const a=Array.from(t)
 return a.length>n?a.slice(0,n).join('')+'…':t
}
export function fmtDuration(ms){
 const s=Math.max(0,Math.floor(Number(ms||0)/1000))
 if(s<60)return s+' 秒'
 const m=Math.floor(s/60)
 if(m<60)return m+' 分钟'
 const h=Math.floor(m/60)
 return h<24?`${h} 小时 ${m%60} 分`:`${Math.floor(h/24)} 天 ${h%24} 小时`
}
// "23:00-08:00" 支持跨夜；空串或格式错一律不拦。
export function inQuietHours(date,spec=''){
 const m=/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(spec||'').trim())
 if(!m)return false
 const a=(+m[1])*60+(+m[2]),b=(+m[3])*60+(+m[4])
 if(a>1440||b>1440||+m[2]>59||+m[4]>59)return false
 const cur=date.getHours()*60+date.getMinutes()
 return a===b?true:a<b?(cur>=a&&cur<b):(cur>=a||cur<b)
}

// 终端输出 → 飞书只留「任务进度精华」：模型正文、用户自己那行、装饰行、启动横幅全丢。
export function compactProgress(text,opts={}){
 if(opts.ai)return '' // 模型正文不走镜像，飞书端不刷长篇
 const out=[]
 for(const raw of String(text??'').replace(/\r/g,'').split('\n')){
  let l=raw.replace(/\x1b\[[0-9;?]*[A-Za-z~]/g,'').replace(/\s+/g,' ').trim()
  if(!l||l.length<2)continue
  if(/^[\s│└─·❯●✓○⏱❓📴📶🌙✅⚠️👀🧭⏰🔕📖]+$/.test(l))continue
  if(/^❯/.test(l))continue
  if(/^●\s*(加菲猫|你|系统)/.test(l))continue
  if(/有新消息/.test(l))continue
  l=l.replace(/^[\s│└─·]+/,'').trim()
  if(!l||l.length<2)continue
  if(/^(面板 \/panel|聊天 \d+ 条已回带|实时反馈面板已就绪|飞书助理已上线|已带上最近|聊天记忆恢复失败|离线记录模式)/.test(l))continue
  if(/^用法：/.test(l))continue
  // 开机横幅与状态行不该往手机推：一次重启就刷三条，手机上全是「醒了」「飞书：长连接已连上」
  if(/^Weekend(\s·.*)?$/.test(l))continue
  if(/^醒了[。…]|^睡了[。…]/.test(l))continue
  if(/^飞书[：:]/.test(l))continue
  if(/^(目录|模型|权限|皮肤)\s/.test(l))continue
  out.push(l)
 }
 return [...new Set(out)].join('\n')
}

const pad2=n=>String(n).padStart(2,'0')
// 推送前的清洗：短话保持短，错误只留一句人话。
// 以前的「出岔子：模型服务 HTTP 403: {"error":{"message":"用户额度不足"...}}」整段 JSON 直接糊到手机上，
// 既看不懂又占屏，这里把 message 抠出来，其余细节留给终端。
export function tidyPush(text){
 let s=String(text??'').replace(/\r/g,'')
 // 旧分段编号（[1/3] 之类）一律抹掉
 s=s.replace(/^[ \t]*\[\d+\/\d+\][ \t]*/gm,'')
 s=s.replace(/[ \t]+$/gm,'')
 // 错误里的 JSON：抠出 message/msg 当一句话，再按状态码补个人话后缀
 s=s.replace(/HTTP\s*(\d{3})\s*[:：]?\s*(\{[\s\S]{0,400}?\})/g,(all,code,json)=>{
  let msg=''
  const m=/"message"\s*:\s*"([^"]{1,200})"|"msg"\s*:\s*"([^"]{1,200})"/.exec(json)
  if(m)msg=m[1]||m[2]||''
  if(!msg)msg='服务没答应'
  const n=Number(code)
  const hint=n===401?'（key 或权限不对）':n===403?'（多半是额度/权限，不是代码坏了）':n===429?'（被限流，等一会儿再试）':n>=500?'（对面服务挂了，过会儿再来）':''
  return `${msg}${hint}`
 })
 // 剩下没被包进 HTTP xxx 的裸 JSON 尾巴：截掉，别让它跟着推送刷屏
 s=s.replace(/\s*\{["\s]*error["\s]*:[\s\S]{0,400}$/g,'')
 return s.replace(/\n{3,}/g,'\n\n').trim()
}

// 长内容落成 Markdown 文件：手机上点开就是完整原文，不在聊天里铺几百行。
export function packMarkdown(text,{dir,title='',nowMs=Date.now()}={}){
 const out=dir||join(DATA_DIR,'push')
 mkdirSync(out,{recursive:true})
 const d=new Date(nowMs)
 const stamp=`${d.getFullYear()}${pad2(d.getMonth()+1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`
 const t=String(title||'推送').replace(/[\\/:*?"<>|\s]+/g,'-').replace(/^-+|-+$/g,'').slice(0,24)||'推送'
 const file=join(out,`${stamp}-${t}.md`)
 const head=`# ${title||'Weekend 推送'}\n\n- 时间：${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}\n- 字数：${Array.from(String(text)).length}\n\n---\n\n`
 writeFileSync(file,head+String(text)+'\n','utf8')
 return file
}

// 助理指令优先于「把这句话当终端输入」。返回 null 表示不是指令，退回对话通道。
export function parseCommand(text){
 const s=String(text??'').trim(),low=s.toLowerCase()
 if(!s)return null
 if(/^(状态|现在怎样|怎么样了|盯一下|报一下|情况|进度|status|watch)$/.test(low))return {kind:'status'}
 if(/^(盯住|开始盯|盯紧|看着|开盯|别睡|watch on)$/.test(low))return {kind:'watch-on'}
 if(/^(别盯了|不用盯|停止盯|静默|watch off|闭嘴)$/.test(low))return {kind:'watch-off'}
 if(/^(复盘|反思|小结|总结|回顾|reflect|digest)$/.test(low))return {kind:'reflect'}
 if(/^(回看|以前的复盘|翻记录|history|log)$/.test(low))return {kind:'history'}
 const z=/^(?:免打扰|安静|别吵|snooze)\s*(\d+)?\s*(分钟|分|小时|h|m)?$/i.exec(s)
 if(z){const n=Number(z[1]||60);const unit=String(z[2]||'');return {kind:'snooze',minutes:unit.startsWith('小')||unit==='h'?n*60:n}}
 const r=/^(?:提醒我|提醒|remind)\s+(.+)$/.exec(s)
 if(r){
  const body=r[1].trim()
  const at=/^(\d+)\s*(分钟|分|小时|h|m)\s*(?:后|之后)?\s*(.+)$/.exec(body)
  if(at){const n=Number(at[1]),mins=String(at[2]).startsWith('小')||at[2]==='h'?n*60:n;return {kind:'remind',text:at[3].trim(),minutes:mins}}
  return {kind:'remind',text:body,minutes:30}
 }
 if(/^(帮助|用法|能干什么|help|\?|？)$/.test(low))return {kind:'help'}
 return null
}

// 巡检结果 → 只在异常或状态变化时开口的事件。prev 为上一次快照，首次启动不追历史旧账。
export function detectEvents(snap,prev,cfg,now){
 const out=[]
 if(!snap||!cfg)return out
 const c={...DEFAULT_CONFIG,...cfg}
 const j=snap.job
 if(j&&j.startedAt&&now-j.startedAt>=c.stuckMs)
  out.push({key:'stuck:'+j.id,repeat:c.stuckRepeatMs,
   text:`⏱ 任务跑 ${fmtDuration(now-j.startedAt)} 还没收工：${clipLine(j.label||j.type||'在做事')}。我盯着，卡死会再报。`})
 const q=(snap.pending||[])[0]
 if(q&&q.askedAt&&now-q.askedAt>=c.questionMs)
  out.push({key:'question:'+q.id,repeat:c.questionMs*2,
   text:`❓ 加菲猫等你拍板 ${fmtDuration(now-q.askedAt)}：「${clipLine(q.question,60)}」，在飞书直接回编号或你的想法。`})
 if(snap.online===false&&prev&&prev.online!==false)
  out.push({key:'offline',repeat:60000,text:'📴 飞书长连接断了，正在重连，连上我再报一声。'})
 if(snap.online===true&&prev&&prev.online===false)
  out.push({key:'recovered',repeat:60000,text:'📶 长连接恢复，继续盯着。'})
 const g=snap.goal
 if(g&&g.phase==='active'&&snap.lastActivityAt&&now-snap.lastActivityAt>=c.idleGoalMs){
  const todo=(g.steps||[]).filter(s=>s.state!=='done')
  const next=todo[0]?.text||'没有排好的下一步'
  out.push({key:'idle-goal',repeat:c.idleGoalMs,
   text:`🌙 安静 ${fmtDuration(now-snap.lastActivityAt)} 了，目标「${clipLine(g.objective,50)}」还有 ${todo.length} 步没动。下一步：${clipLine(next,60)}`})
 }
 return out
}

export function watchDigest(snap,cfg,now){
 if(!snap)return '👀 暂时拿不到状态。'
 const c={...DEFAULT_CONFIG,...cfg}
 const conn=snap.online?'已连上':'断开'
 const job=snap.job?`跑着 ${fmtDuration(now-(snap.job.startedAt||now))}（${clipLine(snap.job.label||snap.job.type||'',50)}）`:'空闲'
 const q=(snap.pending||[])[0]
 const ask=q?`1 个等你拍板：「${clipLine(q.question,50)}」`:'没有'
 const g=snap.goal&&snap.goal.phase==='active'?`${clipLine(snap.goal.objective,50)} ${(snap.goal.steps||[]).filter(s=>s.state==='done').length}/${(snap.goal.steps||[]).length}`:'没立目标'
 const idle=snap.lastActivityAt?fmtDuration(now-snap.lastActivityAt)+'前':'未知'
 return ['👀 我在盯',`· 飞书：${conn} · 任务：${job}`,`· 待拍板：${ask}`,`· 目标：${g}`,`· 最近动静：${idle}`,
  `· 盯梢 ${c.watch?'开着':'关了'} · 复盘每 ${fmtDuration(c.reflectEveryMs)} 一次`].join('\n')
}

// 规则版复盘：只用真实存档与状态，不编造成果。模型版可用 generate 覆盖。
export function reflectDigest({msgs=[],snap=null,cfg=null}={}){
 const c={...DEFAULT_CONFIG,...cfg}
 const recent=msgs.slice(-12)
 const lastUser=[...recent].reverse().find(m=>m.role==='user')
 const lastAi=[...recent].reverse().find(m=>m.role==='assistant')
 const g=snap?.goal&&snap.goal.phase==='active'?snap.goal:null
 const todo=g?(g.steps||[]).filter(s=>s.state!=='done'):[]
 const events=detectEvents(snap,null,c,snap?.now||Date.now())
 const lines=['🧭 复盘（最近 '+recent.length+' 条）']
 lines.push(g?`· 在推：${clipLine(g.objective,50)}（${(g.steps||[]).length-todo.length}/${(g.steps||[]).length} 步）`:'· 在推：没立目标，想到啥直接说一句')
 if(lastUser)lines.push(`· 你最后说：${clipLine(lastUser.content,90)}`)
 if(lastAi)lines.push(`· 加菲猫最后回：${clipLine(lastAi.content,90)}`)
 const risks=events.map(e=>e.text.replace(/^[^\s]+\s/,'')).slice(0,2)
 lines.push(risks.length?`· 我看到的坎：${risks.join('；')}`:'· 我看到的坎：暂无卡住、掉线或晾着的提问')
 lines.push(todo.length?`· 下一步：${clipLine(todo[0].text,70)}`:'· 下一步：没有排队的事，定一个或直接让我盯')
 return lines.join('\n')
}
export const ASSISTANT_HELP=[
 '我能干的（直接发一句话）：',
 '· 状态 / 盯一下 —— 立刻报现在在跑什么、等什么、目标到哪了',
 '· 复盘 / 反思 —— 基于最近聊天与目标做一次小结',
 '· 盯住 / 别盯了 —— 开或关主动盯梢',
 '· 安静 30 / 免打扰 2 小时 —— 临时静默',
 '· 提醒 20分钟 后 看一眼编译结果 —— 到点提醒',
 '· 帮助 —— 这份清单',
 '其余的话照旧送进终端让加菲猫干活；终端那边只跟你聊三件事：收工了、出岔子了、等你拍板。',
 '长内容不铺在聊天里，打包成 md 文件发过去，点开就是全文。'
].join('\n')

export function createFeishuAssistant({bot,collect,stateFile=DEFAULT_STATE_FILE,reflectLog=DEFAULT_REFLECT_LOG,generate=null,now=()=>Date.now(),onLog=null}={}){
 const raw=readState(stateFile)
 const state={...DEFAULT_CONFIG,...readAssistantConfig(stateFile),
  snoozeUntil:Number(raw.snoozeUntil)||0,lastReflectAt:Number(raw.lastReflectAt)||0,
  lastPostN:Number(raw.lastPostN)||0,lastActivityAt:Number(raw.lastActivityAt)||now(),
  sent:(raw.sent&&typeof raw.sent==='object')?raw.sent:{},
  reminders:Array.isArray(raw.reminders)?raw.reminders:[],
  pushTimes:Array.isArray(raw.pushTimes)?raw.pushTimes:[]}
 // 旧默认 12 条/小时在「分段发」下过早触顶，一次性升级到 30，避免任务收工被静默吞掉。
 if(Number(state.maxPushesPerHour)===12)state.maxPushesPerHour=30
 let prev=null,timer=null,started=false
 const logs=[]
 function note(...a){const s=a.map(x=>typeof x==='string'?x:String(x)).join(' ');logs.push(s);if(logs.length>40)logs.shift();try{onLog?.(...a)}catch{}}
 function save(){writeState(stateFile,state,msg=>note(msg))}
 function snapOf(){try{const s=collect?.();return s&&typeof s==='object'?{...s,now:now()}:null}catch(e){note('取状态失败：'+e.message);return null}}
 function gated(key,repeat,force,priority=false){
  if(force)return true
  if(!state.watch)return false
  if(state.snoozeUntil>now())return false
  if(inQuietHours(new Date(now()),state.quietHours))return false
  if(key&&state.sent[key]&&now()-state.sent[key]<(repeat||state.heartbeatMs*2))return false
  const cutoff=now()-3600000
  state.pushTimes=state.pushTimes.filter(t=>Number(t)>cutoff)
  // priority（任务收工/出错这类关键汇报）不受每小时条数上限，仍受静默、免打扰与去重约束。
  if(priority)return true
  if(state.pushTimes.length>=state.maxPushesPerHour)return false
  return true
 }
 // 默认整条发：短话就一句话；超过 longAsFile 就打包成 .md 文件推过去。
 // 以前按行拆成 [1/3][2/3]…，手机上全是碎片，长文还一屏一屏地刷。
 function send(text,key,repeat,force=false,segments=true,priority=false){
  const body=tidyPush(text)
  if(!body||!gated(key,repeat,force,priority))return false
  state.pushTimes.push(now());if(key)state.sent[key]=now();save()
  const chars=Array.from(body.replace(/\n/g,'')).length
  const limit=Math.max(200,Number(state.longAsFile)||900)
  if(chars>limit&&bot?.pushFile){
   const title=clipLine(body.split('\n').find(l=>l.trim()&&!/^[·•-]/.test(l.trim()))||'Weekend 推送',40)
   try{
    const file=packMarkdown(body,{dir:state.pushDir||undefined,title})
    Promise.resolve(bot.pushFile(file,{caption:`📄 ${title} · ${chars} 字，太长没在聊天里铺，点开文件看`}))
     .catch(e=>note('推送文件失败：'+e.message))
    return true
   }catch(e){note('打包失败，退回直发：'+e.message)}
  }
  const fn=bot?.push?.bind(bot)
  Promise.resolve(fn?fn(body):false).catch(e=>note('推送失败：'+e.message))
  return true
 }
 // ── 终端进度镜像：只收状态/进度精华，攒一小窗后拆成多条短消息发 ──
 const mirrorSeen=new Map()
 let mirrorBuf=[],mirrorTimer=null
 function flushMirror(){
  if(!mirrorBuf.length)return
  const body=mirrorBuf.join('\n');mirrorBuf.length=0
  send(body,'mirror:'+body.slice(0,40),state.heartbeatMs*2)
 }
 function mirror(text,opts={}){
  if(!state.mirror)return false
  const s=compactProgress(text,opts)
  if(!s)return false
  const k=s.slice(0,60)
  if(mirrorSeen.has(k)&&now()-mirrorSeen.get(k)<60000)return false
  mirrorSeen.set(k,now())
  mirrorBuf.push(s)
  // 门槛放到 2000 字：一大段长回答攒成整块，最后落成一个 .md，
  // 而不是每 600 字就切一段推手机（以前那种 [i/n] 碎段的来源）。
  if(mirrorBuf.join('\n').length>2000){flushMirror();return true}
  if(!mirrorTimer){
   mirrorTimer=setTimeout(()=>{mirrorTimer=null;flushMirror()},Math.max(200,Number(state.mirrorMs)||1200))
   mirrorTimer.unref?.()
  }
  return true
 }
 async function buildReflect(snap){
  const msgs=Array.isArray(snap?.recent)?snap.recent:[]
  let text=reflectDigest({msgs,snap,cfg:state})
  if(generate){
   try{
    const material=reflectDigest({msgs,snap,cfg:state})
    const out=await generate([
     {role:'system',content:'你是简洁的私人助理。只基于给定素材写 4-5 行中文复盘：在推什么、最后说了什么、卡在哪、下一步。不编造成果，不寒暄，每行以 · 开头。'},
     {role:'user',content:material}
    ],new AbortController().signal,()=>{},{})
    const s=String(typeof out==='string'?out:out?.content||'').trim()
    if(s)text=s.slice(0,1200)
   }catch(e){note('模型复盘失败，用规则版：'+e.message)}
  }
  return text
 }
 function saveReflection(text){
  try{mkdirSync(dirname(reflectLog),{recursive:true});appendFileSync(reflectLog,JSON.stringify({at:new Date(now()).toISOString(),postN:state.lastPostN,text})+'\n','utf8')}
  catch(e){note('复盘落盘失败：'+e.message)}
 }
 function reflections(limit=3){
  try{return readFileSync(reflectLog,'utf8').trim().split('\n').filter(Boolean).slice(-limit).reverse().map(l=>JSON.parse(l))}
  catch{return []}
 }
 async function reflect({force=false,reply=null}={}){
  const snap=snapOf()
  // 没配模型时保持同步落推送：心跳回调不该把复盘拖到下一个微任务，退出时也不会丢。
  const text=generate?await buildReflect(snap):reflectDigest({msgs:Array.isArray(snap?.recent)?snap.recent:[],snap,cfg:state})
  state.lastReflectAt=now()
  state.lastPostN=Number(snap?.lastPostN)||state.lastPostN
  save();saveReflection(text)
  if(reply){try{await reply(text)}catch(e){note('回执失败：'+e.message)}}
  else send(text,force?'reflect-force':'reflect',state.reflectEveryMs,force)
  return text
 }
 function tick(){
  const snap=snapOf()
  if(!snap)return
  const t=now()
  for(const [k,v] of mirrorSeen)if(t-Number(v)>3600000)mirrorSeen.delete(k)
  if(Number(snap.lastActivityAt)>state.lastActivityAt){state.lastActivityAt=Number(snap.lastActivityAt);save()}
  for(const e of detectEvents(snap,prev,state,t))send(e.text,e.key,e.repeat)
  const due=state.reminders.filter(r=>!r.done&&Number(r.at)<=t)
  if(due.length){
   for(const r of due)r.done=true
   save()
   for(const r of due)send('⏰ 提醒：'+clipLine(r.text,120),'remind:'+r.id,0,true)
  }
  const fresh=(Number(snap.lastPostN)||0)-state.lastPostN
  if(t-state.lastReflectAt>=state.reflectEveryMs&&fresh>=state.reflectMinTurns)reflect().catch(e=>note('复盘出错：'+e.message))
  prev=snap
 }
 function start(){
  // 心跳常开，watch 只决定推不推；关掉盯梢后发「盯住」无需重启进程。
  if(started)return
  // 开机先把水位拉到当前，别拿历史旧账立刻发一条复盘；30 分钟后且有新动静再开口。
  if(!state.lastReflectAt)state.lastReflectAt=now()
  if(!state.lastPostN){state.lastPostN=Number(snapOf()?.lastPostN)||0;save()}
  started=true
  const ms=Math.max(5000,Number(state.heartbeatMs)||30000)
  timer=setInterval(()=>{try{tick()}catch(e){note('巡检出错：'+e.message)}},ms)
  timer.unref?.()
  note('助理已启动，巡检周期 '+ms+'ms')
  return true
 }
 function stop(){
  if(timer){clearInterval(timer);timer=null}
  if(mirrorTimer){clearTimeout(mirrorTimer);mirrorTimer=null}
  mirrorBuf=[];started=false
 }
 // 外部事件：任务收工 / 出错 / 提问 / 拍板 / 用户说话，统一在这里对外汇报。
 function noteEvent(kind,detail=''){
  const t=now()
  state.lastActivityAt=t;save()
  const d=tidyPush(detail)
  if(!d)return
  const k=clipLine(d,40)
  // 这三类只在「收工 / 出岔子 / 等你拍板」时开口。长内容由 send 自动打包成文件，这里不再砍字。
  if(kind==='done')send('✅ 收工：'+d,'done:'+k,60000,false,true,true)
  else if(kind==='answer')send(d,'answer:'+k,60000,false,true,true) // 答案原文：短就一条，长就打包 md
  else if(kind==='fail')send('⚠️ 出岔子：'+d,'fail:'+k,60000,false,true,true)
  else if(kind==='asked')send('❓ 加菲猫问你：'+d,'ask:'+k,60000)
 }
 async function handle(text,m){
  const c=parseCommand(text)
  if(!c)return {handled:false}
  const reply=s=>m?.reply?.(s)
  const snap=snapOf()
  switch(c.kind){
   case 'status':await reply(watchDigest(snap,state,now()));break
   case 'watch-on':state.watch=true;save();await reply('👀 盯上了：卡住、等你拍板、目标停滞、掉线我会主动说，平时不吵。');break
   case 'watch-off':state.watch=false;save();await reply('🔕 不盯了。发「盯住」再开，或直接跟我说话。');break
   case 'snooze':state.snoozeUntil=now()+c.minutes*60000;save();await reply(`🔕 安静 ${c.minutes} 分钟，到点自动继续盯。`);break
   case 'reflect':await reflect({force:true,reply});break
   case 'history':{
    const rs=reflections(3)
    await reply(rs.length?'📖 最近 '+rs.length+' 次复盘：\n'+rs.map(r=>'— '+r.at.slice(5,16)+'\n'+r.text).join('\n\n'):'还没有复盘记录，发「复盘」让我先写一份。')
    break
   }
   case 'remind':{
    const id='r'+now().toString(36)
    state.reminders.push({id,text:c.text,at:now()+c.minutes*60000,done:false})
    state.reminders=state.reminders.slice(-30);save()
    await reply(`⏰ 记下了，${c.minutes} 分钟后提醒：${clipLine(c.text,70)}`)
    break
   }
   case 'help':await reply(ASSISTANT_HELP);break
  }
  return {handled:true,kind:c.kind}
 }
 function status(){
  return {watch:state.watch,echo:state.echo,mirror:state.mirror,started,heartbeatMs:state.heartbeatMs,
   snoozeLeft:Math.max(0,Math.floor((state.snoozeUntil-now())/60000)),
   lastReflectAt:state.lastReflectAt,reflectEveryMs:state.reflectEveryMs,
   lastPostN:state.lastPostN,pendingReminders:state.reminders.filter(r=>!r.done).length,
   reflections:reflections(20).length,
   pushesLastHour:state.pushTimes.filter(t=>Number(t)>now()-3600000).length,
   quietHours:state.quietHours,maxPushesPerHour:state.maxPushesPerHour,longAsFile:Number(state.longAsFile)||900,pushDir:state.pushDir||''}
 }
 function setWatch(on){state.watch=!!on;save();return state.watch}
 function setEcho(on){state.echo=!!on;save();return state.echo}
 function setMirror(on){state.mirror=!!on;save();return state.mirror}
 // 直接把终端里的文件/图片甩到手机：/push 路径 走这条，不经过中间那层文字。
 async function sendFile(filePath,{caption=''}={}){
  if(!bot?.pushFile)return {ok:false,reason:'机器人不支持传文件'}
  if(state.snoozeUntil>now())return {ok:false,reason:'正在免打扰'}
  const ok=await bot.pushFile(filePath,{caption:tidyPush(caption)})
  if(ok){state.pushTimes.push(now());save()}
  return {ok,reason:ok?'':'传文件失败，看终端日志'}
 }
 return {start,stop,tick,handle,noteEvent,reflect,status,setWatch,setEcho,setMirror,mirror,flushMirror,send,sendFile,reflections,
  logs:()=>logs.slice(),get config(){return state},get state(){return state}}
}

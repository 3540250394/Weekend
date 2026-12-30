// 飞书端侧助理：纯逻辑与状态机的离线测试，不连网、不发真消息。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {
 readAssistantConfig,parseCommand,inQuietHours,fmtDuration,compactProgress,
 detectEvents,watchDigest,reflectDigest,createFeishuAssistant,tidyPush,packMarkdown
} from './src/feishu-assistant.mjs'
import {splitForFeishu} from './src/feishu-bot.mjs'

const tmp=mkdtempSync(join(tmpdir(),'wk-assistant-'))
const file=join(tmp,'state.json')
const T=1_700_000_000_000
const cfg={...{watch:true,echo:false,heartbeatMs:30000,stuckMs:600000,stuckRepeatMs:1800000,
 questionMs:180000,idleGoalMs:3600000,reflectEveryMs:1800000,reflectMinTurns:4,
 quietHours:'',maxPushesPerHour:12}}

test('配置：默认齐全，坏值与缺字段回落默认',()=>{
 const c=readAssistantConfig(join(tmp,'nope.json'))
 assert.equal(c.watch,true)
 assert.equal(c.echo,false)
 assert.equal(c.reflectEveryMs,1800000)
 writeFileSync(file,JSON.stringify({watch:false,echo:'true',stuckMs:-1,quietHours:'23:00-08:00'}))
 const d=readAssistantConfig(file)
 assert.equal(d.watch,false)
 assert.equal(d.echo,true)
 assert.equal(d.stuckMs,600000)
 assert.equal(d.quietHours,'23:00-08:00')
})

test('免打扰时段：跨夜、白天、空配置',()=>{
 const at=h=>new Date(2026,0,1,h,30)
 assert.equal(inQuietHours(at(23),'23:00-08:00'),true)
 assert.equal(inQuietHours(at(3),'23:00-08:00'),true)
 assert.equal(inQuietHours(at(12),'23:00-08:00'),false)
 assert.equal(inQuietHours(at(3),''),false)
 assert.equal(inQuietHours(at(3),'乱写'),false)
 assert.equal(fmtDuration(3_720_000),'1 小时 2 分')
})

test('助理指令：状态/盯梢/复盘/静默/提醒/帮助，其余退回对话',()=>{
 assert.equal(parseCommand('状态').kind,'status')
 assert.equal(parseCommand('盯一下').kind,'status')
 assert.equal(parseCommand('盯住').kind,'watch-on')
 assert.equal(parseCommand('别盯了').kind,'watch-off')
 assert.equal(parseCommand('复盘').kind,'reflect')
 assert.equal(parseCommand('安静 30').minutes,30)
 assert.equal(parseCommand('免打扰 2 小时').minutes,120)
 assert.equal(parseCommand('安静').minutes,60)
 const r=parseCommand('提醒 20分钟 后 看一眼编译结果')
 assert.equal(r.kind,'remind')
 assert.equal(r.text,'看一眼编译结果')
 assert.equal(r.minutes,20)
 assert.equal(parseCommand('帮助').kind,'help')
 assert.equal(parseCommand('帮我改一下 feishu-bot.mjs'),null)
})

test('盯梢事件：卡住、提问晾着、掉线/恢复、目标停滞，首次快照不追旧账',()=>{
 const goal={phase:'active',objective:'把飞书做成助理',steps:[{id:'a',text:'接入长连接',state:'done'},{id:'b',text:'加复盘',state:'todo'}]}
 const base={online:true,job:null,pending:[],goal,lastActivityAt:T,lastPostN:100,recent:[]}
 assert.deepEqual(detectEvents(base,null,cfg,T),[])
 const stuck=detectEvents({...base,job:{id:'j1',type:'模型',startedAt:T-11*60000,label:'改代码'}},base,cfg,T)
 assert.equal(stuck.length,1)
 assert.match(stuck[0].text,/跑 11 分钟.*还没收工/)
 const ask=detectEvents({...base,pending:[{id:'q1',question:'要开新房间吗',askedAt:T-4*60000}]},base,cfg,T)
 assert.match(ask[0].text,/等你拍板 4 分钟/)
 const offline=detectEvents({...base,online:false},base,cfg,T)
 assert.match(offline[0].text,/长连接断了/)
 assert.match(detectEvents(base,{...base,online:false},cfg,T)[0].text,/恢复/)
 const idle=detectEvents({...base,lastActivityAt:T-2*3600000},base,cfg,T)
 assert.equal(idle.length,1)
 assert.match(idle[0].text,/还有 1 步没动.*加复盘/)
})

test('进度镜像：只留任务进度，丢模型正文、装饰行与启动横幅',()=>{
 assert.equal(compactProgress('\n● 加菲猫\n  一长段模型正文',{ai:true}),'')
 assert.equal(compactProgress('  └ 任务完成\n❯ 用户自己那行\n│ ──\n· 工具：编辑 a.mjs\n  └ 飞书助理已上线\n\n'),
  '任务完成\n工具：编辑 a.mjs')
 assert.equal(compactProgress('  └ 实时反馈面板已就绪：/panel'),'')
})

test('简报与复盘：只写真实状态，不编造成果',()=>{
 const goal={phase:'active',objective:'把飞书做成助理',steps:[{id:'a',text:'接入长连接',state:'done'},{id:'b',text:'加复盘',state:'todo'}]}
 const snap={now:T,online:true,job:null,pending:[],goal,lastActivityAt:T-5*60000,lastPostN:100,
  recent:[{role:'user',content:'把飞书端做成助理'},{role:'assistant',content:'长连接已经连上了'}]}
 const d=watchDigest(snap,cfg,T)
 assert.match(d,/我在盯/)
 assert.match(d,/目标：把飞书做成助理 1\/2/)
 const r=reflectDigest({msgs:snap.recent,snap,cfg})
 assert.match(r,/复盘（最近 2 条）/)
 assert.match(r,/你最后说：把飞书端做成助理/)
 assert.match(r,/下一步：加复盘/)
 assert.doesNotMatch(r,/已经完成了所有/)
})

function harness(overrides={}){
 const pushed=[],replies=[],files=[]
 let clock=T
 let snap={now:T,online:true,job:null,pending:[],goal:null,lastActivityAt:T,lastPostN:0,recent:[]}
 const cfgPatch={...overrides.config}
 const bot={push:async t=>{pushed.push(t);return true},
  pushSegments:async t=>{const parts=splitForFeishu(t);for(const p of parts)pushed.push(p);return parts.length},
  pushFile:async(p,o)=>{files.push(p);if(o?.caption)pushed.push(o.caption);return true}}
 const tag=Math.random().toString(36).slice(2)
 const a=createFeishuAssistant({bot,collect:()=>({...snap,now:clock}),
  stateFile:join(tmp,'a'+tag+'.json'),reflectLog:join(tmp,'r'+tag+'.jsonl'),
  pushDir:join(tmp,'push'+tag),
  now:()=>clock,...cfgPatch})
 return {a,pushed,files,replies,get clock(){return clock},set clock(v){clock=v},get snap(){return snap},set snap(v){snap=v},
  reply:s=>replies.push(s),m:{reply:async s=>replies.push(s)}}
}

test('内核：心跳只报异常，去重与每小时上限不刷屏',()=>{
 const h=harness()
 h.a.start()
 h.a.tick() // 无异常，不该推
 assert.equal(h.pushed.length,0)
 h.snap={...h.snap,job:{id:'j1',startedAt:T-11*60000,label:'改代码'}}
 h.a.tick()
 assert.equal(h.pushed.length,1)
 h.a.tick() // 同一卡住，重复间隔内不重推
 assert.equal(h.pushed.length,1)
 h.clock=T+31*60000
 h.a.tick() // 超过 stuckRepeatMs 才再报
 assert.equal(h.pushed.length,2)
 h.a.stop()
})

test('内核：关掉盯梢不推，重新盯住后立刻恢复',()=>{
 const h=harness()
 h.a.start();h.a.setWatch(false)
 h.snap={...h.snap,job:{id:'j1',startedAt:T-11*60000}}
 h.a.tick();assert.equal(h.pushed.length,0)
 h.a.setWatch(true)
 h.a.tick();assert.equal(h.pushed.length,1)
 h.a.stop()
})

test('内核：静默与免打扰时段拦推送，不拦用户自己要的复盘',async()=>{
 const h=harness()
 h.a.start()
 const c=parseCommand('安静 60')
 await h.a.handle('安静 60',h.m)
 assert.equal(c.minutes,60)
 h.snap={...h.snap,job:{id:'j1',startedAt:T-11*60000}}
 h.a.tick();assert.equal(h.pushed.length,0)
 await h.a.reflect({force:true,reply:h.reply})
 assert.equal(h.replies.length,2)
 assert.match(h.replies[1],/复盘/)
 h.a.stop()
})

test('内核：到点提醒只发一次，落盘后重启不丢',()=>{
 const h=harness()
 h.a.start()
 return (async()=>{
  await h.a.handle('提醒 20分钟 后 看一眼编译结果',h.m)
  assert.match(h.replies[0],/20 分钟后提醒/)
  h.a.tick();assert.equal(h.pushed.length,0)
  h.clock=T+21*60000
  h.a.tick()
  assert.equal(h.pushed.length,1)
  assert.match(h.pushed[0],/看一眼编译结果/)
  h.a.tick();assert.equal(h.pushed.length,1)
  h.a.stop()
 })()
})

test('内核：聊天够多才自动复盘，且按水位不重复',async()=>{
 const h=harness()
 h.a.start()
 h.snap={...h.snap,lastPostN:2}
 h.a.tick();assert.equal(h.pushed.length,0)
 h.snap={...h.snap,lastPostN:6,recent:[{role:'user',content:'做助理'},{role:'assistant',content:'好'}]}
 h.clock=T+31*60000
 h.a.tick()
 assert.ok(h.pushed.length>=1)
 assert.match(h.pushed.join('\n'),/复盘/)
 const n=h.pushed.length
 h.a.tick();assert.equal(h.pushed.length,n)
 h.a.stop()
})

test('内核：助理指令吃掉状态/帮助，普通句子退回对话通道',async()=>{
 const h=harness()
 h.a.start()
 assert.equal((await h.a.handle('状态',h.m)).handled,true)
 assert.match(h.replies[0],/我在盯/)
 assert.equal((await h.a.handle('帮助',h.m)).handled,true)
 assert.equal((await h.a.handle('把 feishu 改成助理',h.m)).handled,false)
 assert.equal((await h.a.handle('盯住',h.m)).kind,'watch-on')
 assert.equal((await h.a.handle('别盯了',h.m)).kind,'watch-off')
 assert.equal(h.a.status().watch,false)
 h.a.stop()
})

test('内核：终端进度节流后一条整发，超长打包成 md 而不是碎段刷屏',()=>{
 const h=harness()
 h.a.start()
 assert.equal(h.a.mirror('  └ 正在编译'),true)
 assert.equal(h.a.mirror('  └ 正在编译'),false)
 assert.equal(h.a.mirror('\n● 加菲猫\n  大段正文',{ai:true}),false)
 h.a.flushMirror()
 assert.equal(h.pushed.length,1)
 assert.match(h.pushed[0],/正在编译/)
 // 中等长度：还是一条整消息，不许出现 [1/3] 这种编号
 h.a.mirror('· 第一条进度：'+'内容'.repeat(80))
 h.a.flushMirror()
 assert.equal(h.pushed.length,2)
 assert.doesNotMatch(h.pushed[1],/\[\d+\/\d+\]/)
 // 超长：落成 .md 推文件，聊天里只留一句「打包好了」
 h.a.mirror('· 超长正文：'+'字'.repeat(1200))
 h.a.flushMirror()
 assert.equal(h.files.length,1,'超过 900 字必须打包成文件')
 assert.match(h.files[0],/\.md$/)
 const md=readFileSync(h.files[0],'utf8')
 assert.match(md,/超长正文/)
 assert.match(md,/字数：12\d\d/)
 assert.equal(h.pushed.length,3)
 h.a.setMirror(false)
 assert.equal(h.a.mirror('  └ 又一条状态'),false)
 h.a.stop()
})

test('推送清洗：错误只留一句人话，启动横幅不进手机',()=>{
 assert.equal(compactProgress('Weekend\n醒了。活儿说清楚，我躺着办。喵。\n飞书：长连接已连上，手机可以直接说话了'),'')
 assert.match(compactProgress('  └ 正在跑 workflow.mjs'),/workflow/)
 const t=tidyPush('⚠️ 出岔子：模型服务 HTTP 403: {"error":{"message":"用户额度不足，请充值"}}')
 assert.match(t,/用户额度不足/)
 assert.doesNotMatch(t,/\{"error"/)
 assert.match(t,/额度|权限/)
 assert.equal(tidyPush('[2/7] 我想读一封真正写给我们的信'),'我想读一封真正写给我们的信')
})

test('飞书问答：推的是答案原文，不是「收到我盯着」',()=>{
 const h=harness()
 h.a.start()
 // 短答案：一条消息，正文就是答案本身
 h.a.noteEvent('answer','先跑 node --check，再跑 terminal-render.test.mjs。')
 assert.equal(h.pushed.length,1)
 assert.match(h.pushed[0],/node --check/)
 assert.doesNotMatch(h.pushed[0],/收到，我盯着/)
 // 长答案：打包成 md 推文件，聊天里只留一句带字数的说明
 h.a.noteEvent('answer','长答案开头。\n\n'+'正文'.repeat(600))
 assert.equal(h.files.length,1,'长答案必须走 md 文件')
 assert.match(h.files[0],/\.md$/)
 assert.ok(h.pushed.some(t=>/太长没在聊天里铺/.test(t)),'要有一句说明告诉人去点文件')
 h.a.stop()
})

test('内核：每小时上限触顶时，任务收工仍汇报、普通盯梢被挡',()=>{
 const h=harness()
 h.a.start()
 h.a.state.maxPushesPerHour=1
 h.a.state.pushTimes=[T]
 h.snap={...h.snap,job:{id:'j1',startedAt:T-11*60000,label:'改代码'}}
 h.a.tick()
 assert.equal(h.pushed.length,0,'普通巡检受上限约束，防刷屏')
 h.a.noteEvent('done','Bob 已安装')
 assert.equal(h.pushed.length,1,'收工汇报是优先通道，不能被条数上限吞掉')
 assert.match(h.pushed[0],/收工/)
 h.a.stop()
})

test('内核：旧默认 12 条/小时的配置自动升级到 30',()=>{
 const stateFile=join(tmp,'legacy12.json')
 writeFileSync(stateFile,JSON.stringify({maxPushesPerHour:12,watch:true}))
 const a=createFeishuAssistant({bot:{push:async()=>true},collect:()=>({}),
  stateFile,reflectLog:join(tmp,'legacy12.jsonl')})
 assert.equal(a.status().maxPushesPerHour,30)
})

test('内核：复盘落盘可回看，不因重启丢记录',async()=>{
 const h=harness()
 h.a.start()
 await h.a.handle('复盘',h.m)
 assert.equal(h.a.reflections().length,1)
 assert.match(h.replies[0],/复盘（最近/)
 await h.a.handle('回看',h.m)
 assert.match(h.replies[1],/最近 1 次复盘/)
 assert.equal(h.a.status().reflections,1)
 h.a.stop()
})

test('内核：任务收工由助理统一汇报，不把终端输出倒给手机',()=>{
 const h=harness()
 h.a.start()
 h.a.noteEvent('done','改完 feishu-assistant.mjs')
 assert.equal(h.pushed.length,1)
 assert.match(h.pushed[0],/收工/)
 h.a.noteEvent('done','改完 feishu-assistant.mjs')
 assert.equal(h.pushed.length,1)
 h.a.noteEvent('fail','网络断了')
 assert.match(h.pushed[1],/出岔子/)
 h.a.stop()
})

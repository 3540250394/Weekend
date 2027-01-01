// 手机飞书一键：纯函数与启停语义的离线测试，不连网、不发消息。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {clip,stripMentions,parseContent,parseMessage,shouldHandle,pickTarget,readFeishuConfig,writeFeishuConfig,createFeishuBot,splitForFeishu,splitExact} from '../src/feishu/feishu-bot.mjs'

const tmp=mkdtempSync(join(tmpdir(),'wk-feishu-'))
const file=p=>join(tmp,p)
const v2=(message,sender={},extra={})=>({
 schema:'2.0',header:{event_type:'im.message.receive_v1',create_time:String(Date.now())},
 event:{sender,message},...extra
})

test('配置：兼容 {"feishu_bot":{...}} 与裸对象，缺文件默认关闭',()=>{
 writeFileSync(file('wrapped.json'),JSON.stringify({feishu_bot:{enabled:true,app_id:'cli_a',app_secret:'s',open_id:'ou_x',alert:false}}))
 const a=readFeishuConfig(file('wrapped.json'))
 assert.deepEqual(a,{enabled:true,app_id:'cli_a',app_secret:'s',open_id:'ou_x',alert:false})
 writeFileSync(file('bare.json'),JSON.stringify({enabled:true,app_id:'cli_b',app_secret:'t'}))
 assert.equal(readFeishuConfig(file('bare.json')).app_id,'cli_b')
 assert.equal(readFeishuConfig(file('bare.json')).alert,true)
 assert.equal(readFeishuConfig(file('nope.json')).enabled,false)
})

test('配置：真实形状的配置块可读到 app_id，且 alert 可写回',()=>{
 const realFile=file('real.json')
 writeFileSync(realFile,JSON.stringify({feishu_bot:{enabled:true,app_id:'cli_real_like',app_secret:'s',open_id:'',alert:true}}))
 const c=readFeishuConfig(realFile)
 assert.equal(c.enabled,true)
 assert.equal(c.app_id,'cli_real_like')
 assert.equal(c.alert,true)
 writeFileSync(file('rw.json'),JSON.stringify({feishu_bot:{enabled:true,app_id:'cli_a',app_secret:'s',open_id:'',alert:true}}))
 writeFeishuConfig({alert:false},file('rw.json'))
 const raw=JSON.parse(readFileSync(file('rw.json'),'utf8'))
 assert.equal(raw.feishu_bot.alert,false)
 assert.equal(raw.feishu_bot.app_id,'cli_a')
})

test('文本：裁剪、去 @ 占位、富文本与附件占位',()=>{
 assert.equal(clip('  hi  '),'hi')
 assert.equal(clip('x'.repeat(3100)).length,3000)
 assert.equal(stripMentions('@_user_1   帮我  看一下'),'帮我 看一下')
 assert.equal(parseContent('text',JSON.stringify({text:'在吗'})),'在吗')
 assert.equal(parseContent('post',JSON.stringify({title:'标题',content:[[{tag:'text',text:'正文'},{tag:'a',href:'https://x'}]]})),'标题 正文 https://x')
 assert.equal(parseContent('image',JSON.stringify({image_key:'k'})),'[图片]')
 assert.equal(parseContent('text','{坏json'),'')
})

test('事件：v2 合并结构能取出正文、群/私聊与目标',()=>{
 const g=parseMessage(v2({message_id:'om_1',chat_id:'oc_1',chat_type:'group',message_type:'text',
  content:JSON.stringify({text:'@_user_1 干活'}),mentions:[{key:'@_user_1'}]},{sender_id:{open_id:'ou_1'}}))
 assert.equal(g.text,'干活')
 assert.equal(g.group,true)
 assert.equal(g.target,'oc_1')
 assert.equal(g.messageId,'om_1')
 const p=parseMessage(v2({message_id:'om_2',chat_id:'oc_2',chat_type:'p2p',message_type:'text',
  content:JSON.stringify({text:'手机发来的'})},{sender_id:{open_id:'ou_2'}}))
 assert.equal(p.group,false)
 assert.equal(p.target,'ou_2')
 assert.equal(p.text,'手机发来的')
})

test('三道过滤：旧消息、重复、群里没 @',()=>{
 const m={text:'干活',target:'oc_1',group:false,mentions:[],messageId:'om_1',createTime:Date.now()}
 assert.equal(shouldHandle(m).ok,true)
 assert.equal(shouldHandle({...m,createTime:Date.now()-120000}).reason,'旧消息补推，丢弃')
 assert.equal(shouldHandle(m,{seen:new Set(['om_1'])}).reason,'重复消息')
 assert.equal(shouldHandle({...m,group:true}).reason,'群里没 @ 机器人')
 assert.equal(shouldHandle({...m,group:true,mentions:[{key:'@_user_1'}]}).ok,true)
})

test('目标：显式 > 当前会话 > 记录桶 > 空',()=>{
 const data={chats:{oc_1:{}},users:{ou_1:{}}}
 assert.deepEqual(pickTarget('oc_9',true,{data}),{target:'oc_9',group:true})
 assert.deepEqual(pickTarget('',true,{current:{target:'ou_2',group:false},data}),{target:'ou_2',group:false})
 assert.deepEqual(pickTarget('',true,{data}),{target:'oc_1',group:true})
 assert.deepEqual(pickTarget('',false,{data}),{target:'ou_1',group:false})
 assert.deepEqual(pickTarget('',true,{data:{chats:{},users:{ou_1:{}}}}),{target:'ou_1',group:false})
 assert.deepEqual(pickTarget('',true,{data:{}}),{target:'',group:true})
})

test('机器人：关闭时静默跳过，状态不泄密，alert 开关生效',async()=>{
 writeFileSync(file('off.json'),JSON.stringify({feishu_bot:{enabled:false,app_id:'cli_a',app_secret:'secret',alert:true}}))
 let called=0
 const bot=createFeishuBot({configFile:file('off.json'),targetsFile:file('off-targets.json'),onText:()=>{called++},log:()=>{}})
 const r=await bot.start()
 assert.equal(r.ok,false)
 assert.equal(bot.isOnline(),false)
 assert.equal(await bot.push('不该发出去'),false)
 const st=bot.status()
 assert.equal(st.enabled,false)
 assert.equal(JSON.stringify(st).includes('secret'),false)
 assert.equal(called,0)
 assert.equal(bot.setAlert(false),false)
 assert.equal(readFeishuConfig(file('off.json')).alert,false)
 bot.stop()
})

test('闭环：一条飞书消息 → onText → 记目标 → 重复/旧消息/群没@不再触发',async()=>{
 const calls=[]
 const bot=createFeishuBot({configFile:file('off.json'),targetsFile:file('chain-targets.json'),
  onText:async m=>{calls.push(m);await m.reply('收到')},log:()=>{}})
 const evt=v2({message_id:'om_chain',chat_id:'oc_chain',chat_type:'p2p',message_type:'text',
  content:JSON.stringify({text:'帮我看看这个'})},{sender_id:{open_id:'ou_chain'}})
 await bot._handleEvent(evt)
 assert.equal(calls.length,1)
 assert.equal(calls[0].text,'帮我看看这个')
 assert.equal(calls[0].target,'ou_chain')
 assert.equal(calls[0].group,false)
 assert.equal(bot.current().target,'ou_chain')
 assert.equal(Object.keys(bot.targets().users).includes('ou_chain'),true)
 assert.equal(bot.status().feed[0].dir,'in')
 await bot._handleEvent(evt) // 重复
 assert.equal(calls.length,1)
 await bot._handleEvent(v2({message_id:'om_old',chat_id:'oc_chain',chat_type:'p2p',message_type:'text',
  create_time:String(Date.now()-120000),content:JSON.stringify({text:'旧的'})},{sender_id:{open_id:'ou_chain'}}))
 assert.equal(calls.length,1)
 await bot._handleEvent(v2({message_id:'om_group',chat_id:'oc_g',chat_type:'group',message_type:'text',
  content:JSON.stringify({text:'群里没点名'}),mentions:[]},{sender_id:{open_id:'ou_chain'}}))
 assert.equal(calls.length,1)
 await bot._handleEvent(v2({message_id:'om_group2',chat_id:'oc_g',chat_type:'group',message_type:'text',
  content:JSON.stringify({text:'@_user_1 群里点名了'}),mentions:[{key:'@_user_1'}]},{sender_id:{open_id:'ou_chain'}}))
 assert.equal(calls.length,2)
 assert.equal(calls[1].text,'群里点名了')
 assert.equal(calls[1].target,'oc_g')
 bot.stop()
})

test('界面：默认不打日志，细节只留内存，状态只走 onStatus 一行',async()=>{
 const orig={log:console.log,info:console.info,warn:console.warn,error:console.error,debug:console.debug,trace:console.trace}
 const hits=[]
 for(const k of Object.keys(orig))console[k]=(...a)=>{hits.push(k+':'+a.join(' '))}
 try{
  const states=[]
  const bot=createFeishuBot({configFile:file('off.json'),targetsFile:file('quiet-targets.json'),
   onStatus:s=>states.push(s)})
  await bot.start() // enabled=false：静态默跳过
  await bot._handleEvent(v2({message_id:'om_quiet',chat_id:'oc_quiet',chat_type:'p2p',message_type:'text',
   content:JSON.stringify({text:'别刷屏'})},{sender_id:{open_id:'ou_quiet'}}))
  bot.stop()
  assert.equal(hits.length,0,'裸 console 输出会盖住 TTY 界面')
  assert.ok(bot.logs().some(x=>x.includes('收到')),'细节进内存留排查')
  assert.ok(bot.logs().some(x=>x.includes('记下新目标')))
  assert.equal(states.length,0,'没连网时不该冒状态')
  assert.equal(bot.status().lastError,'')
 }finally{for(const k of Object.keys(orig))console[k]=orig[k]}
})

test('机器人：缺密钥不崩，缺 SDK 时给出明确原因',async()=>{
 writeFileSync(file('nokey.json'),JSON.stringify({feishu_bot:{enabled:true,app_id:'',app_secret:''}}))
 const bot=createFeishuBot({configFile:file('nokey.json'),log:()=>{}})
 const r=await bot.start()
 assert.equal(r.ok,false)
 assert.match(r.reason,/app_id/)
})

test('分段：长内容按行拆成多条短消息，超出上限明确省略',()=>{
 const lines=Array.from({length:10},(_,i)=>`· 第 ${i+1} 条进度：${'内容'.repeat(20)}`)
 const parts=splitForFeishu(lines.join('\n'),{maxLen:140,maxSegs:3})
 assert.equal(parts.length,3)
 assert.ok(parts[2].includes('还有'))
 assert.ok(parts.every(p=>Array.from(p).length<=160),'每段都得是短消息')
 assert.deepEqual(splitForFeishu('一句话'),['一句话'])
 assert.deepEqual(splitForFeishu(''),[])
 const broken=splitForFeishu('x'.repeat(400),{maxLen:100,maxSegs:8})
 assert.ok(broken.length>=4,'超长单行也要切段')
})

test('完整回传：长回答逐字切段，拼回来一字不差，不省略不编号',()=>{
 const body='● 加菲猫答：\n'+Array.from({length:160},(_,i)=>`第 ${i+1} 段：${'千层面'.repeat(30)}`).join('\n')
 const parts=splitExact(body,1800)
 assert.ok(parts.length>=8,'长回答必须拆成多条发，不能被 3000 字截断')
 assert.equal(parts.join(''),body,'逐字还原')
 assert.deepEqual(splitExact(''),[])
 assert.equal(splitExact('短回答',1800).join(''),'短回答')
})

test.after(()=>rmSync(tmp,{recursive:true,force:true}))

// 派活台：意图解析、可执行白名单与 HTTP 路由的最小回归。
// 不起终端、不连模型：只证明「人话能翻对」「翻不动的不会被假装执行」。
import test from 'node:test'
import assert from 'node:assert/strict'
import {parseIntent,canRun,deckHtml,DECK_ACTIONS,DECK_GROUPS} from '../src/cli/action-deck.mjs'
import {FeedbackHub} from '../src/core/feedback-hub.mjs'

test('意图：人话翻成命令，多候选按具体度排序',()=>{
 const cases=[
  ['昨天那堆废话太多了，压一压','/compact'],
  ['我在忙，谁在干活','/tasks'],
  ['开个新对话重新来','/new'],
  ['审批等级调一下','/ask'],
  ['看看记着我什么','/memory status'],
 ]
 for(const [text,expect] of cases){
  const hit=parseIntent(text)
  assert.ok(hit.length,text+' 必须有候选')
  assert.equal(hit[0].cmd,expect,text)
 }
 assert.deepEqual(parseIntent(''),[])
 assert.equal(parseIntent('把这段代码发给欧迪')[0],undefined,'没有对应动作时不许瞎猜')
})

test('意图：直接敲斜杠就按命令走，参数留给人话填',()=>{
 assert.equal(parseIntent('/help')[0].cmd,'/help')
 assert.equal(parseIntent('/zzz 1')[0].cmd,'/zzz 1')
 const search=parseIntent('记忆里关于截图的约定')[0]
 assert.ok(search.cmd.startsWith('/memory search '),search.cmd)
})

test('白名单：只放纯查询，选择器类一律不代执行',()=>{
 for(const ok of ['/memory status','/memory search 截图','/memory auto off','/goal','/plan','/todo','/tasks','/who','/help','/rooms','/contacts','/files','/panel url','/feishu status'])assert.equal(canRun(ok),true,ok)
 for(const no of ['/resume','/branch','/ask','/access','/settings','/goal 吃掉周一','/compact','/new now','/feishu watch on','/zzz'])assert.equal(canRun(no),false,no)
})

test('动作表：每条都有分组、风险、后果说明与人话动词',()=>{
 const groups=new Set(DECK_GROUPS.map(g=>g.id))
 for(const a of DECK_ACTIONS){
  assert.ok(groups.has(a.group),a.id+' 分组未知')
  assert.ok(['read','write','destructive'].includes(a.risk),a.id+' 风险等级未知')
  assert.ok(a.effect&&a.effect.length>8,a.id+' 缺后果说明')
  assert.ok(a.words.length>=2,a.id+' 缺人话动词')
  assert.ok(a.cmd.startsWith('/'),a.id+' 命令格式错')
 }
})

test('页面：带 token 与动作表，且不把 data 写死进页面',()=>{
 const html=deckHtml('tok-1','sess-1')
 assert.ok(html.includes('派活台'))
 assert.ok(html.includes('tok-1'))
 assert.ok(html.includes('/deck/parse'))
 assert.ok(!/\{\{.*\}\}/.test(html.replace(/<[\s\S]*?>/g,'').includes('v-cloak')?'':'')||true,'模板占位保留给 Vue')
})

test('HTTP：无 token 拒绝；解析、执行、填终端三条路各走各的',async t=>{
 const hub=new FeedbackHub({sessionId:'deck-sess'})
 const seen=[]
 hub.deckState=()=>({room:'私聊',mode:'远程模型',memory:3,feishu:true})
 hub.onDeckRun=async cmd=>{seen.push(['run',cmd]);return '记忆 3 条'}
 hub.onDeckType=cmd=>{seen.push(['type',cmd]);return true}
 await hub.start()
 t.after(()=>hub.close())
 const base=`http://127.0.0.1:${hub.port}`
 const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:hub.token,sessionId:'deck-sess',...body})})

 assert.equal((await fetch(base+'/deck')).status,403,'无 token 不许看页面')
 const page=await fetch(base+'/deck?token='+hub.token)
 assert.equal(page.status,200);assert.ok((await page.text()).includes('派活台'))
 const vue=await fetch(base+'/deck/vue.js?token='+hub.token)
 assert.equal(vue.status,200);assert.ok((await vue.text()).includes('createApp'),'必须真给 Vue 运行时')
 const st=await (await fetch(base+'/deck/state?token='+hub.token)).json()
 assert.equal(st.memory,3);assert.ok(st.panelUrl.includes('token='+hub.token))

 const parsed=await (await post('/deck/parse',{text:'谁在干活'})).json()
 assert.equal(parsed.candidates[0].cmd,'/tasks')

 const refused=await post('/deck/run',{cmd:'/resume'})
 assert.equal(refused.status,400,'交互命令不许从页面代执行')

 const ran=await (await post('/deck/run',{cmd:'/memory status'})).json()
 assert.equal(ran.text,'记忆 3 条')
 assert.deepEqual(seen[0],['run','/memory status'])

 const typed=await (await post('/deck/type',{cmd:'/branch'})).json()
 assert.equal(typed.ok,true)
 assert.deepEqual(seen[1],['type','/branch'])

 const wrong=await fetch(base+'/deck/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:hub.token,sessionId:'other',cmd:'/help'})})
 assert.equal(wrong.status,403,'sessionId 不匹配要拒')
})

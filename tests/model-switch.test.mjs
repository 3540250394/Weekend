// 模型切换：请求体跟着 env 走（切换立即生效）、forModel 换绑、列模型、/model 参数解析。
import test from 'node:test'
import assert from 'node:assert/strict'
import {remoteChat} from '../src/core/remote-chat.mjs'
import {resolveModel,modelListText,writeModelName,isChatModel,filterChatModels} from '../src/llm/model-switch.mjs'

const sse=(text='ok')=>`data: {"choices":[{"index":0,"delta":{"content":"${text}"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`

test('远程通道：同一个 generate 实例，请求体里的 model 跟着 env 变（切换立即生效）',async()=>{
 const seen=[]
 const real=globalThis.fetch
 globalThis.fetch=async(url,init)=>{
  seen.push({url:String(url),body:JSON.parse(init.body)})
  return new Response(sse(),{status:200,headers:{'content-type':'text/event-stream'}})
 }
 try{
  process.env.WK_MODEL='gpt-6.3-astra'
  const g=remoteChat(()=>process.env.WK_MODEL,'https://api.test/v1','k')
  assert.equal(g.model,'gpt-6.3-astra')
  const sig=new AbortController().signal
  await g([{role:'user',content:'hi'}],sig,()=>{})
  process.env.WK_MODEL='claude-opus-5-5'
  assert.equal(g.model,'claude-opus-5-5','getter 必须读到新名字')
  await g([{role:'user',content:'hi'}],sig,()=>{})
  assert.deepEqual(seen.map(x=>x.body.model),['gpt-6.3-astra','claude-opus-5-5'])
  assert.equal(seen[0].url,'https://api.test/v1/chat/completions')
 }finally{globalThis.fetch=real;delete process.env.WK_MODEL}
})

test('远程通道：forModel 复用 base/key 只换模型名',async()=>{
 const seen=[]
 const real=globalThis.fetch
 globalThis.fetch=async(url,init)=>{seen.push(JSON.parse(init.body));return new Response(sse(),{status:200,headers:{'content-type':'text/event-stream'}})}
 try{
  const g=remoteChat('a-model','https://api.test/v1','k')
  const other=g.forModel('b-model')
  await other([{role:'user',content:'x'}],new AbortController().signal,()=>{})
  assert.equal(seen.at(-1).model,'b-model')
  assert.equal(other.remote,true)
  assert.equal(other.baseUrl,'https://api.test/v1')
 }finally{globalThis.fetch=real}
})

test('远程通道：listModels 解析 OpenAI data[].id，失败带状态码',async()=>{
 const real=globalThis.fetch
 try{
  globalThis.fetch=async()=>new Response(JSON.stringify({data:[{id:'claude-opus-5-5'},{id:'gpt-6.3-astra'},{id:''}]}),{status:200,headers:{'content-type':'application/json'}})
  const g=remoteChat('m','https://api.test/v1','k')
  assert.deepEqual(await g.listModels(),['claude-opus-5-5','gpt-6.3-astra'])
  globalThis.fetch=async()=>new Response('Authorization Required',{status:401})
  await assert.rejects(()=>g.listModels(),/列模型 HTTP 401/)
 }finally{globalThis.fetch=real}
})

test('/model 参数：序号、唯一前缀、原样、歧义不猜',()=>{
 const rows=['claude-opus-5-5','claude-haiku-4','gpt-6.3-astra']
 assert.equal(resolveModel('1',rows),'claude-opus-5-5')
 assert.equal(resolveModel('3',rows),'gpt-6.3-astra')
 assert.equal(resolveModel('claude-opus-5-5',rows),'claude-opus-5-5')
 assert.equal(resolveModel('claude-o',rows),'claude-opus-5-5','唯一前缀补全')
 assert.equal(resolveModel('claude',rows),'claude','多个前缀命中就不猜，按原名试')
 assert.equal(resolveModel('brand-new-model',rows),'brand-new-model','清单里没有也照写')
 assert.equal(resolveModel('9',rows),'9')
})

test('/model 清单：标出当前、超过 60 个截断、拉不到给写名字的兜底',()=>{
 const text=modelListText({current:'claude-opus-5-5',remote:true,rows:['claude-opus-5-5','gpt-6.3-astra']})
 assert.match(text,/当前模型：claude-opus-5-5 · 远程 API/)
 assert.match(text,/● claude-opus-5-5/)
 assert.match(text,/○ gpt-6.3-astra/)
 const many=Array.from({length:80},(_,i)=>'m'+i)
 assert.match(modelListText({current:'m0',remote:false,rows:many}),/候选 60\/80 个/)
 const empty=modelListText({current:'',remote:true,rows:[],error:'列模型 HTTP 401'})
 assert.match(empty,/当前模型：（未连接）/)
 assert.match(empty,/列模型 HTTP 401/)
 assert.match(empty,/\/model claude-opus-5-5/)
})

test('清单过滤：画画/视频/配音/向量模型不留，名字里带 seed 的对话模型别误杀',()=>{
 const raw=['gpt-6.3-astra','claude-opus-5-5','doubao-seedream-5-5-261028','doubao-seedance-2-5-260628',
  'gpt-image-2.5-flare-reverse-vip','gemini-3-pro-image','gemini-4-neon','wan3.0-video','muse-video-2',
  'gpt-4o-mini-tts','text-embedding-3-large','gemini-nano-banana-3','doubao-seed-2-1-pro-260628','grok-4.6']
 const chat=filterChatModels(raw)
 assert.deepEqual(chat,['gpt-6.3-astra','claude-opus-5-5','gemini-4-neon','doubao-seed-2-1-pro-260628','grok-4.6'])
 assert.equal(isChatModel(''),false)
 assert.equal(isChatModel('claude-opus-5-5'),true)
 assert.match(modelListText({current:'claude-opus-5-5',remote:true,rows:chat}),/候选 5\/5 个/)
})

test('/model 清单：带标记和执行底座，当前项仍标 ●',()=>{
 const text=modelListText({current:'gpt-6.3-astra',remote:true,rows:['gpt-6.3-astra','claude-opus-5-5','deepseek-v4.1-flash-1214'],
  tags:{'gpt-6.3-astra':'持续模式与小说','claude-opus-5-5':'学习研究与讨论'},exec:'deepseek-v4.1-flash-1214'})
 assert.match(text,/当前模型：gpt-6.3-astra · 远程 API/)
 assert.match(text,/执行底座：deepseek-v4.1-flash-1214 · 子代理\/车道\/群聊\/飞书复盘走它/)
 assert.match(text,/● gpt-6\.3-astra · 持续模式与小说/)
 assert.match(text,/○ claude-opus-5-5 · 学习研究与讨论/)
 assert.match(text,/○ deepseek-v4\.1-flash-1214 · 执行底座/)
})

test('模型选择进了终端界面：/ 菜单、Tab 补全、/help 都有 /model，模型不能自己切',async()=>{
 const reg=await import('../src/cli/command-registry.mjs')
 assert.ok(reg.BASIC.includes('model'),'BASIC 里得有 model，否则菜单/补全/help 都看不见')
 assert.ok(Object.hasOwn(reg.pickerCommands({model:true}),'model'))
 const completer=reg.completerFor({model:true})
 // 补全已放开到「能敲的一切」，所以 /mo 会同时给 /mode、/model、/modes —— 这比以前只补 /model 好：
 // 以前 /modes、/mode 这些能敲但补不出来，全靠背。
 const cands=completer('/mo')[0]
 assert.ok(cands.includes('/model'),'补全里必须有 /model：'+cands)
 assert.ok(cands.includes('/modes'),'顺手也得补出 /modes：'+cands)
 assert.ok(reg.helpText({model:true}).includes('/model'))
 assert.ok(reg.AI_BLOCKED.has('model'),'切模型是人拍板的事，别让模型自己换脑')
 assert.equal(reg.lookup('/model')?.id,'model')
})

test('写回 模型.txt：只换第 3 个非空行（空行分组也照原样留，绝不碰 key）',()=>{
 const src='https://api.test/v1\nsk-secret\nold-model\n200000\n'
 assert.equal(writeModelName(src,'claude-opus-5-5'),'https://api.test/v1\nsk-secret\nclaude-opus-5-5\n200000\n')
 // 实测的真实写法：URL / 空行 / KEY / 空行 / 模型名
 const spaced='https://api.test/v1\n\nsk-test-key\n\nold-model\n'
 assert.equal(writeModelName(spaced,'claude-opus-5-5'),'https://api.test/v1\n\nsk-test-key\n\nclaude-opus-5-5\n')
 assert.equal(writeModelName('只有一行','x'),null)
 assert.equal(writeModelName(src,''),null)
})

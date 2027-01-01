// 省钱与指导派活契约压测：全部用假通道/本地临时文件，不联网、不读真实密钥。
// 验证 1) 原生工具 end 事件 resultChars 是真返回值长度，不再恒 0；
//       2) 自动压缩摘要请求带的是 compactModel（执行底座 deepseek），不偷用 WK_MODEL 主模型；
//       3) 指导派活工具表摘掉 exec_command 但保留 agent/delegate，底座 forModel 绑定 deepseek；
//       4) onContext 只在实际发包真压瘦时报 compressed:true，beforeTokens 不拿总积压冒充。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent,TOOL_SPECS} from '../src/core/agent-loop.mjs'
import {compactMessages} from '../src/core/context-compact.mjs'
import {setRemote,ollama} from '../src/llm/model-provider.mjs'
import {filterGuideTools} from '../src/agents/subagent-runtime.mjs'
import {emptyModelConfig,setExec,execModel} from '../src/llm/model-tags.mjs'
import {lookup,helpText,completerFor} from '../src/cli/command-registry.mjs'

test('契约：原生本地工具结束事件 resultChars 等于真实返回长度（修 0 字符显示 bug）',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-rc-'))
 writeFileSync(join(dir,'a.txt'),'hello weekend 12345','utf8')
 const ends=[]
 let round=0
 const fakeGen=async()=>{
  round++
  if(round===1)return {content:'',toolCalls:[{id:'c1',name:'read',arguments:{path:'a.txt'}}],usage:null}
  return {content:'读完了喵',toolCalls:null,usage:null}
 }
 try{
  await agent({root:dir,prompt:'读 a.txt',generate:Object.assign(fakeGen,{nativeTools:true}),maxRounds:4,
   emit:(actor,body)=>{if(actor==='工具'&&body?.phase==='end')ends.push(body)}})
  assert.equal(ends.length,1)
  assert.equal(ends[0].ok,true)
  assert.ok(ends[0].resultChars>10,'真实 read 返回不该是 0 字符，实际 '+ends[0].resultChars)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('契约：compactMessages 显式传 model 时不回落主模型 WK_MODEL',async()=>{
 const seen=[]
 const fakeFetch=async(url,opts)=>{
  seen.push({url,body:JSON.parse(opts.body)})
  return {ok:true,async json(){return {choices:[{message:{content:'<summary>摘要完成</summary>'}}]}}}
 }
 const r=await compactMessages({
  messages:[{role:'user',content:'旧问题甲'.repeat(200)},{role:'assistant',content:'旧回答乙'.repeat(200)},{role:'user',content:'新问题'}],
  model:'deepseek-v4.1-flash-1214',
  env:{WK_BASE_URL:'https://fake.invalid/v1',WK_MODEL:'gemini-4-hydrogen',WK_API_KEY:'sk-fake-test'},
  fetchImpl:fakeFetch,
 })
 assert.equal(seen.length,1)
 assert.equal(seen[0].body.model,'deepseek-v4.1-flash-1214','压缩请求必须打到传入的底座模型')
 assert.ok(!r.skipped&&r.summary.includes('摘要完成'))
})

test('契约：agent 自动压缩走 compactModel 底座，onContext 不重复虚报压缩',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-cc-'))
 writeFileSync(join(dir,'big.txt'),('行内容数据'.repeat(30)+'\n').repeat(3),'utf8')
 const oldEnv={...process.env}
 const realFetch=globalThis.fetch
 const compactModels=[]
 process.env.WK_BASE_URL='https://fake.invalid/v1'
 process.env.WK_MODEL='gemini-4-hydrogen'
 process.env.WK_API_KEY='sk-fake-test'
 globalThis.fetch=async(url,opts)=>{
  if(String(url).startsWith('https://fake.invalid/')){
   const b=JSON.parse(opts.body);compactModels.push(b.model)
   return {ok:true,async json(){return {choices:[{message:{content:'<summary>早前对话摘要</summary>'}}]}}}
  }
  throw new Error('测试禁止真实联网：'+url)
 }
 const plans=[],usedSeq=[]
 let round=0
 const fakeGen=async()=>{
  round++
  if(round<=6)return {content:'',toolCalls:[{id:'c'+round,name:'read',arguments:{path:'big.txt'}}],usage:null}
  return {content:'完成',toolCalls:null,usage:null}
 }
 try{
  await agent({root:dir,prompt:'连续读文件',generate:Object.assign(fakeGen,{nativeTools:true}),maxRounds:10,
   history:[{role:'user',content:'上一轮旧需求甲：'.repeat(1500)},{role:'assistant',content:'上一轮旧结论乙：'.repeat(1800)},{role:'user',content:'继续下一步'}],
   compactModel:'deepseek-v4.1-flash-1214',autoCompact:true,autoCompactPct:40,
   context:{windowTokens:32768,softCapTokens:16000,triggerPct:60,targetPct:40,outputReserve:1024},
   onContext:b=>{plans.push(b.plan);usedSeq.push(b.meta.used)}})
  assert.ok(compactModels.length>=1,'测试场景应至少触发一次自动摘要')
  for(const m of compactModels)assert.equal(m,'deepseek-v4.1-flash-1214','自动压缩不许偷烧主模型 gemini')
  const reported=plans.filter(p=>p.compressed)
  assert.ok(reported.length<plans.length,'不应每轮都虚报压缩：'+JSON.stringify(plans.map(p=>[p.compressed,p.beforeTokens,p.afterTokens])))
  for(let i=1;i<plans.length;i++){
   if(plans[i].compressed){assert.equal(plans[i].beforeTokens,usedSeq[i-1],'真压缩 beforeTokens 应等于上一轮实际发包量');assert.ok(plans[i].afterTokens<usedSeq[i-1]*0.85,'真压缩 after 必须比上一包瘦 15% 以上')}
   else assert.equal(plans[i].triggered,false,'非真压缩轮 triggered 也不应亮起')
  }
 }finally{
  globalThis.fetch=realFetch
  for(const k of ['WK_BASE_URL','WK_MODEL','WK_API_KEY']){if(oldEnv[k]===undefined)delete process.env[k];else process.env[k]=oldEnv[k]}
  rmSync(dir,{recursive:true,force:true})
 }
})

test('契约：指导派活摘掉主模型脏活工具，底座 ollama 绑定 exec deepseek',()=>{
 const names=filterGuideTools(TOOL_SPECS).map(t=>t.name)
 for(const n of ['exec_command','write','edit','patch','write_stdin'])assert.ok(!names.includes(n),'指导模式不该把 '+n+' 给主模型')
 for(const n of ['agent','delegate','read','search','task_list'])assert.ok(names.includes(n),'指导模式必须留 '+n+' 用来派单和审查')
 const keep=process.env.WK_MODEL
 process.env.WK_MODEL='gemini-4-hydrogen'
 const calls=[]
 const fake={
  baseUrl:'https://fake.invalid/v1',nativeTools:true,
  forModel(m){calls.push(m);return {...fake,model:m}},
 }
 setRemote(fake)
 try{
  const cfg=setExec(emptyModelConfig(),'deepseek-v4.1-flash-1214')
  const ex=ollama(()=>execModel(cfg))
  assert.equal(ex.model,'deepseek-v4.1-flash-1214')
  assert.deepEqual(calls,['deepseek-v4.1-flash-1214'])
 }finally{setRemote(null);process.env.WK_MODEL=keep}
})

test('硬路由：主循环 generate 绑 execModel 时，多轮工具 act 每一轮都走 deepseek，主模型 0 次',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-hard-'))
 writeFileSync(join(dir,'a.txt'),'底座接管测试文本内容','utf8')
 const called=[]
 const mainRemote={
  model:'gemini-4-hydrogen',nativeTools:true,
  forModel(next){
   return {model:next,nativeTools:true,async generate(){return {content:'ok'}},async forModelInner(){}}
  },
  async generate(){called.push('MAIN_CALL');return {content:'不该调我'}},
 }
 // 用真实 agent() 循环跑：把 forModel 返回对象的 generate 包成 agent 期望的调用签名并记录 model
 const baseGen=(next)=>{
  let n=0
  const fn=async(_msgs,_sig,_onText,_req)=>{n++;called.push(next);return n<=3?{content:'',toolCalls:[{id:'h'+n,name:'read',arguments:{path:'a.txt'}}],usage:null}:{content:'底座干完了',toolCalls:null,usage:null}}
  fn.nativeTools=true;fn.model=next;return fn
 }
 mainRemote.forModel=next=>baseGen(next)
 setRemote(mainRemote)
 const keep=process.env.WK_MODEL
 process.env.WK_MODEL='gemini-4-hydrogen'
 try{
  const cfg=setExec(emptyModelConfig(),'deepseek-v4.1-flash-1214')
  const loopGenerate=ollama(()=>execModel(cfg)) // 纯底座循环（不传 mainGenerate，用于子代理等纯执行场景）
  const meta=await agent({root:dir,prompt:'读文件',generate:loopGenerate,maxRounds:8})
  assert.equal(meta,'底座干完了')
  assert.equal(called.length,4,'应跑 4 轮循环')
  assert.ok(called.every(m=>m==='deepseek-v4.1-flash-1214'),'纯底座模式每一轮 act 请求都绑 deepseek：'+JSON.stringify(called))
  assert.ok(!called.includes('MAIN_CALL')&&!called.includes('gemini-4-hydrogen'),'主模型一次都不许被调')
 }finally{setRemote(null);if(keep===undefined)delete process.env.WK_MODEL;else process.env.WK_MODEL=keep;rmSync(dir,{recursive:true,force:true})}
})

test('契约：/guide 在斜杠菜单、帮助与补全三处可见',()=>{
 assert.equal(lookup('/guide')?.id,'guide')
 assert.equal(lookup('/指导')?.id,'guide')
 assert.match(helpText(),/\/guide/)
 const comp=completerFor()
 const [hit]=comp('/gu')
 assert.ok(JSON.stringify(hit).includes('guide'),'Tab 补全应能补出 /guide：'+JSON.stringify(hit))
})

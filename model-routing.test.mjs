// 模型路由压力测试：谁在花钱、钱走哪条路。
// 只做确定性断言：假通道记录每次请求落到哪个模型，不联网、不发真实 token。
import test from 'node:test'
import assert from 'node:assert/strict'
import {setRemote,ollama} from './provider.mjs'
import {emptyModelConfig,setTag,setExec,execModel,guideMode,tagOf} from './src/model-tags.mjs'
import {filterGuideTools} from './src/agents.mjs'
import {TOOL_SPECS} from './agent-loop.mjs'
import {priceOf,costOf,formatCost,usageLine} from './src/model-cost.mjs'
import {writeModelName} from './src/model-switch.mjs'

// 假远程通道：记录被绑定到哪些模型，返回的 generate 只回固定文本。
// model 必须是 getter（读当前 env），这才是真实 remoteChat 的行为，否则测不出“切完立即生效”。
function fakeRemote(mainModel){
 const calls=[]
 const make=(cur)=>{
  const api={
   baseUrl:'https://fake.invalid/v1',
   nativeTools:true,
   async listModels(){return [mainModel,'deepseek-v4.1-flash-1214','gpt-6.3-astra']},
   async generate(){return 'ok'},
   forModel(next){calls.push(next);return make(()=>next)},
   __calls:calls,
  }
  Object.defineProperty(api,'model',{enumerable:true,get:cur})
  return api
 }
 return make(()=>process.env.WK_MODEL||mainModel)
}

test('路由：主模型不重建，底座走 forModel 单独绑一个模型',()=>{
 const keep=process.env.WK_MODEL
 process.env.WK_MODEL='claude-opus-5-5'
 const r=fakeRemote('claude-opus-5-5')
 setRemote(r)
 const same=ollama(()=>'claude-opus-5-5')
 assert.equal(same,r,'同模型应直接复用主通道，不额外建实例')
 const exec=ollama(()=>'deepseek-v4.1-flash-1214')
 assert.notEqual(exec,r,'底座必须另绑模型')
 assert.equal(exec.model,'deepseek-v4.1-flash-1214')
 assert.deepEqual(r.__calls,['deepseek-v4.1-flash-1214'])
 setRemote(null);process.env.WK_MODEL=keep
})

test('路由：模型名现读，切完 env 老实例立刻跟着换（不用重建）',()=>{
 const keep=process.env.WK_MODEL
 process.env.WK_MODEL='claude-opus-5-5'
 const r=fakeRemote('claude-opus-5-5')
 setRemote(r)
 const bound=ollama(()=>process.env.WK_MODEL||'')
 assert.equal(bound.model,'claude-opus-5-5')
 process.env.WK_MODEL='gpt-6.3-astra'
 assert.equal(bound.model,'gpt-6.3-astra','getter 必须读当前 env')
 setRemote(null);process.env.WK_MODEL=keep
})

test('路由：底座为空时回退主模型（这是设计，但必须由上层显式告警）',()=>{
 const keep=process.env.WK_MODEL
 process.env.WK_MODEL='claude-opus-5-5'
 const r=fakeRemote('claude-opus-5-5')
 setRemote(r)
 const fallback=ollama(()=>'')
 assert.equal(fallback,r,'空模型名会直接落到主通道')
 assert.equal(fallback.model,'claude-opus-5-5','所以 execName 必须当面提示底座没设')
 setRemote(null);process.env.WK_MODEL=keep
})

test('指导模式：只有「持续模式」标记 + 已设底座才生效',()=>{
 const cfg=setExec(setTag(emptyModelConfig(),'gpt-6.3-astra','持续模式与小说'),'deepseek-v4.1-flash-1214')
 assert.equal(guideMode('gpt-6.3-astra',cfg),true,'6.3 带标记且设了底座 → 指导')
 assert.equal(guideMode('claude-opus-5-5',cfg),false,'5.5 是学习讨论，不进指导')
 const noExec=setTag(emptyModelConfig(),'gpt-6.3-astra','持续模式与小说')
 assert.equal(guideMode('gpt-6.3-astra',noExec),false,'没底座就不能只审不做，否则没人干活')
 const noTag=setExec(emptyModelConfig(),'deepseek-v4.1-flash-1214')
 assert.equal(guideMode('gpt-6.3-astra',noTag),false,'没标记就没资格指导')
 assert.equal(guideMode('',cfg),false)
})

test('指导模式：模型不能自己改文件、跑命令、换脑',()=>{
 const list=filterGuideTools(TOOL_SPECS)
 const names=new Set(list.map(x=>x.name))
 for(const banned of ['write','edit','patch','command','bash','cli_hub','exec_command','write_stdin','model']) {
  assert.equal(names.has(banned),false,'指导者不该有 '+banned)
 }
 for(const keep of ['read','list','search']) assert.equal(names.has(keep),true,'指导者需要 '+keep+' 才能审查')
 assert.ok(list.length<TOOL_SPECS.length,'过滤后必须更少')
})

test('单价：确认过的模型按百万计价，未知模型不编价格',()=>{
 assert.deepEqual(priceOf('claude-opus-5-5'),{in:4,out:20})
 assert.deepEqual(priceOf('deepseek-v4.1-flash-1214'),{in:1,out:4})
 assert.deepEqual(priceOf('claude-opus-5-5-20260101'),{in:4,out:20},'带日期后缀也要认出来')
 assert.equal(priceOf('gpt-6.3-astra'),null,'没确认的报价不给，免得报错钱')
 assert.equal(costOf('gpt-6.3-astra',1000,100),null)
})

test('成本：52 万输入按 $4/M 就是两块起，正是账单上那一美元级开销的由来',()=>{
 const usd=costOf('claude-opus-5-5',523730,3844)
 assert.ok(usd>2.0&&usd<2.2,'52.4 万输入 + 3.8k 输出约 $2.09，未含折扣：'+usd)
 const ds=costOf('deepseek-v4.1-flash-1214',523730,3844)
 assert.ok(ds>0.5&&ds<0.56,'同样的量走底座约 $0.54，差近 4 倍：'+ds)
 assert.ok(usd/ds>3.7,'贵模型与底座的倍数差必须体现出来')
})

test('成本提示：一行话说清模型、token 和钱，缺单价只报 token',()=>{
 const line=usageLine('claude-opus-5-5',523730,3844)
 assert.match(line,/claude-opus-5-5/)
 assert.match(line,/524k token/)
 assert.match(line,/\$2\./)
 assert.match(line,/\$4\/\$20/)
 const unknown=usageLine('gpt-6.3-astra',200000,10)
 assert.match(unknown,/200k token/)
 assert.equal(/\$/.test(unknown.replace('gpt-6.3-astra','')),false,'没单价不许出现金额')
 assert.equal(formatCost(0.000136),'$0.000136')
 assert.equal(formatCost(1.0425),'$1.042')
})

test('模型.txt：写回只动第三个非空行，空行、base、key 一个不碰',()=>{
 const src='https://api.example.com/v1\n\nsk-test-key-placeholder\n\nclaude-opus-5-5\n'
 const out=writeModelName(src,'gpt-6.3-astra')
 const lines=out.split('\n')
 assert.equal(lines[0],'https://api.example.com/v1')
 assert.equal(lines[1],'','空行必须留着')
 assert.equal(lines[2],'sk-test-key-placeholder','key 绝不能被覆盖')
 assert.equal(lines[3],'')
 assert.equal(lines[4],'gpt-6.3-astra')
 assert.equal(out.split('\n').length,src.split('\n').length,'行数不变')
})

test('用量回调：主循环拿到真实 usage，才能当场算钱（52 万输入必须报出来）',async()=>{
 const {agent}=await import('./agent-loop.mjs')
 const {mkdtempSync,rmSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const {join}=await import('node:path')
 const dir=mkdtempSync(join(tmpdir(),'wk-usage-'))
 const seen=[]
 const fakeGenerate=async(_msgs,_signal,_onText,req)=>{
  const usage={prompt_tokens:523730,completion_tokens:3844}
  return req?.meta?{content:'好',toolCalls:null,usage,model:'claude-opus-5-5'}:'好'
 }
 try{
  await agent({root:dir,prompt:'随便说一句',generate:fakeGenerate,tools:[],maxRounds:1,
   onUsage:info=>seen.push(info)})
  assert.equal(seen.length,1,'每轮必须回调一次用量')
  assert.equal(seen[0].usage.prompt_tokens,523730)
  assert.equal(seen[0].model,'claude-opus-5-5')
  const usd=costOf(seen[0].model,seen[0].usage.prompt_tokens,seen[0].usage.completion_tokens)
  assert.ok(usd>2.0,'52 万输入按 $4/M 必须算出两美元级，不能再静默')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

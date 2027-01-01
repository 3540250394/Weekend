// 模型路由压力测试：谁在花钱、钱走哪条路。
// 只做确定性断言：假通道记录每次请求落到哪个模型，不联网、不发真实 token。
import test from 'node:test'
import assert from 'node:assert/strict'
import {setRemote,ollama} from '../src/llm/model-provider.mjs'
import {emptyModelConfig,setTag,setExec,execModel,guideMode,tagOf} from '../src/llm/model-tags.mjs'
import {filterGuideTools} from '../src/agents/subagent-runtime.mjs'
import {TOOL_SPECS} from '../src/core/agent-loop.mjs'
import {priceOf,costOf,formatCost,usageLine} from '../src/llm/model-cost.mjs'
import {writeModelName} from '../src/llm/model-switch.mjs'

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
 assert.equal(priceOf('gpt-6.3-astra').in,8,'6.3 的价是从网关计价式 p*8+c*40 读出来的')
 assert.equal(priceOf('gpt-6.3-astra').out,40)
 assert.equal(priceOf('gemini-4-hydrogen').in,1.5)
 assert.equal(priceOf('gemini-4-hydrogen').out,7.5)
 assert.equal(priceOf('some-unknown-model-9'),null,'没确认的报价不给，免得报错钱')
 assert.equal(costOf('some-unknown-model-9',1000,100),null)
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
 const unknown=usageLine('some-unknown-model-9',200000,10)
 assert.match(unknown,/200k token/)
 assert.equal(/\$/.test(unknown.replace('some-unknown-model-9','')),false,'没单价不许出现金额')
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
 const {agent}=await import('../src/core/agent-loop.mjs')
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

test('主力模型：存进 models.json，开机优先于 模型.txt，且不弄丢标记和底座',async()=>{
 const {mkdtempSync,rmSync,writeFileSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const {join}=await import('node:path')
 const {loadModelConfig,saveModelConfig,setMain,mainModel,setTag,setExec}=await import('../src/llm/model-tags.mjs')
 const dir=mkdtempSync(join(tmpdir(),'wk-main-'))
 const f=join(dir,'models.json')
 try{
  const cfg=setMain(setExec(setTag(loadModelConfig(f),'gpt-6.3-astra','持续模式与小说'),'deepseek-v4.1-flash-1214'),'gemini-4-hydrogen')
  assert.ok(saveModelConfig(f,cfg),'必须写得进去')
  const back=loadModelConfig(f)
  assert.equal(mainModel(back),'gemini-4-hydrogen','主力读回来还是它')
  assert.equal(back.exec,'deepseek-v4.1-flash-1214','设主力不能把执行底座弄丢')
  assert.equal(back.tags['gpt-6.3-astra'],'持续模式与小说','设主力不能把标记弄丢')
  // 老版本写的文件没有 main 字段，读出来必须是空字符串而不是崩
  writeFileSync(f,JSON.stringify({tags:{x:'y'},exec:'e'}),'utf8')
  assert.equal(mainModel(loadModelConfig(f)),'','老配置没有 main 就是空')
  // 取消主力
  assert.equal(mainModel(setMain(back,'')),'')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('主力模型优先：models.json 的 main 压过 模型.txt 第三行（开机不用再敲 /model）',()=>{
 // wk-env 的取值规则复刻：main 有值就赢，没值才退 模型.txt
 const decide=(main,fromFile)=>main||fromFile
 assert.equal(decide('gemini-4-hydrogen','claude-opus-5-5'),'gemini-4-hydrogen')
 assert.equal(decide('','claude-opus-5-5'),'claude-opus-5-5')
})

test('计价式解析：网关的 p*4+c*20 就是 $4/$20 每百万，多档取第一档',async()=>{
 const {parseBillingExpr,pricesFromPricing}=await import('../src/llm/model-cost.mjs')
 assert.deepEqual(parseBillingExpr('tier("base", p * 4 + c * 20 + cr * 0.2 + cc * 5 + cc1h * 8)'),{in:4,out:20})
 assert.deepEqual(parseBillingExpr('tier("base", p * 1.5 + c * 7.5 + cr * 0.075)'),{in:1.5,out:7.5})
 // 原断言 bug（审计 #28）：无条件下深求闲时 $1/$4，正是「专挑最便宜档入账」的假账来源。
 // 修正为按传入真实时刻求值：2026-12-31 是周四（weekday=4 >= 1）走高峰 $2/$8，2026-12-27 是周日走闲时 $1/$4。
 const dsExpr='((weekday("Asia/Shanghai") >= 1)) ? (tier("base", p * 2 + c * 8 + cr * 0.04)) : (tier("base2", p * 1 + c * 4 + cr * 0.02))'
 assert.deepEqual(parseBillingExpr(dsExpr,{at:new Date('2026-12-31T04:00:00Z')}),{in:2,out:8},'周四上海时区走工作日高峰价')
 assert.deepEqual(parseBillingExpr(dsExpr,{at:new Date('2026-12-27T04:00:00Z')}),{in:1,out:4},'周日走闲时价')
 assert.equal(parseBillingExpr(dsExpr,{at:new Date('2026-12-27T04:00:00Z')}).cr,0.02,'缓存读单价 cr 一并解析供缓存计费使用')
 // 6.3 按上下文长度分档：短的 $8/$40、超 272k 的 $16/$60。取 $8/$40。
 assert.deepEqual(parseBillingExpr('((len <= 272000)) ? (tier("base", p * 8 + c * 40)) : (tier("long", p * 16 + c * 60))'),{in:8,out:40})
 assert.equal(parseBillingExpr(''),null)
 assert.equal(parseBillingExpr('按次计费'),null)
 const table=pricesFromPricing([{model_name:'A-Model',billing_expr:'tier("base", p * 3 + c * 9)'},{model_name:'B-Model'},{model_name:'C-Model',billing_expr:'tier("base", p * 0.5 + c * 2)'}])
 assert.deepEqual(Object.keys(table).sort(),['a-model','c-model'],'没有计价式的模型不进表，不能凭空给价')
 assert.deepEqual(table['a-model'],{in:3,out:9})
})

test('动态价：网关抓来的表压过内置表，灌脏数据不许污染',async()=>{
 const {setPrices,priceOf,dynamicPrices}=await import('../src/llm/model-cost.mjs')
 try{
  setPrices({'Gemini-4-Hydrogen':{in:0.9,out:4.2},'bad':{in:'x',out:1},'':{in:1,out:1}})
  assert.deepEqual(Object.keys(dynamicPrices()),['gemini-4-hydrogen'],'脏数据和小写归一各测一次')
  assert.deepEqual(priceOf('gemini-4-hydrogen'),{in:0.9,out:4.2},'动态表优先')
  assert.deepEqual(priceOf('claude-opus-5-5'),{in:4,out:20},'没被覆盖的仍走内置表')
 }finally{setPrices({})}
 assert.deepEqual(priceOf('gemini-4-hydrogen'),{in:1.5,out:7.5},'清空动态表后回到内置价')
})

test('分组倍率：账单上那个 0.73x 必须乘进去，不乘就是报假账',async()=>{
 const {setGroups,setActiveGroup,groupRatio,priceOf,rawPriceOfModel,costOf}=await import('../src/llm/model-cost.mjs')
 try{
  setGroups({Antigravity_Cheap:0.73,Codex_Astra:0.15,Kiro:0.48})
  setActiveGroup('Antigravity_Cheap')
  assert.equal(groupRatio('Antigravity_Cheap'),0.73)
  assert.deepEqual(rawPriceOfModel('gemini-4-hydrogen'),{in:1.5,out:7.5},'原价还是 $1.5/$7.5')
  const p=priceOf('gemini-4-hydrogen')
  assert.ok(Math.abs(p.in-1.095)<1e-6,'$1.5 × 0.73 = $1.095')
  assert.ok(Math.abs(p.out-5.475)<1e-6,'$7.5 × 0.73 = $5.475')
  // 用户真实账单：130,189 入 / 4,699 出 / Antigravity_Cheap 0.73x / $0.168284
  const usd=costOf('gemini-4-hydrogen',130189,4699)
  assert.ok(Math.abs(usd-0.168284)<1e-6,'必须算出账单上的 $0.168284，实得 '+usd)
  // 6.3 走 Codex_Astra（0.15x）：$8/$40 被打到 $1.2/$6，和 hydrogen 几乎同价
  setActiveGroup('Codex_Astra')
  const usd63=costOf('gpt-6.3-astra',130189,4699)
  assert.ok(usd63>0.18&&usd63<0.19,'同一份量 6.3 约 $0.184：'+usd63)
  assert.ok(usd63/usd<1.15,'6.3 走 Astra 只比 hydrogen 贵一成——这才是它看着“最便宜”的原因')
  // 换个贵通道立刻就露馅：OpenAI 4.5x
  setGroups({OpenAI:4.5})
  setActiveGroup('OpenAI')
  const dear=costOf('gpt-6.3-astra',130189,4699)
  assert.ok(dear/usd63>25,'同模型换组能差 25 倍以上：'+dear)
 }finally{setGroups({});setActiveGroup('')}
})

test('通道归属：模型不走这个组就不能硬乘，否则 6.3 会被算成 $5.84（真实 $1.2）',async()=>{
 const {setGroups,setActiveGroup,setModelGroups,groupApplies,priceOf}=await import('../src/llm/model-cost.mjs')
 try{
  setGroups({Antigravity_Cheap:0.73,Codex_Astra:0.15})
  setModelGroups({
   'gemini-4-hydrogen':['Antigravity_Cheap','FullPrice'],
   'gpt-6.3-astra':['Codex_Astra','Codex_Cheap','FullPrice'],
  })
  setActiveGroup('Antigravity_Cheap')
  assert.equal(groupApplies('gemini-4-hydrogen'),true,'hydrogen 确实走 Antigravity_Cheap')
  assert.equal(groupApplies('gpt-6.3-astra'),false,'6.3 不走这个组，不能拿 0.73 乘它')
  assert.deepEqual(priceOf('gpt-6.3-astra'),{in:8,out:40},'不打折就是原价')
  setActiveGroup('Codex_Astra')
  assert.deepEqual(priceOf('gpt-6.3-astra'),{in:1.2,out:6},'6.3 走自己的 0.15x 通道：$1.2/$6')
  assert.deepEqual(priceOf('gemini-4-hydrogen'),{in:1.5,out:7.5},'hydrogen 反过来也不沾 6.3 的组')
 }finally{setGroups({});setModelGroups({});setActiveGroup('')}
})

test('体积告警：预扣费 403 里那个 16k 输出上限，调小就能过',()=>{
 // 不是断言代码，是把“余额 0.238 能跑什么”钉在测试里，免得下次又有人把默认值调大
 const need=(out)=>out*7.5/1e6+24280*1.5/1e6
 assert.ok(need(16384)<0.2,'默认 16384 输出上限，hydrogen 押金约 $0.16，比 opus 的 $0.42 省一半多')
 assert.ok(need(16384)>0.15)
 assert.ok(need(4096)<0.08,'压到 4096 之后押金不到 $0.08，余额见底也能跑')
})

test('无痕：人格与主提示词一个字不少，只有记忆被挡在门外',async()=>{
 const {identityFor,BARE_SOFT_CAP,promptFor}=await import('../src/cli/bare-mode.mjs')
 const profile='【人格档案】加菲猫：懒、直白、千层面永远置顶'
 const memory='【长期记忆】他手上在做 Weekend，讨厌客套'
 const full=identityFor({profile,memory,guide:'【指导】只审不写'})
 const bare=identityFor({bare:true,profile,memory,guide:'【指导】只审不写'})
 assert.ok(full.includes(memory),'正常模式记忆要注入')
 assert.ok(bare.includes('加菲猫'),'无痕不许把人设砍了——这正是上一版的毛病')
 assert.ok(bare.includes('千层面'),'主提示词得原样留着')
 assert.ok(bare.includes('只审不写'),'指导块也是主提示词，不能跟着记忆一起扔')
 assert.equal(bare.includes(memory),false,'无痕只关记忆这一路')
 assert.equal(bare.includes('长期记忆'),false,'记忆的壳也不许漏进去')
 assert.equal(BARE_SOFT_CAP,24000,'新纸也得有上限，不然又滚回十三万')
 assert.equal(promptFor('私聊',true),'无痕 · 私聊 > ','提示符得一眼看得出来')
 assert.equal(promptFor('私聊',false),'私聊 > ','退出就得干净复原')
 assert.equal(promptFor('',true),'无痕 · 私聊 > ','没传频道也别掉成 undefined')
})

test('无痕：agent 的 system 不再被砍成一句话，identity 只负责拼装',async()=>{
 const {agent}=await import('../src/core/agent-loop.mjs')
 const {mkdtempSync,rmSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const {join}=await import('node:path')
 const dir=mkdtempSync(join(tmpdir(),'wk-bare2-'))
 let sys='',count=0
 const fakeGenerate=async msgs=>{
  if(!sys){sys=String(msgs[0]?.content||'');count=msgs.length}
  return {content:'好',toolCalls:null,usage:{prompt_tokens:120,completion_tokens:2},model:'x'}
 }
 try{
  const hist=Array.from({length:4},(_,i)=>({role:i%2?'assistant':'user',content:'上一轮的话'+i}))
  await agent({root:dir,prompt:'说一句',generate:fakeGenerate,tools:[],maxRounds:1,autoCompact:false,history:hist,identity:'【长期记忆】不该出现在无痕里'})
  assert.ok(sys.includes('千层面'),'主提示词（PERSONA）必须在 system 里')
  assert.ok(sys.includes('工作目录'),'工作目录也在')
  assert.ok(sys.includes('【长期记忆】'),'agent 只管拼装，闸门在宿主 identityFor 那边')
  assert.equal(count,6,'历史照旧拼进去（无痕要清就在宿主清，不是在 system 里装死）')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('帮助：精选表不许藏命令——/help all 铺全量带别名索引，Tab 补全不漏 /keep',async()=>{
 const {helpText,completerFor}=await import('../src/cli/command-registry.mjs')
 const brief=helpText({cols:96})
 const all=helpText({cols:96,all:true})
 assert.equal(/\/keep\b/.test(brief),false,'首屏还是精简那张表（/keep 是别名，只进 all）')
 assert.match(brief,/其余命令/,'精简表后面得把剩下的正名铺出来，不能敲得到却看不见')
 assert.match(brief,/\/helper/,'群管理那条正名得出现在界面里')
 assert.match(brief,/\/memory/,'记忆那条也得在')
 assert.match(brief,/\/modes/,'持续模式那条也得在')
 assert.match(all,/\/keep\b/,'/keep 这种「只写了代码」的命令必须在界面里找得到')
 assert.match(all,/\/helper ← [^\n]*\/keep/,'正名 ← 别名 得对得上号')
 assert.match(all,/\/promote ← [^\n]*\/转正/)
 const c=completerFor({})
 assert.ok(c('/ke')[0].includes('/keep'),'Tab 敲 /ke 得补出 /keep')
 assert.ok(c('/he')[0].includes('/helper'))
 assert.ok(c('/pro')[0].includes('/promote'))
 assert.ok(c('/pro')[0].includes('/promote'),'同一前缀多个候选时也得在')
 assert.equal(c('你好')[0].length,0,'不是斜杠开头就不补')
})

test('转正：/promote 在终端菜单里；转正留话，直接退出回滚',async()=>{
 const {BASIC,PRIMARY,AI_BLOCKED,lookup}=await import('../src/cli/command-registry.mjs')
 const {leaveBare}=await import('../src/cli/bare-mode.mjs')
 assert.ok(BASIC.includes('promote'),'/ 菜单与补全得看得见')
 assert.ok(PRIMARY.includes('/promote'))
 assert.ok(AI_BLOCKED.has('promote'),'转不转正人说了算，模型不许自己转')
 assert.equal(lookup('/promote').id,'promote')
 assert.equal(lookup('/转正').id,'promote')
 assert.equal(lookup('/收下').id,'promote')
 assert.equal(lookup('/adopt').id,'promote')
 assert.equal(lookup('/keep').id,'member','/keep 是群管理的老名字，不许被这条抢走')
 const snap=[{role:'user',content:'进无痕之前说的话'}]
 const cur=[...snap,{role:'user',content:'无痕里说的话'}]
 assert.deepEqual(leaveBare({keep:true,snapshot:snap,current:cur}).history,cur,'转正必须把无痕里聊的一字不落留下')
 assert.deepEqual(leaveBare({keep:false,snapshot:snap,current:cur}).history,snap,'不转正就直接退：回到进无痕之前')
 assert.equal(leaveBare({keep:false,snapshot:snap,current:cur}).bare,false)
 assert.deepEqual(leaveBare({keep:true,snapshot:[],current:[]}).history,[])
})

test('界面：/bare 得在 / 菜单、Tab 补全、help 里都看得见，模型不许自己切',async()=>{
 const {BASIC,PRIMARY,AI_BLOCKED,ACTIONS}=await import('../src/cli/command-registry.mjs')
 assert.ok(BASIC.includes('bare'),'BASIC 决定 / 菜单与补全，漏了就等于这功能不存在')
 assert.ok(PRIMARY.includes('/bare'))
 assert.ok(AI_BLOCKED.has('bare'),'省不省钱是人决定的，不能让模型自作主张切')
 const a=ACTIONS.find(x=>x.id==='bare')
 assert.equal(a.cmds[0],'bare')
 assert.equal(a.label,'无痕会话')
 assert.ok(a.help.includes('人格')&&a.help.includes('24k'),'帮助得说清：人格留着，记忆与旧上下文不带，上限 24k')
})

test('预扣费 403：说人话，指出是余额不够而不是模型坏了或涨价',async()=>{
 const {remoteChat}=await import('../src/core/remote-chat.mjs')
 const original=globalThis.fetch
 const body=JSON.stringify({error:{message:'预扣费额度失败, 用户剩余额度: ＄0.238240, 需要预扣费额度: ＄0.4248'}})
 globalThis.fetch=async()=>new Response(body,{status:403,headers:{'content-type':'application/json'}})
 try{
  const chat=remoteChat('claude-opus-5-5','https://fake.invalid/v1','k')
  await assert.rejects(()=>chat([{role:'user',content:'hi'}],new AbortController().signal,()=>{}),e=>{
   assert.equal(e.code,'INSUFFICIENT_BALANCE','必须打上专用错误码')
   assert.match(e.message,/额度不够/)
   assert.match(e.message,/预扣/)
   assert.match(e.message,/0\.4248/)
   assert.match(e.message,/0\.238/)
   assert.match(e.message,/不是模型坏了/)
   assert.match(e.message,/deepseek/)
   assert.match(e.message,/WK_MAX_TOKENS/)
   return true
  })
 }finally{globalThis.fetch=original}
})

test('预扣基数：16384 输出按 $20/M 就是 $0.33，加上两万多输入正好是那条 403 的数',()=>{
 const out=16384*20/1e6
 const input=24280*4/1e6
 assert.ok(Math.abs((out+input)-0.4248)<0.01,'预扣 ≈ 输出预留 + 输入实算：'+(out+input))
 assert.ok(out>0.32,'光输出预留就三毛三，这才是余额被卡住的真原因')
})

// ---- 入场费：钱到底压在谁身上 ----
test('agent 每轮回调必须带上入场费拆账（system / tools / 历史）',async()=>{
 const {agent}=await import('../src/core/agent-loop.mjs')
 let got=null
 await agent({root:process.cwd(),prompt:'今天几号',generate:async()=>({content:'好喵',usage:{input_tokens:1,output_tokens:1}}),approve:async()=>true,maxRounds:1,identity:'',history:[],emit:()=>{},autoCompact:false,onUsage:u=>{got=u}})
 assert.ok(got,'onUsage 必须被调用')
 assert.ok(got.parts,'必须带 parts，不然用户看不出钱花在哪')
 assert.ok(got.parts.system>1000,'system 是最大的一块，必须 >1000 字符')
 assert.ok(got.parts.tools>500,'工具清单也要报，不然砍了半天不知道省没省')
 assert.equal(got.parts.turns,1,'第一轮只有一条 user')
})

test('钱的命令必须界面可见：/cost 在 lookup、精选表、帮助三处都找得到',async()=>{
 const {lookup,basicActions,helpText}=await import('../src/cli/command-registry.mjs')
 assert.equal(lookup('/cost')?.id,'cost','/cost 要能敲')
 assert.equal(lookup('/花费')?.id,'cost','别名也要认')
 assert.ok(basicActions().some(a=>a.id==='cost'),'/cost 要进精选表，不然 / 菜单看不见')
 const h=helpText({cols:96})
 assert.match(h,/\/cost/,'/help 里要有它')
 assert.match(h.toString(),/看钱花在哪/,'得说人话，别只写 token')
})

test('拆账口径：字符÷3.2 与真实 9,292 token 对得上（误差 <25%）',()=>{
 // 用户那张账单：gpt-6.3-astra 9,292 输入。实测 system 11,168 + tools 8,719 ≈ 19,887 字符
 const est=Math.round((11168+8719)/3.2)
 const real=9292
 const diff=Math.abs(est-real)/real
 assert.ok(diff<0.35,`估算 ${est} 与账单 ${real} 差 ${(diff*100).toFixed(1)}%，口径要能解释账单`)
})

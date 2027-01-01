// 长文深度交流模式的边界：工具压到只读、轮次是小预算、正文不设闸。
// 这里测的是「模式到底管住了什么」，不是文案好不好听。
import test from 'node:test'
import assert from 'node:assert/strict'
import {filterDeepTools,renderDeep,parseModeArg,DEEP_TOOLS,DEEP_MAX_ROUNDS,DEEP_MIN_CHARS,DEEP_SYSTEM,DEEP_EXPANSION_NUDGE,DEEP_ALIASES} from '../src/cli/deep-mode.mjs'
import {TOOL_SPECS,agent as runAgent} from '../src/core/agent-loop.mjs'

test('长文模式：只剩只读工具，写文件/跑命令一律不在清单里',()=>{
 const kept=filterDeepTools(TOOL_SPECS).map(t=>t.name).sort()
 assert.deepEqual(kept,[...DEEP_TOOLS].sort(),'放行的必须正好是白名单那几个')
 for(const bad of ['write','edit','patch','command','exec_command','cli_hub','write_stdin','agent','delegate','send_message']){
  assert.ok(!kept.includes(bad),bad+' 不该出现在长文模式里')
 }
 for(const must of ['read','search','list']){
  assert.ok(kept.includes(must),'至少要留着 '+must+' 来核实事实')
 }
})

test('长文模式：白名单直接喂一堆名字也认，不认识的丢掉不报错',()=>{
 const out=filterDeepTools([{name:'read'},{name:'write'},{function:{name:'search'}},{name:'不存在的工具'},{}])
 assert.deepEqual(out.map(t=>t.name??t.function.name),['read','search'])
})

test('长文模式：工具预算是小数目，不是无限翻',()=>{
 assert.ok(Number.isInteger(DEEP_MAX_ROUNDS)&&DEEP_MAX_ROUNDS>0)
 assert.ok(DEEP_MAX_ROUNDS<=6,'预算是给查证用的，超过 6 次就是在用工具逃避写作')
 assert.ok(DEEP_MIN_CHARS>=600,'长文模式的「够长」门槛要比日常追问严')
})

test('长文模式：系统提示要求一次写透，不许分点凑数和写过程',()=>{
 assert.match(DEEP_SYSTEM,/正文就是交付/)
 assert.match(DEEP_SYSTEM,/别为了短砍掉论据/)
 assert.match(DEEP_SYSTEM,/不写过程/)
 assert.match(DEEP_SYSTEM,/写不完就接着写/,'要靠 agent 自带的续写，不是靠人喊继续')
})

test('长文模式：开关文案把「几个工具、几轮、多少字起」说清楚',()=>{
 const on=renderDeep(true)
 assert.match(on,/只读/)
 assert.match(on,new RegExp('最多翻 '+DEEP_MAX_ROUNDS+' 次'))
 assert.match(on,new RegExp(DEEP_MIN_CHARS+' 字'))
 assert.match(on,/不设字数闸/)
 assert.match(renderDeep(false),/退出长文深聊/)
})

test('长文模式：随时能开能关，on/off 说到做到，不靠翻面猜',()=>{
 // 空参数才是翻面
 assert.equal(parseModeArg('',false).on,true)
 assert.equal(parseModeArg('',true).on,false)
 // 说开就是开：已经开着再敲 on，不能被翻成关
 assert.equal(parseModeArg('on',true).on,true)
 assert.equal(parseModeArg('on',false).on,true)
 assert.equal(parseModeArg('开',true).on,true)
 assert.equal(parseModeArg('开启',false).on,true)
 // 说关就是关：已经关着再敲 off，也别翻成开
 assert.equal(parseModeArg('off',true).on,false)
 assert.equal(parseModeArg('off',false).on,false)
 assert.equal(parseModeArg('关',true).on,false)
 assert.equal(parseModeArg('退出',true).on,false)
 assert.equal(parseModeArg('关闭',false).on,false)
 // 乱写的当翻面，不猜
 assert.equal(parseModeArg('随便',false).on,true)
 assert.equal(parseModeArg(undefined,true).on,false)
})

test('长文模式：/deep 这几个别名都算数',()=>{
 for(const a of ['/deep','/长文','/深聊','/长文深聊'])assert.ok(DEEP_ALIASES.includes(a),a+' 应该能进长文模式')
})

test('长文模式：第一轮写得短，推的是「接着写」而不是「去翻工具补证」',async()=>{
 const seen=[]
 const gen=async messages=>{
  seen.push(messages)
  if(seen.length===1)return {content:'太短，只有一句话。'}
  return {content:'写'.repeat(DEEP_MIN_CHARS+300)}
 }
 const out=await runAgent({
  root:process.cwd(),prompt:'完整评价一下这段代码的结构与取舍',generate:gen,
  maxRounds:DEEP_MAX_ROUNDS,minDeepChars:DEEP_MIN_CHARS,expansionNudge:DEEP_EXPANSION_NUDGE,
  tools:filterDeepTools(TOOL_SPECS),identity:'测试身份'
 })
 assert.equal(seen.length,2,'短了要推一轮，第二轮写够就收')
 const pushed=JSON.stringify(seen[1])
 assert.ok(pushed.includes('别去找新工具'),'推进指令必须拦住它去翻工具')
 assert.ok(pushed.includes('往下写'),'推进指令要它接着写正文')
 assert.ok(!pushed.includes('翻真实代码补证'),'不许把日常那套「去翻代码补证」混进长文模式')
 assert.equal(Array.from(out).length,DEEP_MIN_CHARS+300,'写多少交多少，不许被截短')
})

test('长文模式：提示词不含「详细/完整」等触发词时，minDeepChars 下限照样推写一轮',async()=>{
 let calls=0
 const gen=async()=>{calls++;return {content:calls===1?'只有一句短评。':'加菲猫的选择 '.repeat(200)+'写'.repeat(DEEP_MIN_CHARS)}}
 const out=await runAgent({
  root:process.cwd(),prompt:'聊聊加菲猫为什么懒',generate:gen,
  maxRounds:DEEP_MAX_ROUNDS,minDeepChars:DEEP_MIN_CHARS,expansionNudge:DEEP_EXPANSION_NUDGE,
  tools:filterDeepTools(TOOL_SPECS),identity:'测试身份'
 })
 assert.equal(calls,2,'长文模式不许被日常 DEEP_TASK 正则闸门拦住')
 assert.ok(Array.from(out).length>=DEEP_MIN_CHARS)
})

test('长文模式：轮次用尽直接交已有正文，不弹「要不要接着翻文件」',async()=>{
 let asked=0,rounds=0
 // 让它一直想翻文件：这样才会真的撞到轮次上限，考的是「撞上了怎么办」
 const gen=async()=>{
  rounds++
  return {content:'我先翻一下，这段是已有正文。',toolCalls:[{id:'c'+rounds,name:'read',arguments:{path:'package.json'}}]}
 }
 const out=await runAgent({
  root:process.cwd(),prompt:'完整梳理这个项目的架构',generate:gen,approve:async()=>true,
  maxRounds:1,minDeepChars:DEEP_MIN_CHARS,expansionNudge:DEEP_EXPANSION_NUDGE,
  tools:filterDeepTools(TOOL_SPECS),identity:'测试身份',
  onMaxRounds:async()=>{asked++;return {extra:0}}
 })
 assert.ok(asked>=1,'撞到上限会问一次，由 main 在长文模式里直接回 0，不真弹窗')
 assert.equal(typeof out,'string','撞上限也要把已有正文交出来，不能交个空')
 assert.match(out,/已有正文/,'交出的是已经写出来的那一段')
})

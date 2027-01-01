// 模型门卫（src/gatekeeper.mjs + agent-loop 接线）单元测试：零正则判意图、失败即放行、hold 必须带具体 nudge
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {parseGateVerdict,createModelGatekeeper,GATE_SYSTEM} from '../src/core/model-gatekeeper.mjs'
import {agent} from '../src/core/agent-loop.mjs'

const ws=mkdtempSync(join(tmpdir(),'wk-gate-test-'))

test('parseGateVerdict：只从文本里截 JSON 解析，不解析正则关键词，非法输入返回 null',()=>{
 assert.deepEqual(parseGateVerdict('好的这是结果：{"decision":"open","reason":"闲聊不拦","nudge":""}'),{decision:'open',reason:'闲聊不拦',nudge:''})
 assert.equal(parseGateVerdict('我觉得应该 hold 这个回答'),null)
 assert.equal(parseGateVerdict('{"decision":"weird"}'),null)
 assert.equal(parseGateVerdict('{broken json'),null)
})

test('createModelGatekeeper：open 放行；hold 无具体 nudge 自动降为 open；日常异常/超时一律放行',async()=>{
 const sysPrompts=[]
 const mk=reply=>createModelGatekeeper({modelLabel:'deepseek-test',generate:async msgs=>{sysPrompts.push(msgs[0].content);return {content:reply}}})
 assert.equal((await mk('{"decision":"open","reason":"够了","nudge":""}')({prompt:'新年好',text:'新年好喵'})).decision,'open')
 assert.equal((await mk('{"decision":"hold","reason":"想让你多写","nudge":""}')({prompt:'新年快乐',text:'新年好'})).decision,'open')
 const h=await mk('{"decision":"hold","reason":"漏了第三点","nudge":"直接补上用户问的第三点兼容性"}')({prompt:'详细对比 A B C 三点',text:'只说 A'})
 assert.equal(h.decision,'hold');assert.match(h.nudge,/第三点/)
 // 乱码与超时：日常模式一律放行
 const boom=createModelGatekeeper({generate:async()=>{throw Error('网关超时')}})
 assert.equal((await boom({prompt:'新年好',text:'新年好'})).decision,'open')
 assert.equal((await mk('不是 JSON')({prompt:'完整详细讲讲',text:'只写一句'})).decision,'open')
 assert.ok(!/正则/.test(GATE_SYSTEM))
})

test('端到端 agent()：日常闲聊命中「完整详细」等旧正则词时，模型门卫 open 直接放行只跑一轮',async()=>{
 let mainCalls=0,gateCalls=0,gateEvents=0
 const out=await agent({
  root:ws,prompt:'给我完整详细地拜个年，但只准一句话',permissions:{read:'allow'},
  gateReview:async()=>{gateCalls++;return {decision:'open',reason:'用户要求一句话',nudge:''}},
  emit:(actor)=>{if(actor==='门控')gateEvents++},
  generate:async()=>{mainCalls++;return {content:'新年好喵'}},
})
 assert.equal(out,'新年好喵')
 assert.equal(mainCalls,1,'主模型只答一轮，不再被旧正则硬推补写两轮')
 assert.equal(gateCalls,1);assert.equal(gateEvents,1)
})

test('端到端 agent()：门卫 hold 时把具体 nudge 注入下一轮，补完后放行；日常没传 gateReview 则直接交付',async()=>{
 let mainCalls=0,secondPrompt='',gateReviewCount=0
 const out=await agent({
  root:ws,prompt:'详细说说 X 和 Y',permissions:{read:'allow'},
  gateReview:async()=>{gateReviewCount++;return gateReviewCount===1?{decision:'hold',reason:'漏了 Y 的对比',nudge:'直接把 X 和 Y 在成本上的差别讲明白'}:{decision:'open',reason:'补全了',nudge:''}},
  generate:async msgs=>{
   mainCalls++
   if(mainCalls===1)return {content:'只讲了 X'}
   secondPrompt=msgs.map(m=>m.content).join('\n')
   return {content:'X 贵 Y 便宜，讲完了喵'}
  },
 })
 assert.equal(mainCalls,2,'hold 触发第二轮补写')
 assert.match(secondPrompt,/成本上的差别/)
 assert.ok(!secondPrompt.includes('翻真实代码补证'),'门卫用具体指令，不用旧的万能翻代码模板')
 assert.equal(out,'X 贵 Y 便宜，讲完了喵')
 // 不传 gateReview 的日常 agent：即使短也直接交付，绝不硬凑 240 字
 let n=0
 const plain=await agent({root:ws,prompt:'详细说一下',minDeepChars:240,generate:async()=>{n++;return {content:'一句话说完'}}})
 assert.equal(n,1,'无 gateReview 的日常模式也不被字数/正则逼迫续写')
 assert.equal(plain,'一句话说完')
})

test.after(()=>rmSync(ws,{recursive:true,force:true}))

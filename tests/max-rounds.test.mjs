// 轮次上限行为：到上限先问人，别把没做完的任务直接判失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {agent} from '../src/core/agent-loop.mjs'

const AC=()=>new AbortController().signal
// 每轮只发一个当前角色不可用的工具调用：稳定消耗轮次，不执行任何工具、不碰文件。
const noopGen=async()=>({content:'',usage:{total_tokens:1},toolCalls:[{name:'__noop',arguments:{}}]})

test('轮次上限：不批准续跑也正常交出成果，不再抛「达到 N 轮执行上限」',async()=>{
 let asked=0
 const meta=await agent({root:process.cwd(),prompt:'干活',generate:noopGen,signal:AC(),
  maxRounds:3,returnMeta:true,autoCompact:false,
  onMaxRounds:async({maxRounds})=>{asked++;assert.equal(maxRounds,3);return {extra:0}}})
 assert.equal(asked,1,'到上限必须问一次')
 assert.equal(meta.reason,'max_turns')
 assert.equal(meta.rounds,3)
 assert.equal(typeof meta.text,'string','返回正文而不是异常')
})

test('轮次上限：用户批准续跑后抬高上限、注入指示、继续跑到模型收尾',async()=>{
 let asked=0,calls=0
 const gen=async()=>{
  calls++
  // 前 6 轮耗轮次，批准续跑后第 7 轮给出最终正文
  if(calls<=6)return noopGen()
  return {content:'终于做完了',usage:{total_tokens:5}}
 }
 const meta=await agent({root:process.cwd(),prompt:'干活',generate:gen,signal:AC(),
  maxRounds:3,returnMeta:true,autoCompact:false,
  onMaxRounds:async({maxRounds})=>{
   asked++;assert.equal(maxRounds,3,'第一次询问时上限仍是 3')
   return {extra:24,note:'用户批准继续：接着做完'}
  }})
 assert.equal(asked,1,'只在真正到上限时问')
 assert.equal(meta.reason,'completed','续跑后正常收尾')
 assert.equal(meta.text,'终于做完了')
 assert.ok(meta.rounds>3,'确实跑过了原上限')
 assert.ok(meta.messages.some(m=>m.isMeta&&String(m.content).includes('用户批准继续')),'续跑指示注入了上下文')
})

test('轮次上限：硬上限 200 轮不再无限追问',async()=>{
 let asked=0
 const meta=await agent({root:process.cwd(),prompt:'干活',generate:noopGen,signal:AC(),
  maxRounds:200,returnMeta:true,autoCompact:false,
  onMaxRounds:async()=>{asked++;return {extra:24}}})
 assert.equal(asked,1)
 assert.equal(meta.reason,'max_turns','硬上限处直接交出成果')
})

test('接线：主程序把轮次上限接到提问面板，三通道可抢答',()=>{
 const src=readFileSync(new URL('../src/cli/cli.mjs',import.meta.url),'utf8')
 assert.match(src,/onMaxRounds:async\(\{maxRounds\}\)=>/)
 assert.match(src,/feedbackHub\.ask\(\{questions:\[\{question:`已跑满 \$\{maxRounds\} 轮/)
 assert.match(src,/继续 24 轮|再来 8 轮收尾|到此为止/)
 assert.match(src,/j\.askAnswers\.push\(`轮次上限/)
 const loop=readFileSync(new URL('../src/core/agent-loop.mjs',import.meta.url),'utf8')
 assert.match(loop,/onMaxRounds=null/)
 assert.match(loop,/verdict=await onMaxRounds\(\{round:round-1,maxRounds,text:lastText\}\)/)
 assert.doesNotMatch(loop,/err\.code='MAX_TURNS'/,'不再直接抛上限错误')
})

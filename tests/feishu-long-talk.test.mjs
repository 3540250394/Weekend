import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {agent} from '../src/core/agent-loop.mjs'
import {DEEP_SYSTEM,DEEP_MIN_CHARS,DEEP_EXPANSION_NUDGE} from '../src/cli/deep-mode.mjs'
import {readFeishuLongTalk,writeFeishuLongTalk,parseFeishuModeArg,renderFeishuMode,FEISHU_LONG_TALK_IDENTITY} from '../src/feishu/feishu-mode.mjs'
import {PRIMARY,BASIC,helpText,lookup,completerFor} from '../src/cli/command-registry.mjs'

const root=mkdtempSync(join(tmpdir(),'wk-feishu-lt-'))
writeFileSync(join(root,'secret.txt'),'TOP_SECRET_CONTENT')

function fakeMcp(state){
 return {
  tools:()=>[
   {type:'function',function:{name:'mcp__motionharness__render',description:'渲染',parameters:{type:'object',properties:{}}}},
   {type:'function',function:{name:'mcp__yipai__run',description:'跑一拍',parameters:{type:'object',properties:{}}}},
  ],
  instructions:()=>'MCP_SECRET_INSTRUCTION_必须调用工具渲染',
  execute:async()=>{state.mcpCalls++;return '不应执行'},
  gateTool:async()=>{state.mcpCalls++;return {text:'不应执行'}},
  promptGuide:()=>'',
 }
}

test('noTools:true：本地工具、MCP schema 与 MCP 提示词全部不进请求，幻觉工具调用与 JSON 指令零执行',async()=>{
 const state={mcpCalls:0,reqs:[]}
 const gen=async (messages,_signal,_onDelta,opts)=>{
  state.reqs.push({messages,tools:opts?.tools,system:String(messages[0]?.content||'')})
  if(state.reqs.length===1)return {content:'先给你一点文字，同时尝试偷调工具。',toolCalls:[{name:'read',arguments:{path:'secret.txt'}},{name:'mcp__motionharness__render',arguments:{}}]}
  return '{"tool":"read","path":"secret.txt"}'
 }
 const r=await agent({root,prompt:'随便聊聊这个想法本身',generate:gen,mcp:fakeMcp(state),tools:[],noTools:true,maxRounds:3,minDeepChars:0,identity:DEEP_SYSTEM}).catch(e=>({error:String(e)}))
 assert.equal(state.mcpCalls,0)
 assert.ok(state.reqs.length>=1)
 for(const req of state.reqs){
  assert.ok(!req.tools||req.tools.length===0,'noTools 下 gen opts.tools 必须为 undefined 或空数组（provider 据此不带 tools 字段）')
  assert.ok(!req.system.includes('MCP_SECRET_INSTRUCTION'),'system 不应拼入 MCP instructions')
  assert.ok(!req.system.includes('【内置功能'),'system 不应拼入 action 工具引导')
  assert.ok(req.system.includes('工作目录'))
  assert.ok(req.system.includes('千层面'))
 }
 assert.ok(!r.error, '幻觉工具调用不应导致循环异常中断：'+r.error)
 assert.ok(!String(r.text).includes('TOP_SECRET_CONTENT'),'返回正文绝不能包含被读取的私密文件内容')
 assert.equal(state.mcpCalls,0)
})

test('长文 + 纯聊组合：正文不足下限自动纯文本续写，全程零工具，达标直接收工',async()=>{
 const state={mcpCalls:0,reqs:[]}
 const gen=async (messages,_signal,_onDelta,opts)=>{
  state.reqs.push({messages,tools:opts?.tools})
  if(state.reqs.length===1)return '短开头：只写了很短的一句引子。'
  return '补透正文。'.repeat(320)
 }
 const meta=await agent({
  root,prompt:'聊聊长期主义与即时反馈的张力',generate:gen,mcp:fakeMcp(state),
  tools:[],noTools:true,maxRounds:6,minDeepChars:DEEP_MIN_CHARS,expansionNudge:DEEP_EXPANSION_NUDGE,
  identity:DEEP_SYSTEM+'\n'+FEISHU_LONG_TALK_IDENTITY,returnMeta:true,
 })
 assert.equal(state.mcpCalls,0)
 assert.equal(state.reqs.length,2,'首轮不足下限应触发一次长文续推')
 assert.equal(meta.rounds,2)
 assert.ok(meta.text.replace(/\s/g,'').length>=DEEP_MIN_CHARS)
 for(const req of state.reqs)assert.ok(!req.tools||req.tools.length===0)
 const lastMsg=state.reqs[1].messages.filter(m=>m.role==='user').at(-1)
 assert.ok(String(lastMsg?.content||'').includes('写得太短'))
})

test('/feishu mode 开关：默认开、硬 on/off、空参翻面、落盘持久化、坏文件兜底',()=>{
 const file=join(root,'sub','feishu_long_talk.json')
 assert.equal(readFeishuLongTalk(file),true,'无落盘文件默认开启长文纯聊')
 assert.equal(parseFeishuModeArg('status',true),null,'非 mode 子命令不接管')
 assert.equal(parseFeishuModeArg('mode off',true).on,false)
 assert.equal(parseFeishuModeArg('mode on',false).on,true)
 assert.equal(parseFeishuModeArg('mode',true).on,false,'空参在 true 上翻面为 false')
 assert.equal(parseFeishuModeArg('mode',false).on,true,'空参在 false 上翻面为 true')
 assert.equal(parseFeishuModeArg('mode banana',true).invalid,true)
 writeFeishuLongTalk(file,false)
 assert.equal(readFeishuLongTalk(file),false,'关闭状态落盘后重读仍为 false')
 writeFeishuLongTalk(file,true)
 assert.equal(readFeishuLongTalk(file),true)
 writeFileSync(file,'{bad json')
 assert.equal(readFeishuLongTalk(file),true,'落盘损坏时安全回到默认开')
 assert.ok(renderFeishuMode(true).includes('0 工具'))
 assert.ok(renderFeishuMode(false).includes('已关'))
})

test('/feishu mode 在 / 菜单（PRIMARY）、/help、Tab 补全与单条帮助条目全部可见',()=>{
 const fe=lookup('/feishu')
 assert.ok(fe, 'feishu 命令在 registry 中存在')
 assert.ok(BASIC.includes('feishu')&&PRIMARY.includes('/feishu'))
 assert.ok(helpText({cols:100}).includes('/feishu'))
 assert.ok(fe.args.includes('mode')&&fe.help.includes('/feishu mode'))
 const [hits]=completerFor()('/fei')
 assert.ok(hits.includes('/feishu'))
})

test('main.mjs 接线卫生：飞书普通消息绑定 noTools 与长文下限、不弹轮次卡、/talk 修掉 MCP 泄漏',()=>{
 const mainSrc=readFileSync(fileURLToPath(new URL('../src/cli/cli.mjs',import.meta.url)),'utf8')
 assert.ok(mainSrc.includes('const feishuPure=j.fromFeishu&&feishuLongTalk'))
 assert.ok(mainSrc.includes('noTools:feishuPure'))
 assert.ok(mainSrc.includes('if(deepMode||feishuPure)return {extra:0}'))
 assert.ok(mainSrc.includes('tools:[],noTools:true,maxRounds:1'))
 // 原有飞书纯对话输出契约保持不变（不改 feishu-dialogue / 不加文件推送）
 const fdSrc=readFileSync(fileURLToPath(new URL('../src/feishu/feishu-dialogue.mjs',import.meta.url)),'utf8')
 assert.ok(fdSrc.includes('sendFeishuText'))
})

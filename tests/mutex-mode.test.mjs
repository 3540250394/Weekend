// 抬杠模式（互斥推理）：开关三态、命令注册可见性、提示词纪律与「关闭零注入」接线。
// 真正的推理引擎在 lingjing MCP，这里不测引擎，只测 Weekend 这层开关与接线没被接歪。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {dirname,join} from 'node:path'
import {
 MUTEX_ALIASES,renderMutex,MUTEX_SYSTEM,mutexBadge,mutexPromptPrefix
} from '../src/cli/mutex-mode.mjs'
import {parseModeArg} from '../src/cli/deep-mode.mjs'
import {ACTIONS,BASIC,AI_BLOCKED,completerFor,aliases,helpText,lookup} from '../src/cli/command-registry.mjs'

const here=dirname(fileURLToPath(import.meta.url))
const readSrc=p=>readFileSync(join(here,'..',p),'utf8')

test('抬杠模式：空参翻面，on/off 硬切，已在该档再显式 on/off 不反向',()=>{
 assert.equal(parseModeArg('',false).on,true)
 assert.equal(parseModeArg('',true).on,false)
 assert.equal(parseModeArg('on',true).on,true)
 assert.equal(parseModeArg('on',false).on,true)
 assert.equal(parseModeArg('off',true).on,false)
 assert.equal(parseModeArg('off',false).on,false)
 assert.equal(parseModeArg('开',false).on,true)
 assert.equal(parseModeArg('关闭',true).on,false)
 // 乱写的参数按翻面处理，不猜成开或关
 assert.equal(parseModeArg('随便',false).on,true)
})

test('抬杠模式：别名都带斜杠且能被注册表查到同一条动作',()=>{
 for(const a of ['/mutex','/抬杠','/较真','/对质','/互斥']){
  assert.ok(MUTEX_ALIASES.includes(a),a+' 应在别名表')
  assert.equal(lookup(a)?.id,'mutex',a+' 应注册为 mutex 动作')
 }
})

test('抬杠模式：在 / 菜单精选、/help、Tab 补全三处都可见',()=>{
 assert.ok(BASIC.includes('mutex'),'要进 BASIC 精选，/ 菜单和默认帮助才看得见')
 const action=ACTIONS.find(a=>a.id==='mutex')
 assert.ok(action,'ACTIONS 里要有 mutex')
 assert.equal(action.group,'设置')
 assert.match(action.help,/lingjing/)
 assert.match(action.help,/diag/)
 // 默认帮助文本由精选动作生成，正名 /mutex 要在里面
 assert.match(helpText({cols:120}),/\/mutex/)
 // Tab 补全：敲中文前缀和英文前缀都能补
 const cn=completerFor()('/抬')
 assert.ok(cn[0].includes('/抬杠'),'中文前缀应补出 /抬杠，实际：'+cn[0])
 const en=completerFor()('/mut')
 assert.ok(en[0].includes('/mutex'),'英文前缀应补出 /mutex')
 // 别名索引：/较真 归一到正名 /mutex
 assert.equal(aliases()['/较真'],'/mutex')
})

test('抬杠模式：模型不能自行开关，必须用户在终端敲',()=>{
 assert.ok(AI_BLOCKED.has('mutex'),'mutex 必须在 AI_BLOCKED，防止模型自己开模式')
})

test('抬杠模式：状态格与提示符前缀都是短标记，关闭即清空',()=>{
 assert.equal(mutexBadge(true),'抬杠')
 assert.equal(mutexBadge(false),'')
 assert.equal(mutexPromptPrefix(true,'私聊 > '),'抬杠 · 私聊 > ')
 assert.equal(mutexPromptPrefix(false,'私聊 > '),'私聊 > ')
 // 和长文前缀能叠加，不互相吞
 assert.equal(mutexPromptPrefix(true,'长文 · 私聊 > '),'抬杠 · 长文 · 私聊 > ')
})

test('抬杠模式：开关文案是人话，不堆 JSON 字段名',()=>{
 const on=renderMutex(true),off=renderMutex(false)
 assert.match(on,/抬杠/)
 assert.match(on,/灵境/)
 assert.match(on,/问/)
 for(const jargon of ['minimal_k','conflict(','probe','active_assumes','mcp__']){
  assert.ok(!on.includes(jargon),'给用户的开关文案不该出现技术字段：'+jargon)
 }
 assert.match(off,/躺|不抬杠/)
})

test('抬杠协议：四个 MCP 工具、技能出处与关键纪律都在',()=>{
 for(const tool of [
  'mcp__lingjing__diag','mcp__lingjing__run',
  'mcp__lingjing__xverify','mcp__lingjing__lean_check'
 ]){
  assert.ok(MUTEX_SYSTEM.includes(tool),'协议必须点名真实工具 '+tool)
 }
 assert.match(MUTEX_SYSTEM,/lingjing 技能/)
 assert.match(MUTEX_SYSTEM,/fact/)
 assert.match(MUTEX_SYSTEM,/assume/)
 assert.match(MUTEX_SYSTEM,/ask_user/)
 // 不许写死某台机器的绝对路径（开源/换机器即失效）
 assert.ok(!/[A-Za-z]:\\/.test(MUTEX_SYSTEM),'协议里不能有本机绝对路径')
 // 成本约束：不能要求每轮重编译
 assert.match(MUTEX_SYSTEM,/xverify/)
 assert.match(MUTEX_SYSTEM,/不要每轮|定稿前/)
})

test('抬杠模式：cli 接线是「开启且非飞书纯聊才注入」，关闭零提示词',()=>{
 const cli=readSrc('src/cli/cli.mjs')
 // 注入必须是带开关的条件拼接，不能把 MUTEX_SYSTEM 无条件塞进 identity
 assert.ok(
  cli.includes("(mutexMode&&!feishuPure)?'\\n'+MUTEX_SYSTEM"),
  '注入行要受 mutexMode 与 !feishuPure 双重条件控制'
 )
 // 命令分支、提示符、状态格、开机标记都接上
 assert.ok(cli.includes('MUTEX_ALIASES.includes(cmd)'),'要有 /抬杠 命令分支')
 assert.ok(cli.includes('setMutexNote'),'开关时要刷新终端状态格')
 assert.ok(cli.includes('mutexPromptPrefix(mutexMode'),'提示符要带抬杠前缀')
 assert.ok(cli.includes("mutexMode?'抬杠':''"),'开机 flags 要有抬杠标记')
})

test('抬杠模式：终端状态行真的留了 mutexNote 格子与 setter',()=>{
 const term=readSrc('src/tui/terminal.mjs')
 assert.ok(term.includes("this.mutexNote=''"),'初始化为空')
 assert.ok(term.includes("setMutexNote(text='')"),'要有 setter')
 assert.ok(term.includes('this.mutexNote,'),'状态行数组要拼入该格')
})

test('抬杠硬闸：cli 注入便宜裁决，agent-loop 有带预算且不收工具的收尾闸',()=>{
 const cli=readSrc('src/cli/cli.mjs')
 assert.ok(cli.includes("from '../core/mutex-gate.mjs'"),'cli 要引入硬闸模块')
 assert.ok(cli.includes('createMutexReview('),'要用便宜执行底座建裁决器')
 assert.ok(
  cli.includes('mutexReview:(mutexMode&&!feishuPure&&!deepMode)?mutexGateReview:null'),
  '仅本机终端、非飞书纯聊、非长文模式注入裁决；关闭时为 null'
 )
 const loop=readSrc('src/core/agent-loop.mjs')
 assert.ok(loop.includes('mutexReview=null'),'agent 循环默认不启用硬闸')
 assert.ok(loop.includes('hasLingjingCall(messages)'),'闸前要确认本轮没调过灵境')
 assert.ok(loop.includes('mutexNudgeText(mv)'),'拦截要追加打回指令')
 assert.ok(loop.includes('mutexHolds<mutexMaxHolds'),'必须有拦截预算，防止死循环')
 // 抬杠打回不得设置 expandOnly（那会收回工具，导致模型没法调 MCP）
 const gateBlock=loop.slice(loop.indexOf('抬杠硬闸'),loop.indexOf('停止钩子'))
 assert.ok(!gateBlock.includes('expandOnly=true'),'抬杠闸不能收回工具')
})

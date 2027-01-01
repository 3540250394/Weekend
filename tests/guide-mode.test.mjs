// 指导模式：主模型（带「持续模式」标记）只给方向、给元认知、审查产出，
// 写文件/跑命令/装依赖这些脏活从它的工具表里摘掉，交给执行底座模型的子代理。
import test from 'node:test'
import assert from 'node:assert/strict'
import {filterGuideTools,GUIDE_BLOCKED,GUIDE_SYSTEM} from '../src/agents/subagent-runtime.mjs'
import {guideMode,setTag,setExec,emptyModelConfig} from '../src/llm/model-tags.mjs'

test('指导者的工具表：写文件、跑命令、装依赖、codex shell 全摘掉',()=>{
 const specs=[
  {name:'list'},{name:'read'},{name:'search'},{name:'read_result'},
  {name:'write'},{name:'edit'},{name:'patch'},{name:'command'},{name:'cli_hub'},
  {name:'exec_command'},{name:'write_stdin'},
  {name:'delegate'},{name:'agent'},{name:'send_message'},{name:'task_stop'},{name:'task_list'},
  {name:'ask_user'},{name:'action'},{name:'room'},{name:'member'},
  {name:'mcp__fs__read_file'},{type:'function',function:{name:'view_image'}}
 ]
 const left=filterGuideTools(specs).map(s=>s.name??s.function?.name)
 for(const n of ['write','edit','patch','command','cli_hub','exec_command','write_stdin'])assert.ok(!left.includes(n),n+' 不该给指导者')
 for(const n of ['list','read','search','read_result','delegate','agent','send_message','task_stop','task_list','ask_user','action','room','member','mcp__fs__read_file','view_image'])assert.ok(left.includes(n),n+' 应该留着')
 assert.ok(GUIDE_BLOCKED.has('command'))
})

test('指导者提示词：明确不写命令不搭构建，只审查',()=>{
 assert.match(GUIDE_SYSTEM,/指导者/)
 assert.match(GUIDE_SYSTEM,/不负责：写 bash/)
 assert.match(GUIDE_SYSTEM,/审查执行者交回的代码/)
 assert.match(GUIDE_SYSTEM,/agent\/delegate/)
})

test('指导模式判定：持续模式标记 + 执行底座 才开',()=>{
 let c=emptyModelConfig()
 c=setTag(c,'gpt-6.3-astra','持续模式与小说')
 assert.equal(guideMode('gpt-6.3-astra',c),false,'没设底座不开')
 c=setExec(c,'deepseek-v4.1-flash-1214')
 assert.equal(guideMode('gpt-6.3-astra',c),true)
 c=setTag(c,'claude-opus-5-5','学习研究与讨论')
 assert.equal(guideMode('claude-opus-5-5',c),false,'学习讨论不去碰它的工具')
 assert.equal(guideMode('',c),false)
 assert.equal(guideMode('没打标的模型',c),false)
})

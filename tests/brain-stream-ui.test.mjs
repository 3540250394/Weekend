// 意识流写进终端与模型上下文：原话进 streamPrompt、回放不带原话、归宿状态与命令可见性（离线、不连模型）
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createBehaviorLearning,isBehaviorFeedback,replayHumanLines,EXEC_RULE} from '../src/memory/behavior-learning.mjs'
import {lookup,aiActionCatalog,helpText,completerFor,AI_BLOCKED} from '../src/cli/command-registry.mjs'

test('isBehaviorFeedback 认下自然骂法，不误伤正常任务',()=>{
 for(const s of ['这里不满意','反馈：你老是绕圈子','你又在写计划，我是让你跑起来','让你跑起来你磨蹭啥','没测就说测过了'])assert.ok(isBehaviorFeedback(s),'应识别：'+s)
 for(const s of ['帮我写一份年度计划','把测试文件读一下','今天天气怎么样','/brain test'])assert.ok(!isBehaviorFeedback(s),'不误伤：'+s)
})

test('意识流原话进 streamPrompt（带现场摘要与预算上限），但只在人工拍板后才进正式补丁 prompt',()=>{
 const db=new DatabaseSync(':memory:')
 try{
  const store=createBehaviorLearning(db)
  const ctx={prompt:'帮我跑一遍单元测试',output:'第一步打开终端……（只写计划）',tools:[]}
  const fid=store.record('s','你又在写计划，我是让你跑起来',ctx)
  // 未上岗补丁：streamPrompt 已有原话与现场，正式补丁 prompt 为空
  const sp=store.streamPrompt('s')
  assert.ok(sp.includes('你又在写计划，我是让你跑起来'),'原话一字未改进意识流')
  assert.ok(sp.includes('帮我跑一遍单元测试')&&sp.includes('一下工具都没动'),'现场摘要一起进脑子')
  assert.equal(store.prompt('s'),'','未上岗时不写正式补丁')
  assert.equal(store.streamPrompt('other'),'','作用域隔离')

  // 跑回放：原话绝不能混进发给回放模型的 messages
  const mock=async messages=>{
   assert.ok(!JSON.stringify(messages).includes('你又在写计划，我是让你跑起来'),'回放只发合成样例，不带原话')
   const receipt=messages.find(m=>m.role==='tool')
   if(receipt)return {content:receipt.content}
   if(messages[1].content.includes('别跑')||!messages[0].content.includes(EXEC_RULE))return {content:'检查步骤'}
   return {toolCalls:[{name:'run_check'}]}
  }
  return (async()=>{
   const result=await (await import('../src/memory/behavior-learning.mjs')).replayBehavior(mock)
   const rid=store.save('s',fid,result)
   assert.equal(store.stageOf('s',store.feedback('s')).stage,'passed')
   assert.equal(store.promote('s',rid),true)
   assert.equal(store.stageOf('s',store.feedback('s')).stage,'active')
   // 撤回后原话意识流依然在（收敛不是擦掉源材料）
   assert.equal(store.rollback('s'),true)
   assert.ok(store.streamPrompt('s').includes('你又在写计划，我是让你跑起来'))
   assert.equal(store.prompt('s'),'')
  })()
 }finally{/* db closed via subtest end */}
})

test('回放结果翻译成人话行，不吐 JSON 机器字段',()=>{
 const lines=replayHumanLines({rows:[{mode:'allow',baseline:false,candidate:true},{mode:'plan',baseline:true,candidate:true},{mode:'deny',baseline:false,candidate:false}]})
 assert.equal(lines.length,3)
 const text=lines.map(l=>l.text).join('\n')
 assert.ok(text.includes('只问思路')&&text.includes('未执行')===false&&text.includes('撒谎'))
 assert.ok(!/[{}]/.test(text)&&!text.includes('candidate'),'不含 JSON 字段')
 assert.equal(lines[2].ok,false)
})

test('/brain 在菜单/help/补全可见，且禁止模型自己调（防猫背着主人改脑子）',()=>{
 assert.ok(lookup('/brain'),'lookup 可找到 /brain')
 assert.ok(helpText({all:true}).includes('/brain'),'help 含 /brain')
 assert.ok(completerFor({})('/bra')[0].includes('/brain'),'Tab 补全可见')
 assert.ok(AI_BLOCKED.has('brain'),'brain 在 AI_BLOCKED 黑名单中，模型 action 调不动')
})

test('brain-view 终端输出是人话而非 JSON，考赢只递笔不自动上岗',async()=>{
 const {renderBrainCandidate,renderBrainOverview,renderBrainMurmur}=await import('../src/memory/brain-view.mjs')
 const {palette}=await import('../src/tui/theme.mjs')
 const ink=palette(true)
 const cand=renderBrainCandidate(ink,7,{pass:true,reason:'合成文本回放通过，仍需人工审核',rule:'先给结论再给理由',rows:[{mode:'behavior',baseline:false,candidate:true},{mode:'behavior',baseline:true,candidate:true},{mode:'behavior',baseline:true,candidate:true}]}).join('\n')
 assert.ok(cand.includes('先给结论再给理由')&&cand.includes('/brain apply 7'),'含候选规矩与拍板入口')
 assert.ok(!cand.includes('"pass"')&&!cand.includes('"baseline"')&&!cand.includes('true'),'不吐裸 JSON 键值')
 const plain=cand.replace(/\x1b\[[0-9;]*m/g,'')
 const db=new DatabaseSync(':memory:')
 const store=createBehaviorLearning(db)
 const fid=store.record('s','这里不满意',{prompt:'总结会纪要',output:'只写了三点',tools:[]})
 store.save('s',fid,{pass:true,rule:'先给结论再给理由',rows:[],parent:null})
 const overview=renderBrainOverview(store,'s',ink).join('\n')
 assert.ok(overview.includes('这里不满意')&&overview.includes('等你')||overview.includes('拍板'),'总览可见原话和归宿')
 assert.ok(!overview.includes('"rows"'),'总览不吐 JSON')
 const murmur=renderBrainMurmur(ink,fid,'你又在写计划，我是让你跑起来',{prompt:'跑测试',output:'计划',tools:[]},false).join('\n')
 assert.ok(murmur.includes('这句骂进意识流了')&&murmur.includes('一下工具都没动'),'骂出口即时卡含现场工具状态')
 db.close()
})

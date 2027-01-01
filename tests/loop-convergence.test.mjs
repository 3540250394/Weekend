// 循环收敛回归：已读记录不丢、重复读取会刹车、门卫 hold 不放工具、寒暄硬不需要工具、白板状态与主模型接管。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent,isDirectChatPrompt,mergeRanges,overlapLength,purposeNoteForBatch} from '../src/core/agent-loop.mjs'
import {renderLayer,createResultStore} from '../src/core/context.mjs'

const tmp=t=>{const p=mkdtempSync(join(tmpdir(),'wk-conv-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p}

test('已读区间工具：合并重叠、算重叠长度',()=>{
 assert.deepEqual(mergeRanges([[0,10],[5,20],[30,40]]),[[0,20],[30,40]])
 assert.equal(overlapLength([[0,100]], [50,150]),50)
 assert.equal(overlapLength([[0,100],[200,300]], [80,220]),40)
})

test('压缩降级不再把头 240 字假装成摘要：read 旧块变成带路径/区间/ref 的「已读记录」',()=>{
 const body='代码正文第一行\n'+'x'.repeat(5000)
 const msg={role:'tool',tool_call_id:'t1',content:JSON.stringify({tool:'read',ok:true,path:'src/core/agent-loop.mjs',offset:12000,nextOffset:24000,total:50000,evidence:'fresh',overlapPct:0,result:body})}
 const store=createResultStore()
 const r=renderLayer(msg,'SUMMARY',{summaryChars:240},0,store)
 assert.match(r.content,/【已读记录·read】/)
 assert.match(r.content,/src\/core\/agent-loop\.mjs/)
 assert.match(r.content,/字符 12000–\d+\/50000/)
 assert.ok(r.content.includes('read_result'),'要告诉模型原文怎么取回')
 assert.ok(r.content.includes('禁止从零重读'),'必须明确阻止从零重读')
 assert.ok(r.ref,'原文必须存进引用')
})

test('重复读取：工具回包带证据等级与重叠警告；连续两批只重读就收回工具',async t=>{
 const root=tmp(t)
 writeFileSync(join(root,'big.txt'),'A'.repeat(30000),'utf8')
 let call=0
 const seenTools=[],seenMsgs=[]
 const gen=async(messages,signal,onDelta,opts)=>{
  call++;seenTools.push(opts?.tools||null);seenMsgs.push(messages)
  if(call<=3)return {content:'',toolCalls:[{id:'r'+call,name:'read',arguments:{path:'big.txt',offset:0,limit:12000}}]}
  return {content:'基于已读内容给出结论。',usage:{total_tokens:10}}
 }
 const out=await agent({root,prompt:'读 big.txt 做分析',generate:gen,maxRounds:20,permissions:{read:'allow'},returnMeta:true})
 assert.ok(call>=3,'重复读取最终被刹车并产出了回答')
 assert.ok(Array.isArray(seenTools[0])&&seenTools[0].length>0,'第一轮正常带工具')
 const lastTools=seenTools[seenTools.length-1]
 assert.ok(!lastTools||lastTools.length===0,'收回工具后的作答轮不再提供工具 schema，实际：'+JSON.stringify(lastTools))
 assert.ok(seenMsgs.length<=5,'不能无限打转')
 const said=seenMsgs.length<=4?out.text:JSON.stringify(seenMsgs)
 assert.ok(said.includes('基于已读内容')||JSON.stringify(seenMsgs).includes('防打转·重复读取'),'必须明确告知为何收回工具')
 // 第 2 轮模型看到第 1 轮的 read 回包应带 evidence/overlapPct 字段
 const toolMsg2=seenMsgs[1].find(m=>m.role==='tool')
 const j2=JSON.parse(toolMsg2.content)
 assert.equal(j2.evidence,'fresh');assert.equal(j2.overlapPct,0)
 // 第 3 轮模型看到第 2 次重复读的回包带重复警告
 const toolMsg3=seenMsgs[2].filter(m=>m.role==='tool').pop()
 assert.ok(toolMsg3.content.includes('重复读取警告'),'重复读必须贴警告：'+toolMsg3.content.slice(0,200))
 const j3=JSON.parse(toolMsg3.content)
 assert.equal(j3.evidence,'duplicate');assert.equal(j3.overlapPct,100)
 // 收回工具那一轮带系统防打转消息
 const joined=JSON.stringify(seenMsgs[3])
 assert.ok(joined.includes('防打转·重复读取'),'必须明确告知为何收回工具')
})

test('每轮循环现场白板 PIN：写明已读文件区间，预算挤也不丢',async t=>{
 const root=tmp(t)
 writeFileSync(join(root,'note.md'),'这是笔记\n'+'内容'.repeat(3000),'utf8')
 let call=0,secondMsgs=null
 const gen=async(messages)=>{
  call++
  if(call===1)return {content:'',toolCalls:[{id:'r1',name:'read',arguments:{path:'note.md'}}]}
  secondMsgs=messages
  return {content:'读完了',usage:{total_tokens:5}}
 }
 const out=await agent({root,prompt:'读 note.md 总结',generate:gen,maxRounds:10,permissions:{read:'allow'}})
 assert.equal(out,'读完了')
 const state=secondMsgs.find(m=>typeof m.content==='string'&&m.content.includes('【循环现场白板'))
 assert.ok(state,'第二轮必须带循环现场白板')
 assert.ok(state.content.includes('note.md'),'白板要写明已读哪个文件')
 assert.ok(/已读字符 \d+–\d+/.test(state.content),'白板要写明已读区间：'+state.content)
})

test('收尾门卫 hold 后的补写轮：系统收回工具，不再放模型去读文件',async t=>{
 const root=tmp(t)
 let call=0,gateN=0
 const seenTools=[]
 const out=await agent({
  root,prompt:'详细说说 X 和 Y',permissions:{read:'allow'},maxRounds:10,
  gateReview:async()=>{gateN++;return gateN===1?{decision:'hold',reason:'漏了 Y 的对比',nudge:'直接把 X 和 Y 的差别讲明白'}:{decision:'open',reason:'补全了'}},
  generate:async(messages,signal,onDelta,opts)=>{
   call++;seenTools.push(opts?.tools||null)
   if(call===1)return {content:'只讲了 X'}
   const sys=messages[0].content
   assert.ok(sys.includes('收回全部工具'),'补写轮系统提示要明确工具已收回')
   return {content:'X 贵 Y 便宜，讲完了喵'}
  },
 })
 assert.equal(call,2)
 assert.ok(Array.isArray(seenTools[0])&&seenTools[0].length>0,'首轮正常给工具')
 assert.ok(!seenTools[1]||seenTools[1].length===0,'门卫 hold 的补写轮不再给工具，实际：'+JSON.stringify(seenTools[1]))
 assert.equal(out,'X 贵 Y 便宜，讲完了喵')
})

test('前置分类：纯寒暄硬不需要工具直接答；带任务词或文件路径的不分流',async t=>{
 for(const s of ['你好','谢谢！','你是谁','几点了？','晚安~'])assert.equal(isDirectChatPrompt(s),true,'寒暄应命中：'+s)
 for(const s of ['帮我看看代码','读一下 src/core/agent-loop.mjs','这个文件有什么问题','你好，帮我重写 agent-loop.mjs']){
  assert.equal(isDirectChatPrompt(s),false,'带任务/路径不能当寒暄分流：'+s)
 }
 const root=tmp(t)
 let seenTools='unset'
 const out=await agent({root,prompt:'你好',generate:async(m,s,onDelta,opts)=>{seenTools=opts?.tools;return {content:'你好喵，今天想干点啥？'}}})
 assert.equal(seenTools,undefined,'寒暄轮不挂工具 schema')
 assert.ok(out.includes('你好喵'))
})

test('混合分工接管：工具轮超过阈值就由主模型接管整个循环，不再一路底座到底',async t=>{
 const root=tmp(t)
 writeFileSync(join(root,'a.txt'),'A'.repeat(500),'utf8')
 const old=process.env.WK_MAIN_TAKEOVER_ROUNDS
 process.env.WK_MAIN_TAKEOVER_ROUNDS='2'
 try{
  const models=[]
  const mk=(name,script)=>{const fn=async(messages,sig,onDelta,opts)=>{models.push(name);const step=script.length>1?script.shift():script[0];return {content:step.content||'',toolCalls:step.toolCalls||null,model:name,usage:{prompt_tokens:10,completion_tokens:5}}};fn.model=name;fn.nativeTools=true;return fn}
  const mainGen=mk('gpt-6.3-astra',[
   {content:'开局先读 a',toolCalls:[{id:'m1',name:'read',arguments:{path:'a.txt'}}]},
   {content:'主模型接管后的最终结论喵'},
  ])
  const baseGen=mk('deepseek-v4.1-flash',[
   {content:'',toolCalls:[{id:'b1',name:'read',arguments:{path:'a.txt'}}]},
   {content:'不该被叫到'},
  ])
  const r=await agent({root,prompt:'读 a.txt',generate:baseGen,mainGenerate:mainGen,maxRounds:10,permissions:{read:'allow'},gateReview:async()=>({decision:'open'})})
  assert.deepEqual(models,['gpt-6.3-astra','deepseek-v4.1-flash','gpt-6.3-astra'],'第2轮底座、超阈值后第3轮交回主模型：'+JSON.stringify(models))
  assert.ok(String(r).includes('主模型接管后的最终结论'))
 }finally{
  if(old===undefined)delete process.env.WK_MAIN_TAKEOVER_ROUNDS
  else process.env.WK_MAIN_TAKEOVER_ROUNDS=old
 }
})

test('purposeNoteForBatch 不再替模型撒谎：重叠读时如实说在重读已读区间',()=>{
 const cov=new Map([['a.txt',[[0,12000]]]])
 const note=purposeNoteForBatch([{name:'read',arguments:{path:'a.txt',offset:0,limit:12000}}],[],cov)
 assert.ok(note.includes('重读')||note.includes('重叠'),'应如实标注重读：'+note)
 const fresh=purposeNoteForBatch([{name:'read',arguments:{path:'a.txt',offset:12000,limit:12000}}],[],cov)
 assert.ok(fresh.includes('补读还没覆盖的段落'),'读新区间仍说补读：'+fresh)
})

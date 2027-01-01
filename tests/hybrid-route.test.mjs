// 混合模型分工契约：开局思考 + 急刹车直回 + 最终思考与回复必须走主模型（如 6.3），中间工具循环走便宜底座
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agent} from '../src/core/agent-loop.mjs'

function mkGen(name,script,calls){
 const fn=async(messages,signal,onDelta,opts)=>{
  calls.push({model:name,msgCount:messages.length,tools:opts?.tools,hasFinalPrompt:messages.some(m=>String(m.content||'').includes('最终思考与回复 · 主模型亲自交付'))})
  const step=script.length>1?script.shift():script[0]
  if(typeof step==='function')return step(messages,signal,onDelta,opts)
  if(step.throw)throw new Error(step.throw)
  if(step.content&&onDelta){for(const ch of step.content.match(/.{1,4}/gs)||[])await onDelta(ch)}
  return {content:step.content||'',toolCalls:step.toolCalls||null,model:name,usage:{prompt_tokens:100,completion_tokens:20}}
 }
 fn.model=name;fn.nativeTools=true
 return fn
}

test('混合分工：思考与最终回复归主模型，中间 act 轮归底座；底座草稿不刷主屏；用量按各自真实模型记账',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-hybrid-'))
 try{
  const calls=[],usageSeen=[],screenText=[],emits=[]
  const mainGen=mkGen('gpt-6.3-astra',[
   {content:'先让我想清楚要查哪。',toolCalls:[{id:'c1',name:'read',arguments:{path:'a.txt'}}]},
   {content:'这是6.3亲自思考后写出来的最终回复喵'},
  ],calls)
  const baseGen=mkGen('deepseek-v4.1-flash-1214',[
   {content:'底座读完发现内容了',toolCalls:[{id:'c2',name:'read',arguments:{path:'b.txt'}}]},
   {content:'【底座草稿标记】本大爷觉得差不多就这些'},
  ],calls)
  const r=await agent({root:dir,prompt:'查一下文件总结',generate:baseGen,mainGenerate:mainGen,maxRounds:10,gateReview:async()=>({decision:'open'}),
   emit:(actor,body)=>{emits.push([actor,body]);if(actor==='加菲猫')screenText.push(body)},
   onUsage:u=>usageSeen.push(u),returnMeta:true})
  assert.deepEqual(calls.map(c=>c.model),['gpt-6.3-astra','deepseek-v4.1-flash-1214','deepseek-v4.1-flash-1214','gpt-6.3-astra'],'第1轮主模型思考派活，中间工具轮底座跑，收尾切回主模型')
  assert.ok(calls[0].tools?.length>0,'第1轮主模型带工具 schema')
  assert.ok(calls[1].tools?.length>0&&calls[2].tools?.length>0,'中间 act 轮底座带工具 schema')
  assert.equal(calls[3].tools,undefined,'主模型最终成稿轮不挂工具 schema，防止再开工具循环')
  assert.equal(calls[3].hasFinalPrompt,true,'最终成稿轮确实下发了最终思考指令')
  assert.ok(r.text.includes('6.3亲自思考'),'返回给用户的最终 text 是 6.3 写的')
  const preview=screenText.join('')
  assert.ok(!preview.includes('【底座草稿标记】'),'底座收尾草稿绝不在主屏流式预览里出现：'+preview)
  assert.ok(preview.includes('6.3亲自思考'),'主模型最终成稿在主屏实时流式上屏')
  assert.deepEqual(usageSeen.map(u=>u.model),['gpt-6.3-astra','deepseek-v4.1-flash-1214','deepseek-v4.1-flash-1214','gpt-6.3-astra'],'每次调用都按真实模型名回报用量（不串成 WK_MODEL，也不被同 round 去重漏账）')
  assert.equal(new Set(usageSeen.map(u=>u.round)).size,usageSeen.length,'usage round 唯一')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('混合分工：第 1 轮主模型直接答完则一次到位，不多烧一次重写',async()=>{
 const calls=[]
 const mainGen=mkGen('gpt-6.3-astra',[{content:'直接就能答：因为 1+1=2 喵'}],calls)
 const baseGen=mkGen('deepseek',[{content:'不该轮到我'}],calls)
 const r=await agent({root:process.cwd(),prompt:'1+1等于几',generate:baseGen,mainGenerate:mainGen,maxRounds:10})
 assert.equal(r,'直接就能答：因为 1+1=2 喵')
 assert.equal(calls.length,1,'首轮即主模型终稿，只调一次')
 assert.equal(calls[0].model,'gpt-6.3-astra')
})

test('混合分工：底座中间工具轮的旁白会保留上屏，但收尾草稿不上屏',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-hybrid2-'))
 try{
  const calls=[],screen=[]
  const mainGen=mkGen('gpt-6.3-astra',[{content:'主模型先看一眼',toolCalls:[{id:'m0',name:'list',arguments:{path:'.'}}]},{content:'主模型最终答复正文'}],calls)
  const baseGen=mkGen('deepseek-v4.1-flash-1214',[
   {content:'我先去翻一下第二个文件',toolCalls:[{id:'b1',name:'list',arguments:{path:'.'}}]},
   {content:'【内部草稿勿发】读起来还行'},
  ],calls)
  await agent({root:dir,prompt:'读两个东西',generate:baseGen,mainGenerate:mainGen,maxRounds:10,gateReview:async()=>({decision:'open'}),emit:(a,b)=>{if(a==='加菲猫')screen.push(b)}})
  const shown=screen.join('')
  assert.ok(shown.includes('我先去翻一下第二个文件'),'中间工具轮的人话旁白不能被吞')
  assert.ok(!shown.includes('【内部草稿勿发】'),'收尾草稿不上屏')
  assert.ok(shown.includes('主模型最终答复正文'))
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('混合分工：急刹车插话发生时应由主模型直接回复，而不是底座代答',async()=>{
 const updates=[]
 const calls=[]
 const mainGen=mkGen('gpt-6.3-astra',[
  {content:'',toolCalls:[{id:'m1',name:'task_list',arguments:{}}]},
  {content:'主模型本人直回：工具全停了'},
 ],calls)
 const baseGen=mkGen('deepseek-v4.1-flash-1214',[{content:'底座不该说话'}],calls)
 const hostTaskList=async()=>{updates.push('直接回复我，不要调用工具');return '[]'}
 const r=await agent({root:process.cwd(),prompt:'干活',generate:baseGen,mainGenerate:mainGen,host:{task_list:hostTaskList},tools:[{name:'task_list',args:[]}],updates,maxRounds:10})
 assert.equal(r,'主模型本人直回：工具全停了')
 assert.deepEqual(calls.map(c=>c.model),['gpt-6.3-astra','gpt-6.3-astra'],'急刹车那一轮直接由主模型接管')
 assert.equal(calls[1].tools,undefined,'急刹车轮不挂工具')
})

test('混合分工：主模型最终成稿临时故障时不崩溃，诚实回退已整理结果',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'wk-hybrid3-'))
 try{
  const calls=[],states=[]
  const mainGen=mkGen('gpt-6.3-astra',[{content:'首轮思考派活',toolCalls:[{id:'m1',name:'list',arguments:{path:'.'}}]},{content:'主模型也答一句'}],calls)
  // 第1轮主模型正常，收尾轮让它抛网络错误
  let n=0
  const wrapMain=async(...a)=>{n++;if(n===2)throw Object.assign(new Error('主模型网关临时 502'));return mainGen(...a)}
  wrapMain.model='gpt-6.3-astra';wrapMain.nativeTools=true
  const baseGen=mkGen('deepseek-v4.1-flash-1214',[{content:'底座兜底可用答复'}],calls)
  const r=await agent({root:dir,prompt:'测试故障回退',generate:baseGen,mainGenerate:wrapMain,maxRounds:10,gateReview:async()=>({decision:'open'}),emit:(a,b)=>{if(a==='状态')states.push(b)}})
  assert.ok(r.includes('底座兜底可用答复'),'回退到了已有结果而非抛错崩掉')
 }finally{rmSync(dir,{recursive:true,force:true})}
})

test('未传 mainGenerate 的纯底座循环（子代理等场景）保持原行为，不偷调主模型',async()=>{
 const calls=[]
 const baseGen=mkGen('deepseek-v4.1-flash-1214',[{content:'纯底座独立干完',toolCalls:null}],calls)
 const r=await agent({root:process.cwd(),prompt:'子任务',generate:baseGen,maxRounds:5})
 assert.equal(r,'纯底座独立干完')
 assert.equal(calls.length,1)
 assert.equal(calls[0].model,'deepseek-v4.1-flash-1214')
})

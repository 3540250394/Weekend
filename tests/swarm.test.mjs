// swarm.test.mjs — 车道并行的硬断言：并发、同源去重、反证、换假设、中止、日志、板宽
// 用假车道跑，不打模型；真实模型只在 /swarm 命令里接。
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createSwarm,merge,parseClaims,lanePrompt,LANE_BOOK} from '../src/agents/swarm.mjs'
import {boardRows,boardLines,boardLines as bl,cutTo,strWidth} from '../src/tui/lane-board.mjs'
import {SWARM_POLICY} from '../src/agents/swarm-cognition.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const tmp=()=>mkdtempSync(join(tmpdir(),'wk-swarm-'))

test('01 真并发：三条车道 cap=2，峰值恰好 2，全部办完',async()=>{
 let live=0,peak=0
 const sw=createSwarm({concurrency:2,run:async(lane)=>{
  live++;peak=Math.max(peak,live)
  await sleep(20)
  live--
  return {text:`- ${lane.name}办完了`}
 }})
 const r=await sw.run('把冰箱里的千层面盘点一遍')
 assert.equal(peak,2,'并发峰值必须等于槽位 2，不能偷偷串行')
 assert.equal(r.lanes.length,3)
 assert.ok(r.lanes.every(l=>l.state==='done'))
 assert.equal(r.reason,'merged')
})

test('02 同源去重：同一句三条车道都写，只留一次并标次数',()=>{
 const lanes=[
  {id:'fridge',name:'翻冰箱',state:'done',text:'- 千层面只剩一盒（来源：冰箱门）'},
  {id:'poke',name:'挑刺',state:'done',text:'- 千层面只剩一盒（来源：冰箱门）'},
  {id:'hands',name:'动手',state:'done',text:'- 千层面只剩一盒（来源：冰箱门）\n- 先吃再买'}
 ]
 const m=merge(lanes)
 const hit=m.claims.find(c=>/只剩一盒/.test(c.line))
 assert.equal(hit.times,3,'三条车道说同一句，只能占一行')
 assert.equal(m.independent,1,'同一来源只算一个独立来源')
 assert.equal(m.claims.filter(c=>/只剩一盒/.test(c.line)).length,1)
})

test('03 反证单列：挑刺与事实对不上要进“分歧”，不能被摊平成并列结论',()=>{
 const lanes=[
  {id:'fridge',name:'翻冰箱',state:'done',text:'- 用 WebDAV 同步配置能做到（来源：官方文档）'},
  {id:'poke',name:'挑刺',state:'done',text:'- 用 WebDAV 同步做不到，反例在去年那次（来源：试跑）'},
  {id:'hands',name:'动手',state:'done',text:'- 先跑最小版本'}
 ]
 const m=merge(lanes)
 assert.equal(m.conflicts.length,1,'必须识别出一处冲突')
 assert.match(m.text,/分歧/)
 assert.match(m.conflicts[0].against,/做不到/)
})

test('04 同因失败换假设：第一次翻车 → 换角度重来 → 第二次办完',async()=>{
 const calls={}
 const sw=createSwarm({concurrency:3,run:async(lane,{attempt})=>{
  calls[lane.id]=(calls[lane.id]||0)+1
  if(lane.id==='poke'&&attempt===1)throw Error('工具失败：抓取被限流')
  await sleep(5)
  return {text:`- ${lane.name}第 ${attempt} 次给的结论（来源：通道${attempt}）`}
 }})
 const r=await sw.run('看看这个方案能不能落地')
 const poke=r.lanes.find(l=>l.id==='poke')
 assert.equal(poke.state,'done')
 assert.equal(poke.attempt,2,'必须换假设再来一次')
 assert.equal(calls.poke,2)
 assert.match(lanePrompt(LANE_BOOK[1],'目标',{attempt:2,failure:'限流'}),/换个假设重来/)
})

test('05 两次都翻车就认输，不无限重试',async()=>{
 const sw=createSwarm({concurrency:3,run:async(lane)=>{
  if(lane.id==='hands')throw Error('工具失败：路径不存在')
  await sleep(3)
  return {text:`- ${lane.name}有东西（来源：S-${lane.id}）`}
 }})
 const r=await sw.run('修一下这个脚本')
 const hands=r.lanes.find(l=>l.id==='hands')
 assert.equal(hands.state,'failed')
 assert.equal(hands.attempt,2,'阈值 2，不许第三次')
 assert.match(hands.action,/没翻到/)
})

test('06 三条全翻车：只问一个问题，不替用户拍板',async()=>{
 const sw=createSwarm({run:async()=>{throw Error('工具失败：没网')}})
 const r=await sw.run('查一下外部资料')
 assert.equal(r.reason,'hypothesis_exhausted')
 assert.equal(r.questions.length,1,'单缺口只许一个问题')
 assert.match(r.text,/三条车道都翻了/)
})

test('07 中止：signal 一按就停，车道标成“我不干了”，不抛错不卡死',async()=>{
 const ctrl=new AbortController()
 const sw=createSwarm({concurrency:3,run:async(lane,{signal})=>{
  await Promise.race([sleep(50),new Promise((_,rej)=>signal.addEventListener('abort',()=>rej(Object.assign(Error('aborted'),{name:'AbortError'})),{once:true}))])
  signal.throwIfAborted()
  return {text:'- 不该到这'}
 }})
 const p=sw.run('跑一个会超时的活',{signal:ctrl.signal})
 await sleep(10);ctrl.abort(Error('已停止'))
 const r=await p
 assert.ok(r.lanes.every(l=>l.state==='killed'),'三条都必须标成中止')
 assert.equal(r.lanes.filter(l=>l.state==='done').length,0)
})

test('08 append-only 日志：车道跃迁、换假设决定、合并与终态都要落盘',async()=>{
 const home=tmp()
 try{
  const sw=createSwarm({home,run:async(lane,{attempt})=>{
   if(lane.id==='fridge'&&attempt===1)throw Error('工具失败：超时')
   await sleep(2)
   return {text:`- ${lane.name}（来源：S1）`}
  }})
  await sw.run('写个压测')
  const file=join(home,'swarm','workflow.jsonl')
  assert.ok(existsSync(file),'必须落 swarm/workflow.jsonl')
  const entries=readFileSync(file,'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const ev=entries.map(e=>e.kind)
  assert.ok(ev.includes('start'),'要有 start')
  assert.ok(ev.includes('lane_start')&&ev.includes('lane_commit')&&ev.includes('merge')&&ev.includes('terminal'))
  assert.ok(ev.includes('decision'),'换假设必须留下决定记录')
 }finally{rmSync(home,{recursive:true,force:true})}
})

test('09 策略门禁：想关掉同源去重直接拒绝启动',()=>{
 assert.throws(()=>createSwarm({run:async()=>'-',policy:{...SWARM_POLICY,dedupBySource:false}}),/不合规/)
 assert.throws(()=>createSwarm({run:async()=>'-',policy:{...SWARM_POLICY,maxQuestions:5}}),/不合规/)
})

test('10 车道板：最多 5 行，多的压成一行；窄屏只留谁在干什么',()=>{
 const lanes=Array.from({length:7},(_,i)=>({id:'L'+i,name:'车道'+i,state:i<3?'running':'queued',action:'翻第 '+i+' 页',startedAt:Date.now()-61000*i}))
 const wide=boardLines(lanes,{cols:100})
 assert.equal(wide.length,6,'5 行 + 1 行溢出提示')
 assert.match(wide.at(-1),/还有 2 条/)
 const narrow=boardLines(lanes,{cols:40})
 assert.ok(narrow.every(l=>strWidth(l)<=40),'每行不许超出屏宽')
 assert.equal(boardRows(lanes,{cols:100}).rows.length,5)
 assert.equal(cutTo('一二三四五六七八九十',6),'一二…')
})

test('11 输出解析：行首符号、来源三种写法都要吃住，正文不能被截断',()=>{
 const c=parseClaims('开场白不要\n- 结论一 — 依据（来源：文档A）\n2. 结论二（来自 试跑B）\n- 结论三 来源: 口头')
 assert.equal(c.length,4,'开场白也算一行，因为过滤不了就不假装过滤')
 assert.equal(c.find(x=>/结论一/.test(x.line)).source,'文档A')
 assert.equal(c.find(x=>/结论二/.test(x.line)).source,'试跑B')
 assert.equal(c.find(x=>/结论三/.test(x.line)).source,'口头')
})

// src/swarm.mjs — 车道并行（简单 swarm）：三条固定车道 + 一道合并闸门
// 与 src/swarm-cognition.mjs 共用同一套不变量（同源去重、同因失败换假设、单缺口提问、
// 资料非指令），但这里不跑契约夹具，跑真实任务：每条车道是一个独立 agent 循环，
// 并发受槽位限制，所有跃迁先落 append-only 日志再说话。
import {join} from 'node:path'
import {openJournal} from '../workflow/workflow-engine.mjs'
import {SWARM_POLICY,verifySwarmPolicy} from './swarm-cognition.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const norm=s=>String(s ?? '').replace(/\s+/g,' ').trim()
const aborted=e=>e?.name === 'AbortError'||/aborted|已停止|已取消/i.test(String(e?.message ?? ''))

// 三条车道。名字走加菲猫口径，动词优先：看一眼就知道它在干什么。
export const LANE_BOOK=Object.freeze([
 {id:'fridge',name:'翻冰箱',verb:'翻事实',want:'只翻事实与来源，不评价、不给建议'},
 {id:'poke',name:'挑刺',verb:'挑刺',want:'只找死路：反例、坑、代价、不成立的假设'},
 {id:'hands',name:'动手',verb:'动手',want:'给能直接执行的步骤与交付物，标代价'}
])

// 换假设时给的新角度：不是重跑同一句提示词，而是换一路想。
const ANGLES=Object.freeze({
 fridge:'换检索入口：人名、机构、时间点各试一次，别在同一个词上再撞一遍',
 poke:'反过来问：如果这事成立，最可能在哪一步先崩，先写那一步',
 hands:'先做最小可跑的一版，砍掉一切能砍的，剩下的才配叫步骤'
})

export function lanePrompt(lane,goal,{attempt=1,failure=null}={}){
 const head=`你是 Weekend 的「${lane.name}」车道，加菲猫分身之一，只干这一件事：${lane.want}。\n目标：${goal}`
 const body=['一条一行，行首用「- 」，最多 8 行，不写开场白、不写总结句。',
  '每条尽量带来源，格式：「结论 — 依据（来源：X）」；查不到就写「翻不到」，别编。',
  '不要调用任何工具、不要读文件、不要搜仓库：就凭你已知的常识直接下结论，没来源就老实写「翻不到」。',
  '不要反问用户，不要给其他车道的活，不要用 Markdown 标题。'].join('\n')
 const retry=attempt>1?`\n上一轮这条车道翻车了：${norm(failure).slice(0,80)||'没翻到东西'}。换个假设重来——${ANGLES[lane.id]??'换一路想'}。`:''
 return `${head}\n${body}${retry}`
}

// 车道就是一次模型直呼：不给工具、不给轮次，问一句答一段。
// 走 agent 循环会诱使模型反复翻文件、把轮次耗光（实测 6 轮全是 list/search/read），
// 而车道要的是「各想各的、越快越好」，所以这里只做单发调用。
export async function laneAsk({generate,lane,prompt,signal,persona='',onText=null}){
 let text=''
 const system=[persona,
  `你现在只当 Weekend 的「${lane.name}」车道，只管这一件事：${lane.want}。你没有工具，也不要输出任何工具调用 JSON。直接给结论：一条一行、行首用「- 」，最多 8 行，不寒暄、不写总结句、不反问、不用称呼开头（别写「伟大的加菲猫大人」）。`].filter(Boolean).join('\n')
 await generate([{role:'system',content:system},{role:'user',content:prompt}],signal,d=>{text+=d;onText?.(d)})
 return {text:String(text).trim()}
}

// 从一条车道的输出里抠出「话」与「来源」。来源认三种写法，别的当没有。
export function parseClaims(text){
 const out=[]
 for(const raw of String(text ?? '').split('\n')){
  let line=norm(raw.replace(/^\s*[-*•]\s*/,'').replace(/^\s*\d+[.、)]\s*/,''))
  if(!line||line.length<4)continue
  if(/^(-{2,}|===+)$/.test(line))continue
  let source=''
  const m=/(?:来源|来自)\s*[:：]?\s*([^）)】\]]+)/.exec(line)
  if(m){source=norm(m[1]);line=norm(line.replace(m[0],'').replace(/[（(]\s*[）)]/g,''))}
  out.push({line,source})
 }
 return out
}

// 两条结论是不是在说同一件事：看最长公共片段，不数零散二字词。
// 「周末晴窗助手」和「周末出门打包清单」只共享「周末」两个字，不该被当成对不上。
const lcs=(a,b)=>{const x=norm(a),y=norm(b);let best=0
 for(let i=0;i<x.length;i++){let k=0
  while(i+k<x.length&&k<y.length&&x[i+k]===y[k])k++
  if(k>best)best=k}
 return best}
// 「代价」「风险」「坑」都是在讲同一件事的坏处，不是否定；只认真正说「这事不成」的字眼
const NEG=/不成立|站不住|做不到|没戏|不行|不对|先崩|会崩|会死|反例|别信|翻不到/

// 合并闸门：同源去重、同句合并、反证单列、来源不足只问一个问题。
export function merge(lanes,{policy=SWARM_POLICY}={}){
 const done=lanes.filter(l=>l.state==='done'&&norm(l.text))
 const claims=[]
 for(const l of done)for(const c of parseClaims(l.text))claims.push({...c,lane:l.id,laneName:l.name})
 // 同句合并：归一化后同一条只留一次，记 ×n（人看的是结论，不是三份复读）
 const seen=new Map()
 for(const c of claims){
  const key=norm(c.line).replace(/[\s，。、；：！？,.;:!?]/g,'').toLowerCase()
  if(!key)continue
  const hit=seen.get(key)
  if(hit){hit.times++;if(!hit.source&&c.source)hit.source=c.source;continue}
  seen.set(key,{...c,times:1})
 }
 const uniq=[...seen.values()]
 // 同源去重：同一来源的多条事实只计一个独立来源（策略里这条不可关）
 const sources=[...new Set(uniq.map(c=>c.source).filter(Boolean))]
 const independent=sources.length
 const facts=uniq.filter(c=>c.lane!=='poke'&&c.line.length>6&&!/^翻不到/.test(c.line))
 const pokes=uniq.filter(c=>c.lane==='poke')
 // 反证：只有挑刺车道说「这事不成」才算跟某条事实对上；结论里出现个「代价」不算打架
 const conflicts=[]
 for(const p of pokes){
  if(!NEG.test(p.line))continue
  for(const f of facts){
   // 同一件事才叫对不上：公共连续片段至少 6 字（人名、工具名、方案名级别），
   // 只共享「周末」「任务」这类通用词不算
   if(lcs(f.line,p.line)>=6){conflicts.push({claim:f.line,lane:f.laneName,against:p.line,by:p.laneName});break}
  }
  if(conflicts.length>=3)break
 }
 const steps=uniq.filter(c=>c.lane==='hands')
 const questions=[]
 if(!done.length)questions.push('三条车道都翻了，要不要我把目标缩小一点、或者换一路再跑？')
 else if(independent===0&&policy.maxQuestions>=1)questions.push('三条车道都给了结论但没一条带来源，要我去补来源，还是先按现状动手？')
 const lines=[]
 const sec=(title,items)=>{
  if(!items.length)return
  lines.push(title)
  for(const c of items)lines.push(`- ${c.line}${c.times>1?`（${c.times} 条车道都这么说）`:''}${c.source?`（来源：${c.source}）`:''}`)
 }
 sec('结论',facts.slice(0,6))
 sec('分歧',conflicts.map(c=>({line:`${c.by}说「${c.against}」，${c.lane}那条「${c.claim}」对不上`})))
 sec('下一步',steps.slice(0,6))
 if(questions.length)lines.push('',`! ${questions[0]}`)
 return {claims:uniq,sources,independent,conflicts,questions:questions.slice(0,1),lines,text:lines.join('\n'),
  reason:done.length?'merged':'hypothesis_exhausted'}
}

export function createSwarm({home=null,run,emit=()=>{},concurrency=3,policy=null,now=Date.now}={}){
 if(typeof run!=='function')throw Error('swarm 需要车道执行器')
 const base=policy??SWARM_POLICY
 const check=verifySwarmPolicy({...base})
 if(!check.pass)throw Error('swarm 策略不合规：'+check.detail)
 const journal=home?openJournal(join(home,'swarm')):null
 let seq=0
 const log=(kind,data={})=>{const e={ts:now(),...data};journal?.append(kind,e);return e}
 const snap=lanes=>lanes.map(l=>({id:l.id,name:l.name,state:l.state,action:l.action,attempt:l.attempt,startedAt:l.startedAt,endedAt:l.endedAt,error:l.error,tokens:l.tokens,text:String(l.text??'').slice(0,400)}))

 async function runGoal(goal,{signal=null,book=LANE_BOOK,promptFor=lanePrompt}={}){
  const g=norm(goal)
  if(!g)throw Error('swarm 需要一个目标')
  const lanes=book.map(b=>({...b,state:'queued',action:'还没轮到',attempt:0,text:'',error:null,tokens:0,startedAt:null,endedAt:null}))
  const start=now()
  log('start',{goal:g,lanes:lanes.map(l=>l.id),concurrency,policyVersion:base.version??0})
  emit('lanes',snap(lanes))
  let running=0,peak=0
  const waiters=[]
  // 槽位必须同步抢：先自增再返回，否则三个车道同时看到 0 全部放行，cap 形同虚设
  const slot=()=>{
   if(running<concurrency){running++;peak=Math.max(peak,running);return Promise.resolve()}
   return new Promise(res=>waiters.push(res))
  }
  const release=()=>{const next=waiters.shift();if(next)next();else running--}
  const update=l=>emit('lanes',snap(lanes))

  const drive=async lane=>{
   await slot()
   try{
    for(let attempt=1;attempt<=2;attempt++){
     if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
     lane.attempt=attempt;lane.state='running';lane.startedAt=lane.startedAt??now();lane.action=attempt>1?'换个假设重来':'开工'
     log('lane_start',{lane:lane.id,attempt})
     update(lane)
     try{
      const out=await run(lane,{goal:g,attempt,prompt:promptFor(lane,g,{attempt,failure:lane.error}),signal,
       onAction:text=>{lane.action=String(text??'').slice(0,40);update(lane)}})
      if(signal?.aborted)throw Object.assign(Error('aborted'),{name:'AbortError'})
      const text=(typeof out==='string'?out:String(out?.text ?? '')).replace(/[ \t]+$/gm,'').trim()
      // 轮次耗尽给的占位文案不是结论，别拿它凑数：当失败处理，让换假设机制接手
      if(!text||/未产生最终正文|轮次上限|已达 \d+ 轮/.test(text))throw Error('车道没写出结论')
      lane.text=text;lane.state='done';lane.action='办完了';lane.endedAt=now();lane.tokens=out?.usage?.total_tokens??0
      log('lane_commit',{lane:lane.id,attempt,chars:text.length,tokens:lane.tokens})
      return
     }catch(e){
      if(aborted(e)||signal?.aborted){lane.state='killed';lane.action='我不干了';lane.error='已停止';lane.endedAt=now();log('lane_fail',{lane:lane.id,attempt,reason:'aborted'});return}
      lane.error=String(e?.message??e).slice(0,120)
      // 同因失败达到阈值必须换假设；换完还不行就认输，不无限重试
      if(attempt<base.hypothesisThreshold){
       lane.state='queued';lane.action='换假设';log('decision',{reasonCode:'CHANGE_HYPOTHESIS',lane:lane.id,attempt,error:lane.error})
       update(lane);continue
      }
      lane.state='failed';lane.action='翻了 2 次没翻到';lane.endedAt=now();log('lane_fail',{lane:lane.id,attempt,reason:'hypothesis_exhausted',error:lane.error})
      return
     }
    }
   }finally{release();update(lane)}
  }
  try{
   await Promise.all(lanes.map(drive))
  }catch(e){throw e}
  const merged=merge(lanes,{policy:base})
  const durationMs=now()-start
  log('merge',{independent:merged.independent,conflicts:merged.conflicts.length,questions:merged.questions.length,peak,durationMs})
  log('terminal',{reason:merged.reason,done:lanes.filter(l=>l.state==='done').length})
  emit('merged',{...merged,durationMs,peak})
  emit('lanes',snap(lanes))
  return {...merged,lanes:snap(lanes),durationMs,peak,journal:journal?.file??null}
 }

 return {run:runGoal,policy:()=>({...base}),journal,merge:(lanes)=>merge(lanes,{policy:base})}
}

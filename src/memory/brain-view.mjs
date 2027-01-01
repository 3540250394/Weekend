// 意识流终端视图：把人话排版和参考配色集中在这里，主屏只落人话，不吐裸 JSON。
import {EXEC_RULE} from './behavior-learning.mjs'

const clip=(s,n)=>String(s??'').length>n?String(s).slice(0,n)+'…':String(s??'')
const bar=(ink,s)=> '  '+ink.accent('▎')+'  '+s

function ruleOfReplay(row){
 if(!row)return ''
 try{return JSON.parse(row.result).rule||EXEC_RULE}catch{return EXEC_RULE}
}

// 用户在私聊里骂了一句、落进意识流时的即时反馈（两行猫话+现场）
export function renderBrainMurmur(ink,id,raw,context,willTest=false){
 const scene=context
  ?(context.tools?.length?`动了 ${context.tools.length} 下工具`:'当时一下工具都没动')
  :'正在跑任务，先记原话'
 const tail=willTest
  ? '原话只留本机 · 已安排本地回放'
  : '原话仅留证 · 配置 WK_BRAIN_LOCAL_MODEL 后自动回放'
 return [
  bar(ink,ink.mdText(`这句骂进意识流了（#${id}）`)+ink.subInk('，原话一字没改，没急着改提示词')),
  '  '+ink.rule('▎')+'  '+ink.bright(`「${clip(raw,44)}」`)+ink.subInk(`  （现场：${scene}）`),
  '  '+ink.rule('▎')+'  '+ink.subInk(tail),
 ]
}

// /brain 无参：摊开攒下的原话与归宿，以及现在上岗的补丁
export function renderBrainOverview(store,scope,ink,{testing=false}={}){
 const rows=['  '+ink.mdText('加菲猫的意识流')+ink.subInk('  （原话是源材料，考过并拍板的规矩才是补丁）'),'']
 const list=store.recent(scope,5)
 if(list.length){
  rows.push('  '+ink.mdText('最近攒下的原话（一字未改）：'))
  for(const f of list){
   const st=store.stageOf(scope,f)
   const isLatestTesting=testing&&f.id===store.feedback(scope)?.id
   const label=isLatestTesting?'本地小模型正在出考卷反思这句骂…':st.label
   const mark=st.stage==='active'?ink.ok('●'):st.stage==='passed'?ink.accent('◐'):ink.rule('○')
   rows.push('   '+mark+' '+ink.bright(`#${f.id} 「${clip(f.raw,36)}」`))
   const toolTxt=f.context?(()=>{try{const t=JSON.parse(f.context)?.tools||[];return t.length?`动了 ${t.length} 下工具`:'没动工具'}catch{return ''}})():'未绑现场'
   rows.push('     '+ink.subInk('└ '+label+(toolTxt?` · 现场：${toolTxt}`:'')))
  }
 }else rows.push('  '+ink.subInk('还没攒下骂。在私聊里直接骂「这里不满意」「你又在写计划」或「反馈：…」就会留在这。'))
 rows.push('')
 const actId=store.active(scope)
 rows.push('  '+ink.mdText('现在上岗的补丁：')+(actId?ink.ok(`#${actId}（已写进提示词）`):ink.subInk('无（原话仅留证）')))
 if(actId)rows.push('  '+ink.subInk('└ 规矩内容：'+clip(ruleOfReplay(store.activeRow(scope)),72)))
 const last=store.latest(scope)
 if(last&&last.id!==actId){
  let p=false;try{p=!!JSON.parse(last.result).pass}catch{}
  if(p)rows.push('  '+ink.accent('◐')+' '+ink.subInk(`抽屉里有一张考赢了的候选 #${last.id} 等你拍板：/brain apply ${last.id}`))
 }
 rows.push('  '+ink.subInk('原话不自动写进主对话 · /brain apply 编号 上岗 · /brain rollback 撤回'))
 return rows
}

// learnBehavior 考卷结果：本地小模型出的三道合成小题对考结果，翻成人话，不自动上岗
export function renderBrainCandidate(ink,id,result){
 const rows=['  '+ink.terra('✻')+' '+ink.mdText(`本地考卷出结果了（候选 #${id}）`)+ink.subInk(' · 原话只给本机模型看，不外传'),'']
 const titles=['正例小题（该照做的）','换种问法的小题（换个场景还得照做）','反例小题（不该照做时别乱套）']
 for(let i=0;i<(result.rows||[]).length;i++){
  const r=result.rows[i],ok=!!r.candidate
  rows.push('    '+(ok?ink.ok('●'):ink.bad('⊘'))+' '+ink.mdText(`${titles[i]||'小题'}：新规矩${ok?'做到了':'没做到'}，旧规矩${r.baseline?'也能做到':'没做到'}`))
 }
 rows.push('')
 if(result.pass){
  rows.push(bar(ink,ink.ok('●')+' '+ink.mdText('考过了，但还没替你上岗（拍板权在你手里）')))
  rows.push(bar(ink,ink.subInk('候选规矩：'+String(result.rule||''))))
  rows.push(bar(ink,ink.bright('敲 /brain apply '+id+' 才生效')+ink.subInk(' · 未批准前不会写进提示词')))
 }else{
  const why=/没有可验证/.test(result.reason||'')
   ?'这句骂偏感觉或太泛，小模型没硬编出能验对错的规矩'
   :'考砸了：有的题没改善，或反例题反而退步了'
  rows.push(bar(ink,ink.mdText('这次没立成规矩')+ink.subInk('（'+why+'）')))
  rows.push(bar(ink,ink.subInk('原话继续留证，不写进提示词。')))
 }
 return rows
}

// 压缩条与摘要补刀的说话方式：只测文字与语气，不测 ANSI
import test from 'node:test'
import assert from 'node:assert/strict'
import {compactNote,separatorText,humanTokens,compactBadge,overflowNote,firstTimeHint,logLine,textWidth} from '../src/core/compact-note.mjs'

test('压缩条：压完了说清从多少到多少、丢了几条、省了几个点',()=>{
 const plan={compressed:true,triggered:true,beforeTokens:118420,afterTokens:41036,dropped:new Array(23).fill(0).map((_,i)=>({id:'m'+i}))}
 const n=compactNote(plan)
 assert.equal(n.tone,'muted')
 assert.equal(n.text,'捏完了，118k → 41k（丢 23 条旧消息，省 65%）')
})

test('压缩条：过水位但没东西可丢，不能说成压完了',()=>{
 const n=compactNote({compressed:false,triggered:true,beforeTokens:90000,afterTokens:90000,dropped:[]})
 assert.equal(n.tone,'warn')
 assert.match(n.text,/没啥好丢的/)
 assert.ok(!n.text.includes('捏完了'),'没压动就不能说捏完了')
})

test('压缩条：什么症状都没有就一个字都不出',()=>{
 assert.equal(compactNote(null),null)
 assert.equal(compactNote({compressed:false,triggered:false}),null)
 assert.equal(compactNote({}),null)
})

test('压缩条：失败要带人话，还要带第二行可执行动作',()=>{
 const e=Object.assign(new Error('固定内容超出上下文窗口差额 2340 tokens：固定原文 12000 + 系统/工具 3000 + 输出预留 8000 + 安全余量 200 > 窗口 24576'),{code:'CONTEXT_OVER'})
 const bad=compactNote({error:e})
 assert.equal(bad.tone,'bad')
 assert.match(bad.text,/捏不动/)
 assert.ok(textWidth(bad.text)<=80,'失败那句不能长得糊一屏')
 const ov=overflowNote(e)
 assert.equal(ov.lines.length,2)
 assert.match(ov.lines[1],/windowTokens|缩小/,'第二行必须给办法')
})

test('压缩条：摘要补刀三态——进行中说人话、完成报字数、失败彻底闭嘴',()=>{
 assert.match(compactNote({compressed:true},{state:'summarizing'}).text,/摘要补一下/)
 const done=compactNote({droppedTokens:42000,summaryChars:2600},{state:'summarized'})
 assert.match(done.text,/摘要补上了/)
 assert.match(done.text,/42k/)
 assert.equal(compactNote({compressed:true},{state:'summary-failed'}),null,'摘要失败不吵人，只进 log')
})

test('分隔条：按窗口宽度对齐，两边横线加起来正好铺满',()=>{
 const cols=80
 const line=separatorText({text:'捏完了，118k → 41k',cols})
 assert.equal(textWidth(line),cols,'宽度必须等于窗口，不然右边会缺一截')
 assert.match(line,/^─+ ◇ /)
 assert.match(line,/ ─+$/)
})

test('分隔条：窄屏放不下横线就只给字，不许挤出半截线',()=>{
 const line=separatorText({text:'捏完了，118k → 41k',cols:20})
 assert.equal(line,'◇ 捏完了，118k → 41k')
 assert.ok(!line.includes('─'))
})

test('数字口径：千进位成 k、百万成 M、小数字原样',()=>{
 assert.equal(humanTokens(860),'860')
 assert.equal(humanTokens(118420),'118k')
 assert.equal(humanTokens(1234567),'1.2M')
 assert.equal(humanTokens(2000000),'2M')
 assert.equal(humanTokens(null),'0')
})

test('状态行一格：只有百分比，不带解释',()=>{
 assert.equal(compactBadge(62),'压缩 62%')
 assert.equal(compactBadge(80.4),'压缩 80%')
 assert.equal(compactBadge(NaN),'')
 assert.ok(!compactBadge(80).includes('/'),'状态行不放命令')
})

test('第一次才教一句，之后不再念',()=>{
 assert.match(firstTimeHint(false),/\/yasuo log/)
 assert.equal(firstTimeHint(true),'')
})

test('/yasuo log 一行说清：时间、多少到多少、谁干的',()=>{
 const t=new Date(2026,11,31,14,5).getTime()
 assert.match(logLine({at:t,beforeTokens:118420,afterTokens:41036}),/^14:05 {2}118k → 41k {2}· 自动$/)
 assert.match(logLine({at:t,beforeTokens:90000,afterTokens:90000,auto:true}),/没压动/)
 assert.match(logLine({at:t,beforeTokens:120000,afterTokens:41000,source:'yasuo'}),/手动/)
 assert.match(logLine({at:t,beforeTokens:120000,afterTokens:41000,source:'summary',summaryChars:2600}),/摘要 2\.6k 字/)
})

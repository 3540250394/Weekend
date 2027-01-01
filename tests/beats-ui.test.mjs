// 意图步（Beat）UI 与提问原文折叠/上下键翻原文的离线测试：不连网、不碰真实 data。
import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {BeatTracker,extractFailReason} from '../src/tui/beat-tracker.mjs'
import {Terminal} from '../src/tui/terminal.mjs'
import {BASIC,PRIMARY,lookup,completerFor,helpText} from '../src/cli/command-registry.mjs'

const stripSgr=s=>String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

function makeFakeTerm({cols=100,rows=30}={}){
 const chunks=[]
 const out={isTTY:true,columns:cols,rows,on(){},write(s){chunks.push(String(s));return true}}
 const input=new PassThrough();input.isTTY=true;input.setRawMode=()=>input
 const term=new Terminal({input,output:out,prompt:'私聊 > '})
 term.start()
 return {term,input,chunks,screen:()=>stripSgr(chunks.join('')),stop:()=>{try{term.endRun()}catch{}try{term.stop?.()}catch{}}}
}

test('意图步配对：每段过渡正文只落一次，工具灰标签排在对应正文后、下一正文前',()=>{
 const events=[]
 const tracker=new BeatTracker({
  sink:{
   commitText:t=>events.push(['text',t]),
   commitLabel:l=>events.push(['label',l]),
   updateActive:l=>events.push(['active',l?l.plain:null]),
  },
 })
 tracker.boundary('先看一下代码结构，再定位问题在哪。')
 tracker.onToolStart({id:'a',name:'read',args:{path:'src/main.mjs'}})
 tracker.onToolStart({id:'b',name:'read',args:{path:'src/terminal.mjs'}})
 tracker.onToolEnd({id:'a',ok:true,resultChars:1200})
 tracker.onToolEnd({id:'b',ok:true,resultChars:900})
 tracker.boundary('找到了原因：折叠提示没接进输入框，接下来直接改。')
 tracker.onToolStart({id:'c',name:'edit',args:{path:'src/terminal.mjs'}})
 tracker.onToolEnd({id:'c',ok:true,resultChars:12})
 tracker.flush()
 tracker.flush() // 幂等

 const texts=events.filter(e=>e[0]==='text').map(e=>e[1])
 const labels=events.filter(e=>e[0]==='label').map(e=>e[1])
 assert.deepEqual(texts,['先看一下代码结构，再定位问题在哪。','找到了原因：折叠提示没接进输入框，接下来直接改。'])
 assert.equal(labels.length,2)
 assert.ok(labels[0].plain.includes('2')||labels[0].plain.includes('main.mjs'),labels[0].plain)
 assert.ok(labels[1].plain.includes('terminal.mjs'),labels[1].plain)
 // 顺序严格为 text1 -> label1 -> text2 -> label2
 const kinds=events.filter(e=>e[0]==='text'||e[0]==='label').map(e=>e[0])
 assert.deepEqual(kinds,['text','label','text','label'])
 assert.equal(tracker.steps.length,2)
})

test('意图步失败原因与纯工具兜底：不编假人话，超上限自动切组',()=>{
 assert.ok(extractFailReason('工具失败：old_string 在文件中未匹配').includes('old_string'))
 const events=[]
 const tracker=new BeatTracker({
  maxGroupTools:3,
  sink:{commitText:t=>events.push(['text',t]),commitLabel:l=>events.push(['label',l]),updateActive:()=>{}},
 })
 tracker.onToolStart({id:'1',name:'edit',args:{path:'a.mjs'}})
 tracker.onToolEnd({id:'1',ok:false,resultChars:0,resultSnippet:'工具失败：old_string 在文件中未匹配'})
 tracker.onToolStart({id:'2',name:'bash',args:{command:'npm test'}})
 tracker.onToolEnd({id:'2',ok:true,resultChars:100})
 tracker.onToolStart({id:'3',name:'read',args:{path:'b.mjs'}}) // 到 3 个上限，自动切一刀落盘
 const labels=events.filter(e=>e[0]==='label').map(e=>e[1])
 assert.equal(labels.length,1)
 assert.ok(labels[0].hasFail)
 assert.ok(labels[0].plain.includes('old_string 在文件中未匹配'),labels[0].plain)
 assert.equal(events.filter(e=>e[0]==='text').length,0) // 没说过话就不造过渡正文
})

test('长提问上屏默认折叠、中短提问全显，完整原文不丢',()=>{
 const f=makeFakeTerm()
 try{
  // 约 240 字，100 列下折行约 6 行（>4 行）：应折叠成前 2 行 + 提示
  const longLine='我要你帮我重构一下这个项目的终端交互，让它每一个意图段落下面都有自己的总结和下一步指引，不要一直刷工具调用记录。'.repeat(5)
  f.term.message('\n❯ '+longLine)
  let out=f.screen()
  assert.ok(out.includes('已折叠'),'超 4 行的长提问应显示折叠提示：'+out.slice(-400))
  assert.ok(out.includes('按 ↑ 调出来'))
  assert.ok(!out.includes(longLine),'主屏不应完整铺开长提问')

  f.term.message('\n❯ 短问题照常说')
  out=f.screen()
  assert.ok(out.includes('❯ 短问题照常说'))

  // 2 行中等长度提问：不折叠，完整全显不省略
  const midLine='我想确认一下刚才说的终端步进逻辑，顺便看看灰色标签放在哪一层最顺眼，不要写得太啰嗦。'
  out=stripSgr(f.term._formatMessage('❯ '+midLine).join('\n'))
  assert.ok(out.includes('不要写得太啰嗦'),'中短提问完整显示不截断')
  assert.ok(!out.includes('已折叠'))
 }finally{f.stop()}
})

test('上下键翻看历史长原文：翻页、不切丢条目、Esc 退回原草稿且不触发停输出',async()=>{
 const f=makeFakeTerm({cols:80,rows:24})
 try{
  const longHist=Array.from({length:18},(_,i)=>`第${i+1}行：这是历史长提问里的一段完整内容，不能被截断。`).join('\n')
  f.term.history.push(longHist,'第二条短提问')
  let stopped=0
  f.term.on('stop-output',()=>{stopped++})
  f.term.setDraft('还没发出去的草稿')
  // 第一次 ↑：调出最近一条短提问（短，不开预览卡）
  f.input.write('\x1b[A');await sleep(10)
  assert.equal(f.term.draft,'第二条短提问')
  assert.equal(f.term._histPreview,null)
  // 第二次 ↑：切到更早的长提问，开启预览卡且 offset=0 从头显示
  f.input.write('\x1b[A');await sleep(10)
  assert.equal(f.term.draft,longHist,'draft 保留完整原文，回车可直接重发')
  assert.ok(f.term._histPreview,'长历史应开启预览卡')
  assert.equal(f.term._histPreview.offset,0)
  assert.ok(f.screen().includes('历史提问原文'),'屏幕应画出历史原文预览卡')
  assert.ok(f.screen().includes('第1行：'),'第一屏从原文第 1 行开始显示，而不是只露末尾')
  // 连续按 ↓ 翻页：当前还有剩余行时应先原地翻页 offset 增加，而不是马上跳走
  const off0=f.term._histPreview.offset
  f.input.write('\x1b[B');await sleep(10)
  assert.ok(f.term._histPreview,'翻页中途预览卡仍在')
  assert.ok(f.term._histPreview.offset>off0,'按 ↓ 应向下翻页')
  // Esc：没改过字，收起预览卡并退回原草稿，不 emit stop-output
  f.input.write('\x1b');await sleep(60)
  assert.equal(f.term._histPreview,null)
  assert.equal(f.term.draft,'还没发出去的草稿')
  assert.equal(stopped,0,'收起历史预览卡的 Esc 不应误触发停止模型输出')
 }finally{f.stop()}
})

test('刚发完长提问按一下 ↑ 即可翻看全文，↓ 退回空白草稿',async()=>{
 const f=makeFakeTerm({cols:80,rows:24})
 try{
  const msg=Array.from({length:12},(_,i)=>`第${i+1}行要求：把界面改成有总结、有下一步的段落式呈现。`).join('\n')
  f.term._paste(msg) // 超过 6 行走粘贴折叠，提交时 _expandFolds 展开全文进 history
  f.term._submit()
  await sleep(5)
  assert.equal(f.term.history.at(-1),msg)
  f.input.write('\x1b[A');await sleep(15)
  assert.ok(f.term._histPreview,'刚发完的长提问按 ↑ 应立即展开预览')
  assert.ok(f.screen().includes('第1行要求：'))
  f.term._dismissHistPreview()
  assert.equal(f.term.draft,'')
 }finally{f.stop()}
})

test('deferLabel 只收起碎回执、保留编辑 diff 卡；/steps 在菜单与补全可见',()=>{
 const f=makeFakeTerm()
 try{
  // 普通模式照旧落两行
  f.term.toolStart({id:'n1',name:'read',args:{path:'x.mjs'},label:'x.mjs'})
  f.term.toolEnd({id:'n1',ok:true,resultSummary:'完成 · 返回 100 字符'})
  assert.ok(f.screen().includes('返回 100 字符'))
  // deferLabel 模式不落两行，但编辑 diff 卡照旧显示
  const before=f.chunks.length
  f.term.toolStart({id:'e2',name:'edit',args:{path:'src/core/agent-loop.mjs',old:'let a=1',new:'let a=2'},label:'src/core/agent-loop.mjs'})
  f.term.toolEnd({id:'e2',ok:true,deferLabel:true,resultSummary:'完成 · 返回 50 字符'})
  const added=stripSgr(f.chunks.slice(before).join(''))
  assert.ok(!added.includes('返回 50 字符'),'deferLabel 模式不得写 ⎿ 完成返回 字符碎行')
  assert.ok(added.includes('编辑'),'编辑 diff 卡应保留')
 }finally{f.stop()}
 assert.ok(BASIC.includes('steps')&&PRIMARY.includes('/steps'))
 assert.ok(lookup('/steps'),'registry lookup 能找到 /steps')
 const [hits]=completerFor({})('/ste')
 assert.ok(hits.some(h=>h.startsWith('/steps')),'Tab 补全能找到 /steps')
 assert.ok(helpText({all:true}).includes('/steps'),'/help all 能找到 /steps')
})

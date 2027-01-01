// 人话主屏 + ▎ 活跃/落定切换 + 深底块临时抽屉（猫爪印）的终端交互测试：离线、不连模型
import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {Terminal} from '../src/tui/terminal.mjs'
import {BeatTracker} from '../src/tui/beat-tracker.mjs'

const stripSgr=s=>String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

function makeTerm({cols=100,rows=30,color=true}={}){
 if(color)delete process.env.NO_COLOR
 else process.env.NO_COLOR='1'
 const chunks=[]
 const out={isTTY:true,columns:cols,rows,on(){},write(s){chunks.push(String(s));return true}}
 const input=new PassThrough();input.isTTY=true;input.setRawMode=()=>input
 const term=new Terminal({input,output:out,prompt:'私聊 > '})
 term.ink.color=color
 term.start()
 return {
  term,input,chunks,
  raw:()=>chunks.join(''),
  all:()=>stripSgr(chunks.join('')),
  lastFrameText:()=>{
   const tail=chunks.slice(-40).join('')
   return stripSgr(tail)
  },
  stop:()=>{try{term.stop?.()}catch{};if(!color)delete process.env.NO_COLOR},
 }
}

test('主屏落定只留人话：旁白带暗灰 ▎，钩子写「猫爪印收起来了」，不露工具名和文件名',()=>{
 const f=makeTerm({color:false})
 try{
  const tracker=new BeatTracker({
   sink:{
    commitText:t=>f.term.commitStepText(t),
    commitLabel:l=>f.term.appendStepLabel(l),
    updateActive:l=>f.term.setStepGroupActive(l),
   },
  })
  tracker.boundary('先去翻翻现在屏幕上的字是哪块代码画的。')
  tracker.onToolStart({id:'1',name:'read',args:{path:'src/secret-name.mjs'}})
  tracker.onToolEnd({id:'1',ok:true,resultChars:320})
  tracker.onToolStart({id:'2',name:'edit',args:{path:'src/secret-name.mjs'}})
  tracker.onToolEnd({id:'2',ok:false,resultChars:0,resultSnippet:'工具失败：old_string 未匹配'})
  tracker.flush()

  const committed=f.term._formatStepLabel(tracker.steps[0]||{hasFail:true})
  assert.ok(committed.includes('▎')&&committed.includes('猫爪印收起来了'))
  assert.ok(!committed.includes('↻')&&!committed.includes('read')&&!committed.includes('secret-name.mjs'),'主屏钩子不得外露机器日志词和文件名：'+committed)
  assert.ok(f.term._pawMarks.length>=1,'账本已记下供临时抽屉读取')
  assert.equal(f.term._pawMarks.at(-1).tools.length,2)
 }finally{f.stop()}
})

test('活跃态：动态区画暖橘 ▎ 和深底背景色块，干完 endRun 自动清空深底块',()=>{
 const f=makeTerm({color:true})
 try{
  const before=f.chunks.length
  f.term.setStepGroupActive({count:2,tools:[{name:'read',args:{path:'x.mjs'},state:'running'}]})
  const raw=f.raw().slice(before)
  assert.ok(raw.includes('▎'),'活跃态含实色 ▎ 字符')
  assert.ok(raw.includes('48;2;33;31;29'),'深底块刷的是背景色 ANSI 序列')
  assert.ok(raw.includes('48;2;33;31;29')&&raw.includes('240;152;58'),'▎ 使用 look.mjs accent 暖橘色值')
  assert.ok(stripSgr(raw).includes('猫正在动手'),'活跃卡片是猫的人话')
  assert.ok(!stripSgr(raw).includes('x.mjs'),'活跃卡片默认不露具体文件名')

  f.term.endRun()
  assert.equal(f.term._activeStepLabel,null)
 }finally{f.stop()}
})

test('Tab 掀开猫爪印临时抽屉、空格收回去；打字自动收抽屉；Esc 收起不触发停输出',async()=>{
 const f=makeTerm({color:false})
 try{
  f.term.appendStepLabel({seq:1,hasFail:false,tools:[{name:'read',args:{path:'src/alpha.mjs'},state:'done'},{name:'edit',args:{path:'src/beta.mjs'},state:'fail',resultSnippet:'工具失败：old_string 未匹配'}]})
  f.term.renderInput()
  let stopped=0
  f.term.on('stop-output',()=>{stopped++})

  // Tab 掀开最近一段
  f.input.write('\t');await sleep(10)
  assert.equal(f.term._pawOpen,true)
  assert.equal(f.term._pawSel,0)
  assert.ok(f.term._pawDrawerLines().map(stripSgr).join('\n').includes('src/alpha.mjs'))

  // 打字时普通空格不被拦截（抽屉没开时）：先收掉抽屉测普通空格
  f.input.write(' ');await sleep(10)
  assert.equal(f.term._pawOpen,false,'按空格把开着的抽屉收回去')
  assert.equal(f.term.draft,'','只收抽屉，不往输入框塞多余空格')

  // 再打开，随便打个字母 → 抽屉自动收起，字母进草稿
  f.input.write('\t');await sleep(10)
  assert.equal(f.term._pawOpen,true)
  f.input.write('a');await sleep(10)
  assert.equal(f.term._pawOpen,false,'打字自动收起抽屉')
  assert.equal(f.term.draft,'a')

  // 抽屉开着时按 Esc 只收抽屉，不发 stop-output；抽屉关着时空格照常进草稿
  f.input.write(' ');await sleep(10)
  assert.equal(f.term.draft,'a ','抽屉关闭时按空格就是普通空格')
  f.input.write('\t');await sleep(10)
  assert.equal(f.term._pawOpen,true)
  f.input.write('\x1b');await sleep(60)
  assert.equal(f.term._pawOpen,false)
  assert.equal(stopped,0,'收起抽屉的 Esc 不得触发停止模型输出')
 }finally{f.stop()}
})

test('门控提示人话化：open 不在屏幕写「开门放行」机械标签，hold 以乔恩人话显示在动态区',()=>{
 const f=makeTerm({color:false})
 try{
  f.term.setGateNotice({gate:'收尾',decision:'open',reason:'可以交差了'})
  assert.equal(f.term._gateNotice,null)
  f.term.setGateNotice({gate:'收尾',decision:'hold',reason:'漏了用户问的第三点'})
  assert.ok(f.term._gateNotice)
  // 触发一次 renderInput 看 tail 文本
  f.term._activeStepLabel=null
  f.term.renderInput()
  const screen=f.all()
  assert.ok(screen.includes('乔恩')&&screen.includes('漏了用户问的第三点'))
  assert.ok(!screen.includes('门 · 收尾'),'不再出现机械「门 · 收尾」状态行')
 }finally{f.stop()}
})

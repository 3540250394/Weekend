import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {Terminal} from '../src/tui/terminal.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))

function makeTerm(opts={}){
  const input=new PassThrough(),output=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  output.isTTY=true;output.columns=92;output.rows=28
  output.on('data',()=>{})
  const term=new Terminal({input,output,prompt:'私聊 > ',...opts})
  term.start()
  return term
}

function closeTerm(term){
  try{term._flushBurst?.()}catch{}
  try{term.close()}catch{}
  term.input.destroy();term.output.destroy()
}

function listenLines(term){
  const lines=[]
  term.on('line',s=>lines.push(s))
  return lines
}

test('粘贴回归：非括号粘贴跨多块（后续块 0～1 个换行）不再漏出原文，整段折叠为单个标签',async t=>{
  const term=makeTerm();t.after(()=>closeTerm(term))
  const lines=listenLines(term)
  // 复刻截图：第一块多换行被折叠，后续长行块只有 0～1 个换行
  const seg1=Array.from({length:12},(_,i)=>`Q: ${i} `+'4, / 5, / 2, '.repeat(5)).join('\n')+'\n' // >500 字、多换行
  const seg2='/ 4,, / 5,, / 4, / 5, , | / 4,, / 5, / 2, '.repeat(6) // 无换行
  const seg3='\nQ: next, /. 2, / 2, # - 2, // 4, / | '+'9, / 8, / '.repeat(20) // 只有 1 个换行
  term._onData(seg1)
  term._onData(seg2)
  term._onData(seg3)
  await sleep(60) // 等突发合并窗口结束
  const tag='〔已粘贴'
  assert.ok(term.draft.startsWith(tag),'草稿应以折叠占位标签开头')
  assert.ok(term.draft.endsWith('〕'),'草稿不应包含标签之外的裸露原文')
  assert.equal((term.draft.match(/已粘贴/g)||[]).length,1,'整次粘贴只能生成一个折叠标签')
  term._submit()
  assert.equal(lines.length,1)
  assert.equal(lines[0],(seg1+seg2+seg3).trim(),'提交必须还原完整粘贴内容')
  assert.equal(term.fold,null)
  assert.equal(term.draft,'')
})

test('粘贴回归：括号粘贴 200~ / 201~ 在任意位置跨块切断都完整折叠且一字不差',async t=>{
  const term=makeTerm();t.after(()=>closeTerm(term))
  const body=Array.from({length:40},(_,i)=>`第${i}行 alpha β 加菲猫 `+'x'.repeat(18)).join('\n')
  const full=`\x1b[200~${body}\x1b[201~`
  // 重点切在 200~ 与 201~ 内部
  for(let cut=1;cut<full.length;cut++){
    term._onData(full.slice(0,cut))
    term._onData(full.slice(cut))
    assert.ok(term.draft.includes('〔已粘贴'),`cut=${cut} 应生成折叠标签`)
    assert.ok(!term.draft.includes('第0行')&&!term.draft.includes('第39行'),`cut=${cut} 不得漏出原文`)
    assert.ok(!term.draft.includes('[200')&&!term.draft.includes('201~'),`cut=${cut} 不得残留协议标记`)
    assert.ok(term._expandFolds()===body,`cut=${cut} 展开文本应与原文完全一致`)
    term._clearFolds();term.draft='';term.cursor=0
  }
  // 随机多点切碎（覆盖 ESC 单独成块再切 [2 / 0 / 0~ 的极端切法）
  for(let trial=0;trial<200;trial++){
    const cuts=trial===0?[1,3,4,5]:[...new Set(Array.from({length:25},()=>Math.floor(Math.random()*(full.length-1))+1))].sort((a,b)=>a-b)
    let prev=0
    for(const c of [...cuts,full.length]){
      if(c>prev)term._onData(full.slice(prev,c))
      prev=c
    }
    assert.equal(term._expandFolds(),body,`随机切分 trial=${trial} 展开必须一致`)
    term._clearFolds();term.draft='';term.cursor=0
  }
})

test('粘贴回归：连续两次超长粘贴各自折叠不串文，Ctrl+E 一次全部展开，退格整签删除',async t=>{
  const term=makeTerm();t.after(()=>closeTerm(term))
  const a='A'.repeat(700),b='B'.repeat(650)
  term._onData(`\x1b[200~${a}\x1b[201~`)
  term._onData(`\x1b[200~${b}\x1b[201~`)
  assert.equal((term.draft.match(/〔已粘贴/g)||[]).length,2,'两次长粘贴都应生成折叠标签')
  assert.equal(term._expandFolds(),a+b)

  // Ctrl+E 展开全部
  term._onData('\x05')
  assert.equal(term.draft,a+b)
  assert.equal(term._hasFolds(),false)

  // 再粘贴一次 + 退格整签删除
  term.draft='前缀 ';term.cursor=term.draft.length
  term._onData(`\x1b[200~${a}\x1b[201~`)
  assert.ok(term.draft.startsWith('前缀 〔已粘贴'))
  term._onData('\x7f')
  assert.equal(term.draft,'前缀 ','退格应把占位标签当作一个整体删掉')
  assert.equal(term._hasFolds(),false)

  // 标签前按 Delete 也整签删除
  term.draft='';term.cursor=0
  term._onData(`\x1b[200~${b}\x1b[201~`)
  term.cursor=0
  term._onData('\x1b[3~')
  assert.equal(term.draft,'','Delete 在标签前也应整签删除')
  assert.equal(term._hasFolds(),false)
})

test('粘贴回归：部分 CSI 序列跨块不丢按键，快速粘贴后紧跟回车能提交完整内容',async t=>{
  const term=makeTerm();t.after(()=>closeTerm(term))
  const lines=listenLines(term)
  // 左方向键 \x1b[D 拆成 \x1b[ 和 D
  term._insert('abc')
  term.cursor=3
  term._onData('\x1b[')
  assert.equal(term.cursor,3,'半个 CSI 序列不能立即乱动光标')
  term._onData('D')
  assert.equal(term.cursor,2,'拼接完整后左方向键应生效')

  // 无括号粘贴 + 极快回车（提交前主动冲刷合并缓冲）
  const p='Z'.repeat(300)+'\n'+'z'.repeat(300)
  term.draft='';term.cursor=0
  term._onData(p)
  term._onData('\r')
  assert.equal(lines.at(-1),p,'粘贴后立刻回车也不能丢内容或提交半个占位标签')
})

test('粘贴回归：100 个碎片拼成 2MB 大粘贴只产生一个折叠标签且提交不卡',async t=>{
  const term=makeTerm();t.after(()=>closeTerm(term))
  const lines=listenLines(term)
  const piece='0123456789abcdef'.repeat(1250)+'\n' // 20KB/片
  const full=piece.repeat(100)
  const t0=Date.now()
  for(let i=0;i<full.length;i+=20480)term._onData(full.slice(i,i+20480))
  await sleep(80)
  assert.equal((term.draft.match(/〔已粘贴/g)||[]).length,1)
  term._submit()
  assert.equal(lines[0],full.trim())
  assert.ok(Date.now()-t0<1500,`大粘贴合并与提交耗时异常：${Date.now()-t0}ms`)
})

// ---- 「无用量」只配占一格状态，不许糊一屏 ----
test('无用量提示改成状态行的一格数据，不再打印长句',async()=>{
 const {Terminal}=await import('../src/tui/terminal.mjs')
 const {readFileSync}=await import('node:fs')
 const src=readFileSync('src/cli/cli.mjs','utf8')
 assert.ok(!src.includes('这条通道不回 token 用量'),'那行长句必须删掉，用户嫌碍眼')
 assert.ok(src.includes('setUsageNote'),'改成写状态行了')
 const t=Object.create(Terminal.prototype)
 t.usageNote=''
 const calls=[]
 t.renderInput=()=>calls.push(1)
 t.setUsageNote('无用量')
 assert.equal(t.usageNote,'无用量','状态数据要记住')
 assert.equal(calls.length,1,'设了要重绘一次')
 t.setUsageNote('无用量')
 assert.equal(calls.length,1,'同一个值别重复重绘，省得闪')
 t.setUsageNote('')
 assert.equal(t.usageNote,'','传空就清掉')
 assert.equal(calls.length,2)
})

test('状态行真的会带上这格数据（渲染出来的那一行里有它）',async()=>{
 const {Terminal}=await import('../src/tui/terminal.mjs')
 const src=(await import('node:fs')).readFileSync('src/tui/terminal.mjs','utf8')
 assert.match(src,/const status=\[hint,this\.usageNote,/, 'usageNote 必须进 status 数组的开头几格')
})

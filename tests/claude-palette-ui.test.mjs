// 参考实拍终端配色落地测试：验证每个采样色只用在对应语义位置（离线、不连模型）
import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {Terminal} from '../src/tui/terminal.mjs'
import {palette} from '../src/tui/theme.mjs'

const strip=s=>String(s).replace(/\x1b\[[0-9;]*m/g,'')
function makeTerm(cols=110){
 const prev=process.env.NO_COLOR;delete process.env.NO_COLOR
 const chunks=[]
 const out={isTTY:true,columns:cols,rows:32,on(){},write(s){chunks.push(String(s));return true}}
 const input=new PassThrough();input.isTTY=true;input.setRawMode=()=>input
 const term=new Terminal({input,output:out,prompt:'> '})
 term.ink.color=true
 return {term,chunks,raw:()=>chunks.join(''),stop(){try{term.close()}catch{};if(prev===undefined)delete process.env.NO_COLOR;else process.env.NO_COLOR=prev}}
}

test('Markdown 正文用参考配色：正文 204;204;204、行内代码 177;185;249 浅蓝紫，不再出默认 cyan 代码',()=>{
 const f=makeTerm()
 try{
  const lines=f.term._renderMd('真正缺的是 `send_message` 这条链路，Coordinator 要把线索广播出去。')
  const joined=lines.join('\n')
  assert.ok(joined.includes('177;185;249'),'行内代码染成浅蓝紫 #B1B9F9')
  assert.ok(!/\x1b\[36m|\x1b\[32m/.test(joined),'不再混进 markdansi 默认青色/绿色 ANSI')
  assert.ok(f.term.ink.mdTheme&&f.term.ink.mdTheme.inlineCode.color==='#B1B9F9','mdTheme 传给 markdansi')
 }finally{f.stop()}
})

test('用户提问回显：整条深灰底块 48;2;50;50;50 + 亮白字，保留 ❯ 前缀',()=>{
 const f=makeTerm()
 try{
  const rows=f.term._formatMessage('❯ 彻底实现')
  const raw=rows.join('\n')
  assert.ok(raw.includes('48;2;50;50;50'),'回显条刷 #323232 背景色')
  assert.ok(strip(raw).includes('❯ 彻底实现'),'❯ 后紧跟提问原文')
  // 浅底纸皮肤不误用浅字
  assert.equal(palette(true,true).mdTheme,undefined,'paper 浅底不套深底 mdTheme')
 }finally{f.stop()}
})

test('运行状态行用陶土橘粉 233;154;122 画动词、168;168;168 画耗时与 └ 子行',()=>{
 const f=makeTerm()
 try{
  f.term.beginRun(Date.now()-68000)
  f.term.runStats.tokens=201
  const lines=f.term._runStatusLines()
  const raw=lines.join('\n')
  assert.ok(raw.includes('233;154;122'),'运行动词用陶土橘粉 #E99A7A')
  assert.ok(raw.includes('168;168;168'),'括号耗时和 └ Tip 行用次级灰 #A8A8A8')
  assert.ok(strip(lines[1]).includes('└'),'第二行是 └ 明细缩进结构')
 }finally{f.stop()}
})

test('猫爪印钩子主亮次灰、底部全放行用珊瑚红 255;107;128',()=>{
 const f=makeTerm()
 try{
  const label=f.term._formatStepLabel({hasFail:true})
  assert.ok(label.includes('204;204;204')&&label.includes('233;154;122')&&label.includes('168;168;168'))
  assert.ok(!label.includes('read')&&!label.includes('.mjs'),'钩子仍不外露机器明细')
  f.term.menuSource=()=>({members:[],rooms:[],model:true})
  f.term.permissionLabel=()=>({warn:true,head:'全放行（所有工具免审）',tail:'(/access 切换) · esc 打断'})
  f.term.start();f.term.renderInput()
  assert.ok(f.raw().includes('255;107;128'),'底部全放行权限用珊瑚红 #FF6B80')
  assert.ok(strip(f.raw()).includes('▸▸ 全放行（所有工具免审）'))
 }finally{f.stop()}
})

test('输入框顶分隔线用粗线 ━ 和橙黄 255;186;46，不再深灰细线',()=>{
 const f=makeTerm()
 try{
  f.term.menuSource=()=>({members:[],rooms:[],model:true})
  f.term.start();f.term.renderInput()
  const raw=f.raw()
  assert.ok(raw.includes('━'),'输入框分隔线用粗线字符 ━')
  assert.ok(raw.includes('38;2;255;186;46'),'分隔线用橙黄 255;186;46 上色')
  assert.ok(!raw.includes('─'.repeat(20)),'输入框顶不再画 ─ 细灰线')
 }finally{f.stop()}
})

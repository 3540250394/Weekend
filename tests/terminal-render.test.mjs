import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import stringWidth from 'string-width'
import {Terminal,displayWidth} from '../src/tui/terminal.mjs'
import {copy,welcome,palette} from '../src/tui/theme.mjs'

const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const stripSgr=s=>String(s).replace(/\x1b\[[0-9;]*m/g,'')

// 轻量终端屏幕模拟器：处理光标绝对定位 / 清屏 / 行内擦除 / 自动折行与滚屏，用于复现主屏与动态区串行
function makeScreen(cols,rows){
  let width=cols,height=rows
  let grid=Array.from({length:height},()=>[])
  const scroll=[]
  let r=0,c=0
  const rowStr=row=>row.map(x=>x===''?'':x).join('').replace(/\s+$/,'')
  function scrollUp(n=1){for(let k=0;k<n;k++){scroll.push(grid.shift()||[]);grid.push([])}}
  function parse(s){
    let i=0
    while(i<s.length){
      const ch=s[i]
      if(ch==='\x1b'){
        const m=/^\x1b\[([0-9;?]*)([A-Za-z~])/.exec(s.slice(i))
        if(m){
          const [all,p,fin]=m;i+=all.length
          const ps=p.split(';').map(x=>x===''?null:Number(x))
          if(fin==='H'||fin==='f'){r=Math.max(0,(ps[0]??1)-1);c=Math.max(0,(ps[1]??1)-1)}
          else if(fin==='J'){
            const mode=ps[0]??0
            if(mode===2||mode===3){for(let y=0;y<height;y++)grid[y]=[]}
            else if(mode===0){grid[r]=grid[r].slice(0,c);for(let y=r+1;y<height;y++)grid[y]=[]}
          }else if(fin==='K'){
            const mode=ps[0]??0
            if(mode===0)grid[r]=grid[r].slice(0,c)
            else if(mode===2)grid[r]=[]
          }
          continue
        }
        const osc=/^\x1b\][^\x07\x1b]*(\x07|\x1b\\)/.exec(s.slice(i))
        if(osc){i+=osc[0].length;continue}
        i++;continue
      }
      if(ch==='\r'){c=0;i++;continue}
      if(ch==='\n'){r++;if(r>=height){scrollUp(1);r=height-1}i++;continue}
      const cp=s.codePointAt(i)
      const str=String.fromCodePoint(cp);i+=str.length
      const w=stringWidth(str)
      if(w===0){grid[r][c]=(grid[r][c]||'')+str;continue}
      if(c+w>width){c=0;r++;if(r>=height){scrollUp(1);r=height-1}}
      if(!grid[r])grid[r]=[]
      if(w===2){grid[r][c]=str;grid[r][c+1]='';c+=2}
      else{grid[r][c]=str;c+=1}
    }
  }
  const out={isTTY:true,get columns(){return width},get rows(){return height},on(){},write(s){parse(String(s));return true},writableNeedDrain:false}
  return {
    out,
    clearScroll(){scroll.length=0},
    setSize(w,h){width=w;height=h;grid=Array.from({length:height},()=>[]);r=0;c=0},
    scroll,
    get grid(){return grid},
    all(){return [...scroll.map(rowStr),...grid.map(rowStr)]}
  }
}

function makeTerm(screen,prompt='私聊 > '){
  const input=new PassThrough()
  input.isTTY=true;input.setRawMode=()=>input
  const term=new Terminal({input,output:screen.out,prompt})
  term.start()
  return {term,input,close(){try{term.close()}catch{};input.destroy()}}
}

const TABLE_MD=[
  '伟大的加菲猫大人，先把审美坐标立起来喵。',
  '',
  '| 审美维度 | 目标程度（满分10） |',
  '|---|---:|',
  '| 豪迈 | 9 |',
  '| 精气神 | 10 |',
  '| 节奏感 | 9 |',
  '| 传唱性 | 10 |',
  '',
  '| 参考作品或音乐传统 | 重点研究 | 不需要照搬的部分 |',
  '|---|---|---|',
  '| 《中国人民解放军军歌》 | 整齐步伐、集体力量、军旅动员感 | 持续的战斗动员感 |',
  '| 川江号子 | 一领众和、劳动节奏 | 苦难与沉重感 |',
  '',
  '把原谱按小节拆开看：',
  '',
  '```text',
  '1 Q: 0 - - - | 0 - - - | 0 - - - | 0 6,,,#. 1,,/ 2,, |',
  '2 4,,/ 2,,# - 2,,// 4,,/. | 4,, 2,, - 5,, | 5,, 4,, - 2,, | 2,, 5,, - 2,,/ 5,,/ |',
  '┌──────┬────────────────────┬──────────┐',
  '│ 句   │ 节奏               │ 作用     │',
  '└──────┴────────────────────┴──────────┘',
  '```',
  '',
  '- 第一层：第一声必须先把人叫住喵。',
  '- 第二层：长音还没有结束，脚步就已经起来喵。'
].join('\n')

const squash=s=>s.replace(/\s/g,'')
// 表格单元格折行后原文会被列边框隔开，核对内容存在性时连框线一起去掉
const unboxed=s=>s.replace(/[\s│┌┬┐├┼┤└┴┘─]/g,'')

test('渲染修复：```text 代码块不再套 [text] 框/行号，长行折行保全文且不超列宽',async t=>{
  const screen=makeScreen(88,30),{term,close}=makeTerm(screen);t.after(close)
  const out=term._formatMessage('● 加菲猫\n'+TABLE_MD)
  const plain=out.map(stripSgr)
  assert.ok(!plain.join('\n').includes('[text]'),'不得再出现 markdansi 代码框的 [text] 语言标签')
  assert.ok(!/^  \d+ 2 4,,/.test(plain.join('\n')),'不得叠加额外代码行号')
  for(const l of plain)assert.ok(displayWidth(l)<=term.cols,`行宽 ${displayWidth(l)} 超过 ${term.cols}: ${JSON.stringify(l)}`)
  const all=squash(plain.join('\n'))
  for(const needle of [
    '1 Q: 0 - - - | 0 - - - | 0 - - - | 0 6,,,#. 1,,/ 2,, |',
    '2 4,,/ 2,,# - 2,,// 4,,/. | 4,, 2,, - 5,, | 5,, 4,, - 2,, | 2,, 5,, - 2,,/ 5,,/ |',
    '│ 句   │ 节奏               │ 作用     │',
    '《中国人民解放军军歌》','整齐步伐、集体力量、军旅动员感','持续的战斗动员感',
    '川江号子','一领众和、劳动节奏','苦难与沉重感'
  ])assert.ok(all.includes(squash(needle)),`渲染结果丢失内容：${needle}`)
  assert.ok(!plain.join('\n').includes('…'),'内容未超空间时不得用省略号截断')
})

test('渲染修复：窄屏表格折行不截字、边框等宽对齐、每行不超列宽',async t=>{
  for(const cols of [64,80,110]){
    const screen=makeScreen(cols,32),{term,close}=makeTerm(screen)
    const out=term._formatMessage('● 加菲猫\n'+TABLE_MD).map(stripSgr)
    for(const l of out)assert.ok(displayWidth(l)<=term.cols,`cols=${cols} 行宽 ${displayWidth(l)} 超限: ${l}`)
    const joined=unboxed(out.join('\n'))
    // 单元格会按列宽在任意字间断行，按字符集合核对无丢字（逐字存在）并核对未被省略号截断
    for(const phrase of ['《中国人民解放军军歌》','整齐步伐、集体力量、军旅动员感','持续的战斗动员感','川江号子','一领众和、劳动节奏','苦难与沉重感','审美维度','传唱性']){
      for(const ch of phrase)assert.ok(joined.includes(ch),`cols=${cols} 丢字：${ch}（来自 ${phrase}）`)
    }
    // 同一张表的顶边、行、分隔边、底边宽度必须一致（不同表/代码块之间各自独立）
    let tables=0
    for(let i=0;i<out.length;i++){
      if(!/^  ┌/.test(out[i]))continue
      tables++
      const w=displayWidth(out[i]),group=[]
      for(let j=i;j<out.length;j++){
        if(/^  [┌├│└]/.test(out[j]))group.push(displayWidth(out[j]))
        if(/^  └/.test(out[j]))break
      }
      assert.ok(group.length>=3,`cols=${cols} 第 ${tables} 张表未渲染完整`)
      assert.ok(group.every(x=>x===w),`cols=${cols} 第 ${tables} 张表边框/行宽不一致：${group}`)
    }
    assert.ok(tables>=2,`cols=${cols} 应渲染出两张表`)
    close()
  }
})

test('渲染修复：流式预览只显示原文尾部不渲染半截 Markdown，定稿才完整渲染一次',async t=>{
  const screen=makeScreen(88,30),{term,close}=makeTerm(screen);t.after(close)
  const k='task:job-render'
  // 分多段流式送半截表格/代码块
  const chunks=[]
  for(let i=0;i<TABLE_MD.length;i+=24)chunks.push(TABLE_MD.slice(i,i+24))
  for(const c of chunks)term.stream('私聊','加菲猫',c,k)
  await sleep(40)
  const mid=screen.all().join('\n')
  assert.ok(!mid.includes('[text]'),'流式预览不得出现半截代码框标签')
  assert.ok(!mid.includes('│ 审美维度 │'),'流式阶段未定稿前不得渲染半成品 Markdown 表格')
  assert.ok(mid.includes('```text')||mid.includes('把原谱按小节拆开看'),'预览应展示原文尾部')
  // 正式消息定稿
  term.resetStreams()
  term.message('\n● 加菲猫\n'+TABLE_MD,{ai:true})
  await sleep(30)
  const fin=screen.all()
  assert.equal(fin.filter(l=>l.trim()==='● 加菲猫').length,1,'正式定稿只出现一个块头')
  assert.ok(fin.some(l=>l.includes('│ 审美维度 │')),'定稿后应出现完整渲染的表格')
  assert.ok(!fin.join('\n').includes('[text]'))
  for(const l of fin)assert.ok(displayWidth(l)<=term.cols,`上屏行超宽：${displayWidth(l)} ${JSON.stringify(l)}`)
  close()
})

test('渲染修复：窗口变窄/变宽时历史消息按新宽度整体重排，动态区不再覆盖进表格行',async t=>{
  const screen=makeScreen(110,30),{term,close}=makeTerm(screen);t.after(close)
  term.message('\n❯ 帮我分析这首歌的乐谱和气质')
  term.message('\n● 加菲猫\n'+TABLE_MD,{ai:true})
  await sleep(20)
  // 窄屏：Windows Terminal 会对旧行自动重折，旧实现 committedRows 失真导致输入栏覆盖表格
  screen.setSize(64,30);screen.clearScroll()
  term.resize(64,30)
  await sleep(30)
  const narrow=screen.all()
  for(const l of narrow)assert.ok(displayWidth(l)<=63,`窄屏重排后行超宽 ${displayWidth(l)}: ${JSON.stringify(l)}`)
  const narrowText=unboxed(narrow.join('\n'))
  for(const needle of ['第一层：第一声必须先把人叫住喵。','第二层：长音还没有结束，脚步就已经起来喵。'])assert.ok(narrowText.includes(unboxed(needle)),`窄屏重排丢内容：${needle}`)
  for(const phrase of ['《中国人民解放军军歌》','整齐步伐、集体力量、军旅动员感','苦难与沉重感']){
    for(const ch of phrase)assert.ok(narrowText.includes(ch),`窄屏重排丢字：${ch}（来自 ${phrase}）`)
  }
  const badOverlap=narrow.filter(l=>/│.*找功能|│.*@ 找人|│.*# 找群/.test(l))
  assert.equal(badOverlap.length,0,`输入栏不得覆盖进表格行：${JSON.stringify(badOverlap)}`)
  assert.equal(narrow.filter(l=>l.trim()==='● 加菲猫').length,1,'重排后块头只能有一个')
  // 宽屏：重新排版成更宽的表格，而不是沿用窄屏折行
  screen.setSize(120,32);screen.clearScroll()
  term.resize(120,32)
  await sleep(30)
  const wide=screen.all()
  for(const l of wide)assert.ok(displayWidth(l)<=119)
  const wideTable=wide.filter(l=>/^  [┌│├└]/.test(l))
  assert.ok(wideTable.some(l=>displayWidth(l)>70),'宽屏重排后表格应展开到更宽，而非保留窄屏折行')
  assert.equal(wide.filter(l=>l.trim()==='● 加菲猫').length,1)
  assert.ok(screen.out.write&&true)
  // 重排必须清 scrollback，防止旧宽度残影留下
  assert.ok(!wide.join('\n').includes('[text]'))
  close()
})

test('渲染修复：node-pty 真实进程长 Markdown 回复 + 窗口缩放重排（无 [text]、无输入栏混入表格行）',async t=>{
  const {createRequire}=await import('node:module')
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const path=await import('node:path')
  const require=createRequire(import.meta.url)
  const pty=require('node-pty')
  const project=process.cwd()
  const ws=mkdtempSync(path.join(tmpdir(),'wk-rd-ws-')),home=mkdtempSync(path.join(tmpdir(),'wk-rd-home-'))
  const feishuCfg=path.join(home,'feishu.json')
  writeFileSync(feishuCfg,JSON.stringify({enabled:false}))
  writeFileSync(path.join(home,'mcp.json'),JSON.stringify({mcpServers:{}}))
  const reply=[
    '先看审美坐标喵。','',
    '| 审美维度 | 目标程度（满分10） |','|---|---:|','| 豪迈 | 9 |','| 精气神 | 10 |','',
    '| 参考作品或音乐传统 | 重点研究 | 不需要照搬的部分 |','|---|---|---|',
    '| 《中国人民解放军军歌》 | 整齐步伐、集体力量、军旅动员感 | 持续的战斗动员感 |',
    '| 川江号子 | 一领众和、劳动节奏 | 苦难与沉重感 |','',
    '```text','1 Q: 0 - - - | 0 - - - | 0 - - - | 0 6,,,#. 1,,/ 2,, |',
    '┌──────┬────────────────────┬──────────┐','│ 句   │ 节奏               │ 作用     │','└──────┴────────────────────┴──────────┘','```','',
    '- 第一层：第一声必须先把人叫住喵。','- 第二层：长音还没有结束，脚步就已经起来喵。','MARK_LONG_REPLY_DONE'
  ].join('\n')
  const wrapper=path.join(home,'wrapper.mjs')
  writeFileSync(wrapper,`
import {pathToFileURL} from 'node:url'
import path from 'node:path'
const project=process.env.WK_TEST_PROJECT
const {setRemote}=await import(pathToFileURL(path.join(project,'src/llm/model-provider.mjs')).href)
process.chdir(process.env.WK_TEST_WS)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const full=JSON.parse(process.env.WK_TEST_REPLY)
const fn=async(messages,signal,onText,req={})=>{
  signal?.throwIfAborted?.()
  if(onText)for(let i=0;i<full.length;i+=23){onText(full.slice(i,i+23));await sleep(3)}
  return req.meta?{content:full,toolCalls:null,usage:{prompt_tokens:10,completion_tokens:20,total_tokens:30}}:full
}
fn.model='mock-model';fn.nativeTools=true;fn.lastUsage=null
setRemote(fn)
await import(pathToFileURL(path.join(project,'src/cli/cli.mjs')).href)
`)
  const env={...process.env,WK_HOME:home,WK_MODEL:'mock-model',WK_SKIP_MCP:'1',WK_FEISHU_CONFIG:feishuCfg,WK_TEST_PROJECT:project,WK_TEST_WS:ws,WK_TEST_REPLY:JSON.stringify(reply),WK_RULES_DIR:path.join(home,'rules'),WK_MAX_ROUNDS:'4',TERM:'xterm-color'}
  delete env.NO_COLOR
  const proc=pty.spawn(process.execPath,[wrapper],{name:'xterm-256color',cols:100,rows:32,cwd:ws,env})
  let raw='',exited=null
  proc.onData(d=>{raw+=d})
  proc.onExit(e=>{exited=e})
  const cleaned=()=>raw.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g,'').replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g,'').replace(/\r/g,'')
  const waitFor=async(fn,ms,label)=>{
    const t0=Date.now()
    while(Date.now()-t0<ms){if(fn())return;await sleep(50)}
    throw Error('timeout '+label)
  }
  t.after(()=>{try{proc.kill()}catch{};try{rmSync(ws,{recursive:true,force:true})}catch{};try{rmSync(home,{recursive:true,force:true})}catch{}})
  await waitFor(()=>cleaned().includes(copy.hello),20000,'welcome')
  proc.write('帮我分析这首歌的乐谱和气质\r')
  // 等最终 Markdown 表格真的渲染上屏（流式原文预览里是竖线表格，不算）
  // 等定稿的全角表格行；旧条件里混了半角 `|`，那是拼接怪行的产物，渲染修好后永远等不到
  await waitFor(()=>cleaned().includes('│ 审美维度 │')&&cleaned().includes('│ 《中国人民解放军军歌》'),30000,'rendered table')
  const before=cleaned()
  assert.ok(!before.includes('[text]'),'真实 PTY 定稿也不得出现 [text] 代码框标签')
  assert.ok(before.includes('│ 句   │ 节奏               │ 作用     │'),'代码块里的 ASCII 表格应完整保留')
  // 缩窄窗口：触发 3J 清屏重放，表格按新宽度折行
  const mark=raw.length
  proc.resize(64,28)
  await waitFor(()=>raw.slice(mark).includes('\x1b[3J')&&cleaned().slice(-4000).includes('军军歌》'),10000,'narrow reflow')
  const after=cleaned().slice(-2500)
  assert.ok(after.includes('│ 《中国人民解放'),'窄屏重排后表格应按新宽度折行')
  assert.ok(!after.includes('[text]'))
  assert.equal(after.split(/\r?\n/).filter(l=>/│.*找功能|│.*@ 找人|│.*# 找群/.test(l)).length,0,'窄屏重排后输入栏不得混进表格行')
  proc.write('/quit\r')
  await waitFor(()=>exited,10000,'quit')
  assert.equal(exited?.exitCode,0)
})

test('渲染修复：历史记录在宽度变化时清屏清 scrollback 并重放全部消息（含欢迎语/状态行）',async t=>{
  const screen=makeScreen(90,24),{term,close}=makeTerm(screen);t.after(close)
  term.printLines(['  /\\_/\\  Weekend 欢迎喵'])
  term.message('\n❯ 用户提问')
  term.message('\n● 加菲猫\n  第一条回复 **加粗** 内容喵')
  term.message('  └ 状态行保持原样')
  await sleep(10)
  // 捕获 resize 重排写出的原始字节，确认有 3J 清 scrollback
  let bytes=''
  const ow=term._write.bind(term)
  term._write=s=>{bytes+=s;return ow(s)}
  screen.setSize(60,24);screen.clearScroll()
  term.resize(60,24)
  await sleep(20)
  assert.ok(bytes.includes('\x1b[3J'),'重排应先清 scrollback')
  const all=screen.all().join('\n')
  assert.ok(all.includes('Weekend 欢迎喵'))
  assert.ok(all.includes('❯ 用户提问'))
  assert.ok(all.includes('第一条回复'))
  assert.ok(all.includes('状态行保持原样'))
  assert.equal(all.split('● 加菲猫').length-1,1)
  close()
})

// ── HUD 计时口径：阶段耗时 / 工具执行不算模型停顿 / 估算标注 ──
function hudTerm(){
 const input=new PassThrough(),output=new PassThrough()
 input.isTTY=true;input.setRawMode=()=>input
 output.isTTY=true;output.columns=100;output.rows=24
 const term=new Terminal({input,output,prompt:'私聊 > '})
 return {term,close:()=>{try{term.close()}catch{};input.destroy();output.destroy()}}
}

test('HUD：整任务时长不再冒充思考时长，阶段耗时与总时长分开显示',()=>{
 const {term,close}=hudTerm()
 try{
  const t0=Date.now()
  term.setRunStats({active:true,startedAt:t0-111000,tokens:74,estimated:true,streaming:false})
  term._stageAt=t0-12000
  const h=stripSgr(term._runStatusLines().join('\n'))
  assert.ok(h.includes('12s'),'阶段耗时 12s 上屏')
  assert.ok(h.includes('共 1m 51s'),'整任务时长单独标成「共」')
  assert.ok(h.includes('已用 ~74 tokens·流式估算'),'估算口径要标注，别让人以为 74 是总消耗')
  assert.ok(!h.includes('思考中…（1m 51s'),'不能把整任务时长挂在思考中后面')
 }finally{close()}
})

test('HUD：收尾后熄灯，迟到的用量/工具事件不再把「思考中」点亮',()=>{
 const {term,close}=hudTerm()
 try{
  const startedAt=Date.now()-498000
  term.setRunStats({active:true,startedAt,tokens:13600,estimated:true,streaming:true})
  assert.equal(term.runStats.active,true)
  term.endRun()
  assert.equal(term.runStats.active,false,'收尾后必须熄灯')
  assert.deepEqual(term.toolCounts,{read:0,search:0},'工具计数行一起清掉')
  assert.deepEqual(term.toolFeed,[])
  // 迟到事件：最后一包用量、工具的 end —— 不许重开 HUD
  term.setRunStats({active:true,tokens:13700,estimated:true,streaming:false})
  assert.equal(term.runStats.active,false,'收尾后没有新 startedAt 的事件一律忽略')
  term.setRunStats({active:true,startedAt,tokens:13700,estimated:true,streaming:false})
  assert.equal(term.runStats.active,false,'同一轮的旧 startedAt 也不能把它叫醒')
  // 新回合（新 startedAt）正常开灯
  term.setRunStats({active:true,startedAt:Date.now()})
  assert.equal(term.runStats.active,true)
 }finally{close()}
})

test('输入框：回合收尾后动态区不再挂「思考中 / 读取 N 个文件」，提示符正常回来',()=>{
 const {term,close}=hudTerm()
 try{
  term.setRunStats({active:true,startedAt:Date.now()-5000,tokens:900,estimated:true,streaming:false})
  term.toolCounts={read:2,search:0}
  term.renderInput()
  const frame1=stripSgr((term._frameLines||[]).join('\n'))
  assert.ok(frame1.includes('思考中'),'跑着的时候 HUD 应该在: '+JSON.stringify(frame1))
  assert.ok(!frame1.includes('读取 2 个文件'),'默认收缩成单行状态，不再叠计数行: '+JSON.stringify(frame1))
  term.expanded=true;term.renderInput()
  assert.ok(stripSgr(term._frameLines.join('\n')).includes('读取 2 个文件'),'Ctrl+O 展开后工具计数行仍在')
  term.expanded=false;term.endRun()
  const frame2=(term._frameLines||[]).join('\n')
  assert.ok(!frame2.includes('思考中'),'收尾后不许再留思考中: '+JSON.stringify(frame2))
  assert.ok(!frame2.includes('读取 2 个文件'),'收尾后不许再留工具计数行: '+JSON.stringify(frame2))
  assert.ok(frame2.includes('私聊 > '),'提示符要回到动态区: '+JSON.stringify(frame2))
  // 收尾后再来一包迟到的用量事件，动态区也不许重新长出 HUD
  term.setRunStats({active:true,tokens:950,estimated:true,streaming:false})
  const frame3=(term._frameLines||[]).join('\n')
  assert.ok(!frame3.includes('思考中'),'迟到事件不许把 HUD 叫回来: '+JSON.stringify(frame3))
 }finally{close()}
})

test('新对话清屏：/new 之后旧聊天正文与回看记录一起清掉，只留新提示符',()=>{
 const {term,close}=hudTerm()
 try{
  term.message('● 加菲猫\n  上一段聊天的正文，不该留到新会话里喵。')
  assert.ok((term._frameLines||[]).join('\n').includes('上一段聊天')||term.transcript.length>0,'先确认旧内容在')
  const before=term.transcript.length
  assert.ok(before>0)
  term.resetView()
  assert.equal(term.transcript.length,0,'旧消息记录要清掉')
  assert.equal(term.committedRows,0)
  const frame=(term._frameLines||[]).join('\n')
  assert.ok(!frame.includes('上一段聊天'),'清屏后屏上不许再有旧正文: '+JSON.stringify(frame))
  assert.ok(frame.includes('私聊 > '),'要留新提示符')
 }finally{close()}
})

test('HUD：工具执行十几秒不误报为模型停顿，真停顿才报',()=>{
 const {term,close}=hudTerm()
 try{
  term.setRunStats({active:true,startedAt:Date.now(),tokens:100,estimated:true,streaming:true})
  // 工具开始：activity 变化即阶段切换，同时刷新最近进展时刻
  term.setRunStats({active:true,tokens:100,estimated:true,streaming:false,activity:'exec_command'})
  term._lastStreamAt=Date.now()-15000 // 模拟工具执行了 15 秒
  term.setRunStats({active:true,tokens:100,estimated:true,streaming:false,activity:''})
  const h=stripSgr(term._runStatusLines().join('\n'))
  assert.ok(!h.includes('停顿'),'工具刚跑完不算模型卡住')
  assert.ok(!h.includes('等模型响应'))
  // 确实在等模型：无工具、无流、进展时刻回拨 15 秒
  term._lastStreamAt=Date.now()-15000
  const h2=stripSgr(term._runStatusLines().join('\n'))
  assert.ok(h2.includes('等模型响应')&&h2.includes('停顿 15s'),'真停顿仍要报')
 }finally{close()}
})

test('任务树卡片：区分欧迪/乔恩角色、状态色克制、动态提示不每 8 秒换广告，开机卡只留三件事',()=>{
 const {term,close}=hudTerm()
 try{
  term.setRunStats({active:true,tokens:500,startedAt:Date.now()-1000})
  term.setTaskTree([
   {id:'a1',role:'欧迪',label:'查模型路由',action:'正在读取 router.mjs',state:'running',startedAt:Date.now()-5000,tokens:3200},
   {id:'a2',role:'乔恩',label:'复盘方案',action:'审查证据与盲区',state:'running',startedAt:Date.now()-3000,tokens:0},
   {id:'a3',role:'欧迪',label:'跑验证',action:'完成',state:'done',startedAt:Date.now()-20000,tokens:1000}
  ])
  const plain=stripSgr(term._taskTreeLines().join('\n'))
  assert.ok(plain.includes('加菲猫')&&plain.includes('欧迪')&&plain.includes('乔恩'))
  assert.ok(plain.includes('查模型路由')&&plain.includes('复盘方案'))
  assert.ok(plain.includes('✓'),'完成项有明确勾号')
  const h1=stripSgr(term._runStatusLines().join('\n'))
  assert.ok(!h1.includes('Tip:'),'去掉 8 秒轮换 Tip 广告行')
  const w=welcome(palette(false),110,'D:/work','模型模式',{rows:30,model:'gpt-6.3-astra',remote:true,access:'全放行',accessId:'full',memory:'记忆 开 · 混元 auto'}).join('\n')
  assert.ok(!w.includes('欧迪')&&!w.includes('乔恩'),'开机卡只留模型/权限/记忆三件事，搭档分工进 /config')
  assert.ok(!w.includes('D:/work'),'目录不上开机卡，进 /config')
  assert.ok(w.includes('/config'),'开机卡底部得挂着配置入口')
  const plainW=w.replace(/\x1b\[[0-9;]*m/g,'')
  assert.ok(plainW.includes(' /\\_/\\'),'开机卡猫是三行缩略那版，不是七八行的像素脸')
  const divs=plainW.split('\n').filter(l=>l.includes('─'))
  assert.equal(divs.length,2,'上下各一条贯通线收口，不画半截框')
  assert.equal(new Set(divs.map(l=>l.trim().length)).size,1,'两条线等宽，左端对齐同一条基线')
  const wRecall=welcome(palette(false),110,null,null,{recall:12}).join('\n')
  assert.ok(wRecall.includes('回带 12 条'),'底栏报回带条数，并写明是“条”不是“轮”')
  assert.ok(!welcome(palette(false),110,null,null,{recall:0}).join('\n').includes('回带'),'没回带就别写 0 条')
 }finally{close()}
})

test('Shimmer 单行状态条：默认只显示当前一个状态、光带扫过亮度变化、换步原地替换、Ctrl+O 才展开多行明细',()=>{
 const {term,close}=hudTerm()
 try{
  term.setTaskTree([
   {id:'a1',role:'欧迪',label:'查路由',action:'正在读取 router.mjs',state:'running',startedAt:Date.now()-9000},
   {id:'a2',role:'乔恩',label:'复盘',action:'审查证据与盲区',state:'running',startedAt:Date.now()-4000}
  ])
  term.setRunStats({active:true,startedAt:Date.now()-12000,tokens:2400})
  term.toolStart({id:'t1',name:'read',title:'Read',label:'context.mjs'})
  term.toolCounts={read:3,search:2}
  term.renderInput()
  const frame=stripSgr(term._frameLines.join('\n'))
  assert.ok(frame.includes('正在读取 context.mjs'),'优先显示当前正在执行的工具动作，实际帧：'+frame)
  assert.ok(!frame.includes('加菲猫 统筹')&&!frame.includes('检索 2 个模式')&&!frame.includes('Ctrl+O 看明细'),'默认收起任务树/计数/Tip，实际帧：'+frame)
  const statusLines=term._frameLines.filter(l=>stripSgr(l).includes('✻'))
  assert.equal(statusLines.length,1,'状态区只有一行 ✻ 状态条')
  const s0=stripSgr(term._shimmerPaint('正在读取 context.mjs',0))
  const s1=stripSgr(term._shimmerPaint('正在读取 context.mjs',750))
  assert.equal(s0,'正在读取 context.mjs')
  assert.equal(s0,s1,'扫光只改颜色不改文字内容')
  const c0=term._shimmerPaint('正在读取 context.mjs',0),c1=term._shimmerPaint('正在读取 context.mjs',750)
  assert.notEqual(c0,c1,'同一文本在不同时刻有扫光动画')
  term.toolEnd({id:'t1',ok:true,resultSummary:'ok'})
  term.renderInput()
  const frame2=stripSgr(term._frameLines.join('\n'))
  assert.ok(frame2.includes('乔恩')&&!frame2.includes('正在读取 context.mjs'),'工具做完后上一行消失，切换为在跑搭档状态：'+frame2)
  term.expanded=true
  term.renderInput()
  assert.ok(stripSgr(term._frameLines.join('\n')).includes('加菲猫 统筹'),'Ctrl+O 展开后仍能看到完整任务树')
 }finally{close()}
})


test('猫爪印：Tab 翻段，左右键展开真实引用和明细',t=>{
 const {term,input,close}=makeTerm(makeScreen(90,30));t.after(close)
 term.appendStepLabel({tools:[]})
 term.appendStepLabel({inspirations:[
  {id:'a',short:'断言已变',next:'改显示层',evidence:'测试第45行',impact:'数据契约',verify:'单跑测试'},
  {id:'b',parentId:'a',short:'复核断言',next:'保留字段'},
 ]})
 const drawer=()=>stripSgr(term._pawDrawerLines().join('\n'))
 input.write('\t');assert.match(drawer(),/断言已变 → 改显示层/);assert.doesNotMatch(drawer(),/测试第45行|复核断言/)
 input.write('\x1b[C');assert.match(drawer(),/证据：测试第45行/);assert.match(drawer(),/↳ 复核断言 → 保留字段/)
 input.write('\x1b[D');assert.doesNotMatch(drawer(),/复核断言/)
 input.write('\t');assert.doesNotMatch(drawer(),/断言已变/)
})

import {saveEditor,fresh,handlePanel} from './attachment-panel.mjs'
import {palette,copy} from './theme.mjs'
import {Picker} from './command-picker.mjs'
import {MessageBlock} from './message-block.mjs'
import {Viewport} from './terminal-viewport.mjs'
import {editCard} from '../tools/edit-diff.mjs'
import {boardRows,padTo} from './lane-board.mjs'
import {separatorParts} from '../core/compact-note.mjs'
// terminal.mjs — 输入重绘、消息显示、原地进度与增量合并
// 只管表现层；Hub 接口与命令语义留在 main.mjs。
import {EventEmitter} from 'node:events'
import {render as mdRender} from 'markdansi'
import stringWidth from 'string-width'

const OUT = '\x1b['
const ESC = '\x1b'
const SGR_RE=/\x1b\[[0-9;]*m/g
const SGR_TOKEN=/\x1b\[[0-9;]*m|[^\x1b]+|\x1b/g
const TRANSCRIPT_MAX_ENTRIES=600
const TRANSCRIPT_MAX_CHARS=1200000
const COMBINING = /[\u0300-\u036f\u0483-\u0489\u0591-\u05bd\u0610-\u061a\u064b-\u065f\u06d6-\u06dc\u0711\u0730-\u074a\u0e31\u0e34-\u0e3a\u0eb1-\u0eb4-\u0eb9\u0f71-\u0f84\u17b4-\u17b5\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2e]/

// 与 markdansi（get-east-asian-width）保持同一套宽度标准：
// 仅 Wide/Fullwidth 计 2 列，框线 ─│┌└、★、… 等歧义字符计 1 列，否则表格边框会被误裁。
export function charWidth(cp){
  if(cp<0x300)return cp<32||(cp>=0x7f&&cp<0xa0)?0:1 // 绝大多数 ASCII 字符零分配直达
  if(cp>=0x7f&&cp<0xa0)return 0
  if(cp<=0xfe2e&&COMBINING.test(String.fromCodePoint(cp)))return 0
  if(cp<0x110)return 1
  if(cp>=0x1100&&(
    cp<=0x115f||cp===0x2329||cp===0x232a||
    (cp>=0x2e80&&cp<=0xa4cf&&cp!==0x303f)||
    (cp>=0xac00&&cp<=0xd7a3)||
    (cp>=0xf900&&cp<=0xfaff)||
    (cp>=0xfe10&&cp<=0xfe19)||
    (cp>=0xfe30&&cp<=0xfe6f)||
    (cp>=0xff00&&cp<=0xff60)||
    (cp>=0xffe0&&cp<=0xffe6)||
    (cp>=0x1f300&&cp<=0x1faff)||
    (cp>=0x20000&&cp<=0x3fffd)
  ))return 2
  return 1
}
export function strWidth(s){let w=0;for(const c of s)w+=charWidth(c.codePointAt(0));return w}
// 制表符先展开为两空格再删控制字符，否则代码缩进会被直接吞掉
export function clean(s){return String(s).replace(/\t/g,'  ').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'')}
// Markdown 正文保留原始制表符交给 markdansi 处理，只删非法控制符
export function cleanMd(s){return String(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'')}
// 终端显示宽度：与 markdansi 共用 string-width 口径（emoji 序列、VS16、ZWJ 不漏算），SGR 颜色不占列
export function displayWidth(s){
  const str=String(s)
  return stringWidth(str.includes('\x1b')?str.replace(SGR_RE,''):str)
}
let GRAPHEMES=null
function graphemes(text){
  GRAPHEMES??=new Intl.Segmenter(undefined,{granularity:'grapheme'})
  return GRAPHEMES.segment(text)
}
// 按显示宽度硬折行：保留全部文字、不加省略号，用于流式预览与极端超宽行兜底
function wrapDisplay(s,width){
  const max=Math.max(1,width),text=String(s)
  if(displayWidth(text)<=max)return [text]
  const out=[];let cur='',w=0
  for(const {segment} of graphemes(text)){
    if(segment==='\n'){out.push(cur);cur='';w=0;continue}
    const cw=stringWidth(segment)
    if(cw>max){
      if(cur){out.push(cur);cur='';w=0}
      for(const ch of Array.from(segment)){
        const c=stringWidth(ch)
        if(w+c>max&&cur){out.push(cur);cur='';w=0}
        cur+=ch;w+=c
      }
      continue
    }
    if(w+cw>max&&cur){out.push(cur);cur='';w=0}
    cur+=segment;w+=cw
  }
  if(cur||!out.length)out.push(cur)
  return out
}
// 去 ANSI 后硬折行（超宽兜底行用）
function wrapPlain(s,width){
  return wrapDisplay(String(s).replace(SGR_RE,'').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,''),width)
}
// 精确按显示宽度截断（保留 SGR），确保写入终端的每一行都不触发软换行，绝不破坏屏内行号
export function clipDisplay(s,width){
  const max=Math.max(1,width),text=String(s)
  if(displayWidth(text)<=max)return text
  const budget=max-1 // 预留 1 列放省略号
  let out='',w=0
  for(const m of text.matchAll(SGR_TOKEN)){
    const tok=m[0]
    if(tok.startsWith('\x1b[')){out+=tok;continue}
    if(tok==='\x1b')continue
    for(const {segment} of graphemes(tok)){
      const cw=stringWidth(segment)
      if(w+cw>budget){out+='…';return out}
      out+=segment;w+=cw
    }
  }
  return out
}
// 按显示宽度截断，跳过 SGR 颜色序列；绝不把超宽行交给终端软折
export function clipToWidth(s,width){
  const str=String(s),max=Math.max(1,width)
  let out='',w=0,i=0
  while(i<str.length){
    if(str[i]==='\x1b'&&str[i+1]==='['){
      const m=/^\x1b\[[0-9;]*m/.exec(str.slice(i))
      if(m){out+=m[0];i+=m[0].length;continue}
    }
    const cp=str.codePointAt(i),ch=str.slice(i,i+(cp>0xffff?2:1)),cw=charWidth(cp)
    if(w+cw>max-1){out+='…';break} // 「…」按 1 列计宽，总宽不超 max
    out+=ch;w+=cw;i+=cp>0xffff?2:1
  }
  return out
}

// 显式折行 + LineCapWriter 式防爆：单个物理行折行超过 40 行时输出头部 + [+N chars] 标记
const MAX_WRAP_ROWS=40
function visualRows(text,width,prompt='',indent=''){
  const firstLimit=Math.max(4,width-strWidth(prompt))
  const contLimit=Math.max(4,width-strWidth(indent))
  const rows=[];let cur='',curW=0,start=0,pos=0,limit=firstLimit
  const flush=end=>{rows.push({start,end,text:cur});cur='';curW=0;start=end;limit=contLimit}
  for(const ch of text){
    const w=charWidth(ch.codePointAt(0))
    if(ch==='\n'){flush(pos);pos+=ch.length;continue}
    if(w>0&&curW+w>limit){flush(pos)}
    cur+=ch;curW+=w;pos+=ch.length
  }
  flush(pos)
  if(rows.length>MAX_WRAP_ROWS){
    const kept=rows.slice(0,MAX_WRAP_ROWS)
    const rest=text.slice(rows[MAX_WRAP_ROWS-1].end)
    const mark=`… [+${Array.from(rest).length} chars]`
    const last=kept[MAX_WRAP_ROWS-1]
    last.text=clipToWidth(last.text.slice(0,Math.max(0,strWidth(last.text)-strWidth(mark)))+mark,limit)
    return kept
  }
  return rows
}

export class Terminal extends EventEmitter{
  constructor({input=process.stdin,output=process.stdout,prompt='私聊 > ',completer=null}={}){
    super()
    this.input=input;this.output=output;this.promptText=prompt;this.completer=completer
    this.ttty=Boolean(input.isTTY&&output.isTTY)
    this.cols=Math.max(4,(output.columns||80)-1)
    this.rows=output.rows||24
    this.draft='';this.cursor=0;this.history=[];this.histIdx=-1;this._savedDraft=''
    // 主屏定稿只追加；committedRows 是定稿最后一行行号（1 起，0=空屏），动态区紧贴其下方
    this.committedRows=0;this.dynamicRows=0;this.dynStart=1
    this._lastFrame=null // 上一帧签名；帧内容不变就不再重复写 ANSI，避免非擦除型回显把每帧留成一行
    this._frameLines=null;this._frameStart=0 // 上一帧逐行内容，用于差分重绘：只重写变化行，规则线/提示符不反复上屏
    this.cutoff=false // 强制截止闸门：Esc 中止后，迟到 delta 不得重建预览块继续上屏
    this.block=null // {key,lines:[{actor,text}],progress,rows}
    this.recent=new Map();this.activities=new Map();this.expanded=false
    this.finished=new Set();this.live=new Map();this.selected=null
    this.ink=palette(this.ttty&&!process.env.NO_COLOR)
    this.usageNote='' // 状态行一格：无用量之类的小数据
    this.compactNote='' // 状态行一格：压缩水位，跟 usageNote 一样只放数据
    this.mutexNote='' // 状态行一格：抬杠模式是否醒着，只放短标记
    this.views=new Map()
    this.viewport=new Viewport()
    this.views.set(prompt,this.viewport)
    this.streamTexts=new Map();this.streamers=new Map()
    this.files=[];this.sessions=new Map()
    this.paste=false;this.pasteBuf='';this.pasteHold='';this.seqHold='';this.seqTimer=null
    this.fold=null;this.folds=[];this.burstBuf='';this.burstTimer=null
    this.transcript=[];this.transcriptChars=0 // 已渲染消息原文记录：窗口变化时按新宽度整体重排，历史消息渲染同步更新
    this.closed=false;this._timer=null
    this.toolFeed=[];this.toolCounts={read:0,search:0};this.taskTree=[];this.runStats=null;this.lanes=[]
    this.runTimer=null;this.turnVerbOffset=0;this.toolTurnExpandedDetails=false
    this._activeStepLabel=null
    this._gateNotice=null
    this._pawMarks=[] // 主屏已落定的「猫爪印」账本：{seq,labelObj,tools,gates}，只供临时抽屉读取，不重写主屏
    this._pawSel=-1
    this._pawOpen=false
    this._pawExpanded=false
    this._histPreview=null
    this._histOrigDraft=''
    this.runClosed=false;this.runClosedAt=0 // 收尾闸门：回合结束后迟到的用量/工具事件不许重开 HUD
    this._stageAt=0 // 当前阶段（等模型/跑工具/输出）起点：HUD 计时只报阶段耗时，不拿整任务时长冒充「思考中」
    this.modal=null // 会话选择器等模态列表：{title,all,items,query,index,onSelect,onCancel,empty}
    this.quiz=null;this.onQuizAnswer=null // 模型 ask_user 待答卡：{id,room,item,index,total,cursor,checked}
    this._onData=this._onData.bind(this)
    this._onWinch=this._onWinch.bind(this)
    this._poll=this._poll.bind(this)
  }
  start(){
    if(this.ttty){
      this.input.setRawMode(true)
      this.input.resume()
      this.input.setEncoding('utf8')
      this.input.on('data',this._onData)
      this.output.write(`${OUT}?2004h`)
      process.on('SIGWINCH',this._onWinch)
      this._timer=setInterval(this._poll,300)
      this._timer.unref?.()
    }else{
      this.input.setEncoding('utf8')
      this.input.on('data',this._onData)
      this.input.on('end',()=>this.close())
    }
    this.renderInput()
    return this
  }
  // 状态行里的一格小数据（比如「无用量」）：不占正文、不刷屏，代价是只有一行字。
  // 传空字符串就是清掉。重绘交给 renderInput，别自己拼转义序列。
  setUsageNote(text=''){
    const next=String(text||'')
    if(this.usageNote===next)return this
    this.usageNote=next
    try{this.renderInput()}catch{}
    return this
  }
  // 状态行里的一格压缩水位（「压缩 62%」）：跟 usageNote 同一条规矩，只有数据。
  setCompactNote(text=''){
    const next=String(text||'')
    if(this.compactNote===next)return this
    this.compactNote=next
    try{this.renderInput()}catch{}
    return this
  }
  // 抬杠模式的一格短标记（「抬杠」）：开关由 /抬杠 控制，空串清除。
  setMutexNote(text=''){
    const next=String(text||'')
    if(this.mutexNote===next)return this
    this.mutexNote=next
    try{this.renderInput()}catch{}
    return this
  }
  // 一条夹在正文里的分隔条：压缩这种东西只占一行，不抢正文、不进 /resume 重放。
  // tone: muted（正常）· warn（该注意）· bad（出错）；横线一律走暗色，只有字变色。
  separator(label,{tone='muted',icon='◇'}={}){
    const text=String(label||'')
    if(!text)return this
    if(!this.ttty){
      const plain=separatorParts({text,cols:this.cols,icon})
      this.printLines([plain.narrow?plain.label:(plain.left+' '+plain.label+' '+plain.right)])
      return this
    }
    const p=separatorParts({text,cols:this.cols,icon})
    if(p.narrow){this._appendLines([this.ink.muted(p.label)]);return this}
    const paint=tone==='bad'?this.ink.bad:(tone==='warn'?this.ink.warn:this.ink.muted)
    this._lastFrame=null
    this._clearDynamic()
    this._appendLines([this.ink.rule(p.left)+' '+paint(p.label)+' '+this.ink.rule(p.right)])
    return this
  }
  setPrompt(s){
    if(this.ttty&&s!==this.promptText){
      this._clearInput();this._finishBlock(false)
      if(this.reading)this._navigate('end')
      if(!this.views.has(s))this.views.set(s,new Viewport())
      this.viewport=this.views.get(s)
    }
    if(s!==this.promptText){
      this.sessions.set(this.promptText,saveEditor(this));this.recent.clear();this.activities.clear();this.panel=null;this.quiz=null
      Object.assign(this,this.sessions.get(s)||fresh());this.selected=null
    }
    this.promptText=s;this.renderInput()
  }
  _recordTranscript(entry){
    this.transcript.push(entry)
    this.transcriptChars+=entry.chars||0
    while(this.transcript.length>TRANSCRIPT_MAX_ENTRIES||(this.transcriptChars>TRANSCRIPT_MAX_CHARS&&this.transcript.length>1)){
      const old=this.transcript.shift()
      this.transcriptChars-=old?.chars||0
    }
  }
  _publish(text,id,ai=!!id){
    const raw=cleanMd(text).replace(/^\n+/,'').trimEnd()
    this.viewport.append(clean(text),id)
    // 状态/跨房间提示保持原样，不走块级缩进
    if(/^(  └ |· )/.test(raw)){
      if(!this.reading){
        const lines=raw.split('\n').map(l=>clipDisplay(l,this.cols))
        this._recordTranscript({kind:'lines',lines,chars:raw.length})
        this._commitDynamic(lines)
      }
      return
    }
    // /resume 与最近记录会把多条消息拼成一段，按标题行分段逐条渲染，避免首条是 ❯ 时整批绕过 Markdown
    const parts=raw.split(/\n(?=(?:●|❯) )/).filter(Boolean)
    const out=(parts.length>1?parts.flatMap(p=>this._formatMessage(p)):this._formatMessage(raw))
    if(!this.reading){
      this._recordTranscript({kind:'msg',raw,parts:parts.length>1?parts:null,chars:raw.length})
      this._commitDynamic(out)
    }
  }
  _formatMessage(raw){
    const src=raw.split('\n')
    const head=/^[●❯] /.test(src[0])?src.shift():null
    if(head&&src[0]?.startsWith('  '))src[0]=src[0].slice(2)
    const out=['']
    if(head?.startsWith('❯ ')){
      // 用户提问：首行在 head 里，后续在 src 里，合并后按宽度折行并保留 ❯ 前缀（避免单行超长提问被当标题截成省略号）
      const avail=Math.max(8,this.cols-4)
      const fullText=[head.slice(2),...src].join('\n')
      const uLines=[]
      for(const l of fullText.split('\n')){
        if(!l){uLines.push('');continue}
        for(const p of (displayWidth(l)<=avail?[l]:wrapPlain(l,avail)))uLines.push(p)
      }
      // 参考实拍风格：用户提问整条铺深灰底块（#323232）+ 白字 ❯，跟下面的正文 cleanly 分开
      const fullW=Math.max(8,this.cols)
      const bar=(s)=>this.ink.userBar(s+' '.repeat(Math.max(0,fullW-displayWidth(s))))
      const prefixed=uLines.map((l,i)=>bar(` ${i===0?'❯ ':'  '}${l} `))
      // 长提问主屏默认折叠成前 2 行 + 暗灰提示；完整原文仍在输入历史里，按 ↑ 可调出来用 ↑↓ 翻全文
      if(prefixed.length>4){
        out.push(...prefixed.slice(0,2))
        out.push(this.ink.subInk(`  └ 提问原文共 ${prefixed.length} 行，已折叠 · 按 ↑ 调出来用 ↑↓ 翻全文`))
      }else out.push(...prefixed)
      return out
    }
    if(head)out.push(this.ink.speaker(head))
    // 模型回复统一过 markdansi
    if(src.length){out.push(...this._renderMd(src.join('\n')))}
    return out
  }
  // 主屏只追加：清掉动态区后，光标绝对定位到定稿下一行，纯 \r\n 追加，绝不回改历史
  _appendLines(styledLines){
    if(!styledLines.length)return
    this._lastFrame=null // 主屏追加后帧签名作废，强制重画动态区
    this._clearDynamic()
    const start=Math.min(this.rows,this.committedRows+1)
    const body=styledLines.map(l=>clipDisplay(l,this.cols))
    this._write(`${OUT}${start};1H`+body.join('\r\n')+'\r\n')
    this.committedRows=Math.min(this.rows,this.committedRows+body.length)
    this.dynStart=Math.min(this.rows,this.committedRows+1)
  }
  // 动态区落盘：定稿行追加进主屏
  _commitDynamic(lines){this._appendLines(lines)}
  // 启动时清可见屏，不动 scrollback
  home(){
    this.committedRows=0;this.dynamicRows=0;this.dynStart=1
    this.transcript=[];this.transcriptChars=0
    this._lastFrame=null // 上一帧签名；帧内容不变就不再重复写 ANSI，避免非擦除型回显把每帧留成一行
    this._frameLines=null // 清可见屏后无基线，必须整帧重画
    this._write(`${OUT}H${OUT}J`)
  }
  // 开新对话前清屏：可定稿正文、滚动回看缓冲、动态区、选中引用一起抹掉，
  // 只留新提示符。否则上一段聊天的正文会一直压在屏幕上，看着像没换会话。
  resetView(banner=''){
    this.transcript=[];this.transcriptChars=0
    this.committedRows=0;this.dynamicRows=0;this.dynStart=1
    this._frameLines=null;this._frameStart=0;this._lastFrame=null
    try{this.recent.clear();this.selected=null}catch{}
    this._pawMarks=[];this._closePawDrawer(false)
    if(this.ttty)this._write(`${OUT}H${OUT}2J${OUT}3J`)
    if(banner){this._write(`${OUT}H`+clipDisplay(clean(banner),this.cols)+'\r\n');this.committedRows=1;this.dynStart=2}
    if(this.ttty)this.renderInput()
  }
  // 打印带样式的永久行（欢迎语等），只追加，并把行数计入 committedRows
  printLines(lines){
    if(!lines.length)return 0
    this._recordTranscript({kind:'lines',lines:lines.slice(),chars:lines.join('').length})
    let added=0
    this._lastFrame=null
    this._clearDynamic()
    this._write(`${OUT}${Math.min(this.rows,this.committedRows+1)};1H`)
    for(const line of lines){
      const plain=String(line).replace(/\x1b\[[0-9;]*m/g,'')
      added+=Math.max(1,this._lines(clipDisplay(plain,this.cols)).length)
      this._write(clipDisplay(line,this.cols)+'\r\n')
    }
    this.committedRows=Math.min(this.rows,this.committedRows+added)
    this.dynStart=Math.min(this.rows,this.committedRows+1)
    return added
  }
  // 上翻交给终端 scrollback：不改历史、不清屏，只更新未读提示与动态区
  _navigate(key){
    if(this.modal){this.renderInput();return}
    const height=Math.max(1,this.rows-4)
    this.viewport.resize(height)
    if(key==='end')this.viewport.end()
    else if(key)this.viewport.scroll(key==='up'?-height:height)
    const v=this.viewport.view()
    this.reading=!v.following
    this.renderInput()
  }
  get size(){return {cols:this.cols+1,rows:this.rows}}
  resize(cols=this.output.columns||80,rows=this.output.rows||24){
    const nc=Math.max(4,cols-1),nr=Math.max(4,rows)
    if(nc===this.cols&&nr===this.rows)return false
    const widthChanged=nc!==this.cols
    this.cols=nc;this.rows=nr
    this._lastFrame=null // 尺寸变了，上一帧签名不再有效
    this._frameLines=null // 宽度/高度变了，旧帧的裁剪行与起点都不能当基线
    this.committedRows=Math.min(this.committedRows,nr)
    this.dynStart=Math.min(this.dynStart,nr)
    if(this.ttty){
      // 尺寸变了必须按当前列宽重排历史消息：终端自己重折行/缩行后旧行号与行数全部失真，
      // 动态输入区再按旧 committedRows 定位就会覆盖进表格行，造成错位与串行。
      if(this.transcript.length)this._reflow()
      else this.renderInput()
    }
    this.emit('resize',{cols:nc+1,rows:nr})
    return true
  }
  // 清屏 + 清 scrollback 后按当前列宽重放全部记录（含之前的消息），旧宽度下的错位渲染不残留
  _reflow(){
    if(!this.ttty)return
    this._cancelFrame()
    this._lastFrame=null;this._frameLines=null
    const lines=[]
    for(const e of this.transcript){
      if(e.kind==='lines'){
        for(const l of e.lines)lines.push(clipDisplay(l,this.cols))
      }else{
        const parts=e.parts||[e.raw]
        for(const part of parts)for(const l of this._formatMessage(part))lines.push(clipDisplay(l,this.cols))
      }
    }
    while(lines.length&&clean(lines[0]).trim()==='')lines.shift()
    this._write(`${OUT}H${OUT}2J${OUT}3J`)
    this.committedRows=0;this.dynamicRows=0;this.dynStart=1
    if(lines.length){
      this._write(lines.join('\r\n')+'\r\n')
      this.committedRows=Math.min(this.rows,lines.length)
    }
    this.dynStart=Math.min(this.rows,this.committedRows+1)
    this.renderInput()
  }
  _onWinch(){
    if(!this.output.columns||!this.output.rows)return
    clearTimeout(this.resizeTimer)
    this.resizeTimer=setTimeout(()=>{if(!this.closed)this.resize()},45)
  }
  _poll(){if(this.ttty&&!this.closed)this._onWinch()}
  _write(s){if(!this.closed)this.output.write(s)}
  // 动态区清理：从上次活跃区首行清到屏底，上方定稿区一概不动
  _clearDynamic(){
    this._frameLines=null // 屏幕已被擦，差分基线作废，下一帧必须整帧重画
    if(!this.ttty||!this.dynamicRows)return
    // 下界锁在 committedRows+1：即便 dynStart 过时偏小，也绝不能擦掉已定稿的历史正文
    const start=Math.min(this.rows,Math.max(this.committedRows+1,this.dynStart||1))
    this._write(`${OUT}${start};1H${OUT}J`)
    this.dynamicRows=0
  }
  _clearInput(){this._clearDynamic()}
  // 动态区放不下时从屏底滚出空行，把屏幕上定稿区整体上移，绝不让活跃区覆盖定稿
  _scrollCommitted(need){
    if(need<=0)return
    this._write(`${OUT}${this.rows};1H`+'\r\n'.repeat(need))
    this.committedRows=Math.max(0,this.committedRows-need)
  }
  // 动态区紧贴定稿下方绘制；定稿满屏时自然贴底，光标按行列绝对定位
  _drawDynamic(lines,tr,tc){
    if(!this.ttty)return
    const len=lines.length
    this._scrollCommitted(Math.max(0,this.committedRows+len-this.rows))
    const start=Math.max(1,Math.min(this.committedRows+1,this.rows-len+1))
    const body=lines.map(l=>clipDisplay(l,this.cols))
    // 差分重绘：逐行比较，只重写内容变化的行。整帧重发会让不吃 ANSI 擦除的回显端
    // 把每帧的规则线、提示符、HUD 标签各留一行，越攒越多（"多处了一些东西"）。
    const prev=this._frameLines
    // 行尾补 \r\n（屏幕末行除外，否则会滚屏）：不吃 ANSI 绝对定位的回显端
    // 也能分行，避免变化行拼在上一行尾部攒出孤立 '>' 与长横线。
    const eol=row=>start+row<this.rows?'\r\n':''
    if(prev&&this._frameStart===start){
      // 从帧尾对齐：HUD/流式行都从帧头插入，行数一变按头对齐会把规则线、提示符误判成新行；
      // 输入区固定在帧尾，尾对齐后只有真正变化的行才写。
      const common=Math.min(prev.length,body.length)
      for(let i=0;i<common;i++){
        const bi=body.length-common+i,pi=prev.length-common+i
        if(prev[pi]!==body[bi])this._write(`${OUT}${start+bi};1H${OUT}K`+body[bi]+eol(bi))
      }
      for(let i=0;i<body.length-common;i++)this._write(`${OUT}${start+i};1H${OUT}K`+body[i]+eol(i))
      if(prev.length>body.length)this._write(`${OUT}${start+body.length};1H${OUT}J`)
    }else{
      const tailNl=start+body.length-1<this.rows?'\r\n':''
      this._write(`${OUT}${start};1H${OUT}J`+body.join('\r\n')+tailNl)
    }
    this._write(`${OUT}${Math.min(this.rows,start+tr)};${Math.min(this.cols,Math.max(0,tc))+1}H`)
    this.dynamicRows=len;this.dynStart=start
    this._frameLines=body;this._frameStart=start
  }
  // 只按 \n 切分，不二次折行；折行由 markdansi 完成，写出时用 clipToWidth 防终端软折
  _lines(text,indent=''){
    const lines=clean(text).split('\n'),out=[]
    for(let i=0;i<lines.length;i++)out.push((i===0?'':indent)+lines[i])
    if(!out.length)out.push('')
    return out
  }
  // 统一交给 markdansi 渲染 Markdown → ANSI；不自己解析表格/代码/引用
  _mdOpts(width=Math.max(8,this.cols-2)){
    return {
      width,
      wrap:true,
      tableBorder:'unicode',
      tablePadding:1,
      tableDense:false,
      tableTruncate:false, // 表格单元格折行保内容，绝不用「…」吞字
      codeBox:false,       // 不要「┌ [text]──┐」外框：既占宽度又会把表格框线/行号搅乱
      codeGutter:false,    // 不要额外行号，避免和正文里自带的 1/2 编号重复
      codeWrap:true,       // 长代码/ASCII 表行按列宽折行，而不是被截断丢右半边
      hyperlinks:false,
      color:this.ttty&&!process.env.NO_COLOR,
      ...(this.ink.mdTheme?{theme:this.ink.mdTheme}:{})
    }
  }
  _fitMdLine(line,avail){
    const target=line.replace(/[ \t]+$/,'')
    if(displayWidth(target)<=avail)return [target]
    // markdansi 理论上已把内容折进 width；这里兜底不可断长串/极窄宽表，保留全文硬折、不加省略号
    const plain=target.replace(SGR_RE,'')
    return wrapDisplay(plain,avail)
  }
  _renderMd(text,indent='  '){
    const avail=Math.max(8,this.cols-strWidth(indent))
    const rendered=mdRender(cleanMd(text).replace(/\t/g,'  '),this._mdOpts(avail))
    const out=[]
    for(const line of rendered.replace(/^\n+|\n+$/g,'').split('\n')){
      for(const part of this._fitMdLine(line,avail))out.push(indent+part)
    }
    if(!out.length)out.push('')
    return out
  }
  _writeLines(text,indent=''){
    const out=this._lines(text,indent)
    this._write(out.join('\r\n')+'\r\n')
    return out.length
  }
  // 局部 SGR 颜色助手：只包裹纯文本并独立闭合到默认前景，非 TTY / NO_COLOR 原样返回
  _c(name,text){
    const s=String(text??'')
    if(!this.ttty||process.env.NO_COLOR)return s
    if(name==='muted'||name==='dim')return this.ink.muted(s)
    if(name==='accent')return this.ink.accent(s)
    const codes={green:'\x1b[38;5;78m',red:'\x1b[31m',purple:'\x1b[38;5;141m',cyan:'\x1b[36m',yellow:'\x1b[33m',blue:'\x1b[38;5;75m'}
    const code=codes[name]
    return code?`${code}${s}\x1b[39m`:s
  }
  resetToolTurn(){
    this.toolFeed=[]
    this.toolCounts={read:0,search:0}
    this.toolTurnExpandedDetails=false
    this.expanded=false
    this.renderInput()
  }
  setRunStats(obj={}){
    const o=obj||{}
    // 收尾之后飞过来的迟到事件（模型最后一包用量、工具的 end）不许再把 HUD 点亮。
    // 以前它们会把已经结束的回合重新标成「思考中（0s · 共 8m19s）」，输入框就被这两行顶掉。
    if(o.active===true){
      if(this.runClosed&&(o.startedAt==null||o.startedAt===this.runClosedAt))return
      if(o.startedAt!=null&&o.startedAt!==this.runClosedAt)this.runClosed=false
    }
    const wasActive=Boolean(this.runStats?.active)
    const prev=this.runStats
    this.runStats={active:false,startedAt:Date.now(),tokens:0,estimated:false,streaming:false,...(prev||{}),...(obj||{})}
    // 阶段切换：工具开始/结束（activity 变化）与流式起止都算「有进展」，
    // 工具跑十几秒不该被 idleSec 记成模型卡住。
    const stageChanged=(obj?.activity!==undefined&&String(obj.activity??'')!==String(prev?.activity??''))||
      (obj?.streaming!==undefined&&!!obj.streaming!==!!prev?.streaming)
    if(this.runStats.active===true&&stageChanged)this._stageAt=Date.now()
    if(this.runStats.active===true&&(obj?.streaming===true||Number(obj?.tokens)>Number(prev?.tokens||0)||stageChanged))this._lastStreamAt=Date.now()
    if(this.runStats.active===true&&!wasActive){
      if(obj.startedAt==null)this.runStats.startedAt=Date.now()
      this._lastStreamAt=Date.now()
      this._stageAt=Date.now()
    }
    if(this.runStats.active===true&&!wasActive)this.turnVerbOffset=0
    this._syncRunTimer()
    if(this.ttty)this.renderInput()
  }
  // 新回合开灯：显式解除收尾闸门，免得同一毫秒开的两轮被当成上一轮的迟到事件
  beginRun(startedAt=Date.now()){
    this.runClosed=false;this.runClosedAt=0
    this.setRunStats({active:true,startedAt,tokens:0,estimated:false,streaming:false,activity:''})
  }
  // 回合收尾：一次把 HUD、计时器、工具计数行、任务树、流式预览全熄掉，再画回正常输入框。
  // 只 setRunStats({active:false}) 不够：计数行（读取 N 个文件）和溢出的动态区会留在屏上，
  // 屏幕上看到的就是「思考中 + Tip」而没有提示符。
  endRun(){
    const startedAt=Number(this.runStats?.startedAt)||0
    this.runClosed=true
    this.runClosedAt=startedAt
    if(this.runTimer){clearInterval(this.runTimer);this.runTimer=null}
    this.runStats={active:false,startedAt:0,tokens:0,estimated:false,streaming:false}
    this._lastStreamAt=0;this._stageAt=0;this.turnVerbOffset=0
    this.toolFeed=[];this.toolCounts={read:0,search:0}
    this.toolTurnExpandedDetails=false;this.expanded=false;this.taskTree=[]
    this._activeStepLabel=null
    this._gateNotice=null
    this._closePawDrawer(false)
    this._finishBlock(false)
    if(this.ttty)this._clearDynamic()
    this._lastFrame=null
    if(this.ttty)this.renderInput()
  }
  setTaskTree(nodes){
    this.taskTree=Array.isArray(nodes)?nodes:[]
    this._syncRunTimer()
    this.renderInput()
  }
  // Shimmer 驱动定时器：只在有活动状态时以 80ms 心跳重绘单行光带，空闲/收尾立即停表，不空转 CPU。
  _syncRunTimer(){
    const need=this.ttty&&(Boolean(this.runStats?.active)||(this.taskTree||[]).some(n=>(n?.state||'running')==='running'))
    if(need&&!this.runTimer){
      this.runTimer=setInterval(()=>{if(this.closed){clearInterval(this.runTimer);this.runTimer=null;return}try{this.renderInput()}catch{}},80)
      this.runTimer.unref?.()
    }else if(!need&&this.runTimer){clearInterval(this.runTimer);this.runTimer=null}
  }
  // 车道板：并行任务一人一行，最多 5 行，多的压成一句“还有 n 条”。
  // 1 秒一跳只为让计时器动；状态跃迁由调用方即时 setLanes，不靠这个定时器。
  setLanes(lanes=[]){
    this.lanes=Array.isArray(lanes)?lanes:[]
    if(this.lanes.length&&!this.laneTimer){
      this.laneTimer=setInterval(()=>{if(!this.closed&&this.lanes.length)this.renderInput()},1000)
      this.laneTimer.unref?.()
    }else if(!this.lanes.length&&this.laneTimer){
      clearInterval(this.laneTimer);this.laneTimer=null
    }
    if(this.ttty)this.renderInput()
  }
  _laneLines(){
    const max=Math.max(2,Math.min(5,Math.floor((this.rows||24)/6)))
    const {rows,hidden}=boardRows(this.lanes,{cols:this.cols,max,focus:0})
    const width=Math.max(8,this.cols)
    const headW=Math.min(10,Math.max(4,Math.floor(this.cols*0.14)))
    const tailW=6+(rows[0]?.attempt?5:0)
    const out=rows.map(r=>{
      const mark=r.cls==='on'||r.cls==='block'?this.ink.accent(r.mark):this.ink.rule(r.mark)
      const no=this.ink.muted(r.no)
      const name=r.cls==='on'||r.cls==='block'?this.ink.accent(padTo(r.name,headW)):this.ink.muted(padTo(r.name,headW))
      const tail=this.ink.muted(`${r.time}${r.attempt?'  '+r.attempt:''}`)
      const midW=Math.max(6,width-headW-tailW-4)
      const mid=r.cls==='dim'?this.ink.muted(padTo(r.action||r.short,midW)):padTo(r.action||r.short,midW)
      return clipToWidth(`${mark} ${no} ${name}${mid} ${tail}`,this.cols)
    })
    if(hidden)out.push(clipToWidth(this.ink.muted(`  … 还有 ${hidden} 条在排队`),this.cols))
    return out
  }
  _toolTitle(name){
    const n=String(name||'tool')
    const map={read:'Read',search:'Search',web_search:'Search',bash:'Bash',shell:'Bash',edit:'Edit',write:'Write',glob:'Glob',grep:'Grep',ls:'List',list:'List'}
    return map[n.toLowerCase()]||(n[0]?n[0].toUpperCase()+n.slice(1):n)
  }
  _plainCut(s,maxW){
    let out='',w=0
    for(const ch of clean(s).replace(/\s+/g,' ').trim()){
      const cw=charWidth(ch.codePointAt(0))
      if(w+cw>maxW)break
      out+=ch;w+=cw
    }
    return out
  }
  toolStart(info={}){
    this.toolFeed??=[];this.toolCounts??={read:0,search:0}
    const name=String(info.name||'tool')
    let entry=info.id!=null?this.toolFeed.find(e=>!e.committed&&e.id===info.id):null
    const label=clean(info.label||'').replace(/\s+/g,' ').trim()
    const title=clean(info.title||'').replace(/\s+/g,' ').trim()||this._toolTitle(name)
    const detail=clean(info.detail??'').replace(/\s+/g,' ').trim()||label
    if(entry){
      Object.assign(entry,{name,title,label,detail:detail||entry.detail,args:info.args??entry.args??null})
    }else{
      entry={id:info.id??`tool-${Date.now()}-${this.toolFeed.length}`,name,title,label,detail,args:info.args??null,state:'running',startedAt:Date.now(),committed:false}
      this.toolFeed.push(entry)
      const ln=name.toLowerCase()
      if(ln==='read')this.toolCounts.read=(this.toolCounts.read||0)+1
      if(ln.includes('search'))this.toolCounts.search=(this.toolCounts.search||0)+1
      while(this.toolFeed.length>30){
        const idx=this.toolFeed.findIndex(e=>e.committed||e.state!=='running')
        if(idx<0)break
        this.toolFeed.splice(idx,1)
      }
    }
    if(this.ttty)this.renderInput()
  }
  // 编辑类工具定稿时改成「✎ 编辑 <路径> +N -M」+ 高亮 +/- 行的差异卡片。
  _editCard(entry){
   const name=String(entry.name||'').toLowerCase()
   if(!['edit','write','patch'].includes(name))return null
   const a=entry.args
   if(!a||typeof a!=='object')return null
   const edits=name==='patch'&&Array.isArray(a.edits)?a.edits:[{old:a.old??'',new:a.new??a.text??''}]
   const oldText=edits.map(e=>String(e.old??'')).filter(Boolean).join('\n')
   const newText=edits.map(e=>String(e.new??e.text??'')).filter(Boolean).join('\n')
   if(!oldText&&!newText)return null
   return editCard({path:String(a.path||entry.detail||''),oldText,newText,max:12})
  }
  _editCardLines(card){
   const light=process.env.WK_THEME==='light'
   const bgAdd=light?'\x1b[48;5;194m':'\x1b[48;5;22m'
   const bgDel=light?'\x1b[48;5;224m':'\x1b[48;5;52m'
   const tint=(t,v)=>this._c(t==='comment'?'green':t==='keyword'?'blue':t==='string'?'yellow':t==='number'?'cyan':'text',v)
   const head=`${this.ink.accent('✎ 编辑')} ${this.ink.muted(card.path)} ${this._c('green','+'+card.add)} ${this._c('red','-'+card.del)}`
   const rows=[clipToWidth(head,this.cols)]
   for(const r of card.rows){
    const code=r.tokens.map(t=>tint(t.t,t.v)).join('')
    const bg=r.sign==='+'?bgAdd:bgDel
    rows.push(bg+this._c(r.sign==='+'?'green':'red',r.sign)+' '+clipToWidth(code,this.cols-3)+'\x1b[49m')
   }
   if(card.more)rows.push(this.ink.muted('  └ … 还有 '+card.more+' 行'))
   return rows
  }
  toolEnd(info={}){
    this.toolFeed??=[]
    const entry=this.toolFeed.find(e=>e.id===info.id&&!e.committed)
    if(!entry){this.renderInput();return}
    entry.state=info.ok?'done':'fail'
    entry.resultSummary=String(info.resultSummary||'')
    entry.committed=true // 先落标记，杜绝任何路径重复定稿
    if(this.ttty&&info.ok!==false){
     let card=null
     try{card=this._editCard(entry)}catch{}
     if(card){this._appendLines(this._editCardLines(card));this.renderInput();return}
    }
    if(this.ttty&&!info.deferLabel){
      const title=entry.title||this._toolTitle(entry.name)
      const label=this._plainCut(entry.label,Math.max(4,this.cols-12))
      const headPlain=label?`${title}(${label})`:title
      const resPlain=this._plainCut(entry.resultSummary,Math.max(4,this.cols-6))
      const l1=clipToWidth(this._c(info.ok?'green':'red',`● ${this._lines(headPlain)[0]}`),this.cols)
      const l2=clipToWidth(this._c(info.ok?'muted':'red',`  ⎿ ${resPlain}`),this.cols)
      this._appendLines([l1,l2])
    }
    this.renderInput()
  }
  _taskTreeLines(){
    // 视觉层级（借 vue-designer 的 monitoring 规则）：只有状态圆点承担颜色信号；角色名统一 speaker，动作与耗时统一 muted；
    // 从左到右顺着读，不做右侧硬对齐列，不刷随机彩虹色。
    const lines=[],tree=Array.from(this.taskTree||[])
    const active=Boolean(this.runStats?.active)
    if(!active&&!tree.length)return []
    lines.push(clipToWidth(`${active?this._c('accent','●'):this.ink.muted('○')} ${this.ink.speaker('加菲猫')}${this.ink.muted(' 统筹')}`,this.cols))
    const maxRows=Math.max(1,Math.min(4,Math.floor((this.rows||24)/6)))
    tree.slice(0,maxRows).forEach(n=>{
      const state=n?.state||'running'
      const dotColor=state==='fail'?'red':state==='done'?'green':state==='wait'?'muted':'accent'
      const glyph=state==='fail'?'✗':state==='done'?'✓':state==='wait'?'○':'●'
      const roleRaw=String(n?.role||n?.label||'搭档')
      const role=this._plainCut(roleRaw,6)
      const task=roleRaw===String(n?.label||'')?'':this._plainCut(n?.label||'',Math.max(6,Math.floor(this.cols*0.26)))
      const sec=n?.startedAt?` · ${Math.max(0,Math.floor((Date.now()-Number(n.startedAt))/1000))}s`:''
      const tok=Number(n?.tokens)>0?` · ${(Number(n.tokens)/1000).toFixed(Number(n.tokens)>=1000?1:0)}k tok`:''
      const actionMax=Math.max(4,this.cols-strWidth(role)-strWidth(task)-sec.length-tok.length-12)
      const action=this._plainCut(n?.action||'',actionMax)
      const labelStyled=state==='done'?this.ink.muted(task):this.ink.reply(task)
      const actionStyled=action?`  ${state==='fail'?this._c('red',action):this.ink.muted(action)}`:''
      lines.push(clipToWidth(`  ${this._c(dotColor,glyph)} ${this.ink.speaker(role)}${task?' '+labelStyled:''}${actionStyled}${sec||tok?this.ink.muted(sec+tok):''}`,this.cols))
    })
    if(tree.length>maxRows)lines.push(clipToWidth(this.ink.muted(`  … 还有 ${tree.length-maxRows} 个搭档在排队/执行`),this.cols))
    return lines
  }
  // 一次只取当前最该让用户看见的一件事：在跑工具动作 > 最新在跑子代理动作 > 模型阶段状态。
  _focusActivity(){
    const st=this.runStats||{}
    const runningSubs=(this.taskTree||[]).filter(n=>n&&(n.state||'running')==='running')
    const runningTools=(this.toolFeed||[]).filter(e=>e.state==='running'&&!e.committed)
    const tool=runningTools[runningTools.length-1]
    let text='',roleTag=''
    if(tool){
      const verbs={read:'正在读取',search:'正在检索',list:'正在查看',edit:'正在修改',write:'正在写入',command:'正在执行',bash:'正在执行'}
      const ln=String(tool.name||'').toLowerCase()
      const t=String(tool.title||'').trim()
      const verb=verbs[ln]||(/^[A-Za-z]+$/.test(t)?'正在运行 '+(t||ln||'工具'):(t||'正在执行'))
      const lbl=String(tool.label||tool.detail||'').trim()
      text=lbl&&!verb.includes(lbl)?verb+' '+lbl:verb
    }else if(runningSubs.length){
      const n=runningSubs[runningSubs.length-1]
      roleTag=String(n.role||n.label||'搭档').slice(0,6)
      const act=String(n.action||'').trim()
      text=act&&act!=='准备开工'&&act!=='已交差'?act:String(n.label||'干活中')
    }else{
      const sec=Math.max(0,Math.floor((Date.now()-(this._stageAt||st.startedAt||Date.now()))/1000))
      const idleSec=Math.max(0,Math.floor((Date.now()-(this._lastStreamAt||st.startedAt||Date.now()))/1000))
      const stalled=!st.streaming&&!(st.activity&&String(st.activity).trim())&&idleSec>=10
      text=(st.activity&&String(st.activity).trim())||(stalled?'等模型响应':st.streaming?'正在输出回复':['思考中','盘算中','翻找线索中','打磨千层面中'][Math.floor(sec/2.5)%4])
    }
    const totalRunning=runningSubs.length+runningTools.length
    const extraN=Math.max(0,totalRunning-1)
    const meta=[]
    if(extraN>0)meta.push('另 '+extraN+' 个在跑')
    const t0=st.startedAt||this._stageAt||Date.now()
    const totSec=Math.max(0,Math.floor((Date.now()-t0)/1000))
    if(totSec>=1)meta.push(totSec<60?totSec+'s':Math.floor(totSec/60)+'m'+(totSec%60)+'s')
    const rawTok=Number(st.tokens)||0
    if(rawTok>0||st.streaming)meta.push('已用 '+(st.estimated?'~':'')+(rawTok>=1000?(rawTok/1000).toFixed(1)+'k':String(rawTok))+' tokens')
    const idleNow=Math.max(0,Math.floor((Date.now()-(this._lastStreamAt||st.startedAt||Date.now()))/1000))
    if(!st.streaming&&!tool&&idleNow>=10)meta.push('停顿 '+idleNow+'s')
    return {text,roleTag,meta:meta.length?' · '+meta.join(' · '):''}
  }
  // Shimmer：灰暗半透明底 + 高斯高光带从左向右扫过，扫过处变亮变清晰；数字与耗时在 meta 里保持静态。
  _shimmerPaint(text,now=Date.now()){
    const s=String(text||'')
    if(!this.ttty||process.env.NO_COLOR||!this.ink?.color||typeof this.ink.rgb!=='function')return s
    const chars=Array.from(s),len=chars.length
    if(!len)return ''
    const span=len+20,center=((now%1500)/1500)*span-10
    return chars.map((ch,i)=>{
      const d=i-center,w=Math.exp(-(d*d)/10)
      const r=Math.round(104+146*w),g=Math.round(106+132*w),b=Math.round(112+100*w)
      return this.ink.rgb(r,g,b,ch)
    }).join('')
  }
  _currentStatusLine(){
    const f=this._focusActivity()
    const full=(f.roleTag?f.roleTag+' · ':'')+f.text
    const prefix=this.ink.terra('✻ ')
    return clipToWidth(prefix+this._shimmerPaint(full)+(f.meta?this.ink.subInk(f.meta):''),this.cols)
  }
  _runStatusLines(){
    const st=this.runStats||{}
    const fmtSec=s=>s<60?`${s}s`:`${Math.floor(s/60)}m ${s%60}s`
    const sec=Math.max(0,Math.floor((Date.now()-(this._stageAt||st.startedAt||Date.now()))/1000))
    const totalSec=Math.max(0,Math.floor((Date.now()-(st.startedAt||Date.now()))/1000))
    const elapsed=fmtSec(sec)+(totalSec>sec+2?` · 共 ${fmtSec(totalSec)}`:'')
    const rawTok=Number(st.tokens)||0
    const tokText=(st.estimated?'~':'')+(rawTok>=1000?(rawTok/1000).toFixed(1)+'k':String(rawTok))
    const idleSec=Math.max(0,Math.floor((Date.now()-(this._lastStreamAt||st.startedAt||Date.now()))/1000))
    const stalled=!st.streaming&&!(st.activity&&String(st.activity).trim())&&idleSec>=10
    const verbs=['思考中','盘算中','翻找线索中','打磨千层面中']
    const rawBase=(st.activity&&String(st.activity).trim())||(stalled?'等模型响应':st.streaming?'输出中':verbs[(Math.floor(sec/2.5)+(this.turnVerbOffset||0))%verbs.length])
    const verbText=rawBase.endsWith('…')?rawBase:rawBase+'…'
    const sym=strWidth('✻')===1?'✻':'✳'
    const tip='Ctrl+O 看明细 · 直接打字或 /chahua 插话'
    return [
      clipToWidth(`${this.ink.terra(`${sym} ${verbText}`)}${this.ink.subInk(` (${elapsed} · 已用 ${tokText} tokens${st.estimated?'·流式估算':''}${stalled?` · 停顿 ${idleSec}s`:''})`)}`,this.cols),
      clipToWidth(this.ink.subInk(`  └ ${tip}`),this.cols)
    ]
  }
  _blockText(b){
    const parts=[]
    if(b.progress)parts.push(b.progress)
    for(const l of b.lines)parts.push(`${l.actor}  ${l.text}`)
    return parts.join('\n')
  }
  _cancelFrame(){
    clearTimeout(this.frame)
    this.frame=null
    if(this.drainHandler)this.output.off('drain',this.drainHandler)
    this.drainHandler=null
  }
  _flushFrame(force=false){
    if(!this.frame&&!this.drainHandler)return
    this._cancelFrame()
    if(!this.block||this.closed)return
    if(!force&&this.output.writableNeedDrain){
      this.drainHandler=()=>this._flushFrame()
      this.output.once('drain',this.drainHandler)
      return
    }
    if(this.block)this.renderInput()
  }
  // 流式预览只展示清洗后的原文尾部并按当前列宽折行；半截 Markdown 不在动态区渲染，定稿时一次性完整渲染
  _previewRows(raw,width){
    const out=[]
    for(const line of clean(String(raw??'')).split('\n')){
      if(!line){out.push('');continue}
      for(const part of wrapDisplay(line,width))out.push(part)
    }
    return out
  }
  _blockRows(b,maxRows=Infinity){
    const head=b.lines.length?this.ink.speaker(`● ${b.lines[0].actor}`):null
    const finite=Number.isFinite(maxRows)
    const width=Math.max(8,this.cols-2)
    let base
    if(finite){
      if(maxRows<=0)return []
      const raw=b._tail??''
      // 只截取尾部足够覆盖 maxRows 行的片段再折行，避免长流每帧全量折行
      const tailCap=Math.min(raw.length,maxRows*(width+1)*2+256)
      let src=tailCap<raw.length?raw.slice(-tailCap):raw
      if(tailCap<raw.length){
        const nl=src.indexOf('\n')
        if(nl>=0&&nl<src.length-1)src=src.slice(nl+1)
      }
      const key=`f:${b._tailVer||0}:${width}:${maxRows}`
      if(b._rowsCacheKey===key)base=b._rowsCache
      else{
        base=this._previewRows(src,width).map(l=>'  '+l)
        b._rowsCache=base;b._rowsCacheKey=key
      }
    }else{
      base=this._previewRows((b.lines||[]).map(l=>l.text).join('\n'),width).map(l=>'  '+l)
    }
    let out=head?[head,...base]:(finite?base:base.slice())
    if(out.length>maxRows){
      out=out.slice(-maxRows)
      if(head&&!out.includes(head))out[0]=head
    }
    return out
  }
  activity(id,text,state='running'){
    if(!this.ttty)return
    const old=this.activities.get(id)
    const details=[...(old?.details||[]),clean(text)].slice(-6)
    this.activities.set(id,{text:clean(text),state,details})
    if(this.activities.size>64)for(const [k,v] of this.activities)if(v.state==='done'){this.activities.delete(k);break}
    this.renderInput()
  }
  archivePage(b){
    this._publish(`${b.actor}  ${b.text}`,b.id)
    b.text=''
  }
  delta(id,actor,text){
    if(this.finished.has(id))return false
    if(!this.live.has(id))this.live.set(id,new MessageBlock(id,actor))
    const block=this.live.get(id)
    if(block.actor!==actor)return false
    while(text.length){
      let n=Math.min(8192-block.text.length,text.length)
      if(n<text.length&&n&&/[\uD800-\uDBFF]/.test(text[n-1]))n--
      if(!n){this.archivePage(block);continue}
      block.append(text.slice(0,n));text=text.slice(n)
    }
    if(!this.liveFrame)this.liveFrame=setTimeout(()=>{this.liveFrame=null;this.renderInput()},16)
    return true
  }
  cancelLive(id){
    const b=this.live.get(id);if(!b)return
    this.live.delete(id);this.finished.add(id)
    if(this.selected===id)this.selected=null
    if(this.reference?.id===id)this.reference.cancelled=true
    this.renderInput()
    if(b.quotes?.length)this.message('原消息已取消，暂存引用未发送')
  }
  finishLive(id){
    const block=this.live.get(id);if(!block)return
    block.finish();this.live.delete(id);this.finished.add(id)
    if(this.finished.size>2048)this.finished.delete(this.finished.values().next().value)
    this.recent.set(id,block)
    if(this.recent.size>32)this.recent.delete(this.recent.keys().next().value)
    this._publish(this.menuSource?`\n● ${block.actor}\n  ${block.text}`:`${block.actor}  ${block.text}`,id);this.renderInput()
  }
  showQuestion(payload){
    const same=this.quiz?.id===payload.id
    this.quiz={id:payload.id,room:payload.room,item:payload.item,index:payload.index||0,total:payload.total||1,cursor:0,checked:new Set()}
    if(same&&this.draft) {/* 同批次下一题保留草稿也不影响回车判定；提交后会清空 */ }
    this.renderInput()
  }
  closeQuestion(id){
    if(this.quiz&&(!id||this.quiz.id===id)){this.quiz=null;this.renderInput()}
  }
  _quizKey(chunk,i){
    const q=this.quiz,ch=chunk.charCodeAt(i),opts=q.item.options||[],n=opts.length
    if(n&&(chunk.startsWith(`${ESC}[A`,i)||chunk.startsWith(`${ESC}[B`,i)||ch===0x09)){
      const step=chunk.startsWith(`${ESC}[A`,i)?-1:1
      q.cursor=(q.cursor+step+n)%n
      this.renderInput();return chunk.startsWith(`${ESC}[`,i)?3:1
    }
    if(ch===0x20&&q.item.multiSelect&&n&& !this.draft){
      if(q.checked.has(q.cursor))q.checked.delete(q.cursor);else q.checked.add(q.cursor)
      this.renderInput();return 1
    }
    if((ch===0x0d||ch===0x0a)&&this.onQuizAnswer){
      if(this.burstBuf)this._flushBurst()
      const draft=this._expandFolds().trim()
      if(draft.startsWith('/')){this._clearFolds();this.draft='';this.cursor=0;this.histIdx=-1;this.renderInput();this.emit('line',draft);return 1}
      let payload=null
      if(draft)payload={action:'accept',other:draft}
      else if(n){
        const multi=q.item.multiSelect
        const chosen=multi?opts.filter((_,idx)=>q.checked.has(idx)).map(o=>o.label):[opts[q.cursor].label]
        const ans=multi&& !chosen.length?[opts[q.cursor].label]:chosen
        if(!ans.length)return 1
        payload={action:'accept',answer:multi?ans:ans[0]}
      }
      this._clearFolds();this.draft='';this.cursor=0;this.histIdx=-1
      if(payload){this.onQuizAnswer(q.id,payload)}else this.renderInput()
      return ch===0x0d&&chunk.startsWith('\r\n',i)?2:1
    }
    if(ch===0x1b){
      if(chunk.startsWith(`${ESC}[`,i))return 0 // 非上下方向键交回通用光标/按键处理
      if(this.onQuizAnswer)this.onQuizAnswer(q.id,{action:'decline'})
      return 1
    }
    return 0
  }
  choices(){
    if(this.quiz||!this.menuSource||this.cursor!==this.draft.length)return null
    this.picker??=new Picker()
    this.picker.update(this.draft,this.menuSource())
    return this.picker.items.length?this.picker:null
  }
  renderInput(){
    if(this.closed)return
    if(this.modal){this._renderModal();return}
    const view=this.reading?this.viewport.view():null
    const hint=view?`${view.evicted?'历史已截断 ':''}未读 ${view.unread} · End 返回` : ''
    const active=[...this.activities.values()].sort((a,b)=>Number(a.state==='done')-Number(b.state==='done'))
    const selected=this.recent.get(this.selected)
    const summary=active.filter(x=>x.state!=='待答').filter(x=>x.state!=='done').map(x=>x.state+': '+x.text)
    const count=active.filter(x=>x.state==='done').length
    if(count&&this.expanded)summary.push(`完成 ${count} · /details`)
    const status=[hint,this.usageNote,this.compactNote,this.mutexNote,this.files.length&&`附件 ${this.files.length} · /files`,this.waitLabel?.(),selected&&`引用 ${selected.actor} #${selected.id}`,this.block?.progress,...summary].filter(Boolean).join(' · ')
    const styled=this.menuSource&&this.ttty&&this.cols>=34&&this.rows>=12
    const p=this.menuSource?'> ':this.promptText
    const rows=visualRows(this.draft,this.cols,p,'  ')
    const lines=rows.map((r,i)=>(i===0?p:'  ')+r.text)
    let tr=rows.length-1,tc=0
    for(let i=0;i<rows.length;i++){
      if(this.cursor>=rows[i].start&&this.cursor<=rows[i].end){
        tr=i;tc=strWidth(i===0?p:'  ')+strWidth(rows[i].text.slice(0,this.cursor-rows[i].start))
        break
      }
    }
    const cap=Math.max(1,Math.min(this._histPreview?2:5,this.rows-3))
    const from=Math.max(0,tr-cap+1)
    lines.splice(0,from);lines.splice(cap);tr-=from
    const menu=this.choices()
    if(menu&&!this.panel&&!this.reading){
      // 菜单：最多三条、条间空一行。Windows 终端里中文行高常比字形小，四行紧贴会上下叠字，
      // 空一行是最便宜也最彻底的办法；中文名在前、命令在后（暗灰），一眼看懂再动手。
      const avail=Math.max(0,this.rows-lines.length-2)
      const want=Math.max(1,Math.min(4,Math.floor(avail/2)))
      const paint=(it)=>{
        const plain=this._lines(it.text)[0]
        const i=it.value?plain.lastIndexOf(it.value):-1
        if(i<0)return it.on?this.ink.accent(plain):plain
        return (it.on?this.ink.accent(plain.slice(0,i)):plain.slice(0,i))+this.ink.muted(plain.slice(i).trimEnd())
      }
      const block=[]
      for(const it of menu.rows(this.cols-1,want))block.push('',paint(it))
      if(block.length)block.push('')
      const cut=block.slice(-Math.max(0,avail))
      lines.unshift(...cut);tr+=cut.length
    }
    if(this.panel){
      const {items,index,checked}=this.panel,start=Math.max(0,index-2)
      const opts=items.slice(start,start+Math.max(1,Math.min(5,this.rows-lines.length-5))).map((x,n)=>this._lines(`${index===start+n?'›':' '} ${x.choice?(checked.has(start+n)?'[x] ':'[ ] '):''}${x.label}`)[0])
      lines.unshift(...opts);tr+=opts.length
    }
    if(this.quiz){
      const qz=this.quiz,it=qz.item||{},opts=it.options||[],start=Math.max(0,qz.cursor-2)
      const head=this.ink.accent(this._lines(`? [${it.header||'选择'}] ${it.question}${qz.total>1?`（第 ${qz.index+1}/${qz.total} 题）`:''}`)[0])
      const shown=opts.slice(start,start+Math.max(1,Math.min(4,this.rows-lines.length-10))).map((o,k)=>{
        const idx=start+k,box=it.multiSelect?`[${qz.checked.has(idx)?'x':' '}] `:`(${qz.cursor===idx?'●':'○'}) `
        const row=this._lines(`${idx===qz.cursor?'›':' '} ${box}${o.label}${o.description?` — ${o.description}`:''}`)[0]
        return idx===qz.cursor?this.ink.accent(row):row
      })
      const tip=this.draft.trim()?'回车提交自定义回答（上方草稿）':(opts.length?(it.multiSelect?'↑↓ 移动 · 空格勾选（草稿为空时）· 回车提交 · 打字自定义 · Esc 跳过':'↑↓ 选择 · 回车提交 · 直接打字自定义 · Esc 跳过'):'直接打字输入回答并回车 · Esc 跳过本题')
      const qLines=[head,...shown,this.ink.muted(this._lines('  '+tip)[0])]
      lines.unshift(...qLines);tr+=qLines.length
    }
    if(styled){
      const rule=(this.ink.inputRule||this.ink.accent)('━'.repeat(Math.max(8,this.cols-1)))
      const input=lines.findIndex(x=>x.startsWith(p))
      if(input>=0)lines[input]=this.ink.accent(p)+lines[input].slice(p.length)
      lines.unshift(rule);tr++
      const hd=menu?copy.menu:this.draft?'':this.live.size?copy.busy:copy.idle
      const label=this.contextLabel?.()||''
      // 底部只留一条线：线以上是输入区，线以下是“你在哪、能按什么”。不再上下各画一条，
      // 那是纯装饰，会和中文正文抢注意力。
      // 底部权限态：全放行时用参考实拍的珊瑚红（#FF6B80）亮明风险，括号说明压暗灰；普通权限保持暗灰
      const perm=this.permissionLabel?.()
      const permHtml=perm?(' '+(perm.warn?this.ink.coral: this.ink.accent)('▸▸ '+perm.head)+this.ink.subInk(' '+perm.tail)):null
      const labelLine=permHtml||this.ink.muted(this._lines(' '+label)[0].trim())||''
      const leftW=permHtml?strWidth(' ▸▸ '+perm.head+' '+perm.tail):strWidth(labelLine)
      const gap=this.cols-leftW-strWidth(hd)-2
      lines.push(labelLine+(gap>1?' '.repeat(gap)+this.ink.muted(hd):''))
    }
    const busyNow=Boolean(this.runStats?.active||(this.taskTree||[]).some(n=>(n?.state||'running')==='running')||this.lanes?.length)
    const statusLine=(busyNow&&!this.expanded)?hint:status
    if(statusLine){lines.unshift(this.ink.muted(this._lines(statusLine)[0]));tr++}
    // 底部动态区：流式块与活动摘要做尾部窗口，只占有限行；定稿后完整文本才进 scrollback
    const maxDyn=Math.max(2,this.rows-1)
    const budget=Math.max(0,maxDyn-lines.length)
    const tail=[]
    // TTY 专属 HUD：运行状态 2 行优先预留，再按 树 → 计数与明细 → 流式正文 顺序填剩余预算，
    // 总 tail 不超 budget，底部 lines.splice 永远不会裁掉输入框与规则线
    const busyHud=Boolean(this.runStats?.active||(this.taskTree||[]).some(n=>(n?.state||'running')==='running')||this.lanes?.length)
    const runLines=this.ttty&&busyHud?(this.expanded?this._runStatusLines():[this._currentStatusLine()]):[]
    const hudBudget=Math.max(0,budget-runLines.length)
    if(!this.reading){
      if(this.block){
        const blockRows=this._blockRows(this.block,Math.max(0,hudBudget-tail.length))
        if(blockRows.length)tail.push(...blockRows)
      }
      const streamBudget=Math.max(0,hudBudget-tail.length)
      let streamLines=[]
      if(streamBudget){
        const next=[]
        if(this.live.size){
          const h=Math.max(1,Math.floor(streamBudget/Math.max(1,this.live.size)))
          for(const b of this.live.values()){
            const rows=this._lines(b.text.slice(-this.cols*h)).slice(-Math.max(1,h-1))
            next.push(this._lines(`${this.selected===b.id?'> ':''}${b.actor}`)[0],...rows)
          }
        }
        streamLines=next.slice(-streamBudget)
      }
      // 只有回合还在跑（或有车道在跑）才画工具计数/任务树/明细：
      // 回合结束后这些行属于「已经过去的活」，留在屏上就把输入框挤出视野。
      if(this.ttty&&this.expanded&&(this.runStats?.active||this.lanes?.length||(this.taskTree||[]).length)){
        const read=this.toolCounts?.read||0,search=this.toolCounts?.search||0
        // 有车道时让车道板顶掉 taskTree：同一件事不画两遍（车道已经是并行任务的真身）
        const treeLines=this.lanes?.length?this._laneLines():((this.taskTree?.length||this.runStats?.active)?this._taskTreeLines():[])
        const countLines=(read+search>0)
          ?[clipToWidth(this.ink.muted(this._lines(`  ${search>0?`检索 ${search} 个模式、` :''}${read>0?`读取 ${read} 个文件`:`检索 ${search} 个模式`}${read>0||search>0?'…':''}（${this.expanded?'Ctrl+O 收起':'Ctrl+O 展开'}）`)[0]),this.cols)]
          :[]
        let detailLines=[]
        if(this.expanded){
          const tDetails=[]
          for(let i=(this.toolFeed?.length||0)-1;i>=0&&tDetails.length<4;i--){
            const e=this.toolFeed[i]
            if(e.detail)tDetails.unshift(clipToWidth(this.ink.muted(this._lines(`  ⎿ ${e.detail}`)[0]),this.cols))
          }
          const aDetails=[]
          if(this.expanded)for(const a of active)for(const l of this._lines(a.details.join(' → ')))aDetails.push(clipToWidth(this.ink.muted(l),this.cols))
          detailLines=[...tDetails,...aDetails].slice(0,4)
        }
        // 超预算时优先砍明细，再砍树尾分支，最后让计数行兜底
        let remHud=hudBudget
        const keepTree=treeLines.slice(0,remHud);remHud-=keepTree.length
        const keepCount=countLines.slice(0,remHud);remHud-=keepCount.length
        const keepDetails=detailLines.slice(0,Math.min(detailLines.length,remHud));remHud-=keepDetails.length
        tail.unshift(...keepTree,...keepCount,...keepDetails)
      }
      // 门卫只在「关门让它再补两句」时用人话吱一声（乔恩口吻），开门放行不刷屏、不写机械状态标签
      if(this._gateNotice&&this._gateNotice.decision==='hold'){
        const why=this._gateNotice.reason||'话还没说透，让它再补两句'
        tail.push(clipDisplay('  '+this.ink.speaker('乔恩')+'  '+this.ink.muted(why),this.cols-1))
      }
      if(this._activeStepLabel)tail.push(...this._activePawCardLines())
      if(this._pawOpen)tail.push(...this._pawDrawerLines())
      if(this._histPreview)tail.push(...this._formatHistPreviewLines())
      tail.push(...streamLines)
    }
    if(runLines.length)tail.push(...runLines)
    if(tail.length){lines.unshift(...tail);tr+=tail.length}
    // 动态区绝不超出屏幕，避免意外滚动把主屏定稿顶走
    if(lines.length>maxDyn){const cut=lines.length-maxDyn;lines.splice(0,cut);tr=Math.max(0,tr-cut)}
    // 帧去重：动态区是原地刷新区域，内容没变就一个字节都不写。
    // 否则每来一个 delta/进度事件都重发整帧，ANSI 擦除被剥离的回显端会把每帧留成一行，变成刷屏。
    const sig=lines.join('\n')+'\x00'+tr+','+tc
    if(sig===this._lastFrame)return
    this._lastFrame=sig
    // 不再先清整个动态区：擦除交给 _drawDynamic 的差分逻辑，否则每帧变更都会重发整帧
    if(!this.ttty){this._write(lines.map(l=>clipToWidth(l,this.cols+1)).join('\r\n'));return}
    this._drawDynamic(lines,tr,tc)
  }
  // 模态列表（/resume 会话选择器、设置向导）：整帧接管渲染与按键，不改动草稿与历史。
  // freeInput=true 时无候选项按 Enter 把输入文字交给 onInput，支持设置项自由填值。
  openModal({title='Resume session',items=[],onSelect=null,onCancel=null,onDelete=null,onInput=null,empty='没有匹配的会话',hint='↑↓ 选择 · Enter 恢复 · Del 按两次删除 · Esc 取消',query='',freeInput=false,placeholder='',numberKeys=false}={}){
    const all=(items||[]).map(x=>({...x}))
    this.modal={title,all,items:query.trim()?all.filter(x=>`${x.title||''} ${x.meta||''} ${x.hay||''}`.toLowerCase().includes(query.trim().toLowerCase())):all,
      query,index:0,onSelect,onCancel,onDelete,onInput,empty,hint,notice:'',armed:null,freeInput:!!freeInput,placeholder,numberKeys:!!numberKeys}
    this.renderInput()
  }
  // 直接关掉模态，不触发 onSelect/onCancel（用于从设置菜单跳到正文输出）
  dismissModal(){if(!this.modal)return;this.modal=null;if(this.ttty)this._clearInput();this.renderInput()}
  // 取一行结尾上“还没写完”的控制序列：\x1b、\x1b[3、\x1b[1;5 这类。用来跨块拼接，别把它当裸 Esc。
  _csiTail(data){
    const i=String(data??'').lastIndexOf('\x1b')
    if(i<0)return ''
    const rest=data.slice(i)
    if(/^\x1b$/.test(rest))return rest
    if(/^\x1bO$/.test(rest))return rest
    if(/^\x1b\[[0-9;?]*$/.test(rest))return rest
    return ''
  }
  // 删除当前选中的会话：第一次按下只上膛提示，同一项再按一次才真删。
  _modalDelete(){
    const m=this.modal
    if(!m||!m.items.length||!m.onDelete)return
    const it=m.items[m.index]
    if(m.armed!==it.id){
      m.armed=it.id
      m.notice='再按一次 Del 删除「'+String(it.title||'').slice(0,28)+'」· 换项或 Esc 放弃'
      this.renderInput();return
    }
    const r=m.onDelete(it,m)
    m.armed=null
    if(r===false){m.notice='删除失败：'+String(it.title||'').slice(0,28);this.renderInput();return}
    m.all=m.all.filter(x=>x.id!==it.id)
    m.items=m.query.trim()?this._modalFilter():m.all
    m.index=Math.max(0,Math.min(m.index,m.items.length-1))
    m.notice=typeof r==='string'?r:'已删除：'+String(it.title||'').slice(0,28)
    this.renderInput()
  }
  closeModal(reason='cancel'){
    const m=this.modal
    if(!m)return
    this.modal=null
    if(this.ttty)this._clearInput()
    this.renderInput()
    if(reason==='input'&&m.query.trim())m.onInput?.(m.query.trim(),m)
    else if(reason==='select'&&m.items[m.index])m.onSelect?.(m.items[m.index],m)
    else if(reason!=='select'&&reason!=='input')m.onCancel?.(m)
  }
  _modalFilter(){
    const m=this.modal
    const q=m.query.trim().toLowerCase()
    if(!q)return m.all
    return m.all.filter(x=>`${x.title||''} ${x.meta||''} ${x.hay||''}`.toLowerCase().includes(q))
  }
  _modalKey(chunk,i){
    const m=this.modal
    if(!m)return 1
    const disarm=()=>{m.armed=null;m.notice=''}
    const ch=chunk.charCodeAt(i)
    if(ch===27){
      const seq=/^\x1b\[([0-9;?]*)([A-Za-z~])/.exec(chunk.slice(i))
      if(seq){
        const fin=seq[2],n=m.items.length
        if(fin==='~'){if(seq[1]==='3')this._modalDelete();return seq[0].length}
        if(fin==='A'||fin==='B'){disarm();if(n){m.index=(m.index+(fin==='A'?-1:1)+n)%n;this.renderInput()}}
        return seq[0].length
      }
      this.closeModal('cancel');return 1
    }
    if(ch===3){this.closeModal('cancel');return 1}
    if(ch===4){this._modalDelete();return 1}
    if(m.numberKeys&&!m.query&&!m.freeInput&&ch>=49&&ch<=57){
      const idx=ch-49
      if(idx<m.items.length){m.index=idx;this.closeModal('select')}
      return 1
    }
    if(ch===13||ch===10){
      const len=chunk.startsWith('\r\n',i)?2:1
      if(m.freeInput&&m.query.trim()&&!m.items.length){this.closeModal('input');return len}
      if(m.items.length)this.closeModal('select')
      return len
    }
    if(ch===127||ch===8){
      disarm()
      if(m.query){const a=Array.from(m.query);a.pop();m.query=a.join('');m.items=this._modalFilter();m.index=0;this.renderInput()}
      return 1
    }
    if(ch===21){disarm();if(m.query){m.query='';m.items=this._modalFilter();m.index=0;this.renderInput()}return 1}
    if(ch===14||ch===16){disarm();const n=m.items.length;if(n){m.index=(m.index+(ch===14?1:-1)+n)%n;this.renderInput()}return 1}
    if(ch<32)return 1
    disarm()
    let j=i
    while(j<chunk.length){const c=chunk.charCodeAt(j);if(c<32||c===127)break;j++}
    m.query+=chunk.slice(i,j);m.items=this._modalFilter();m.index=0;this.renderInput()
    return j-i
  }
  _renderModal(){
    const m=this.modal,cols=this.cols
    const clip=(s,w)=>{let out='',cw=0;for(const c of String(s??'')){const k=charWidth(c.codePointAt(0));if(cw+k>w)break;out+=c;cw+=k}return out}
    const lines=[]
    const rule=this.ink.rule('-'.repeat(Math.max(4,cols)))
    lines.push(rule,'',`  ${m.title} (${m.items.length?m.index+1:0} of ${m.items.length})`,'')
    lines.push(`  ${this.ink.muted('⌕ type to search')}`)
    const queryIdx=lines.length
    lines.push(m.query?`  ${clip(m.query,cols-4)}`:m.placeholder?`  ${this.ink.muted(clip(m.placeholder,cols-4))}`:'')
    lines.push(`  ${this.ink.muted(clip(m.hint,cols-4))}`)
    const fixed=lines.length+1
    const maxShow=Math.max(1,Math.floor((this.rows-fixed-1)/3))
    const start=Math.max(0,Math.min(m.index-Math.floor((maxShow-1)/2),m.items.length-maxShow))
    const shown=m.items.slice(start,start+maxShow)
    if(!m.items.length)lines.push(`  ${this.ink.muted(clip(m.empty,cols-4))}`)
    for(let k=0;k<shown.length;k++){
      const it=shown[k],sel=start+k===m.index
      const title=clip(it.title,cols-6)
      lines.push(sel?this.ink.accent(`❯ ${title}`):`  ${title}`)
      lines.push(`  ${this.ink.muted(clip(it.meta,cols-4))}`)
      lines.push('')
    }
    const rest=m.items.length-start-shown.length
    if(rest>0)lines.push(`  ↓ ${rest} more`)
    if(m.notice){
      // 提示复用查询行下方那一行按键说明，不改变整帧高度；上膛提示用 warn，别让人以为没反应
      const line=`  ${clip(m.notice,cols-4)}`
      lines[queryIdx+1]=m.armed?this.ink.warn(line):this.ink.muted(line)
    }
    lines.push(rule)
    this._lastFrame=null // 模态整帧接管，退出后必须强制重画动态区
    this._clearDynamic()
    const tc=strWidth('  '+clip(m.query,cols-4))
    this._drawDynamic(lines,queryIdx,tc)
  }
  prompt(){this.renderInput()}
  // 回退分叉后把旧提问填回输入行，方便改一句再发；不动输入历史与动作暂存态
  setDraft(text){this.draft=String(text??'');this.cursor=this.draft.length;this.histIdx=-1;this._clearFolds();this.renderInput()}
  _insert(text){
    if(this._pawOpen)this._closePawDrawer(false)
    text=text.replace(/\r\n?/g,'\n')
    if(!text)return
    this.draft=this.draft.slice(0,this.cursor)+text+this.draft.slice(this.cursor)
    this.cursor+=text.length
    this.renderInput()
  }
  // ── 猫爪印与深底块临时抽屉：颜色全走 look.mjs 的 palette；深底只把 look 的 bg 微提亮一档刷空格，不新增色令牌 ──
  _blockBg(styled){
    return this.ink.color?`\x1b[48;2;33;31;29m${styled}\x1b[49m`:styled
  }
  _cardLines(items,{active=false,innerW=null}={}){
    const w=innerW||Math.max(28,Math.min(78,this.cols-8))
    const bar=(active?this.ink.accent:this.ink.rule)('▎')
    const padRow=(inner='')=>{
      const clipped=clipDisplay(inner,w)
      const gap=Math.max(0,w-displayWidth(clipped)-4)
      return '  '+bar+this._blockBg('  '+clipped+' '.repeat(gap)+'  ')
    }
    return items.map(inner=>padRow(inner))
  }
  _cardBlank(active=false,w=null){
    const width=w||Math.max(28,Math.min(78,this.cols-8))
    return '  '+(active?this.ink.accent:this.ink.rule)('▎')+this._blockBg(' '.repeat(width))
  }
  _pawToolsOf(labelObj){
    return Array.isArray(labelObj?.tools)?labelObj.tools:[]
  }
  _activePawCardLines(){
    const l=this._activeStepLabel||{},tools=this._pawToolsOf(l)
    const fails=tools.filter(t=>t.state==='fail').length
    const w=Math.max(28,Math.min(78,this.cols-8))
    const line1=fails>0
      ?this.ink.bad('●')+' '+this.ink.mdText('猫正在换法子')+this.ink.subInk(` · 刚才有一下没弄成，接着收拾`)
      :this.ink.terra('●')+' '+this.ink.mdText('猫正在动手')+this.ink.subInk(' · 干完这块自动收成猫爪印')
    const line2=this.ink.subInk(`└ 已经动了 ${l.count||tools.length||1} 下 · Esc 打断 · Tab 看旧账`)
    return [this._cardBlank(true,w),...this._cardLines([line1,line2],{active:true,innerW:w}),this._cardBlank(true,w)]
  }
  _pawDrawerLines(){
    const mark=this._pawMarks[this._pawSel]
    if(!mark)return []
    const tools=Array.isArray(mark.tools)?mark.tools:[]
    const w=Math.max(28,Math.min(78,this.cols-8))
    const head=this.ink.accent('猫爪印')+this.ink.reply(` · 刚才动这几下`)+this.ink.muted(`（第 ${this._pawSel+1}/${this._pawMarks.length} 段）`)
    const items=[head]
    const inspirations=mark.labelObj.inspirations??[]
    const clean=value=>String(value??'').replace(/[\x00-\x1f\x7f-\x9f]/g,' ').replace(/\s+/g,' ').trim()
    if(inspirations.length){
      const ids=new Set(inspirations.map(x=>x.id))
      const walk=(nodes,depth)=>{
        for(const x of nodes){
          const indent='  '.repeat(Math.min(depth,6))
          items.push(this.ink.reply(indent+(depth?'↳ ':'')+clean(x.short)+' → '+clean(x.next)))
          if(this._pawExpanded){
            for(const [label,key] of [['证据','evidence'],['影响','impact'],['验证','verify']])items.push(this.ink.muted(indent+'  '+label+'：'+clean(x[key])))
            walk(inspirations.filter(child=>child.parentId===x.id),depth+1)
          }
        }
      }
      walk(inspirations.filter(x=>!ids.has(x.parentId)),0)
    }
    const cap=10
    for(const t of tools.slice(0,cap)){
      const ok=t.state!=='fail'&&t.ok!==false
      const a=t.args||{}
      const target=String(a.path||a.pattern||a.query||a.cmd||a.command||a.url||'').replace(/\s+/g,' ').slice(0,42)
      const failRaw=String(t.resultSnippet||'').replace(/^工具失败[：:]\s*/,'').split('\n')[0].replace(/\s+/g,' ').slice(0,32)
      const tailTxt=ok?this.ink.muted(' → 完成'):this.ink.bad(' → '+(failRaw||'没弄成'))
      const left=(ok?this.ink.muted('✓ '):this.ink.bad('✗ '))+this.ink.reply(String(t.name||'工具'))+(target?this.ink.muted('  '+target):'')
      items.push(left+' '+tailTxt)
    }
    if(tools.length>cap)items.push(this.ink.muted(`… 共 ${tools.length} 下，这里只列前 ${cap} 下；敲 /steps 看账本`))
    if(!tools.length&&!inspirations.length)items.push(this.ink.muted('这段猫爪印没留下明细，敲 /steps 看账本'))
    return [this._cardBlank(true,w),...this._cardLines(items,{active:true,innerW:w}),this._cardBlank(true,w),
      clipDisplay('  '+this.ink.muted(inspirations.length?'→ 展开 · ← 收起 · Tab 翻段 · Esc 关闭':'空格或 Esc 收回去 · Tab 翻上一段 · 打字自动收回去'),this.cols-1)]
  }
  _closePawDrawer(redraw=true){
    this._pawOpen=false;this._pawSel=-1
    if(redraw&&this.ttty)this.renderInput()
  }
  // Tab：掀开最新一段猫爪印，继续按 Tab 往更早的段落翻；空格、Esc 或随便打字收回去，绝不影响平时打空格
  _tabPawMark(){
    if(!this._pawMarks.length)return
    if(this._histPreview)this._dismissHistPreview()
    if(!this._pawOpen||this._pawSel<0)this._pawSel=this._pawMarks.length-1
    else this._pawSel=(this._pawSel-1+this._pawMarks.length)%this._pawMarks.length
    this._pawOpen=true
    this._pawExpanded=false
    if(this.ttty)this.renderInput()
  }
  // 门控状态实时提示：只在 hold（关门补写）时显示乔恩人话，open 不占用屏幕
  setGateNotice(info={}){
    const decision=info.decision==='hold'?'hold':'open'
    this._gateNotice=decision==='hold'?{decision,reason:String(info.reason||'').slice(0,60)}:null
    if(this.ttty)this.renderInput()
  }
  // 人话旁白落主屏：通栏浅灰白正文 + 浅蓝紫行内代码（参考实拍正文排版），模型说的原话不篡改
  commitStepText(text){
    const clean=String(text??'').trim()
    if(!clean||!this.ttty)return
    this._finishBlock(false)
    const md=this._renderMd(clean).filter((l,i,a)=>!(l.trim()===''&&(i===0||i===a.length-1)))
    const rows=['',...md]
    this._appendLines(rows)
    this.renderInput()
  }
  // 思考小标题（dim 灰字一句话概括当前思路）：与正文交错落在主屏上，不露工具名/文件名、不打断阅读
  commitThinkTitle(title){
    const clean=String(title??'').replace(/\s+/g,' ').trim()
    if(!clean)return
    if(clean===this._lastThinkTitle&&Date.now()-(this._lastThinkTitleAt||0)<8000)return
    this._lastThinkTitle=clean;this._lastThinkTitleAt=Date.now()
    const line='  '+this.ink.terra('✻ ')+this.ink.subInk(clipDisplay(clean,Math.max(8,this.cols-6)))
    if(!this.ttty){try{(this.out||process.stdout).write('\n'+line+'\n')}catch{};return}
    this._finishBlock(false)
    this._appendLines(['',line])
    this.renderInput()
  }
  // 主屏落定的猫爪印钩子：▎ 锚点 + 亮一档主信息 + 灰一档 Tab 提示，不带工具名、不带文件名
  _formatStepLabel(labelObj){
    if(!labelObj)return ''
    const main=this.ink.mdText('猫爪印收起来了')
    const fail=labelObj.hasFail?this.ink.terra(' · 有一下没弄成'):''
    return clipDisplay('  '+this.ink.rule('▎')+'  '+main+fail+this.ink.subInk(' · Tab 掀开'),this.cols-1)
  }
  // 灰标签（猫爪印钩子）：定稿写进主屏，明细收进 _pawMarks 供 Tab/空格临时抽屉调阅
  appendStepLabel(labelObj){
    if(!this.ttty)return
    this._pawMarks.push({seq:labelObj?.seq||this._pawMarks.length+1,labelObj:labelObj||{},tools:Array.isArray(labelObj?.tools)?labelObj.tools:[],gates:Array.isArray(labelObj?.gates)?labelObj.gates:[]})
    if(this._pawMarks.length>60)this._pawMarks.shift()
    this._appendLines([this._formatStepLabel(labelObj)])
    this.renderInput()
  }
  setStepGroupActive(labelObj){
    this._activeStepLabel=labelObj||null
    if(this.ttty)this.renderInput()
  }
  // 上下键翻看历史长提问：短草稿直接在输入框全显；长草稿开预览卡，先按 ↑↓ 翻原文页，翻到头再切上一条历史
  _histPageCap(){
    const rows=Number(this.rows)||24
    return Math.max(4,Math.min(10,Math.floor(rows/3)))
  }
  _histPreviewLines(draft){
    const avail=Math.max(8,this.cols-6)
    const lines=[]
    for(const seg of String(draft??'').split('\n')){
      if(!seg)lines.push('')
      else for(const w of wrapPlain(seg,avail))lines.push(w)
    }
    return lines
  }
  _rebuildHistPreview(){
    const draft=this.draft
    const lines=this._histPreviewLines(draft)
    const cap=this._histPageCap()
    // 输入框 cap 上限 5 行；超过 5 行或长度超 260 字才启用预览卡，短历史不打扰
    if(lines.length<=5&&draft.length<=260){this._histPreview=null;return}
    const prev=this._histPreview
    const offset=prev?Math.max(0,Math.min(prev.offset,Math.max(0,lines.length-cap))):0
    this._histPreview={lines,cap,offset}
  }
  _switchHistEntry(next){
    next=Math.max(0,Math.min(this.history.length,next))
    if(next===0){this.draft=this._savedDraft||'';this.cursor=this.draft.length;this.histIdx=0;this._histPreview=null;this.renderInput();return}
    this.histIdx=next
    this.draft=this.history[this.history.length-next]||''
    this.cursor=this.draft.length
    this._histOrigDraft=this.draft
    this._rebuildHistPreview()
    this.renderInput()
  }
  _histArrow(fin){
    if(fin!=='A'&&fin!=='B')return
    const hp=this._histPreview
    if(hp){
      const page=Math.max(1,hp.cap-2)
      if(fin==='B'){
        if(hp.offset+hp.cap<hp.lines.length){
          hp.offset=Math.min(Math.max(0,hp.lines.length-hp.cap),hp.offset+page)
          this.renderInput();return
        }
        // 翻到最后了，继续按 ↓ 往更近的草稿/上一条退出历史
        this._switchHistEntry(Math.max(0,this.histIdx-1));return
      }
      if(hp.offset>0){
        hp.offset=Math.max(0,hp.offset-page)
        this.renderInput();return
      }
      // 已经在当前条开头，继续按 ↑ 看更早一条
      this._switchHistEntry(Math.min(this.history.length,this.histIdx+1));return
    }
    if(this.histIdx===-1&&this.draft&&fin==='A')this._savedDraft=this.draft
    if(this.histIdx===0&&fin==='B'){this._switchHistEntry(0);return}
    const next=fin==='A'
      ? Math.min(this.history.length,Math.max(0,this.histIdx)+1)
      : Math.max(0,this.histIdx-1)
    if(next===0&&!this._savedDraft)this._savedDraft=this.draft
    this._switchHistEntry(next)
  }
  _formatHistPreviewLines(){
    const hp=this._histPreview
    if(!hp)return []
    const shown=hp.lines.slice(hp.offset,hp.offset+hp.cap)
    const endLine=Math.min(hp.lines.length,hp.offset+hp.cap)
    const head=clipDisplay(this.ink.muted(`  ⎿ 历史提问原文 · 第 ${hp.offset+1}–${endLine}/${hp.lines.length} 行（↑↓ 翻原文 · Enter 重发 · Esc 退回草稿）`),this.cols)
    const body=shown.map(l=>clipDisplay(this.ink.muted('  │ ')+l,this.cols))
    const more=hp.offset+hp.cap<hp.lines.length?`还有 ${hp.lines.length-(hp.offset+hp.cap)} 行未显示，按 ↓ 继续翻`:'已到最后；再按 ↓ 退回，或直接在输入框改字'
    const foot=clipDisplay(this.ink.muted(`  └ ${more}`),this.cols)
    return [head,...body,foot]
  }
  _dismissHistPreview(){
    if(!this._histPreview)return
    this._histPreview=null
    // 没动过字的翻看：直接退回按 ↑ 之前的草稿，不弄脏输入框；改过字则保留修改
    if(this.draft===this._histOrigDraft){
      this.draft=this._savedDraft||''
      this.cursor=this.draft.length
      this.histIdx=-1
      this._savedDraft=''
    }
    this.renderInput()
  }
  // 折叠标签列表：this.folds 为准，this.fold 同步指向最后一项以兼容旧读取点
  _allFolds(){
    const list=Array.isArray(this.folds)?this.folds.filter(f=>f&&f.tag):[]
    if(this.fold&&this.fold.tag&&!list.includes(this.fold))return [this.fold,...list]
    return list
  }
  _hasFolds(){return this._allFolds().length>0}
  _clearFolds(){this.folds=[];this.fold=null}
  _addFold(tag,text){
    const list=this._allFolds().concat({tag,text})
    this.folds=list;this.fold=list[list.length-1]
  }
  _dropFold(ref){
    this.folds=this._allFolds().filter(f=>f!==ref)
    this.fold=this.folds[this.folds.length-1]||null
  }
  // 从左到右按占位符实际位置展开，重复标签（同字数）也不会串文
  _expandFolds(d=this.draft){
    const pool=this._allFolds().slice()
    if(!pool.length)return d
    let out='',pos=0
    while(pos<d.length){
      let hit=null,hitIdx=-1
      for(const f of pool){
        const idx=d.indexOf(f.tag,pos)
        if(idx>=0&&(hitIdx<0||idx<hitIdx)){hit=f;hitIdx=idx}
      }
      if(!hit){out+=d.slice(pos);break}
      out+=d.slice(pos,hitIdx)+hit.text
      pos=hitIdx+hit.tag.length
      pool.splice(pool.indexOf(hit),1)
    }
    return out
  }
  // 非括号粘贴（ConPTY/右键粘贴常被拆成多个 data 块）：24ms 静默窗口合并后再一次性处理，避免半截折叠半截裸露与 O(N²) 重绘
  _looksLikePasteBurst(chunk){
    if(!chunk||chunk.includes(ESC))return false
    const nl=(chunk.match(/\n/g)||[]).length
    return nl>=2||(nl>=1&&chunk.length>=64)||chunk.length>=160
  }
  _feedBurst(chunk){
    this.burstBuf+=chunk
    if(this.burstBuf.length>2*1024*1024){this._flushBurst();return}
    if(this.burstTimer)clearTimeout(this.burstTimer)
    this.burstTimer=setTimeout(()=>{this.burstTimer=null;this._flushBurst()},24)
    this.burstTimer.unref?.()
  }
  _flushBurst(){
    if(this.burstTimer){clearTimeout(this.burstTimer);this.burstTimer=null}
    const raw=this.burstBuf
    this.burstBuf=''
    if(!raw||this.closed)return
    const text=raw.replace(/\r\n?/g,'\n').replace(/\n+$/,'')
    if(text)this._paste(text)
  }
  _paste(text){
    text=clean(text.replace(/\r\n?/g,'\n'))
    if(this.attachPath&&/^["']?(?:[a-z]:[\\/]|\.\.?[\\/])[^\n]+$/i.test(text))return this.attachPath(text)
    if(text.length>500||text.split('\n').length>6){
      const tag=copy.paste(Array.from(text).length)
      this._addFold(tag,text)
      this._insert(tag)
      return
    }
    if(!this.draft&&/^(?:"?[A-Za-z]:[\\/]|"?\.\.?[\\/])[^\n]+$/.test(text))text='/read '+text
    this._insert(text)
  }
  action(prefix){
    this.savedAction=saveEditor(this);this.draft=prefix;this.cursor=prefix.length;this._clearFolds();this.reference=null;this.renderInput()
  }
  _submit(){
    this._closePawDrawer(false)
    if(this.burstBuf)this._flushBurst()
    const s=this._expandFolds().trim()
    this._clearFolds()
    if(this.savedAction){const previous=this.savedAction;this.savedAction=null;Object.assign(this,previous);this.renderInput();this.emit('line',s);return}
    if(s){this.history.push(s);if(this.history.length>200)this.history.shift()}
    this.draft='';this.cursor=0;this.histIdx=-1
    this.renderInput()
    if(s)this.emit('line',s)
  }
  _onData(chunk){
    if(!this.ttty){
      const lines=((this.pendingLine||'')+chunk).split(/\r?\n/)
      this.pendingLine=lines.pop()
      for(const line of lines)if(!this.closed)this.emit('line',line)
      return
    }
    if(this.closed)return
    if(!this.ttty){this.emit('raw',chunk);return}
    if(this.modal){
      // 控制序列可能被拆成两块送达（\x1b[3 和 ~ 分开）：先并上再解析。原来模态分支直接解析，
      // 尾巴上的半个序列会被当成裸 Esc，于是“按 Delete 面板自己关了、什么都没删”。
      if(this.seqHold){chunk=this.seqHold+chunk;this.seqHold='';if(this.seqTimer){clearTimeout(this.seqTimer);this.seqTimer=null}}
      const pasted=chunk.includes('\x1b[200~')
      let data=pasted?chunk.replace(/\x1b\[20[01]~/g,'').replace(/[\r\n]+/g,' '):chunk
      const hold=this._csiTail(data)
      if(hold){
        this.seqHold=hold
        data=data.slice(0,data.length-hold.length)
        // 攥住的半个序列等下一块；真按 Esc 时也得尽快响应，所以只等 25ms——拆块的按键
        // 通常只差几毫秒，超过 25ms 还没下文就按“用户就是按了 Esc”处理。
        this.seqTimer=setTimeout(()=>{
          const rest=this.seqHold;this.seqHold='';this.seqTimer=null
          if(!rest||!this.modal||this.closed)return
          let j=0
          while(j<rest.length&&this.modal)j+=this._modalKey(rest,j)
          if(this.modal)this.renderInput()
        },25)
        this.seqTimer.unref?.()
      }
      let k=0
      while(k<data.length&&this.modal)k+=this._modalKey(data,k)
      return
    }
    if(this.pasteHold){chunk=this.pasteHold+chunk;this.pasteHold=''}
    if(this.seqHold&&!this.paste){chunk=this.seqHold+chunk;this.seqHold='';if(this.seqTimer){clearTimeout(this.seqTimer);this.seqTimer=null}}
    // 合并窗口内单独到达的回车：先冲刷粘贴内容再正常提交（防止粘贴后秒按回车没反应）
    if(!this.paste&&this.burstBuf&&(chunk==='\r'||chunk==='\r\n'||chunk==='\n'))this._flushBurst()
    // 非括号长粘贴跨块合并：纯文本块进缓冲，遇 ESC 控制序列或括号粘贴先冲刷再按正常按键处理
    if(!this.paste&&!chunk.includes(`${ESC}[200~`)&&(this.burstBuf? !chunk.includes(ESC):this._looksLikePasteBurst(chunk))){
      this._feedBurst(chunk)
      return
    }
    if(this.burstBuf)this._flushBurst()
    let i=0
    while(i<chunk.length){
      const ch=chunk.charCodeAt(i)
      if(this.paste){
        const end=chunk.indexOf(`${ESC}[201~`,i)
        if(end<0){
          const rest=chunk.slice(i)
          let hold=0
          for(const p of [ESC,`${ESC}[`,`${ESC}[2`,`${ESC}[20`,`${ESC}[201`])if(rest.endsWith(p))hold=p.length
          this.pasteBuf+=hold?rest.slice(0,rest.length-hold):rest
          this.pasteHold=hold?rest.slice(rest.length-hold):''
          break
        }
        this.pasteBuf+=chunk.slice(i,end)
        this._paste(this.pasteBuf);this.pasteBuf='';this.paste=false
        i=end+6;continue
      }
      if(this.panel&&ch!==3){i+=handlePanel(this,chunk,i);continue}
      if(this.quiz&&ch!==3){const used=this._quizKey(chunk,i);if(used){i+=used;continue}}
      if(ch===27&&this.savedAction&&chunk.length===i+1){Object.assign(this,this.savedAction);this.savedAction=null;this.renderInput();i++;continue}
      if(ch===7){this.emit('cardMenu');i++;continue}
      if(ch===2){this.emit('branch-pick');i++;continue} // Ctrl+B 打开回退分叉选择器（↑↓ 选一轮提问）
      if(ch===15){this.expanded=!this.expanded;this.renderInput();i++;continue}
      const menu=this.choices()
      if(ch===5&&this._hasFolds()){this.draft=this._expandFolds();this._clearFolds();this.cursor=this.draft.length;this.renderInput();i++;continue}
      if(ch===10&&this.menuSource){this._insert('\n');i++;continue}
      if(menu&&!this.reading){
        if(chunk.startsWith(`${ESC}[A`,i)||chunk.startsWith(`${ESC}[B`,i)){
          menu.move(chunk[i+2]==='A'?-1:1);this.renderInput();i+=3;continue
        }
        if(ch===27&&chunk.length===i+1){menu.hidden=true;this.renderInput();i++;continue}
        if(ch===9||(ch===13&&!menu.items.some(x=>x.value===this.draft))){
          const value=menu.items[menu.index].value
          this.draft=value+(value.startsWith('@')?' ':'');this.cursor=this.draft.length
          menu.query=this.draft;menu.hidden=true;this.renderInput();i++;continue
        }
      }
      if(ch===0x1b){
        // 跨块被切断的半截 CSI 序列或孤立 ESC（如 \x1b 与 [20 分开发送）暂存 25ms，拼回完整序列再解析；超时才丢弃
        if(/^\x1b\[[0-9;?<]*$/.test(chunk.slice(i))||chunk.slice(i)===ESC){
          this.seqHold=chunk.slice(i)
          if(this.seqTimer)clearTimeout(this.seqTimer)
          // 25ms 内没拼成 CSI 序列 = 孤立 Esc（modal/quiz/panel/menu 的 Esc 都在前面消费掉了），
          // 交给宿主做「强制截止当前输出」；半截 CSI 仍按原语义丢弃
          this.seqTimer=setTimeout(()=>{
            this.seqTimer=null
            const held=this.seqHold;this.seqHold=''
            if(held===ESC){
              if(this._pawOpen)this._closePawDrawer()
              else if(this._histPreview)this._dismissHistPreview()
              else this.emit('stop-output')
            }
          },25)
          this.seqTimer.unref?.()
          break
        }
        const mouse=/^\x1b\[<(\d+);\d+;\d+([Mm])/.exec(chunk.slice(i))
        if(mouse){
          const button=Number(mouse[1])
          if(mouse[2]==='M'&&(button===64||button===65))this._navigate(button===64?'up':'down')
          i+=mouse[0].length;continue
        }
        if(chunk.startsWith(`${ESC}[200~`,i)){this.paste=true;this.pasteBuf='';i+=6;continue}
        const seq=/^\x1b\[([0-9;?]*)([A-Za-z~])/.exec(chunk.slice(i))
        if(seq){
          const [all,nums,fin]=seq;i+=all.length
          const n=Number(nums.split(';')[0])||1
          const arr=Array.from(this.draft),idx=Array.from(this.draft.slice(0,this.cursor)).length
          if(fin==='~'&&(nums==='5'||nums==='6')){this._navigate(nums==='5'?'up':'down');continue}
          if(this.reading&&(fin==='F'||(fin==='~'&&['4','8'].includes(nums)))){this._navigate('end');continue}
          if(this._pawOpen&&['C','D'].includes(fin)&&this._pawMarks[this._pawSel]?.labelObj.inspirations?.length){
            this._pawExpanded=fin==='C';this.renderInput();continue
          }
          if(fin==='A'||fin==='B'){
            this._histArrow(fin)
          }else if(fin==='C')this.cursor=arr.slice(0,Math.min(arr.length,idx+n)).join('').length,this.renderInput()
          else if(fin==='D')this.cursor=arr.slice(0,Math.max(0,idx-n)).join('').length,this.renderInput()
          else if(fin==='H'){this.cursor=0;this.renderInput()}
          else if(fin==='F'){this.cursor=this.draft.length;this.renderInput()}
          else if(fin==='~'&&nums==='3'){
            const hit=this._allFolds().find(f=>this.draft.startsWith(f.tag,this.cursor))
            if(hit){this.draft=this.draft.slice(0,this.cursor)+this.draft.slice(this.cursor+hit.tag.length);this._dropFold(hit)}
            else {arr.splice(idx,1);this.draft=arr.join('')}
            this.renderInput()
          }
          continue
        }
        i++;continue
      }
      if(ch===14&&(this.live.size||this.recent.size)){const ids=[...this.live.keys(),...Array.from(this.recent.keys()).reverse()];this.selected=ids[(ids.indexOf(this.selected)+1)%ids.length];this.renderInput();i++;continue}
      if(ch===18){const b=this.live.get(this.selected)||this.recent.get(this.selected);if(b){const quote=b.quote();this.reference={id:b.id,actor:b.actor,quote};this._insert(quote)}i++;continue}
      if(ch===0x03){this.emit('interrupt');i++;continue}
      if(ch===0x04){if(!this.draft)this.close();i++;continue}
      if(ch===0x7f||ch===0x08){
        if(this._pawOpen)this._closePawDrawer(false)
        const hit=this._allFolds().find(f=>this.cursor>=f.tag.length&&this.draft.slice(this.cursor-f.tag.length,this.cursor)===f.tag)
        if(hit){
          this.draft=this.draft.slice(0,this.cursor-hit.tag.length)+this.draft.slice(this.cursor)
          this.cursor-=hit.tag.length;this._dropFold(hit);this.renderInput()
          i++;continue
        }
        const arr=Array.from(this.draft),idx=Array.from(this.draft.slice(0,this.cursor)).length
        if(idx>0){arr.splice(idx-1,1);this.draft=arr.join('');this.cursor=arr.slice(0,idx-1).join('').length;this.renderInput()}
        i++;continue
      }
      if(ch===0x15){this.draft=this.draft.slice(this.cursor);this.cursor=0;this.renderInput();i++;continue}
      if(ch===0x0b){this.draft=this.draft.slice(0,this.cursor);this.renderInput();i++;continue}
      if(ch===0x17){
        const head=this.draft.slice(0,this.cursor).replace(/\s*\S+\s*$/,'');this.draft=head+this.draft.slice(this.cursor);this.cursor=head.length;this.renderInput();i++;continue
      }
      if(ch===0x01){this.cursor=0;this.renderInput();i++;continue}
      if(ch===0x05){this.cursor=this.draft.length;this.renderInput();i++;continue}
      if(ch===0x09){
        const hits=this.completer?this.completer(this.draft)?.[0]:null
        if(hits?.length===1)this._insert(hits[0].slice(this.draft.length))
        else this._tabPawMark()
        i++;continue
      }
      if(ch===0x0d){this._submit();i+=chunk.startsWith('\r\n',i)?2:1;continue}
      if(ch===0x0a){this._insert('\n');i++;continue}
      if(ch<0x20){i++;continue}
      // 空格开合：猫爪印抽屉开着时按空格收回去；抽屉没开时照常打空格，绝不耽误打字
      if(ch===0x20&&this._pawOpen){this._closePawDrawer();i++;continue}
      let j=i
      while(j<chunk.length&&chunk.charCodeAt(j)>=0x20&&chunk.charCodeAt(j)!==0x7f)j++
      this._insert(chunk.slice(i,j));i=j
    }
  }
  // 结束当前流式块：publish=true 时把未定稿内容一次性写入历史（出错/中断保底），false 直接丢弃（随后由正式消息接手）
  _finishBlock(publish=false){
    this._cancelFrame()
    const b=this.block
    if(!b){this._lastFrame=null;this._clearDynamic();return null}
    this._lastFrame=null
    this.block=null;b.rows=0
    this.streamers.delete(b.key)
    this._clearDynamic()
    if(publish){
      const actor=b.lines[0]?.actor||'加菲猫'
      const text=b.lines.map(l=>l.text).join('\n')
      if(text){
        const raw=`● ${actor}\n  ${text}`
        const out=this._formatMessage(raw)
        this._recordTranscript({kind:'msg',raw,chars:raw.length})
        if(out.length)this._appendLines(out)
        this.viewport.append(clean(text))
      }
    }
    return b
  }
  _commitBlock(){return this._finishBlock(false)}
  message(text,{suppress=false,ai=false}={}){
    if(suppress)return
    if(!this.ttty){this._write(clean(text)+'\n');return}
    this._finishBlock(false)
    this._publish(text,undefined,ai)
    this.renderInput()
  }
  progress(text,key='task'){
    if(!this.ttty||this.cutoff)return
    if(this.block?.key===key){
      this.block.progress=clean(text);this.renderInput()
    }else{
      // 预览块不落历史：正式消息由 message()/_publish 唯一出口定稿，这里只丢弃旧预览
      this._finishBlock(false)
      this.block={key,progress:clean(text),lines:[],rendered:'',rows:0}
      this.renderInput()
    }
  }
  clearProgress(key='task'){
    if(!this.ttty)return
    if(this.block&&key&&this.block.key!==key)return
    this._finishBlock(false)
    this.renderInput()
  }
  // 新任务开始时解除截止闸门（run() 开头调用）。
  // 先丢预览块再重画：若先 _flushFrame(true) 把长预览画出来，动态区撑满会触发
  // _scrollCommitted，把已定稿的聊天历史整片顶出可视区（回显端上就是「之前说的话全消失」）。
  resetStreams(){
    this.cutoff=false;this._cancelFrame();this._finishBlock(false)
    this.streamTexts.clear();this.streamers.clear()
    this.renderInput()
  }
  // 强制截止：中止后连迟到的 delta 一起挡住，直到 resetStreams() 开新任务
  cutoffOutput(){this.resetStreams();this.cutoff=true;this.renderInput()}
  // 流式预览：动态区只展示原文尾部，定稿由正式消息出口按完整 Markdown 渲染一次
  stream(room,actor,body,key=null){
    if(!body||!this.ttty||this.cutoff)return
    const k=key||`${room}|${actor}`
    if(this.block?.key===k&&(this.block.units||0)+body.length>262144)this._finishBlock(true)
    if(this.block?.key!==k){
      // 换 key 只结束上一段预览，不把预览内容定稿进主屏，否则每次切换都多刷一整块
      this._finishBlock(false)
      this.block={key:k,units:0,progress:'',lines:[],rows:0}
    }
    const b=this.block
    b.units=(b.units||0)+body.length
    const line=b.lines.find(x=>x.actor===actor)
    if(line)line.text+=body
    else b.lines.push({actor,text:body})
    b._tailVer=(b._tailVer||0)+1
    b._tail=(b._tail||'')+body
    if(b._tail.length>131072)b._tail=b._tail.slice(-65536)
    if(!this.frame&&!this.drainHandler)this.frame=setTimeout(()=>this._flushFrame(),16)
  }
  // 正式消息现在是唯一落历史的出口，不再对最终消息做摘要去重
  suppressDuplicate(){return false}
  close(){
    if(this.closed)return
    this._flushFrame(true)
    if(this.ttty)this._write(`${OUT}?2004l`)
    clearTimeout(this.liveFrame)
    clearTimeout(this.burstTimer);this.burstTimer=null;this.burstBuf=''
    clearTimeout(this.seqTimer);this.seqTimer=null
    this.seqHold='';this.pasteHold=''
    this.closed=true
    clearTimeout(this.resizeTimer)
    clearInterval(this._timer)
    if(this.runTimer){clearInterval(this.runTimer);this.runTimer=null}
    process.off('SIGWINCH',this._onWinch)
    this.input.off('data',this._onData)
    if(this.ttty){
      this.input.setRawMode(false)
      this.input.pause?.()
    }
    this.emit('close')
  }
}

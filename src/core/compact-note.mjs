// 压缩这件事在终端上只占一行：说清发生了什么，别抒情。
// 这些函数只产「文字 + 语气」，颜色和宽度由 terminal 那边上。
// 独立成文件是为了能离线测：不拉 node-pty、不进终端也能断言每一句话。

// 字符显示宽度：CJK / 全角算 2，ANSI 转义不算，组合符不算。
function charWidth(cp){
  if(cp<32||(cp>=0x7f&&cp<0xa0))return 0
  if(cp>=0x1100&&(
    (cp<=0x115f)||cp===0x2329||cp===0x232a||
    (cp>=0x2e80&&cp<=0xa4cf&&cp!==0x303f)||
    (cp>=0xac00&&cp<=0xd7a3)||(cp>=0xf900&&cp<=0xfaff)||
    (cp>=0xfe10&&cp<=0xfe19)||(cp>=0xfe30&&cp<=0xfe6f)||
    (cp>=0xff00&&cp<=0xff60)||(cp>=0xffe0&&cp<=0xffe6)||
    (cp>=0x1f300&&cp<=0x1f64f)||(cp>=0x1f900&&cp<=0x1f9ff)||
    (cp>=0x20000&&cp<=0x3fffd)
  ))return 2
  return 1
}
export function textWidth(s){
  let w=0
  for(const c of String(s).replace(/\x1b\[[0-9;]*m/g,''))w+=charWidth(c.codePointAt(0))
  return w
}

// 118420 → 118k；860 → 860；1234567 → 1.2M。压缩前后放一行，两位有效就够看。
export function humanTokens(n){
  const v=Math.max(0,Math.round(Number(n)||0))
  if(v>=1000000)return (v/1000000).toFixed(v>=10000000?0:1).replace(/\.0$/,'')+'M'
  if(v>=10000)return Math.round(v/1000)+'k'
  if(v>=1000)return (v/1000).toFixed(1).replace(/\.0$/,'')+'k'
  return String(v)
}

// 状态行里的一格：压缩 62%
export function compactBadge(pct){
  const v=Number(pct)
  if(!Number.isFinite(v)||v<0)return ''
  return '压缩 '+Math.round(v)+'%'
}

// 一条压缩要说什么。返回 {tone, text} 或 null（不该出就别出）。
// plan 就是 src/context.mjs 里 buildContext() 造的那个。
export function compactNote(plan,{state=''}={}){
  if(!plan||typeof plan!=='object')return null
  if(plan.error){
    return {tone:'bad',text:'捏不动：'+shortErr(plan.error)}
  }
  if(state==='summarizing')return {tone:'muted',text:'丢得有点多，我拿摘要补一下'}
  if(state==='summarized'){
    const chars=Number(plan.summaryChars)||0
    return {tone:'muted',text:'摘要补上了，'+humanTokens(plan.droppedTokens||0)+' 字的旧账压成 '+humanTokens(chars)+' 字'}
  }
  if(state==='summary-failed')return null // 摘要失败不吵你，只记在 /yasuo log 里
  if(plan.compressed){
    const before=Number(plan.beforeTokens)||0,after=Number(plan.afterTokens)||0
    const dropped=Array.isArray(plan.dropped)?plan.dropped.length:0
    const pct=before>0?Math.max(0,Math.round((1-after/before)*100)):0
    return {tone:'muted',text:`捏完了，${humanTokens(before)} → ${humanTokens(after)}（丢 ${dropped} 条旧消息，省 ${pct}%）`}
  }
  if(plan.triggered)return {tone:'warn',text:'到水位了，可没啥好丢的，先这么跑'}
  return null
}

// 失败必须给第二行可执行动作，报错不带办法等于没报。
export function overflowNote(err){
  const msg=shortErr(err&&err.message?err.message:err)
  return {
    tone:'bad',
    lines:[
      '捏不动：'+msg,
      '  要么把这轮引用的东西缩小，要么 /settings set windowTokens 调大窗口',
    ],
  }
}

function shortErr(e){
  const s=String(e||'').replace(/\s+/g,' ').trim()
  // 按显示宽度截，不按字符数：中文一字占两位，按字符截会糊一屏
  let out='',w=0
  for(const c of s){
    const cw=charWidth(c.codePointAt(0))
    if(w+cw>72)return out+'…'
    out+=c;w+=cw
  }
  return out
}

// 左右横线 + 中间一句。宽度按窗口算，窄到放不下就只给字，别硬塞横线。
// 分段返回是为了让 terminal 能分别上色：横线暗、文字按语气。
export function separatorParts({text='',cols=80,icon='◇'}={}){
  const label=icon?`${icon} ${text}`:String(text||'')
  const w=textWidth(label)
  const inner=Math.floor(Number(cols)||80)-w-2
  if(inner<6)return {left:'',label,right:'',narrow:true}
  const left=Math.floor(inner/2),right=inner-left
  return {left:'─'.repeat(left),label,right:'─'.repeat(right),narrow:false}
}
export function separatorText(o={}){
  const p=separatorParts(o)
  return p.narrow?p.label:(p.left+' '+p.label+' '+p.right)
}

// 第一次压缩才教一句「细节去哪看」，之后不许再念。
export function firstTimeHint(seen=false){
  return seen?'':'第一次压完，水位数在下面那行；想看丢了什么、怎么改，敲 /yasuo log'
}

// /yasuo log 的一行：什么时候、多少 → 多少、丢了什么、自动还是手动。
export function logLine(row){
  const at=row&&row.at?new Date(row.at):null
  const hh=at?String(at.getHours()).padStart(2,'0')+':'+String(at.getMinutes()).padStart(2,'0'):'--:--'
  const before=humanTokens(row?.beforeTokens),after=humanTokens(row?.afterTokens)
  const how=row?.source==='yasuo'?'手动':'自动'
  const cut=before!==after?`${before} → ${after}`:`${before}（没压动）`
  const extra=Number(row?.summaryChars)>0?` · 摘要 ${humanTokens(row.summaryChars)} 字`:''
  return `${hh}  ${cut}  · ${how}${extra}`
}

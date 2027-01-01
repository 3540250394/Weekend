// src/lanes.mjs — 车道板：把并行任务画成一屏几行的“车道”，不画卡片、不画框。
// 只算纯文本与切段（segments），上色由 terminal.mjs 决定；本文件不认识 ANSI。
const WIDE=/[ᄀ-ᅟ⺀-鿿가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{1F000}-\u{1FAFF}]/u
export function strWidth(s){let w=0;for(const ch of String(s??''))w+=WIDE.test(ch)?2:1;return w}
export function cutTo(s,width){
 const str=String(s??'')
 if(width<=0)return ''
 if(strWidth(str)<=width)return str
 let out='',w=0
 for(const ch of str){const cw=WIDE.test(ch)?2:1;if(w+cw>Math.max(0,width-1)){out+='…';break}out+=ch;w+=cw}
 return out
}
export const padTo=(s,width)=>{const str=cutTo(s,width);return str+' '.repeat(Math.max(0,width-strWidth(str)))}

export const LANE_WORD=Object.freeze({queued:'还没轮到',running:'开工',done:'办完了',failed:'没翻到',killed:'我不干了'})

const fmt=ms=>{if(!Number.isFinite(ms)||ms<0)return '--:--';const s=Math.floor(ms/1000);return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`}

// 车道 → 一屏的行数上限。超过就压成一行“还有 n 条”，不滚动：位置稳定，眼睛才不累。
export function boardRows(lanes=[],{cols=100,max=5,focus=null,now=Date.now()}={}){
 const list=(lanes||[]).filter(Boolean)
 const show=list.slice(0,max)
 const rows=show.map((l,i)=>{
  const running=l.state==='running'
  const blocked=l.state==='failed'||l.state==='killed'
  const mark=blocked?'!':(l.state==='done'?'·':(focus!=null&&i===focus?'›':' '))
  const spent=l.startedAt?(l.endedAt??now)-l.startedAt:null
  const text=String(l.action||LANE_WORD[l.state]||'')
  const narrow=cols<64
  const name=narrow?'':(l.name||l.id||'')
  return {i,id:l.id,mark,no:'#'+String(i+1).padStart(2,'0'),name,
   action:narrow||cols<46?'':text,short:text,time:fmt(spent),
   attempt:l.attempt?`${l.attempt}/2`:'',state:LANE_WORD[l.state]||'',
   cls:blocked?'block':(l.state==='done'?'dim':(running?'on':''))}
 })
 return {rows,hidden:Math.max(0,list.length-show.length),total:list.length}
}

// 纯文本版（非 TTY / 测试用）：列宽按屏幕宽度自适应，窄屏只留“谁在干什么”。
export function boardLines(lanes=[],{cols=100,max=5,focus=null,now=Date.now()}={}){
 const {rows,hidden}=boardRows(lanes,{cols,max,focus,now})
 const out=rows.map(r=>{
  if(cols<46)return `${r.mark} ${cutTo(r.short,Math.max(6,cols-6))}`.trimEnd()
  if(cols<64)return `${r.mark} ${r.no} ${cutTo(r.short,Math.max(8,cols-18))} ${r.time}`.trimEnd()
  const head=`${r.mark} ${r.no} ${padTo(r.name,10)}`
  const tail=`${r.time}  ${r.attempt}`
  const mid=Math.max(8,cols-strWidth(head)-strWidth(tail)-2)
  return `${head}${padTo(r.action||r.state,mid)}${tail}`.trimEnd()
 })
 if(hidden)out.push(`… 还有 ${hidden} 条在排队`)
 return out
}

export const laneLine=lanes=>`${lanes.filter(l=>l.state==='running').length} 在跑 · ${lanes.filter(l=>l.state==='done').length} 办完 · ${lanes.filter(l=>l.state==='queued').length} 排队`

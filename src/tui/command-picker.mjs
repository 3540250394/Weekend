import {pickerCommands} from '../cli/command-registry.mjs'
// 候选数据源：命令/别名/标签由 src/registry.mjs 单一动作表生成；终端接管上下键、Tab、Esc。
export function options(text,{members=[],rooms=[],model=false,dev=true,commands=null}={}){
 if(!/^[\/@#][^\s]*$/u.test(text))return []
 const prefix=text[0], q=text.slice(1).toLowerCase()
 const cmds=commands||pickerCommands({dev:dev||true,model})
 const items=prefix==='/'?Object.entries(cmds):
  (prefix==='@'?members:rooms).map(name=>[name,prefix==='@'?'点名':'进入群聊'])
 return items.filter(([key,label])=>key.toLowerCase().startsWith(q)||String(label).includes(q)).map(([key,label])=>({value:prefix+key,label}))
}
const wide=s=>Array.from(String(s)).reduce((n,c)=>n+(c.codePointAt(0)>255?2:1),0)
const clip=(s,max)=>{
 if(wide(s)<=max)return s
 let out='',w=0
 for(const c of s){const cw=c.codePointAt(0)>255?2:1;if(w+cw>max-1)break;out+=c;w+=cw}
 return out+'…'
}
export class Picker {
 index=0
 update(draft,source){
  if(draft!==this.query){this.query=draft;this.index=0;this.hidden=false}
  this.items=this.hidden?[]:options(draft,source)
  if(this.index>=this.items.length)this.index=0
 }
 move(delta){this.index=(this.index+delta+this.items.length)%this.items.length}
 // 菜单的排版规矩（改自 vue-designer 的邻近性 + 对齐两条）：
 //   1. 中文名是第一列，命令是第二列的暗灰 —— 先让人看懂“这是干嘛的”，再告诉他敲什么。
 //   2. 中文名按最宽的那条补齐，命令就自然竖着对齐，不再参差。
 //   3. 一次只露 3 条，条与条之间留空行：Windows 终端的中文行高常常比字形小，
 //      四条挤在一起会上下叠字，那才是“看着眼花”的真凶。空一行就再也叠不上。
 // 返回纯文本 + 着色所需的两条信息（value / on）：上色由 terminal 在按列宽裁剪之后做，
 // 否则 ANSI 会被当成可见字符算进宽度。
 rows(cols=120,count=3){
  const total=this.items.length
  if(!total)return []
  const show=Math.max(1,Math.min(count,total))
  const from=Math.max(0,Math.min(this.index-Math.floor(show/2),total-show))
  const part=this.items.slice(from,from+show)
  const lw=Math.max(...part.map(x=>wide(x.label)))
  const cw=Math.max(...part.map(x=>wide(x.value)))
  const room=Math.max(6,cols-2)
  const capLabel=Math.max(4,Math.min(lw,room-cw-4))
  return part.map(({value,label},i)=>{
   const on=from+i===this.index
   const shown=clip(label,capLabel)
   const namePad=' '.repeat(Math.max(2,lw-wide(shown)+2))
   const cmdPad=' '.repeat(Math.max(0,cw-wide(value)))
   // 命令左对齐（斜杠那一列对齐），不右对齐：右对齐看着稳，但斜杠错位，扫读时会跳。
   return {text:`${on?'›':' '} ${shown}${namePad}${value}${cmdPad}`,value,on,label:shown}
  })
 }
}

import {pickerCommands} from './src/registry.mjs'
// 候选数据源：命令/别名/标签由 src/registry.mjs 单一动作表生成；终端接管上下键、Tab、Esc。
export function options(text,{members=[],rooms=[],model=false,dev=true,commands=null}={}){
 if(!/^[\/@#][^\s]*$/u.test(text))return []
 const prefix=text[0], q=text.slice(1).toLowerCase()
 const cmds=commands||pickerCommands({dev:dev||true,model})
 const items=prefix==='/'?Object.entries(cmds):
  (prefix==='@'?members:rooms).map(name=>[name,prefix==='@'?'点名':'进入群聊'])
 return items.filter(([key,label])=>key.toLowerCase().startsWith(q)||String(label).includes(q)).map(([key,label])=>({value:prefix+key,label}))
}
export class Picker {
 index=0
 update(draft,source){
  if(draft!==this.query){this.query=draft;this.index=0;this.hidden=false}
  this.items=this.hidden?[]:options(draft,source)
  if(this.index>=this.items.length)this.index=0
 }
 move(delta){this.index=(this.index+delta+this.items.length)%this.items.length}
 rows(){const n=Math.max(0,this.index-2);return this.items.slice(n,n+4).map(({value,label},i)=>`${n+i===this.index?'›':' '} ${value}  ${label}`)}
}

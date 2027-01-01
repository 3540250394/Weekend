// 指令帮助的排版层：把「名字 + 参数 + 一句话说明」排成对齐的卡片，
// 而不是把一串句子直接丢进正文让 Markdown 折成一坨。
// 终端里所有 /xxx 无参求助都走这里，输出用 ```text 包住，保住缩进和列对齐。

const WIDE=/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/
const ANSI=/\x1b\[[0-9;]*m/g
export const width=s=>Array.from(String(s).replace(ANSI,'')).reduce((n,c)=>n+(WIDE.test(c)?2:1),0)
const pad=(s,w)=>{const d=w-width(s);return d>0?s+' '.repeat(d):s}
// 行尾不该出现的标点：宁可多挤一格，也别让「，」「）」孤零零落到下一行开头
const NO_HEAD='，。；：、）」』%！？…,.;:)!?'
const NO_TAIL='（「『('
// 断行以「词」为单位：连续的英文/数字/路径算一个词，不许从中间劈开（别再把 swarm 拆成 swar m）；
// 中文没有空格，按字断，但句读标点不吃行首。
const TOKEN=/[A-Za-z0-9_@:/\\~.*—+-]+|\s+|[\s\S]/g
export function wrap(text,max){
 const t=String(text??'').replace(/\s+/g,' ').trim()
 if(!t)return ['']
 if(max<8)max=8
 const tokens=t.match(TOKEN)??[]
 const out=[]
 let line=''
 const flush=()=>{if(line.trim())out.push(line);line=''}
 for(let tk of tokens){
  if(!tk)continue
  if(/^\s+$/.test(tk)){
   if(width(line)+1<=max)line+=' '
   else flush()
   continue
  }
  // 一个词本身就超宽（比如一长串参数）：只能硬切，总比顶出屏幕好
  let guard=0
  while(width(tk)>max&&guard++<8){
   const cut=breakAt(tk,max)
   if(cut.head)out.push((line+cut.head).trim())
   line='';tk=cut.tail
  }
  if(!tk)continue
  if(width(line)+width(tk)<=max){line+=tk;continue}
  // 下一个字是收尾标点，让它挤在本行，不许落到下一行开头
  if(NO_HEAD.includes(tk[0])){line+=tk;continue}
  // 本行最后是开括号/开引号，把它一起带到下一行去配对
  if(line&&NO_TAIL.includes(line.slice(-1))){
   const keep=line.slice(-1);line=line.slice(0,-1);flush();line=keep+tk;continue
  }
  flush();line=tk
 }
 flush()
 return out.length?out:[t]
}
function breakAt(tk,max){
 let head='',w=0
 for(const c of tk){
  const cw=WIDE.test(c)?2:1
  if(w+cw>max)break
  head+=c;w+=cw
 }
 return {head,tail:tk.slice(head.length)}
}

export function fence(lines){
 return ['```text',...lines,'```'].join('\n')
}

// 单条指令的卡片：第一行 名字 + 参数 + 干嘛用的，下面挂「用法 / 说明」，
// 再往下可以塞业务状态（rows 是 [标签, 内容] 数组，比如车道在不在跑）。
export function commandCard(action,{cols=96,rows=[],extra=[]}={}){
 if(!action)return fence(['（这条指令没登记，喵）'])
 const name='/'+action.cmds[0]
 const head=name+(action.args?'  '+action.args:'')
 const lines=[`${head}   ${action.label}`, '']
 // 标签栏按最长的那个标签算宽，最少 10 格、最多不超过屏幕三分之一，
 // 这样「三种车道」这种长标签也不会把内容顶掉对齐。
 const labels=['用法','说明',...rows.map(r=>r[0])]
 const col=Math.min(Math.max(10,...labels.map(l=>width(l)+4)),Math.max(10,Math.floor(cols/3)))
 const rowi=(k,v)=>{
  const body=wrap(v,Math.max(16,cols-col-2))
  lines.push(pad('  '+k,col)+body[0])
  for(const more of body.slice(1))lines.push(' '.repeat(col)+more)
 }
 rowi('用法',name+(action.args?' '+action.args:''))
 if(action.help)rowi('说明',action.help)
 for(const [k,v] of rows)if(v)rowi(k,v)
 if(extra.length)lines.push('',...extra.map(s=>'  '+s))
 return fence(lines)
}

// 全量帮助：按分组排列，一行一条，放不下就把说明折到下一行并对齐到名字右边。
// 名字栏只放 /cmd —— 参数越长越别往栏里塞，塞进去就会把整张表顶歪，
// 参数的用法本来就写在说明里。
export function commandGrid(actions,{cols=96}={}){
 const list=actions
 const names=list.map(a=>'/'+a.cmds[0])
 let nameW=Math.max(...names.map(width),4)
 const cap=Math.min(Math.max(14,Math.floor(cols*0.24)),22)
 nameW=Math.min(nameW,cap)
 const lines=[]
 const groups=[]
 for(const a of list){
  if(!groups.some(g=>g[0]===a.group))groups.push([a.group,[]])
  groups.find(g=>g[0]===a.group)[1].push(a)
 }
 for(const [group,items] of groups){
  if(!items.length)continue
  if(lines.length)lines.push('')
  const head=`── ${group} `
  const ruleW=Math.max(width(head),Math.min(cols,64)-1)
  lines.push(head+'─'.repeat(Math.max(0,ruleW-width(head))))
  for(let i=0;i<items.length;i++){
   const a=items[i],name='/'+a.cmds[0]
   const room=Math.max(16,cols-nameW-6)
   // 一行一件事：menu 只给短标签，长说明留给「打这条命令本身」时的卡片。
   // 之前把整段 help 塞进表格，64 列下每条占四行，扫都扫不动。
   const body=wrap(a.label,room)
   lines.push('  '+pad(name,nameW)+'  '+body[0])
   for(const more of body.slice(1))lines.push('  '+' '.repeat(nameW)+'  '+more)
  }
 }
 return lines
}

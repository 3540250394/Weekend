// 编辑工具的差异卡片：纯函数，行级差异 + 代码着色 token；终端只负责上色与截断。
// 与「编辑 <路径> +N -M」+ 高亮 +/- 行的显示对应，不含任何终端状态。
const MAX_DIFF_ROWS=200   // LCS 行数上限，超了退化为全删全增
const KEYWORDS=new Set(['function','const','let','var','return','if','else','for','while','await','async','class','new','typeof','instanceof','import','export','from','try','catch','throw','break','continue','switch','case','default','null','undefined','true','false','this','of','in','delete','void','yield','static','extends','super'])

export function splitLines(s){const v=String(s??'');return v?v.replace(/\r\n/g,'\n').split('\n'):[]}

// 行级 LCS：返回 [{sign:'+'|'-'|' ',text}]，' ' 为未改动的上下文行。
export function diffLines(oldText,newText,{max=MAX_DIFF_ROWS}={}){
 const a=splitLines(oldText),b=splitLines(newText)
 if(a.length>max||b.length>max)return [...a.map(text=>({sign:'-',text})),...b.map(text=>({sign:'+',text}))]
 const n=a.length,m=b.length
 const dp=Array.from({length:n+1},()=>new Uint16Array(m+1))
 for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)
  dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1])
 const out=[]
 let i=0,j=0
 while(i<n&&j<m){
  if(a[i]===b[j]){out.push({sign:' ',text:a[i]});i++;j++}
  else if(dp[i+1][j]>=dp[i][j+1]){out.push({sign:'-',text:a[i]});i++}
  else {out.push({sign:'+',text:b[j]});j++}
 }
 while(i<n)out.push({sign:'-',text:a[i++]})
 while(j<m)out.push({sign:'+',text:b[j++]})
 return out
}

// 只留 +/- 行（卡片不显示上下文），统计仍是全量。
export function editCard({path='',oldText='',newText='',max=12}={}){
 const changed=diffLines(oldText,newText).filter(r=>r.sign!==' ')
 const lim=Math.max(0,Math.trunc(Number(max)||0))
 return {
  path:String(path||''),
  add:changed.filter(r=>r.sign==='+').length,
  del:changed.filter(r=>r.sign==='-').length,
  rows:changed.slice(0,lim).map(r=>({sign:r.sign,tokens:tokenizeCode(r.text)})),
  more:Math.max(0,changed.length-lim)
 }
}

// 极简 JS/MJS 着色分词：注释、字符串、关键字、数字，其余为普通文本。
export function tokenizeCode(line){
 const s=String(line??''),out=[]
 let i=0,buf=''
 const push=(t,v)=>{if(v)out.push({t,v})}
 const flush=()=>{if(buf){push('text',buf);buf=''}}
 while(i<s.length){
  const c=s[i]
  if(c==='/'&&s[i+1]==='/'){flush();push('comment',s.slice(i));break}
  if(c==='"'||c==="'"||c==='`'){
   flush()
   const q=c
   let j=i+1
   while(j<s.length){if(s[j]==='\\'){j+=2;continue}if(s[j]===q){j++;break}j++}
   push('string',s.slice(i,j));i=j;continue
  }
  if(/[A-Za-z_$]/.test(c)){
   flush()
   let j=i+1
   while(j<s.length&&/[A-Za-z0-9_$]/.test(s[j]))j++
   const w=s.slice(i,j)
   push(KEYWORDS.has(w)?'keyword':'text',w);i=j;continue
  }
  if(/[0-9]/.test(c)){
   flush()
   let j=i+1
   while(j<s.length&&/[0-9.]/.test(s[j]))j++
   push('number',s.slice(i,j));i=j;continue
  }
  buf+=c;i++
 }
 flush()
 return out
}

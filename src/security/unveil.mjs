import {readFileSync,writeFileSync,renameSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
const cues=[['纠正',/不是这个意思|你理解错|我说的是|你又把/,'先对照用户原话，修正误读，只改受影响的部分。'],['目标',/我要的是|我真正想|我在意的是/,'区分要保住的结果与可替换的方法。'],['反常',/明明|可是|反而|说反了/,'对照前后判断，找出改变结论的条件；区分条件变化和自相矛盾。']]
export function unveil(prompt,history=[],home){
 const text=String(prompt).trim(), explicit=/^(?:请|帮我|请帮我)?解蔽(?:一下)?(?:[，。！：:！？?\s]|$)/.test(text)&&!/^解蔽(?:是什么|的|怎么)/.test(text)
 const hit=cues.find(([,re])=>re.test(text))
 const file=home&&join(home,'解蔽.md')
 function counts(){let data='';try{data=readFileSync(file,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}return cues.map(([key])=>Number(data.match(new RegExp('^- '+key+' ×(\\d+)','m'))?.[1]||0))}
 const n=file?counts():[0,0,0]
 const prior=history.filter(m=>m.role==='user'&&!m.tool&&!m.tool_call_id&&typeof m.content==='string'&&!m.content.trim().startsWith('{'))
 const focus=explicit||hit?prior.filter((m,i)=>i===0||i===prior.length-1||cues.some(([,re])=>re.test(m.content))).slice(-5):[]
 const advice=hit&&n[cues.indexOf(hit)]?hit[2]:''
 const rule=explicit?readFileSync(new URL('../../解蔽.md',import.meta.url),'utf8'):'遇到矛盾或纠正时，先找最早偏离目标的判断，按新证据局部修正。不要强行反驳；普通任务直接做。'
 let closed=false
 return {explicit,guide:rule+'\n'+advice+'\n只引用实际用户原话。缺证据不猜。不要递归反思或输出内部推理。',history:history.map(m=>focus.includes(m)?{...m,fixed:true}:m),finish(){
  if(closed||!file||!hit)return false
  closed=true;mkdirSync(home,{recursive:true});const next=counts();next[cues.indexOf(hit)]++
  const tmp=file+'.'+randomUUID();writeFileSync(tmp,'# 解蔽 · 线索命中记录（不是用户事实）\n'+cues.map(([k,,v],i)=>next[i]?`- ${k} ×${next[i]}：${v}`:'').filter(Boolean).join('\n')+'\n',{flag:'wx'});renameSync(tmp,file);return true
 }}
}

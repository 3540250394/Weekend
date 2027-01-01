import {open} from 'node:fs/promises'
import {setTimeout as wait} from 'node:timers/promises'
export async function scan(file,job,signal,checkpoint,{emit,progress}){
 const f=await open(file,'r'),buf=Buffer.alloc(65537)
 let n=0
 try{
  while(n<buf.length){const r=await f.read(buf,n,buf.length-n,null);if(!r.bytesRead)break;n+=r.bytesRead}
 }finally{await f.close()}
 signal.throwIfAborted()
 if(n>65536||buf.subarray(0,n).includes(0))throw Error('仅支持 64 KiB 内 UTF-8 文本')
 const lines=new TextDecoder('utf8',{fatal:true}).decode(buf.subarray(0,n)).split(/\r?\n/)
 emit('加菲猫',`读到 ${lines.length} 行，输入 /filter 关键词 可重新筛选全文`)
 let version=Symbol(),keyword='',offset=0,hits=[],round=0
 while(true){
  await checkpoint();signal.throwIfAborted()
  if(version!==job.revision){
   if(++round>32)throw Error('已达32次修正上限')
   version=job.revision;keyword=version?.keyword??'';offset=0;hits=[]
   emit('加菲猫','已切换到补充要求：'+(keyword||'全部')+'，旧预览作废')
  }
  if(offset>=lines.length)break
  const part=[]
  for(const stop=Math.min(offset+8,lines.length);offset<stop;offset++){
   const line=lines[offset];if(line.includes(keyword))part.push(`${offset+1}  ${line}`)
  }
  hits.push(...part);progress(`检查 ${offset}/${lines.length} 行`)
  if(part.length)emit('原文',part.join('\n'))
  await wait(45,undefined,{signal})
 }
 return `最终结果 · ${keyword||'全部'} · ${hits.length} 行`+(keyword?'\n'+hits.join('\n'):'（全文见上方预览）')
}

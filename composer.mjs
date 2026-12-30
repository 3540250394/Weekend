import {readFileSync,realpathSync,statSync} from 'node:fs'
import path from 'node:path'
export function attachment(root,input){
 const name=input.trim().replace(/^"(.*)"$/,'$1')
 const file=realpathSync(path.resolve(root,name)),rel=path.relative(root,file)
 if(!rel||path.isAbsolute(rel)||rel.split(path.sep).some(x=>x.startsWith('.')||/^(data|node_modules|credentials|secrets?)(\.|$)/i.test(x))||/[:\x00-\x1f]|\.(db|pem|key|pfx|sqlite)$/i.test(rel))throw Error('仅支持当前项目内的普通文稿')
 const info=statSync(file)
 if(!info.isFile()||info.nlink!==1||info.size>65536)throw Error('附件须为 64 KiB 内的文本')
 const text=new TextDecoder('utf8',{fatal:true}).decode(readFileSync(file))
 if(text.includes('\0'))throw Error('不是文本文件')
 return Object.freeze({name:rel,text})
}
export function saveEditor(t){
 const s=Object.fromEntries(['draft','cursor','fold','folds','reference','history','histIdx','_savedDraft','files','selected'].map(k=>[k,t[k]]))
 s.folds=Array.isArray(t.folds)?t.folds.map(f=>f&&({...f})).filter(Boolean):[]
 return s
}
export function fresh(){return {draft:'',cursor:0,fold:null,folds:[],reference:null,history:[],histIdx:-1,_savedDraft:'',files:[],selected:null}}
export function panel(t,items){
 if(!items.length)return t.message('没有待回答的问题')
 t.panel={items,index:0,checked:new Set()};t.renderInput()
}
export function handlePanel(t,chunk,i){
 const m=t.panel,c=chunk[i],item=m.items[m.index]
 if(chunk.startsWith('\x1b[A',i)||chunk.startsWith('\x1b[B',i)){
  m.index=(m.index+(chunk[i+2]==='A'?-1:1)+m.items.length)%m.items.length;t.renderInput();return 3
 }
 if(c===' '&&item.choice){if(m.checked.has(m.index))m.checked.delete(m.index);else m.checked.add(m.index);t.renderInput();return 1}
 if(c==='\r'||c==='\x1b'){
  t.panel=null;t.renderInput();if(c==='\r')item.run([...m.checked].map(n=>m.items[n].label));return 1
 }
 return 1
}

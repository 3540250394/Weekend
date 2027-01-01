// 模型标记与执行底座：谁适合写小说、谁适合学习讨论、哪个模型专门跑子代理。
// 存 WK_HOME/models.json（跟着个人世界走，不进仓库），标记是自由文本，执行底座填一个模型名。
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import path from 'node:path'

export function emptyModelConfig(){return {tags:{},exec:'',main:'',group:''}}
export function loadModelConfig(file){
 try{
  const j=JSON.parse(readFileSync(file,'utf8'))
  const tags={}
  for(const [k,v] of Object.entries(j?.tags||{})){const t=String(v??'').trim();if(k&&t)tags[String(k)]=t}
  return {tags,exec:String(j?.exec??'').trim(),main:String(j?.main??'').trim(),group:String(j?.group??'').trim()}
 }catch{return emptyModelConfig()}
}
export function saveModelConfig(file,cfg){
 try{
  mkdirSync(path.dirname(file),{recursive:true})
  writeFileSync(file,JSON.stringify({main:String(cfg?.main||'').trim(),tags:cfg?.tags||{},exec:String(cfg?.exec||'').trim(),group:String(cfg?.group||'').trim()},null,2),'utf8')
  return true
 }catch{return false}
}
// 分组：账单上的 “Antigravity_Cheap 0.73x” 就是它。同一个模型换组能差 8 倍，不记下来账就算不准。
export function setGroup(cfg,name){return {...(cfg||emptyModelConfig()),group:String(name||'').trim()}}
// 主力模型：开机默认就是这个，不用每次敲 /model。空着就退回 模型.txt 第三行。
export function setMain(cfg,name){
 const base={...(cfg||emptyModelConfig())}
 const m=String(name||'').trim()
 const tags={...(base.tags||{})}
 // 同步迁移「主力模型」标签（P1-25）：清理旧主力残留，避免界面 tags 显示与 main 字段自相矛盾；
 // 只清理精确等于「主力模型」的独立标签，绝不动「持续模式与小说」等功能标记。
 for(const k of Object.keys(tags))if(tags[k]==='主力模型'&&k!==m)delete tags[k]
 if(m&&!tags[m])tags[m]='主力模型'
 return {...base,main:m,tags}
}
export function mainModel(cfg){return String(cfg?.main||'').trim()}
export function setTag(cfg,name,tag){
 const key=String(name||'').trim(),t=String(tag||'').trim()
 const tags={...(cfg?.tags||{})}
 if(!key)return {...(cfg||emptyModelConfig()),tags}
 if(!t||/^(off|clear|-|删除)$/i.test(t))delete tags[key]
 else tags[key]=t
 return {...(cfg||emptyModelConfig()),tags}
}
export function tagOf(cfg,name){return String((cfg?.tags||{})[String(name||'')]||'')}
export function setExec(cfg,name){return {...(cfg||emptyModelConfig()),exec:String(name||'').trim()}}
export function execModel(cfg){return String(cfg?.exec||'').trim()}
// 指导模式：主模型带「持续模式」标记、且设了执行底座时生效。
// 含义：主模型只给方向、元认知和审查，命令/构建/改文件交给底座模型跑。
export function guideMode(model,cfg){
 const tag=tagOf(cfg,model)
 return !!execModel(cfg)&&/持续模式/.test(tag)
}
// 用标记名找模型：唯一命中才换，多个命中不猜（“学习”能命中两个就别乱切）
export function resolveByTag(want,rows,cfg){
 const w=String(want||'').trim().toLowerCase()
 const list=(rows||[]).map(x=>String(x))
 if(!w||!list.length)return ''
 const hit=list.filter(m=>tagOf(cfg,m).toLowerCase().includes(w))
 return hit.length===1?hit[0]:''
}

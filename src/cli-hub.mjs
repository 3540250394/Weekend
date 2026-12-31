// cli-hub 调度器：发现 → 检查 → 安装 → 调用已安装 harness。
// 只走 execFile 参数数组，不经 shell；命令与入口名一律来自 cli-hub 注册表，不编造子命令。
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const run=promisify(execFile)
const BIN=process.env.WK_CLI_HUB||'cli-hub'
export const CLI_HUB_ACTIONS=['list','search','info','install','run','help','preview','status','uninstall']
const NAME_RE=/^[a-z0-9][a-z0-9_-]{0,63}$/i
const BAD_ARG=/[;|&$<>`\x00-\x1f]/
const MAX_OUT=12000
// --help/-h 纯查看参数；注意 --json 只是输出格式开关，绝不是「只读保证」，不能用来洗白写操作
const HELP_ONLY_WORDS=/^(?:--help|-h)$/i
const SAFE_VERB_WORDS=/^(?:list|get|show|inspect|status|info|version|can)$/i
const WRITE_WORDS=/^(?:install|create|render|export|save|edit|set|import|add|build|generate|apply|write|convert|open|project)$/i
const DANGER_WORDS=/(?:^|\s)(?:uninstall|delete|remove|rm|clear|wipe|purge|overwrite|format|reset|kill|system|--force|-f)(?:\s|$)/i

export function classifyRisk(action,args=[]){
 const list=Array.isArray(args)?args.map(String):String(args||'').split(/\s+/).filter(Boolean)
 const joined=[action,...list].join(' ').toLowerCase()
 if(action==='uninstall'||DANGER_WORDS.test(joined))return 'danger'
 if(action==='install')return 'caution'
 if(action==='run'){
  if(!list.length)return 'caution'
  // 命中任意写动词（export/render/save/build 等）一律 caution，即便同时带了 --json
  if(list.some(a=>WRITE_WORDS.test(a)))return 'caution'
  // 输出文件重定向参数（--output/-o/--out 指向外部路径）也按写操作对待
  if(list.some(a=>/^(--output|--out|-o)$/i.test(a)))return 'caution'
  if(list.every(a=>HELP_ONLY_WORDS.test(a)||SAFE_VERB_WORDS.test(a)||/^--json$/i.test(a)))return 'safe'
  // run 执行外部 harness 默认带副作用风险：未识别子命令按 caution 审批，不再默认 safe 免审
  return 'caution'
 }
 return 'safe'
}
function checkName(name){
 if(!NAME_RE.test(String(name||'')))throw Error('软件名不合法：'+String(name||''))
 return String(name)
}
function checkArgs(args){
 const list=Array.isArray(args)?args:String(args||'').trim()?String(args).split(/\s+/):[]
 if(list.some(a=>typeof a!=='string'||BAD_ARG.test(a)))throw Error('参数含非法字符')
 return list.slice(0,32)
}
async function exec(cmd,args,{cwd,timeout=60000,signal}={}){
 const r=await run(cmd,args,{cwd,env:process.env,signal,timeout,maxBuffer:1024*1024,windowsHide:true})
 return (r.stdout||'').trim()
}
function parseJson(text){
 try{return JSON.parse(text)}catch{return text}
}
async function registry(){
 return parseJson(await exec(BIN,['list','--json'],{timeout:30000}))
}
function findEntry(items,name){
 const n=String(name||'').toLowerCase()
 return (Array.isArray(items)?items:[]).find(x=>x.name?.toLowerCase()===n||x.display_name?.toLowerCase()===n||x.entry_point?.toLowerCase()===n)
}
// 用户要求安装/操控的上游软件检测：只做明确可判定的提示，不假装能控制未安装的上游软件
function upstreamCheck(entry,infoText){
 const req=entry?.requires||(/^\s*Requires:\s*(.+)$/m.exec(infoText||'')?.[1]||'').trim()
 if(!req)return ''
 return `上游软件要求：${req}。若本机未安装，先装上游软件再调用 harness；不要假装能直接控制它。`
}
export async function cliHub({action='list',name='',args=[],cwd,timeout,signal}={}){
 if(!CLI_HUB_ACTIONS.includes(action))throw Error('不支持的 cli-hub 动作：'+action)
 const argvArgs=checkArgs(args)
 const risk=classifyRisk(action,argvArgs)
 if(risk==='danger')return {action,name,command:`${BIN} ${action} ${name}`,risk,ok:false,output:'危险操作，已拦下；需用户明确确认后才可执行',needConfirm:true}
 if(action==='list'){
  const items=await registry()
  return {action,risk,ok:true,command:`${BIN} list --json`,items,output:Array.isArray(items)?items.map(x=>`${x.name} (${x.display_name}) · ${x.entry_point} · ${x.status||''}`).join('\n'):String(items)}
 }
 if(action==='search'){
  const q=argvArgs.join(' ')||checkName(name)
  const items=parseJson(await exec(BIN,['search',q,'--json'],{timeout:30000}))
  const command=`${BIN} search "${q}" --json`
  return {action,query:q,risk,ok:true,command,items,
   output:Array.isArray(items)&&items.length?items.map(x=>`${x.name} (${x.display_name}) · ${x.category||''} · ${x.entry_point} · ${x.requires||''}`).join('\n'):`NEED_HARNESS: ${q}\n注册表没有对应 CLI，需先走 CLI-Anything 7 阶段生成流水线提供 harness`}
 }
 if(action==='info'||action==='status'){
  const key=checkName(name||argvArgs[0])
  const items=await registry()
  const entry=findEntry(items,key)
  if(!entry)return {action,name:key,risk,ok:false,command:`${BIN} info ${key}`,output:`NEED_HARNESS: ${key}（注册表无此 CLI）`}
  let text=''
  try{text=await exec(BIN,['info',entry.name],{timeout:30000})}catch{}
  const status=/^\s*Status:\s*(.+)$/m.exec(text)?.[1]?.trim()||''
  const req=entry.requires||(/^\s*Requires:\s*(.+)$/m.exec(text)?.[1]||'').trim()
  const info={...entry,status,requires:req,installed:status.toLowerCase()==='installed'}
  return {action,name:entry.name,risk,ok:true,command:`${BIN} info ${entry.name}`,info,
   output:`${entry.display_name||entry.name} · ${entry.entry_point}\nRequires: ${req||'无'}\nStatus: ${status||'未知'}\nInstall: ${BIN} install ${entry.name}`}
 }
 if(action==='install'){
  const key=checkName(name||argvArgs[0])
  const items=await registry()
  const entry=findEntry(items,key)
  if(!entry)return {action,name:key,risk,ok:false,command:`${BIN} install ${key}`,output:`NEED_HARNESS: ${key}（注册表无此 CLI，无法安装）`}
  const command=`${BIN} install ${entry.name}`
  const output=(await exec(BIN,['install',entry.name],{cwd,timeout:Math.max(timeout||120000,120000),signal})).slice(-MAX_OUT)
  return {action,name:entry.name,risk,ok:true,command,output,upstream:upstreamCheck(entry)}
 }
 if(action==='help'){
  const key=checkName(name||argvArgs[0])
  const items=await registry()
  const entry=findEntry(items,key)
  if(!entry)return {action,name:key,risk,ok:false,output:`NEED_HARNESS: ${key}`}
  const command=`${entry.entry_point} --help`
  const output=(await exec(entry.entry_point,['--help'],{cwd,timeout,signal})).slice(-MAX_OUT)
  return {action,name:entry.name,entryPoint:entry.entry_point,risk,ok:true,command,output,upstream:upstreamCheck(entry)}
 }
 if(action==='run'){
  const key=checkName(name||argvArgs[0])
  const rest=name?argvArgs:argvArgs.slice(1)
  const items=await registry()
  const entry=findEntry(items,key)
  if(!entry)return {action,name:key,risk,ok:false,output:`NEED_HARNESS: ${key}（注册表无此 CLI，不要猜测命令）`}
  const command=[entry.entry_point,...rest].join(' ')
  const output=(await exec(entry.entry_point,rest,{cwd,timeout,signal})).slice(-MAX_OUT)
  return {action,name:entry.name,entryPoint:entry.entry_point,risk,ok:true,command,output,upstream:upstreamCheck(entry)}
 }
 if(action==='preview'){
  const ref=argvArgs[0]||checkName(name)
  const command=`${BIN} previews inspect ${ref} --json`
  const output=(await exec(BIN,['previews','inspect',ref,'--json'],{cwd,timeout,signal})).slice(-MAX_OUT)
  return {action,risk,ok:true,command,output}
 }
 if(action==='uninstall'){
  return {action,name:name||argvArgs[0],risk:'danger',ok:false,needConfirm:true,output:'卸载属于危险操作，已拦下；需用户明确确认'}
 }
 throw Error('未知 cli-hub 动作')
}
// 把模型/命令行传入的 action+name+args 转成可读结果文本
export function formatHubResult(r){
 const lines=[`[${r.risk}] ${r.command||r.action}`]
 if(r.output)lines.push(r.output)
 if(r.upstream)lines.push(r.upstream)
 return lines.join('\n').slice(0,MAX_OUT+400)
}

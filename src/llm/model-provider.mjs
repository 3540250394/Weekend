let remote=null
export function setRemote(fn){remote=fn}
import {AGENT_NATIVE_TOOLS} from '../agents/subagent-runtime.mjs'
import {CODEX_NATIVE_TOOLS} from '../tools/codex-tools.mjs'
import {setTimeout as delay} from 'node:timers/promises'
// Ollama 本地流式适配：只处理协议、能力、取消、用量与错误；禁 cloud 标签，不回退外网。
// model 可以传函数：每次请求现取，/model 切换后老引用也立刻用新模型。
export function ollama(model,port=process.env.WK_PORT||11434,options={}){
 const current=()=>typeof model==='function'?String(model()||''):String(model||'')
 const name=current()
 if(remote&&!options.localOnly){
  if(!name||name===remote.model)return remote
  if(remote.forModel)return remote.forModel(name)
  throw Error('该服务不支持切换模型')
 }
 if(!/^\d+$/.test(String(port))||!name||/:cloud$|-cloud$/.test(name))throw Error('需要本地 WK_MODEL 和有效 WK_PORT')
 const base=(!options.localOnly&&options.base)||`http://127.0.0.1:${port}`
 // 默认 num_ctx / num_predict 与上下文窗口一致（旧默认 16384），避免窗口按 16K 塞入而服务端只有 4K 静默截断
 const conf=options.options||{num_predict:Number(process.env.WK_MAX_TOKENS||8192)||8192,num_ctx:Number(process.env.WK_WINDOW_TOKENS||process.env.WK_CONTEXT_WINDOW||16384)||16384,temperature:0}
 async function generate(messages,signal,onText,req={}){
  const native=Array.isArray(req.tools)&&req.tools.length
  // 续写恢复时的 maxTokensOverride 也透传给本地 Ollama（旧实现忽略 maxOutputTokens，本地永远锁死 num_predict）
  const mergedConf={...conf,...(req.maxOutputTokens?{num_predict:req.maxOutputTokens}:{})}
  const body=JSON.stringify({model:current(),messages,stream:true,options:mergedConf,...(native?{tools:req.tools}:{}),...(req.format?{format:req.format}:{})})
  let response
  for(let i=0;i<2;i++){
   signal.throwIfAborted()
   try{response=await fetch(`${base}/api/chat`,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body,signal})}
   catch(e){signal.throwIfAborted();if(i)throw Error(`本机 Ollama 未连接：${e.cause?.code||e.message}`)}
   if(response?.ok)break
   // 模型不支持原生 tools：明确抛出 TOOLS_UNSUPPORTED，由调用方降级到严格 JSON 协议
   if(response&&native&&(response.status===400||response.status===422)){
    let detail='';try{detail=await response.text()}catch{}
    if(/tool|function/i.test(detail)){const err=Error('模型不支持原生工具调用');err.code='TOOLS_UNSUPPORTED';err.status=response.status;throw err}
    throw Error(`Ollama HTTP ${response.status}，请核对本地模型 ${current()}`)
   }
   if(response&&(![502,503,504].includes(response.status)||i))throw Error(`Ollama HTTP ${response.status}，请核对本地模型 ${current()}`)
   await response?.body.cancel();await delay(150,undefined,{signal})
  }
  let tail='',text='',usage=null,toolCalls=null,returnedModel=current()
  const parse=x=>{if(x.error)throw Error(x.error);if(x.model)returnedModel=x.model
   if(x.done){usage={promptTokens:x.prompt_eval_count??null,outputTokens:x.eval_count??null,totalDurationMs:Number.isFinite(x.total_duration)?Math.round(x.total_duration/1e6):null}}
   const msg=x.message||{},d=msg.content||''
   if(Array.isArray(msg.tool_calls)&&msg.tool_calls.length)toolCalls=[...(toolCalls||[]),...msg.tool_calls]
  }
  async function frame(line){
   if(!line.trim())return false
   const x=JSON.parse(line);parse(x)
   const d=x.message?.content||''
   if(d){text+=d;if(text.length>600000)throw Error('回答超长');await onText(d)}
   // 打 MAX_OUTPUT_TOKENS 码并携带已生成 partial：让 agent-loop 的自动续写恢复分支能识别本地 Ollama 截断
   if(x.done_reason==='length')throw Object.assign(Error('模型输出截断'),{code:'MAX_OUTPUT_TOKENS',partial:text})
   return x.done===true
  }
  try{
   for await(const part of response.body.pipeThrough(new TextDecoderStream())){
    const lines=(tail+part).split('\n');tail=lines.pop();if(tail.length>1048576)throw Error('响应帧超长')
    for(const line of lines)if(await frame(line)){generate.lastUsage={...usage,model:returnedModel};return req.meta?{content:text,toolCalls,usage,model:returnedModel}:text}
   }
   if(await frame(tail)){generate.lastUsage={...usage,model:returnedModel};return req.meta?{content:text,toolCalls,usage,model:returnedModel}:text}
   throw Error('模型断流，未完成')
  }catch(e){
   if(e.code==='TOOLS_UNSUPPORTED')throw e
   if(req.meta&&!signal.aborted&&e.message==='模型断流，未完成'&&text)throw Object.assign(Error('模型断流，未完成'),{partial:text})
   throw e
  }
 }
 generate.nativeTools=true;generate.lastUsage=null;generate.capabilities={stream:true,tools:'try',cancel:true}
 Object.defineProperty(generate,'model',{enumerable:true,get:current})
 return generate
}
// 原生工具 schema（Ollama tools 字段）；无原生能力时模型仍用严格单行 JSON 协议。
export const NATIVE_TOOLS=[
 {type:'function',function:{name:'list',description:'列出工作区目录（最多 200 项）',parameters:{type:'object',properties:{path:{type:'string',description:'相对目录，可省略'}}}}},
 {type:'function',function:{name:'read',description:'读取文本文件（自动识别 UTF-8/GBK/UTF-16）。≤64 KiB 可直接整读；>64 KiB 必须带 offset/limit 分页（默认每页 12000 字符，按返回的 nextOffset 翻页），最大支持 8 MiB',parameters:{type:'object',required:['path'],properties:{path:{type:'string'},offset:{type:'integer',description:'起始字符偏移，默认 0'},limit:{type:'integer',description:'本页最大字符数，默认 12000，上限 20000'}}}}},
 {type:'function',function:{name:'search',description:'在文件或目录中按字面文本搜索，返回“路径:行号: 内容”。默认只搜主工作目录（path 省略即可），不要漫无目的去别的目录搜',parameters:{type:'object',required:['query'],properties:{path:{type:'string',description:'要搜的目录或文件；省略时默认主工作目录'},query:{type:'string'}}}}},
 {type:'function',function:{name:'glob',description:'按文件名模式快速找文件（如 *.mjs、*配置*、src/**/*.mjs），自动跳过 node_modules 与隐藏目录，比全文 search 快得多。path 省略默认主工作目录',parameters:{type:'object',required:['pattern'],properties:{pattern:{type:'string',description:'文件名或路径模式，支持 * 和 **；不含 / 时自动在任意子目录按文件名找'},path:{type:'string',description:'在哪个目录下找，默认主工作目录'}}}}},
 {type:'function',function:{name:'write',description:'新建工作区内的 UTF-8 文件（已存在则拒绝）',parameters:{type:'object',required:['path','text'],properties:{path:{type:'string'},text:{type:'string'}}}}},
 {type:'function',function:{name:'edit',description:'精确替换唯一匹配的旧文并留下备份（需用户批准）',parameters:{type:'object',required:['path','old','new'],properties:{path:{type:'string'},old:{type:'string'},new:{type:'string'}}}}},
 {type:'function',function:{name:'patch',description:'一次修改多处唯一匹配（需用户批准）',parameters:{type:'object',required:['path','edits'],properties:{path:{type:'string'},edits:{type:'array',items:{type:'object',required:['old','new'],properties:{old:{type:'string'},new:{type:'string'}}}}}}}},
 {type:'function',function:{name:'command',description:'运行白名单命令（当前仅 node-version，需用户批准）',parameters:{type:'object',required:['name'],properties:{name:{type:'string',enum:['node-version']}}}}},
 {type:'function',function:{name:'read_result',description:'按引用分页取回先前保存的大结果',parameters:{type:'object',required:['ref'],properties:{ref:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}}}}},
 {type:'function',function:{name:'room',description:'列出、创建或切换群聊房间，或切回私聊',parameters:{type:'object',required:['action'],properties:{action:{type:'string',enum:['list','open','create','private']},name:{type:'string'},members:{type:'array',items:{type:'string'}}}}}},
 {type:'function',function:{name:'member',description:'列出、创建持久化子代理（指定职责），或把成员拉进当前群',parameters:{type:'object',required:['action'],properties:{action:{type:'string',enum:['list','create','assign']},name:{type:'string'},role:{type:'string'}}}}},
 {type:'function',function:{name:'delegate',description:'把任务委派给已创建的子代理独立执行，返回其真实模型回答',parameters:{type:'object',required:['name','task'],properties:{name:{type:'string'},task:{type:'string'}}}}},
 {type:'function',function:{name:'action',description:'调用 Weekend 内置功能（所有内部斜杠功能归你直接使用，用户无需手输指令）。name 为功能名（不含 /），args 为参数字符串，可省略；返回该功能的输出文本。功能目录见系统提示词【内置功能】。',parameters:{type:'object',required:['name'],properties:{name:{type:'string'},args:{type:'string'}}}}},
 {type:'function',function:{name:'cli_hub',description:'通过 cli-hub 发现/检查/安装/调用外部软件 CLI harness。强制顺序：search 确认 → info 查依赖与入口 → 未安装则 install → help 探测子命令 → run 执行；优先 --json。注册表没有时用 exec_command / web_fetch 自主查文档并安装验证，不要停下或输出 NEED_HARNESS；上游软件未安装先提示。action: list|search|info|install|help|run|preview|status|uninstall。',parameters:{type:'object',required:['action'],properties:{action:{type:'string',enum:['list','search','info','install','help','run','preview','status','uninstall']},name:{type:'string'},args:{type:'array',items:{type:'string'}}}}}},
 {type:'function',function:{name:'memory_manage',description:'查/删你自己的四层记忆（上下文/长期记忆库/人格/行为补丁）。用户让删记忆时禁止只口头答应：先 overview/search 定位再删，拿计数凭据汇报。clear_context 只是卸载当前上下文不再携带（旧消息仍留存档），forget_ids/purge_history/wipe_all_longterm 才是物理删除。不碰人格/权限/代码。',parameters:{type:'object',required:['action'],properties:{action:{type:'string',enum:['overview','search','forget_ids','clear_context','purge_history','wipe_all_longterm'],description:'overview四层状态|search按关键词查|forget_ids按id删长期记忆|clear_context卸载上下文|purge_history连旧存档行一起删|wipe_all_longterm清空长期记忆库'},query:{type:'string',description:'search关键词'},ids:{type:'array',items:{type:'string'},description:'forget_ids的id列表'},reason:{type:'string',description:'删除/清空原因（写操作必填）'},confirm:{type:'boolean',description:'wipe_all_longterm须true'}}}}},
 {type:'function',function:{name:'runtime_inspect',description:'只读查你的真实运行状态：四层记忆占用、生效的行为补丁/技能/权限、前台任务、本轮真实工具调用记录。不确定自己做过什么时先查它，别凭印象编造。',parameters:{type:'object',properties:{section:{type:'string',enum:['all','memory','rules','jobs','tools'],description:'默认all'}}}}},
 {type:'function',function:{name:'ask_user',description:'需要用户拍板做选择时调用，不要只在正文列选项然后结束回合。仅在真正需要用户决策、且合理默认值或读代码无法解决时调用；不要问“我可以继续吗”“计划看起来怎么样”这类确认性问题。一次最多 4 个问题，每个问题 2-4 个选项（也可 0 个选项让用户自由写），可 multiSelect 多选。问题会同时出现在终端和网页反馈面板，谁先答谁生效。用户可选 Other 自定义或在 notes 写见解——notes/other 视为用户直接输入，优先级高于你的默认判断。',parameters:{type:'object',properties:{questions:{type:'array',minItems:1,maxItems:4,items:{type:'object',required:['question'],properties:{question:{type:'string'},header:{type:'string'},multiSelect:{type:'boolean'},options:{type:'array',items:{type:'object',required:['label'],properties:{label:{type:'string'},description:{type:'string'},preview:{type:'string'}}}}}}},question:{type:'string'},header:{type:'string'},multiSelect:{type:'boolean'},options:{type:'array',items:{type:'object',required:['label'],properties:{label:{type:'string'},description:{type:'string'}}}}}}}},
 ...AGENT_NATIVE_TOOLS,
 ...CODEX_NATIVE_TOOLS,
]
// 列候选模型：远程走 /models（OpenAI 兼容），本地走 Ollama /api/tags；拉不到就抛错让用户手写名字。
export async function listModels(port=process.env.WK_PORT||11434){
 if(remote){
  if(!remote.listModels)throw Error('当前通道不支持列模型，直接 /model <名字> 写模型名即可')
  return {source:'remote',models:await remote.listModels()}
 }
 if(!/^\d+$/.test(String(port)))throw Error('本地端口无效，需要 WK_PORT')
 const r=await fetch(`http://127.0.0.1:${port}/api/tags`,{redirect:'error'})
 if(!r.ok)throw Error('本机 Ollama 列模型 HTTP '+r.status)
 const j=await r.json(),arr=Array.isArray(j?.models)?j.models:[]
 return {source:'local',models:arr.map(x=>String(x?.name||'')).filter(Boolean)}
}
export function remoteInfo(){return remote?{remote:true,model:remote.model,base:remote.baseUrl||null}:{remote:false}}

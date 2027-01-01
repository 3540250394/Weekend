// 聊天模型和画图/视频/语音/向量模型混在一张清单里（这个网关有 160+ 个），
// 把人能对话的挑出来，不然 /model 列出来一半是 seedream、seedance、tts，序号根本没法用。
export function isChatModel(id){
 const s=String(id||'').toLowerCase()
 if(!s)return false
 if(/seedance|seedream|gpt-image|nano-banana|muse-video|wan[0-9.]*-video|(^|-)(tts|embedding|rerank|whisper)(-|$)|-image(-|$)|whisper/.test(s))return false
 return true
}
export function filterChatModels(rows=[]){return (rows||[]).map(x=>String(x)).filter(isChatModel)}
// 已知模型真实上下文窗口（保守值，不含后缀日期变体），切模型时同步刷新 ctxConfig.windowTokens（P1-25）。
const KNOWN_WINDOWS={
 'claude-opus-5-5':200000,
 'deepseek-v4.1-flash-1214':128000,
 'gemini-4-hydrogen':200000,
 'gpt-6.3-astra':272000,
}
export function windowForModel(name,fallback=128000){
 const n=String(name||'').trim().toLowerCase()
 if(!n)return fallback
 for(const [k,v] of Object.entries(KNOWN_WINDOWS))if(n===k||n.startsWith(k+'-')||n.startsWith(k+':'))return v
 // 显式带 -8k / -32k / -64k / -128k / -200k 窗口标记的模型按标记识别
 const m=/[-_]window[-_]?(\d+)k|[-_](8|16|32|64|128|200)k(?:$|[-_:])/.exec(n)
 if(m){const k=Number(m[1]||m[2]);if(k>0)return k*1024}
 return fallback
}
// 切换模型的纯逻辑：只做字符串解析和清单排版，不碰网络也不改 env，方便单测。
// 序号（1 起）/ 唯一前缀 → 真名；匹配不到就原样当名字用（服务商可能上了清单里没有的新模型）。
export function resolveModel(want,rows=[]){
 const w=String(want??'').trim()
 if(!w)return ''
 const list=(rows||[]).map(x=>String(x))
 if(/^\d+$/.test(w)){const m=list[Number(w)-1];if(m)return m}
 const hit=list.filter(m=>m.toLowerCase().startsWith(w.toLowerCase()))
 if(hit.length===1)return hit[0]
 return w
}
export function modelListText({current='',remote=false,rows=[],error='',tags={},exec='',guide=false,main=''}){
 const head=`当前模型：${current||'（未连接）'}${remote?' · 远程 API':current?' · 本地 Ollama':''}`
 const execLine=exec?`执行底座：${exec} · 子代理/车道/群聊/飞书复盘走它`: ''
 const guideLine=guide?`分工：指导模式 · 主模型只定方向、给提示、审查产出，命令/构建/改文件交给底座`: ''
 const mainLine=`主力模型：${main||'（未设，开机跟着 模型.txt）'}${main?' · 开机就是它':''}`
 const lines=[head,mainLine,...(execLine?[execLine]:[]),...(guideLine?[guideLine]:[])]
 if(!rows.length)return [...lines,`拉不到候选清单${error?'：'+error:''}`,'直接写名字也能切：/model claude-opus-5-5'].join('\n')
 const shown=rows.slice(0,60)
 const mark=m=>[String(tags?.[m]||'').trim(),m===main?'主力':'',m===exec?'执行底座':''].filter(Boolean).join(' · ')
 return [...lines,`候选 ${shown.length}/${rows.length} 个（/model 序号 或 /model 名字 直接切）`,
  ...shown.map((m,i)=>{
   const extra=mark(m)
   return `${String(i+1).padStart(2,' ')}. ${m===current?'●':'○'} ${m}${extra?' · '+extra:''}`
  })].join('\n')
}
// 模型.txt 的第 3 个“非空行”才是模型名（文件里可能有空行分组，实测有人就写成 URL / 空 / KEY / 空 / 模型名）。
// 所以按非空行计数替换，空行原样留着；找不到第三行就不动，绝不把 key 当模型名覆盖掉。
export function writeModelName(text,name){
 if(!name)return null
 const lines=String(text??'').replace(/^\uFEFF/,'').split(/\r?\n/)
 let seen=0,found=false
 const out=lines.map(line=>{
  if(!line.trim())return line
  seen++
  if(seen===3){found=true;return String(name)}
  return line
 })
 return found?out.join('\n'):null
}

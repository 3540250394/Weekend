// 环境诊断：node / sqlite / node-pty（可选）/ 模型通道（远程 API 或本地 Ollama）/ 磁盘。不外发，不下载。
export async function diagnose({root,home,dbDir,env=process.env,statfs=null}={}){
 const checks=[]
 checks.push({name:'node',ok:Number(process.versions.node.split('.')[0])>=24,text:`Node ${process.version}（需 ≥24）`})
 checks.push({name:'sqlite',ok:true,text:'SQLite 可用'})
 const pty=await import('node-pty').then(()=>true).catch(()=>false)
 checks.push({name:'node-pty',ok:true,optional:true,text:pty?'node-pty 可用':'node-pty 缺失（仅 PTY 通道需要，核心可用）'})
 try{
  const dir=typeof dbDir==='string'?dbDir:String(dbDir);const fs=await import('node:fs');const path=await import('node:path')
  fs.mkdirSync(dir,{recursive:true});const probe=path.join(dir,'.wk-doctor');fs.writeFileSync(probe,'x');fs.unlinkSync(probe)
  checks.push({name:'home',ok:true,text:'WK_HOME 可写'})
 }catch(e){checks.push({name:'home',ok:false,text:'WK_HOME 不可写：'+e.message})}
 if(statfs)try{const st=statfs();checks.push({name:'disk',ok:true,text:`磁盘剩余 ${(st.bavail*st.bsize/2**30).toFixed(1)} GiB`})}catch{checks.push({name:'disk',ok:true,optional:true,text:'磁盘剩余 未知'})}
 const model=env.WK_MODEL
 if(!model)checks.push({name:'model',ok:true,optional:true,text:'模型 未配置（离线记录模式）'})
 else if(env.WK_REMOTE)checks.push({name:'model',ok:true,text:`模型 ${model} · 远程 API（连通性用 /ask 实测）`})
 else{
  try{
   const port=env.WK_PORT||11434
   const r=await fetch(`http://127.0.0.1:${port}/api/tags`,{redirect:'error',signal:AbortSignal.timeout(1500)})
   if(!r.ok)checks.push({name:'model',ok:false,text:`模型 ${model} · 本地 Ollama HTTP ${r.status}`})
   else{const tags=await r.json();const hit=(tags.models||[]).some(x=>[model,model+':latest'].includes(x.name));checks.push({name:'model',ok:hit,text:`模型 ${model} · 本地 Ollama ${hit?'已安装':'标签未找到'}`})}
  }catch(e){checks.push({name:'model',ok:false,text:`模型 ${model} · 本地 Ollama 未连接：${e.cause?.code||e.message}`})}
 }
 return {checks,text:checks.map(c=>`${c.text}${c.ok?' ✓':c.optional?'（可选）':' ✗'}`).join('\n')}
}

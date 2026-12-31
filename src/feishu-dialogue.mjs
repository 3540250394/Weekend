// 飞书纯对话投递：只有「手机说一句 → 加菲猫回一句原文纯文字」。
// 没有报告、没有进度镜像、没有复盘盯梢、没有 .md 打包、没有文件附件、没有状态文件和定时器。
// 回传严格绑定发起提问的 job 与原会话 target/group，终端起的任务绝不往手机塞字。

export function addFeishuTarget(job,target,group=false){
 if(!job)return false
 const t=String(target||'').trim()
 if(!t)return false
 job.feishuTargets=Array.isArray(job.feishuTargets)?job.feishuTargets:[]
 if(!job.feishuTargets.some(x=>x.target===t))job.feishuTargets.push({target:t,group:!!group})
 job.fromFeishu=true
 return true
}

// 原文直发：超单条上限只按字数逐字续段，不 trim 掉内容、不加标题/表情/编号，不转文件。
export async function sendFeishuText(bot,text,targets){
 const body=String(text??'').trim()
 if(!bot||!body||!Array.isArray(targets))return 0
 const seen=new Set()
 let sent=0
 for(const item of targets){
  const t=String(item?.target||'').trim()
  if(!t||seen.has(t))continue
  seen.add(t)
  try{
   if(typeof bot.pushSegments==='function')await bot.pushSegments(body,t,!!item.group)
   else await bot.push(body,t,!!item.group)
   sent++
  }catch{}
 }
 return sent
}

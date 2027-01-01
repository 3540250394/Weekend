// Explicit delegation uses only the attachment selected for this send.
export function assignment(text,contacts){
 if(!/另存|另写新版|输出新版/.test(text)||!/复核|复查|校对|审校/.test(text))return null
 const roles=[...contacts].filter(n=>n!=='加菲猫'&&text.includes(n)).sort((a,b)=>text.indexOf(a)-text.indexOf(b))
 if(roles.length!==2)throw Error('请在委托中写明两位已有联系人的名字，依次处理和复核；附件未发送')
 return roles
}
export function finishDraft(text,source,preserve){
 if(!text?.trim())throw Error('复核未返回正文')
 if(!preserve)return text
 const tail=source.trimEnd().split(/\r?\n\s*\r?\n/).at(-1)
 if(!tail||tail===source.trimEnd())throw Error('无法区分结尾，请用空行分隔最后一段')
 if(!text.trimEnd().endsWith(tail))throw Error('结尾原文校验未通过，未交付新版')
 return text
}

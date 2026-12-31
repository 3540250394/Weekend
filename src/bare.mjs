// 无痕会话的边界只在这一件事上：人格与主提示词留着，记忆库那部分不带。
// 为什么单独拎出来：这条规则以前混在 main 的一长串拼装里，谁都看不出到底砍了什么，
// 一改就砍过头（把人设也砍了），或者砍不足（记忆还偷偷注进去）。放在这里，能测。
export function identityFor({bare=false,profile='',memory='',guide=''}={}){
 const parts=[]
 if(profile)parts.push(profile)
 // 无痕只关记忆这一路；人格、指导这些属于主提示词，照旧。
 if(!bare&&memory)parts.push(memory)
 if(guide)parts.push(guide)
 return parts.filter(Boolean).join('\n')
}
// 无痕每轮上限：一张新纸也不会无限长，滚到这儿就该压。
export const BARE_SOFT_CAP=24000
// 提示符是终端里最显眼的位置。人格还在，所以只加「无痕 · 」四个字，不吓人但一眼看得见。
export function promptFor(room,bare=false){
 const base=(room||'私聊')+' > '
 return bare?('无痕 · '+base):base
}
// 离开无痕有两条路，区别就在这段对话算不算数：
// - 直接退出（不 keep）：当草稿纸撕掉，历史回滚到进无痕之前那一份。
// - /keep 转正：这张纸收进档案，无痕里聊的全部留下，之后按正常模式走（记忆注入、上限回 64k）。
export function leaveBare({keep=false,snapshot=[],current=[]}={}){
 const list=keep?current:snapshot
 return {bare:false,history:Array.isArray(list)?list.slice():[]}
}

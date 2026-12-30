export function palette(enabled,light=process.env.WK_THEME==='light'){
 const tint=(rgb,s)=>enabled&&s?`\x1b[38;2;${rgb}m${s}\x1b[39m`:s
 return {
  speaker:s=>tint(light?'110;49;104':'95;232;210',s),
  accent:s=>tint(light?'0;96;101':'65;225;223',s),
  reply:s=>tint(light?'0;69;83':'185;248;255',s),
  muted:s=>tint(light?'72;92;100':'153;176;186',s),
  rule:s=>tint(light?'40;119;124':'54;106;113',s)
 }
}
export const copy={
 title:'Weekend  /  天天周末',
 hello:'我醒了。今天哪件事不值得你亲自动手？',
 idle:'/ 找功能    @ 找人    # 找群',
 busy:'正在忙 · 直接打字或 /chahua 插话',
 menu:'↑↓ 选择   Tab 补全   Esc 收起',
 paste:n=>`〔已粘贴 ${n} 字 · Ctrl+E 展开〕`
}

export function welcome(ink,cols,dir,mode){
 const mark=['  /\\_/\\  ', ' ( -.- ) ', '  > ^ <  ']
 const title=ink.accent('Weekend')+'  '+ink.muted('天天周末')
 const label=ink.reply('我醒了。今天把什么交给我？')
 const meta=ink.muted(mode)
 const folder=ink.muted(dir)
 if(cols<48)return [title,meta,folder,label]
 const rows=['',`  ${ink.accent(mark[0])}  ${title}`,`  ${ink.accent(mark[1])}  ${meta}`,`  ${ink.accent(mark[2])}  ${folder}`,'',`  ${label}`]
 if(cols>=88){
  const right=['从这里开始','/chahua 插话 · /goal 目标','/yasuo 压缩 · /panel 面板']
  const widths=['Weekend  天天周末',mode,dir].map(text=>Array.from(text).reduce((n,c)=>n+(c.codePointAt(0)>255?2:1),0))
  for(let i=0;i<3;i++)rows[i+1]+=' '.repeat(Math.max(2,41-widths[i]))+ink.rule('│  ')+(i?ink.muted:ink.accent)(right[i])
 }
 return rows
}

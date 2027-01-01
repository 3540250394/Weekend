// look.mjs — Weekend 在终端里的“长相”只在这里定义：一套色、一张猫脸、一段开机卡。
// 规矩（来自 vue-designer 的令牌思路，搬到 ANSI）：
//   1. 只有一档亮色（accent），只用在“你正在敲的那一行／你选中的那一条／需要你看的那句话”。
//   2. 中文正文一律 reply（暖白），元信息一律 muted（灰），线与猫的暗部一律 rule（暗）。
//   3. 每个视觉差异都要有语义依据：颜色不承担装饰，只承担“这是可动的 / 这是背景信息”。
// 皮肤：默认 garfield（加菲猫橘，深底），monthly 的 mondrian 取参考色板的红/黄/蓝，paper 是浅底。

const SKINS={
 // 加菲猫自己的橘：深棕底上的一块橘，最认得住，也最不容易在长时间盯着时累眼
 garfield:{bg:'16;17;19',accent:'240;152;58',reply:'231;226;216',muted:'134;136;142',rule:'72;74;80',speaker:'124;177;171',warn:'226;182;74',bad:'224;96;82'},
 // 参考色板（深红/芥末黄/钴蓝/暖白）：蓝当主角，黄只在“要看这儿”时点一下
 mondrian:{bg:'18;17;20',accent:'92;132;222',reply:'232;228;220',muted:'136;138;146',rule:'74;76;84',speaker:'224;180;66',warn:'224;180;66',bad:'196;72;64'},
 // 浅底：白天在亮环境里用，别把字打成纯黑（纯黑在浅底上会发硬）
 paper:{bg:'248;246;242',accent:'176;92;12',reply:'30;32;36',muted:'96;100;106',rule:'206;202;196',speaker:'28;106;102',warn:'150;112;16',bad:'168;48;44'}
}
const skinName=(light)=>process.env.WK_SKIN||(light?'paper':'garfield')

// 参考实拍终端采样色（Claude Code 风格）：近黑底上只用“浅灰白正文 + 浅蓝紫代码词 + 陶土橘运行态 + 草莓红权限态”，
// 不再让 cyan/green/blue 默认 ANSI 彩虹色混进正文 Markdown。
export const MD_DARK_THEME={
 heading:{color:'#F2F2F2',bold:true},
 strong:{color:'#F2F2F2',bold:true},
 emph:{color:'#CCCCCC',italic:true},
 inlineCode:{color:'#B1B9F9'},
 blockCode:{color:'#C5CCF5'},
 link:{color:'#B1B9F9',underline:true},
 quote:{color:'#A8A8A8'},
 hr:{color:'#555555'},
 listMarker:{color:'#E99A7A'},
 tableHeader:{color:'#F2F2F2',bold:true},
 tableCell:{color:'#CCCCCC'},
}

export function palette(enabled,light=process.env.WK_THEME==='light'){
 const skin=SKINS[skinName(light)]||SKINS.garfield
 const paint=(rgb,s)=>enabled&&s?`\x1b[38;2;${rgb}m${s}\x1b[39m`:s
 return {
  name:skinName(light),
  // 没有颜色支持时（NO_COLOR / 管道）猫脸退回一行记号，别吐一堆转义
  color:!!enabled,
  // 主角：一屏只出现一次，出现的地方就是“要你看的地方”
  accent:s=>paint(skin.accent,s),
  // 正文：暖白，够亮但不刺眼
  reply:s=>paint(skin.reply,s),
  // 元信息：灰，压低但不低于对比度底线
  muted:s=>paint(skin.muted,s),
  // 结构与记号：暗到“看得见轮廓、不抢第一眼”
  rule:s=>paint(skin.rule,s),
  // 人名/角色：一点冷色，和 accent 拉开距离
  speaker:s=>paint(skin.speaker,s),
  // 提醒与出错：只在真的要说“注意”“翻了”时用
  warn:s=>paint(skin.warn,s),bad:s=>paint(skin.bad,s),
  // 风险小牌子：反色实心块（底用 warn，字用底色），用来标“全放行”这类不该被当成普通配置的东西。
  // 不用红：红是报错的语义，这里只是“你得知道”，不是“出事了”。
  badge:s=>enabled&&s?`\x1b[38;2;${skin.bg}m\x1b[48;2;${skin.warn}m${s}\x1b[49m\x1b[39m`:s,
  // 猫脸要自己拼颜色，所以留一个裸的 24 位上色口子
  rgb:(r,g,b,s)=>paint(`${r};${g};${b}`,s),
  // ── 参考实拍终端的角色色（深底专用；浅底 paper 自动回退现有 token，避免浅灰字落浅底）──
  mdText:light?s=>paint(skin.reply,s):s=>paint('204;204;204',s),          // 正文 #CCCCCC
  bright:light?s=>paint(skin.accent,s):s=>paint('242;242;242',s),          // 亮白强调/用户提问 #F2F2F2
  codeInk:light?s=>paint(skin.speaker,s):s=>paint('177;185;249',s),        // 行内代码 #B1B9F9 浅蓝紫
  terra:light?s=>paint(skin.accent,s):s=>paint('233;154;122',s),           // 陶土橘粉 #E99A7A：正在跑的动词、活跃圆点
  ok:light?s=>paint(skin.speaker,s):s=>paint('78;186;101',s),              // 柔和绿 #4EBA65：成功圆点 ●
  coral:light?s=>paint(skin.bad,s):s=>paint('255;107;128',s),              // 珊瑚红 #FF6B80：权限全放行警示态
  subInk:light?s=>paint(skin.muted,s):s=>paint('168;168;168',s),           // 次级说明灰 #A8A8A8：└ 子行、耗时/token
  userBar:s=>enabled&&s?`\x1b[38;2;242;242;242m\x1b[48;2;50;50;50m${s}\x1b[0m`:s, // 用户回显深灰底条 #323232 + 白字
  inputRule:s=>paint(light?skin.accent:'255;186;46',s),                  // 输入框顶粗线：橙黄（与加厚像素猫同色），不再深灰
  mdTheme:enabled&&!light?MD_DARK_THEME:undefined,
  bg:skin.bg,accentRgb:skin.accent.split(';').map(Number),replyRgb:skin.reply.split(';').map(Number)
 }
}
export const copy={
 title:'Weekend',
 sub:'天天周末',
 hello:'醒了。活儿说清楚，我躺着办。喵。',
 idle:'/ 找功能    @ 找人    # 找群',
 busy:'忙着呢 · 直接说，或 /chahua 插话',
 menu:'↑↓ 选   Tab 收下   Esc 收起',
 paste:n=>`〔已粘贴 ${n} 字 · Ctrl+E 展开〕`,
 go:'直接说就行，不用先设置。喵'
}

// 显示宽度：中文与全角标点算 2 格。截断永远在纯文本上做，再上色 ——
// 反过来的话 ANSI 转义会被当成可见字符算进宽度，就会把右边撞烂。
// 宽字符只认中日韩和全角标点：▀ 这类方块字是窄的，按码位一刀切会把猫脸算成两倍宽
const WIDE=/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/
const wide=s=>Array.from(s).reduce((n,c)=>n+(WIDE.test(c)?2:1),0)
// 按显示宽度裁字：转义序列要整段穿过去、不算格子，不然会把 \x1b[38;2;16;17;19 从中间劈开，
// 屏幕上就剩一个裸的“<”和半条错色。裁断处补一次 reset，别让最后一格把颜色漏到下一行。
const clip=(s,max)=>{
 const clean=s.replace(/\x1b\[[0-9;]*m/g,'')
 if(wide(clean)<=max)return s
 let out='',w=0
 for(let i=0;i<s.length;){
  if(s[i]==='\x1b'){
   const m=/^\x1b\[[0-9;]*m/.exec(s.slice(i,i+24))
   if(m){out+=m[0];i+=m[0].length;continue}
  }
  const c=String.fromCodePoint(s.codePointAt(i));i+=c.length
  const cw=WIDE.test(c)?2:1
  if(w+cw>max-1)break
  out+=c;w+=cw
 }
 return out+'…'+(out.includes('\x1b[')?'\x1b[0m':'')
}

// ── 猫脸：用半块字符 ▀ 铺成实心像素脸，一个格子能同时给上/下两个颜色 ──
// ── 猫脸：手点的像素图，不是公式算的 ──
// 只写左半边（22 列），程序镜像成整张脸：脸宽、耳朵、眼睛、嘴角全都量得出来，
// 想改形状直接改下面这几张表，不用碰渲染。所有五官都占两行像素，
// 因为 ▀ 一个字符格顶两行——只画一行的线，会被半块字符切成一串碎点。
const ART_HALF=22, ART_W=ART_HALF*2, ART_H=24
const ART_HEAD={2:13,3:12,4:10,5:8,6:6,7:5,8:4,9:3,10:2,11:1,12:0,13:0,14:1,15:1,16:2,17:3,18:5,19:8,20:11,21:14}
const ART_EAR=[[0,6,7],[1,5,8],[2,4,9],[3,3,9],[4,2,8],[5,2,7],[6,3,6]]
const ART_EAR_IN=[[1,6,7],[2,5,7],[3,5,6]]
const ART_FEATURES=[
 // 眼睛：两道厚上睑压下来，只剩一条白缝，竖瞳两行——就是加菲那副没睡醒的样子
 ['%',8,8,16],['%',9,8,16],
 ['O',10,9,15],['O',11,9,15],
 ['P',10,12,13],['P',11,12,13],
 // 鼻
 ['-',14,20,21],['-',15,19,21],
 // 嘴：两边上翘、中间压低，一段接一段，别断成三个孤岛
 ['-',16,9,11],['-',17,9,11],
 ['-',17,11,13],['-',18,11,13],
 ['-',18,13,20],['-',19,13,20],
 // 额头两条竖纹
 ['%',4,10,11],['%',5,10,11],
 ['%',4,15,16],['%',5,15,16]
]
function drawCat(){
 const g=new Uint8Array(ART_W*ART_H)
 const put=(y,a,b,v)=>{for(let x=a;x<=b;x++){g[y*ART_W+x]=v;g[y*ART_W+(ART_W-1-x)]=v}}
 for(const [y,l] of Object.entries(ART_HEAD))put(+y,l,ART_HALF-1,1)
 for(const [y,a,b] of ART_EAR)put(y,a,b,1)
 for(const [y,a,b] of ART_EAR_IN)put(y,a,b,2)
 for(const [ch,y,a,b] of ART_FEATURES)put(y,a,b,{'#':1,'%':2,'O':3,'P':4,'-':2}[ch])
 return g
}
const CAT=drawCat()
const scale=(rgb,k)=>rgb.map(v=>Math.max(0,Math.min(255,Math.round(v*k))))

// 开机卡用的那张小脸：16 格宽、8 行，也是手点的，不是把大脸压扁 ——
// 压扁的话两只眼睛会糊成一条白杠。一个字符格当 1 像素宽、2 像素高用，用底色空格填，
// 不用 █ 或 ▀，所以窄屏也不会露半格拼缝。开机卡要的是“点头像”那个量级，
// 不是一张把屏幕吃掉的画，所以默认就用这张小的。
// '1' 脸 / '2' 暗部 / '3' 眼白 / '4' 瞳，'.' 空
const MINI=(()=>{
 const W=16,rows=[],mk=fn=>{const r=new Array(W).fill('.');fn((a,b,t)=>{for(let x=a;x<=b;x++)r[x]=t});return r.join('')}
 rows.push(mk(p=>{p(2,4,'1');p(11,13,'1')}))                                    // 耳尖
 rows.push(mk(p=>p(2,13,'1')))                                                   // 头顶，耳朵接上来
 rows.push(mk(p=>{p(1,14,'1');p(3,6,'2');p(9,12,'2')}))                          // 腮帮子张开，厚上睑压下来
 rows.push(mk(p=>{p(0,15,'1');p(3,6,'3');p(9,12,'3');p(4,5,'4');p(10,11,'4')}))   // 一条白缝 + 竖瞳
 rows.push(mk(p=>{p(0,15,'1');p(7,8,'2')}))                                      // 鼻
 rows.push(mk(p=>p(0,15,'1')))                                                   // 空一行，鼻子和嘴才不粘成一团
 rows.push(mk(p=>{p(0,15,'1');p(4,11,'2')}))                                     // 嘴
 rows.push(mk(p=>p(2,13,'1')))                                                   // 下巴收一点
 return rows
})()

// 生成猫脸：cols 太窄就给一行小记号，别硬塞一张糊脸。
// squeeze=true 用那张 14 格的小脸（开机卡默认走这条）；
// 只有环境变量 WK_FACE=big 才回到 44 格那张大脸。
export function mascot(ink,cols,{maxW=44,squeeze=true}={}){
 const need=(squeeze?16:ART_W)+6
 if(!ink||!ink.color||cols<need)return [`  ${ink?.accent?ink.accent('=^._.^='):'=^._.^='}`]
 const body=scale(ink.accentRgb,0.72),stripe=scale(ink.accentRgb,0.40),eye=ink.replyRgb.map(v=>Math.min(255,v+12)),pupil=[16,16,18]
 const hex=rgb=>rgb.join(';')
 const tone={1:hex(body),2:hex(stripe),3:hex(eye),4:hex(pupil)}
 if(squeeze)return MINI.map(row=>{
  let line=''
  for(const ch of row){
   // 用“底色空格”填，不用 █：█ 的字形带边缝，缩到小字号会格与格之间露细线。
   if(ch==='.'){line+=`\x1b[48;2;${ink.bg}m `;continue}
   line+=`\x1b[48;2;${tone[ch]}m `
  }
  return line+'\x1b[0m'
 })
 const K=1
 // 并列时取两像素里“更强”的那个：脸=1、暗部=2、眼白=3、瞳=4，拿大的就不会把眼睛抹掉
 const at=(y,x)=>{let v=0;for(let i=0;i<K;i++){const xx=x+i;if(xx<ART_W)v=Math.max(v,CAT[y*ART_W+xx])}return v}
 let x0=ART_W,y0=ART_H,x1=-1,y1=-1
 for(let y=0;y<ART_H;y++)for(let x=0;x<ART_W;x++)if(CAT[y*ART_W+x]){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y)}
 if((y1-y0)%2===1)y1--
 const cellsAll=Math.floor((x1-x0+1)/K),w=Math.min(cellsAll,maxW),startCell=Math.floor((cellsAll-w)/2)
 const lines=[]
 for(let y=y0;y<=y1;y+=2){
  let line=''
  for(let c=0;c<w;c++){
   const x=x0+(startCell+c)*K
   const a=at(y,x),b=at(y+1,x)
   if(!a&&!b){line+=`\x1b[48;2;${ink.bg}m `;continue}
   // 上下两像素同色就整格刷底色，不用半块字符 —— 半块的字形在有些终端里会露出小方块印记
   if(a===b){line+=`\x1b[48;2;${tone[a]}m `;continue}
   // 一个格子能画两个像素：上半用颜色、下半用底色。只剩下半像素时改用 ▄，
   // 否则上半格会凭空多出一块色，脸边上就会冒出一排莫名其妙的方块。
   if(a&&b)line+=`\x1b[38;2;${tone[a]}m\x1b[48;2;${tone[b]}m▀`
   else if(a)line+=`\x1b[38;2;${tone[a]}m\x1b[48;2;${ink.bg}m▀`
   else line+=`\x1b[38;2;${tone[b]}m\x1b[48;2;${ink.bg}m▄`
  }
  lines.push(line+'\x1b[0m')
 }
 return lines
}

// 开机卡：三行缩略猫 + 右边两行状态，再一条贯通分隔线收口。
// 规矩（改这块之前先读）：
//   1. 开机只说三件事——模型连没连上、权限开到哪、记忆开没开。目录、皮肤、搭档、
//      单价、分组倍率全收进 /config，等用户自己去看；开场白不该替用户背配置。
//   2. 颜色只留这一个强调色，且只点两处：模型名、那句“直接说就行”。猫和线一律用
//      rule（暗），它们只是结构，不是信息。
//   3. 不画半截框。要收口就画一条从左边通到底的 ─，要么一条都不画。
//   4. 权限全放行是风险项，给个反色小牌子 !全放行，不涂红也不用整行提醒。
// 故意不做成需要操作的向导：回车不用按，打字就能开始；要改设置走 /config。
const visible=s=>Array.from(s.replace(/\x1b\[[0-9;]*m/g,'')).reduce((n,c)=>n+(WIDE.test(c)?2:1),0)
const padRight=(s,w)=>{const d=w-visible(s);return d>0?s+' '.repeat(d):s}

// 三行缩略猫：无色（NO_COLOR / 管道）兜底用细线三行版；有色 TTY 走下面的实心像素胖橘猫。
export const CAT3=[' /\\_/\\','( o.o )',' > ^ <']

// ── 加厚像素猫（3 行高 × 14 格宽 = 6 像素行高）：手点像素表，非公式缩放 ──
// 毛色专门用加菲猫的亮橙黄，不再拿暗灰 rule 画猫；深橘画厚上睑/鼻/嘴，暖白画眼白缝，深褐画瞳孔。
// 渲染用 ▀ 半块：1 格同时装上下两个像素，6 像素行正好压成 3 行字高，跟右边三行字严丝合缝顶对齐，不撑歪首屏。
const CAT_GOLD=[255,186,46]     // 橙黄主毛色（用户指定）
const CAT_GOLD_DARK=[140,96,24] // 橙黄压暗 0.55 的条纹/鼻/嘴色
const CAT_EYE_WHITE=[246,240,226]
const CAT_PUPIL=[32,25,17]
const CAT16=(()=>{
 const W=14,px=new Array(6*W).fill('.')
 const put=(y,a,b,v)=>{for(let x=a;x<=b;x++){px[y*W+x]=v;px[y*W+(W-1-x)]=v}}
 // 先铺脸型轮廓（'1' 毛色），再叠五官暗部（'2'）和眼睛（'3' 眼白 / '4' 瞳）
 put(0,2,3,'1')          // R0 左右耳尖
 put(1,1,4,'1')          // R1 耳身张开，中间 5..8 留耳间凹口
 put(2,0,6,'1')          // R2 额头与腮帮上沿铺满（0..13 整行）
 put(3,0,6,'1')          // R3 脸颊最宽处
 put(4,0,6,'1')          // R4 腮帮下沿
 put(5,2,6,'1')          // R5 圆下巴收窄
 // 五官：厚上睑 + 半睁眼缝 + 竖瞳 + 小圆鼻 + ω 形嘴
 put(2,2,4,'2')          // R2 厚上睑压下来（眼窝在左 2..4，镜像 9..11）
 put(3,2,4,'3')          // R3 眼白缝
 put(3,3,3,'4')          // R3 竖瞳（懒洋洋眯着）
 put(4,6,6,'2')          // R4 正中小圆鼻（6 与镜像 7 连成 6..7 两格宽）
 put(5,4,5,'2')          // R5 两侧嘴角上扬弧线（4..5 与镜像 8..9）
 return [0,1,2,3,4,5].map(y=>px.slice(y*W,(y+1)*W))
})()
function thickCatLines(ink){
 const w=14
 const bgKey=`48;2;${ink.bg}`
 return [0,1,2].map(r=>{
  let s=''
  for(let x=0;x<w;x++){
   const a=CAT16[r*2][x],b=CAT16[r*2+1][x]
   const fg=t=>t==='1'?CAT_GOLD:t==='2'?CAT_GOLD_DARK:t==='3'?CAT_EYE_WHITE:CAT_PUPIL
   if(a==='.'&&b==='.'){s+=`\x1b[${bgKey}m `;continue}
   if(a===b){s+=`\x1b[48;2;${fg(a).join(';')}m `;continue}
   if(a==='.'&&b!==''){s+=`\x1b[38;2;${fg(b).join(';')}m\x1b[${bgKey}m▄`;continue}
   if(b==='.'&&a!==''){s+=`\x1b[38;2;${fg(a).join(';')}m\x1b[${bgKey}m▀`;continue}
   s+=`\x1b[38;2;${fg(a).join(';')}m\x1b[48;2;${fg(b).join(';')}m▀`
  }
  return s+'\x1b[0m'
 })
}

export function welcome(ink,cols,dir,mode,{
 model=null,remote=null,access=null,accessId=null,memory=null,flags='',recall=0,rows:rowsAvail=0
}={}){
 const muted=s=>ink?ink.muted(s):s
 const rule=s=>ink?ink.rule(s):s
 const reply=s=>ink?ink.reply(s):s
 const accent=s=>ink?ink.accent(s):s
 const risk=s=>ink&&ink.badge?ink.badge(s):'!'+s

 // 状态只两行：第一行“模型连没连上 + 权限开到哪”，第二行“记忆开没开 + 当前模式”。
 // 单价、分组倍率、目录、皮肤、搭档分工都不在这儿——那些进 /config。
 const bits=[]
 bits.push(model?accent(model):(ink?ink.warn('没连模型'):'没连模型'))
 if(remote!==null)bits.push(muted(remote?'远程':'本地'))
 bits.push(accessId==='full'?risk('全放行'):muted(access||'按默认'))
 const line1=bits.join(muted(' · '))
 const line2=[memory?muted(memory):'',flags?muted(flags):''].filter(Boolean).join(muted(' · '))
 const footCmds=muted('/config   /new   /deep')
 // 右下角那个数只报“开机回带了多少条聊天”，说清是条数，不冒充对话轮数。
 const footRounds=recall>0?rule('   回带 '+recall+' 条'):''

 const out=['']
 const usePixelCat=!!(ink&&ink.color)
 const catRows=usePixelCat?thickCatLines(ink):CAT3.map(l=>rule(l))
 const catW=usePixelCat?14:Math.max(...CAT3.map(visible)),gap=3,left=2
 const textCol=left+catW+gap
 const textW=Math.max(22,Math.min(78,cols-textCol-2))
 const div=rule('─'.repeat(textW))
 const title=reply(copy.title)+muted(' · '+copy.sub)
 const go=accent(clip(copy.go,textW))

 // 窄屏或矮屏：不硬塞三行猫，退回一行记号，但状态还是那两行，线还是那条线。
 if(cols<textCol+26||(rowsAvail&&rowsAvail<14)){
  const w=Math.max(16,cols-4)
  out.push(`  ${usePixelCat?ink.rgb(255,186,46,'=^._.^='):rule('=^._.^=')}  ${reply(copy.title)}${muted(' · '+copy.sub)}`)
  out.push(`  ${clip(line1,w)}`)
  out.push(`  ${clip(line2,w)}`)
  out.push('  '+rule('─'.repeat(w)))
  out.push(`  ${accent(clip(copy.go,w))}`)
  out.push('  '+rule('─'.repeat(w)))
  out.push(`  ${muted('/config   /new   /deep')}${recall>0?rule('   回带 '+recall+' 条'):''}`)
  out.push('')
  return out
 }

 // 宽屏：猫三行在左，右边第一行标题、第二三行状态；第四行起全部走同一条左基线，
 // 这样线和字都从同一列起，底下不会出现“半截框”。
 const right=[title,clip(line1,textW),clip(line2,textW)]
 for(let i=0;i<3;i++){
  out.push(' '.repeat(left)+padRight(catRows[i],catW)+' '.repeat(gap)+right[i])
 }
 const base=' '.repeat(textCol)
 out.push(base+div)
 out.push('')
 out.push(base+go)
 out.push('')
 out.push(base+div)
 out.push(base+footCmds+footRounds)
 out.push('')
 return out
}

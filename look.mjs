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
  // 猫脸要自己拼颜色，所以留一个裸的 24 位上色口子
  rgb:(r,g,b,s)=>paint(`${r};${g};${b}`,s),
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
const clip=(s,max)=>{
 if(wide(s)<=max)return s
 let out='',w=0
 for(const c of s){
  const cw=WIDE.test(c)?2:1
  if(w+cw>max-1)break
  out+=c;w+=cw
 }
 return out+'…'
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

// 开机卡：左边一张猫脸，右边三行“我现在是什么状态”，最后一句“直接开始”。
// 故意不做成需要操作的向导：回车不用按，打字就能开始；要改设置走 /settings。
// 宽屏走横排（图和字并排，省一半高度），窄屏或矮屏退回竖排、再退回一行记号。
const visible=s=>Array.from(s.replace(/\x1b\[[0-9;]*m/g,'')).reduce((n,c)=>n+(WIDE.test(c)?2:1),0)
const padRight=(s,w)=>{const d=w-visible(s);return d>0?s+' '.repeat(d):s}

export function welcome(ink,cols,dir,mode,{model=null,access=null,skin=null,rows:rowsAvail=0}={}){
 const showFace=!rowsAvail||rowsAvail>=20
 const out=['']
 const meta=[['目录',dir],['模型',model],['权限',access],['皮肤',skin??ink.name]].filter(([,v])=>v)
 const gap='   '
 // 图多宽、字剩多少，得先量一遍。开机卡默认用 14 格的小头（点个头像的量级），
 // WK_FACE=big 才换 44 格那张大脸；字剩不到 30 格就不并排了，退回竖排。
 const wantBig=process.env.WK_FACE==='big'
 let face=showFace?mascot(ink,cols,{squeeze:!wantBig}):null
 let faceW=face?Math.max(...face.map(visible)):0
 const room=w=>cols-w-gap.length-4
 if(showFace&&room(faceW)<30)face=null
 // 右边的字：标题、招呼、四行状态、一句开始
 const side=(w)=>[
  `${ink.accent(copy.title)}${ink.muted(' · '+copy.sub)}`,
  ink.reply(clip(copy.hello,w)),
  ...meta.map(([k,v])=>ink.muted(clip(`${k}  ${v}`,w))),
  ink.muted(clip('搭档  加菲猫统筹 · 欧迪跑腿 · 乔恩审查',w)),
   ink.accent(clip(copy.go,w))
 ]
 // 横排：图占 faceW，中间空三格，剩下的都归字；字至少留 30 格才值得并排
 const asideW=room(faceW)
 if(face&&asideW>=30){
  const sideLines=side(asideW)
  const top=Math.max(0,Math.floor((face.length-sideLines.length)/2))
  for(let i=0;i<Math.max(face.length,sideLines.length+top);i++){
   const art=i<face.length?face[i]:''
   const txt=sideLines[i-top]??null
   out.push('  '+padRight(art,faceW)+gap+(txt??''))
  }
  out.push('')
  return out
 }
 if(face){for(const line of face)out.push('  '+line);out.push(`  ${ink.accent(copy.title)}${ink.muted(' · '+copy.sub)}`)}
 else out.push(`  ${ink.accent('=^._.^=')}  ${ink.accent(copy.title)}${ink.muted(' · '+copy.sub)}`)
 out.push(`  ${ink.reply(clip(copy.hello,Math.max(8,cols-4)))}`)
 for(const [k,v] of meta)out.push(`  ${ink.muted(clip(`${k}  ${v}`,Math.max(10,cols-4)))}`)
 out.push(`  ${ink.accent(clip(copy.go,Math.max(8,cols-4)))}`)
 out.push('')
 return out
}

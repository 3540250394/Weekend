// 长文深度交流模式：只干一件事——把话想透，再写成一篇能读的长文。
// 这里不设字数闸。长文不是靠「至少写 X 字」逼出来的，是靠三件东西撑住的：
//   1) 工具压到最低：只有查证用的只读工具，轮次有预算，省下的上下文和预算全给正文；
//   2) 上下文别被工具往返搅碎：一次问清楚，一次写到底；
//   3) agent 自带的续写机制：输出触顶就从断句处接着写，不需要人喊「继续」。
// 这个文件只放边界和文案，能离线测；具体挂在哪个 runAgent 上由 main 决定。

// 长文模式放行的工具：全是「看」的，没有「改」的。
// 不放开 write/edit/patch/command/exec_command/cli_hub/write_stdin —— 那是干活模式的事，
// 混进来就会出现「写到一半跑去装依赖」这种断气。
export const DEEP_TOOLS=new Set(['read','search','list','web_fetch','read_result','view_image'])

export function filterDeepTools(specs=[]){
 const out=[]
 for(const t of specs){
  const name=t?.name??t?.function?.name
  if(typeof name!=='string')continue
  if(DEEP_TOOLS.has(name))out.push(t)
 }
 return out
}

// 一轮最多翻几次。4 次够核实两三个具体事实，再多就是在用工具逃避写作。
export const DEEP_MAX_ROUNDS=+(process.env.WK_DEEP_MAX_ROUNDS||4)||4

// 第一轮就得写到这个量级，不然「深度」是空的。这是下限不是上限，正文不封顶。
export const DEEP_MIN_CHARS=+(process.env.WK_DEEP_MIN_CHARS||1200)||1200

export const DEEP_SYSTEM=`你在「长文深度交流」模式里。这一局的活只有一件：把问题想透，然后一次写成一篇能读的长文。

- 正文就是交付。先在心里立住结构，再一气写下来。长度由内容决定：别为了短砍掉论据，也别为了长灌水。
- 工具是配角。read/search/list/web_fetch 只用来核实一个具体事实、看一段原文。能省就省，不要为了「显得在工作」反复翻同一堆东西。
- 写成连贯的段落。能自然行文就别拆成「1. 2. 3.」的清单；小标题只在真的换了一层意思时用。
- 不写过程。不要「我先看看」「接下来我要」这类话，直接把内容摆出来。
- 写不完就接着写。输出触顶会自动从断句处续上，你不要自己收尾、不要提前总结、不要在中途说「以上」。
- 想深一点再动手：谁的立场、什么前提、哪一步最容易错、有没有反例。这些要进正文，不是进思考。`

export const DEEP_EXPANSION_NUDGE=`这轮写得太短，撑不起深度。别去找新工具，也别重新开场：就着已经写出来的这一段往下写，把机制、因果、反例、具体场景补足，写到你真觉得说完了为止。`

// 终端上就这几行。状态压一行，说明留给命令自己。
export function renderDeep(on){
 if(on)return [
  '已进长文深聊：这一局只写不干别的。',
  '工具收到 '+DEEP_TOOLS.size+' 个只读的（'+[...DEEP_TOOLS].join('/')+'），一轮最多翻 '+DEEP_MAX_ROUNDS+' 次，剩下的预算全给正文。',
  '正文不设字数闸：第一轮就要写够 '+DEEP_MIN_CHARS+' 字，写不完自动从断句处续上，不用你喊继续。',
  '再敲 /deep 退出。'
 ].join('\n')
 return '已退出长文深聊：工具、轮次、上下文都回到常态，该怎么干还怎么干。'
}

export const DEEP_ALIASES=['/deep','/长文','/深聊','/长文深聊']

// 开关解析：翻面 / 硬开 / 硬关，三种都要能一句话到位。
// 只认 off 的老写法有个坑——开着的时候敲 `/deep on` 会被当成翻面，一敲就关，
// 反着来最招人恨，所以 on/off 必须是「说到做到」，空参数才翻面。
export function parseModeArg(how,current=false){
 const s=String(how??'').trim().toLowerCase()
 if(/^(off|no|exit|退出|关|关掉|关闭|不看了)$/i.test(s))return {on:false,explicit:'off'}
 if(/^(on|yes|开|开启|打开|要)$/i.test(s))return {on:true,explicit:'on'}
 return {on:!current,explicit:'toggle'}
}

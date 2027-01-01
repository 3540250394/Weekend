// 用户可选审批等级：/ask 打开选择器，默认「自动化」（只读与网页抓取免审，写文件与命令仍逐次审批）。
// 权限映射直接喂给 agent() 的 permissions，兼容 tools.mjs 与 codex-tools.mjs 的 checkPerm。
export const APPROVAL_MODES=[
 {id:'auto',label:'自动化（默认）',hint:'只读、读图与网页抓取免审；写文件、命令执行逐次审批',
  // 显式声明派生子代理/委派/宿主动作权限：非 full 档一律 ask，不靠调用方回退默认值兜底
  perms:{read:'allow',write:'ask',command:'ask',web_fetch:'allow',network:'deny',mcp:'ask',agent:'ask',delegate:'ask',action:'ask',send_message:'ask',task_stop:'ask',memory_manage:'ask'}},
 {id:'lax',label:'省心',hint:'只读、写文件与网页抓取免审；命令执行仍需审批',
  perms:{read:'allow',write:'allow',command:'ask',web_fetch:'allow',network:'deny',mcp:'ask',agent:'ask',delegate:'ask',action:'ask',send_message:'ask',task_stop:'ask',memory_manage:'ask'}},
 {id:'full',label:'全放行',hint:'全部免审，含任意 shell；最快但风险最高',
  perms:{read:'allow',write:'allow',command:'allow',web_fetch:'allow',network:'deny',mcp:'allow',agent:'allow',delegate:'allow',action:'allow',send_message:'allow',task_stop:'allow',memory_manage:'allow'}},
 {id:'strict',label:'逐次审批',hint:'所有操作每次都问（旧默认）',
  perms:{read:'ask',write:'ask',command:'ask',web_fetch:'ask',network:'deny',mcp:'ask',agent:'ask',delegate:'ask',action:'ask',send_message:'ask',task_stop:'ask',memory_manage:'ask'}},
]
const ALIASES={自动化:'auto',省心:'lax',全放行:'full',全部免审:'full',逐次审批:'strict',每次都问:'strict',默认:'auto'}
export function normaliseApprovalMode(x){
 const s=String(x??'').trim().toLowerCase()
 if(!s)return null
 const byIdx=APPROVAL_MODES[Number(s)-1]
 if(/^\d+$/.test(s)&&byIdx)return byIdx.id
 if(APPROVAL_MODES.some(m=>m.id===s))return s
 if(ALIASES[s])return ALIASES[s]
 for(const [k,v] of Object.entries(ALIASES))if(s.includes(k))return v
 return null
}
export function approvalPerms(mode='auto'){
 const m=APPROVAL_MODES.find(x=>x.id===mode)||APPROVAL_MODES[0]
 return {...m.perms}
}
// 权限可以是对象（静态档）或函数（每次检查时实时取当前审批等级）。
// 中途 /ask 切档必须生效，就得让所有判定点走这里，不能在 agent 启动时拍快照。
export function resolvePermissions(p){
 if(typeof p==='function')return {...(p()||{})}
 return {...(p||{})}
}

// src/skills.mjs — Weekend 的 SKILL.md 技能发现、解析与会话内激活规则
// 原则（贴合 Claude Code 渐进披露）：系统提示词常驻「一行一条的技能索引」；
// SKILL.md 全文只在用户 /skill 激活或模型 action('skill') 调用时按需读取并进入上下文，不白白烧每轮 token。
import {readFileSync,existsSync,readdirSync,statSync} from 'node:fs'
import {join,isAbsolute,basename} from 'node:path'
import {fileURLToPath} from 'node:url'

// Weekend 自带的技能库目录（与安装位置绑定，不随用户切换任务工作目录而丢失）
export const GLOBAL_SKILLS_DIR=fileURLToPath(new URL('../../skills/',import.meta.url))

// 支持 YAML frontmatter 里最常用的两种多行描述写法（> 折叠、| 竖块），其余键按单行键值解析
export function parseSkillMd(md){
 const src=String(md??'')
 const fm=src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
 if(!fm)throw Error('SKILL.md 缺少 --- frontmatter')
 const meta={}
 const lines=fm[1].split(/\r?\n/)
 for(let i=0;i<lines.length;i++){
  const l=lines[i]
  if(!l.trim()||/^\s+/.test(l))continue
  const c=l.indexOf(':');if(c<=0)continue
  const key=l.slice(0,c).trim(),rawVal=l.slice(c+1).trim()
  if((rawVal==='>'||rawVal==='|'||rawVal==='>-'||rawVal==='|-')){
   const buf=[]
   while(i+1<lines.length&&(/^\s+/.test(lines[i+1])||!lines[i+1].trim())){
    i++;const t=lines[i].trim();if(t)buf.push(t)
   }
   meta[key]=rawVal.startsWith('|')?buf.join('\n'):buf.join(' ')
  }else{
   meta[key]=rawVal.replace(/^['"](.*)['"]$/,'$1')
  }
 }
 if(!meta.name||!meta.description)throw Error('SKILL.md frontmatter 需要 name 和 description')
 const body=src.slice(fm.index+fm[0].length).trim()
 return {meta,body}
}

const DIR_NAMES=new Set(['.git','node_modules','__pycache__'])
let cacheRoot='',cacheAt=0,cacheList=[]
export function listSkills(skillsRootDir,{refresh=false}={}){
 if(!skillsRootDir||!existsSync(skillsRootDir))return []
 if(!refresh&&cacheRoot===skillsRootDir&&Date.now()-cacheAt<3000)return cacheList
 const out=[]
 for(const name of readdirSync(skillsRootDir)){
  if(DIR_NAMES.has(name)||name.startsWith('.'))continue
  const dir=join(skillsRootDir,name),file=join(dir,'SKILL.md')
  try{if(!statSync(dir).isDirectory()||!existsSync(file))continue}catch{continue}
  try{
   const {meta,body}=parseSkillMd(readFileSync(file,'utf8'))
   out.push({name:String(meta.name||name).trim(),dirName:name,description:String(meta.description||'').replace(/\s+/g,' ').trim(),argumentHint:String(meta['argument-hint']||'').trim(),dir,file,body})
  }catch{/* 单个目录 SKILL.md 不合法不拖垮整个技能列表 */}
 }
 cacheRoot=skillsRootDir;cacheAt=Date.now();cacheList=out
 return out
}

export function resolveSkill(query,skillsRootDir=GLOBAL_SKILLS_DIR,workspaceRoot=''){
 let q=String(query||'').trim().replace(/^['"]|['"]$/g,'')
 if(!q)return null
 const clean=q.split(/\s+/)[0] // 第一个词是名称/目录，后面可跟 ponytail lite 之类的参数（由正文规则解释）
 const all=[...listSkills(GLOBAL_SKILLS_DIR),...(workspaceRoot&&workspaceRoot!==GLOBAL_SKILLS_DIR?listSkills(join(workspaceRoot,'skills')):[]),...(skillsRootDir!==GLOBAL_SKILLS_DIR?listSkills(skillsRootDir):[])]
 const direct=all.find(s=>s.name.toLowerCase()===clean.toLowerCase()||s.dirName.toLowerCase()===clean.toLowerCase())
 if(direct)return direct
 const candidates=[]
 if(isAbsolute(clean))candidates.push(clean)
 if(workspaceRoot)candidates.push(join(workspaceRoot,clean))
 candidates.push(clean)
 for(const d of candidates){
  const f=join(d,'SKILL.md')
  if(existsSync(f)){
   const {meta,body}=parseSkillMd(readFileSync(f,'utf8'))
   return {name:String(meta.name||basename(d)).trim(),dirName:basename(d),description:String(meta.description||'').replace(/\s+/g,' ').trim(),argumentHint:String(meta['argument-hint']||'').trim(),dir:d,file:f,body}
  }
 }
 return null
}

// 会话内已激活的技能规则（进程内存：随 Weekend 进程生命周期，不写死到用户磁盘配置，避免污染后续不想要的项目）
const active=new Map()
export function activateSkill(s,note=''){
 if(!s||!s.name)return
 active.set(s.name.toLowerCase(),{name:s.name,body:s.body,dir:s.dir,note:String(note||'').trim(),activatedAt:Date.now()})
}
export function deactivateSkill(name){
 return active.delete(String(name||'').toLowerCase())
}
export function isSkillActive(name){return active.has(String(name||'').toLowerCase())}
export function activeSkillNames(){return [...active.values()].map(x=>x.name)}
export function clearActiveSkills(){active.clear()}
export function isPonytailOffPrompt(prompt){
 return /(?:stop\s+ponytail|normal\s+mode)/i.test(String(prompt||''))
}

export function activeSkillsPrompt(){
 if(!active.size)return ''
 const parts=[...active.values()].map(s=>`### 技能：${s.name}${s.note?`（本次指定参数：${s.note}，覆盖正文里的默认档位）`:''}\n${s.body}`)
 return '\n【已加载并激活的技能规则（本轮及后续持续生效，优先级高于一般编码习惯；用户明确叫停才停）】\n'+parts.join('\n\n')+'\n'
}

export function skillIndexPrompt(){
 const map=new Map()
 for(const s of [...listSkills(GLOBAL_SKILLS_DIR)])map.set(s.name.toLowerCase(),s)
 const list=[...map.values()]
 if(!list.length)return ''
 const lines=list.map(s=>`- ${s.name}${s.argumentHint?' '+s.argumentHint:''}：${s.description.slice(0,96)}${s.description.length>96?'…':''}${isSkillActive(s.name)?'（已激活）':''}`)
 return '\n【可用 Skill 技能索引（按需加载，别一次性全读）】\n'+lines.join('\n')+
  '\n写代码/改 bug/重构/选依赖或用户提到精简、懒一点、最简方案、过度设计时，先用 action 工具调用 name="skill"、args="ponytail" 读取完整规则再动手；用户点名某个技能名时同样用 action(name="skill", args="技能名") 加载。闲聊、文案、非编程问答不要加载 ponytail。'
}

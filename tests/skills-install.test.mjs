// ponytail 等 SKILL.md 技能装进 Weekend 后的发现、加载、激活注入与关闭测试（离线、不连模型）
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {abilities} from '../src/cli/capabilities.mjs'
import {listSkills,resolveSkill,activateSkill,deactivateSkill,activeSkillsPrompt,skillIndexPrompt,isPonytailOffPrompt,GLOBAL_SKILLS_DIR} from '../src/cli/skill-loader.mjs'
import {lookup,aiActionCatalog,helpText} from '../src/cli/command-registry.mjs'
import {agent} from '../src/core/agent-loop.mjs'

test('ponytail 技能族已装进 Weekend skills/ 目录，多行 description 折叠解析正确',()=>{
 const list=listSkills(GLOBAL_SKILLS_DIR,{refresh:true})
 const names=list.map(s=>s.name)
 for(const n of ['ponytail','ponytail-audit','ponytail-review','ponytail-debt','ponytail-gain','ponytail-help']){
  assert.ok(names.includes(n),'技能索引包含 '+n)
 }
 const p=list.find(s=>s.name==='ponytail')
 assert.ok(p.description.length>60,'多行 > 折叠 description 拼成完整句子而不是一个 > 符号')
 assert.ok(p.body.includes('# Ponytail')&&p.body.includes('## The ladder'),'SKILL.md 正文完整保留')
 assert.ok(skillIndexPrompt().includes('ponytail')&&skillIndexPrompt().length<1800,'索引块精简不爆 token：'+skillIndexPrompt().length)
})

test('按名字 resolveSkill 与 loadSkill 幂等加载（重复加载/重启后启用不报错）',()=>{
 const s=resolveSkill('ponytail')
 assert.ok(s&&s.name==='ponytail','ponytail 可按短名解析，无需绝对路径')
 const db=new DatabaseSync(':memory:')
 const caps=abilities({db,dir:process.cwd()})
 const a=caps.loadSkill(s.dir)
 const b=caps.loadSkill(s.dir)
 assert.equal(a.id,'skill:ponytail')
 assert.equal(a.state,'enabled')
 assert.equal(b.state,'enabled')
 assert.ok(b.body.includes('lazy senior developer'))
 assert.ok(a.description.length>60)
 db.close()
})

test('激活规则进 system 提示词，/ponytail lite 强度覆盖默认档，stop ponytail 可关闭',async()=>{
 try{
  const p=resolveSkill('ponytail')
  activateSkill(p,'lite')
  assert.ok(isPonytailOffPrompt('stop ponytail'))
  assert.ok(!isPonytailOffPrompt('请继续干活'))

  const seenSystems=[]
  let calls=0
  const fakeGen=async msgs=>{calls++;seenSystems.push(msgs[0].content);return {content:'好的，按最简方案来。',toolCalls:null}}
  fakeGen.nativeTools=true

  // 1) 已激活 ponytail：system 带完整正文与 lite 参数说明
  await agent({root:GLOBAL_SKILLS_DIR.replace(/skills[\\/]$/,''),prompt:'帮我写个去重函数',generate:fakeGen,maxRounds:1,minDeepChars:0})
  assert.ok(seenSystems[0].includes('【可用 Skill 技能索引'),'system 含技能索引')
  assert.ok(seenSystems[0].includes('本次指定参数：lite'),'system 记录 lite 强度覆盖')
  assert.ok(seenSystems[0].includes('The ladder'),'system 注入 ponytail 完整阶梯规则')

  // 2) 模拟用户说 stop ponytail：下一轮 agent() 入口自动停用 ponytail
  await agent({root:process.cwd(),prompt:'stop ponytail',generate:fakeGen,maxRounds:1,minDeepChars:0})
  assert.ok(!seenSystems[1].includes('### 技能：ponytail'),'stop ponytail 后正文不再注入 system')
  assert.ok(seenSystems[1].includes('【可用 Skill 技能索引'),'停用后索引仍在，方便以后重新开启')
 }finally{deactivateSkill('ponytail')}
})

test('/skill 与 /ponytail 在命令注册表、help 和模型 action 目录中可见',()=>{
 assert.ok(lookup('/ponytail')&&lookup('/skill'),'lookup 找得到命令')
 assert.ok(helpText({all:true}).includes('/ponytail'),'help 文本含 /ponytail')
 assert.ok(aiActionCatalog().includes('ponytail')&&aiActionCatalog().includes('skill'),'模型 action 目录开放 skill 和 ponytail')
})

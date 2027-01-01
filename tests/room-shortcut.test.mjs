// 回归：Markdown 正文（# 标题 / 多行规则文本）不能被「#群名」切群快捷方式吞掉，只有独占一行的 #群名 才算命令。
import test from 'node:test'
import assert from 'node:assert/strict'
import {roomShortcutName} from '../src/cli/command-registry.mjs'

test('独占一行的 #群名 才解析为切群候选',()=>{
 assert.equal(roomShortcutName('#私聊'),'私聊')
 assert.equal(roomShortcutName('  #协作_abc  '),'协作_abc')
 assert.equal(roomShortcutName('#不存在的群'),'不存在的群')
})

test('# 后面带空格的 Markdown 标题不是切群命令',()=>{
 assert.equal(roomShortcutName('# 道德经·四十二章'),null)
 assert.equal(roomShortcutName('# 标题'),null)
 assert.equal(roomShortcutName('  # 标题  '),null)
})

test('多行正文（哪怕第一行是 #标题）不是切群命令',()=>{
 const text=[
  '# 道德经·四十二章',
  '# 道生一，一生二，二生三，三生万物。万物负阴而抱阳，冲气以为和。',
  '',
  'rule 道 一',
  'rule 一 二',
  'rule 二 三',
  'rule 三 万物',
  'focus 万物',
  'fact 道 true',
  'judge true',
  'why',
 ].join('\n')
 assert.equal(roomShortcutName(text),null)
 assert.equal(roomShortcutName('#私聊\n顺便帮我看看文件'),null,'多行不能只因为第一行像群名就吞掉整段')
})

test('普通正文与井号标签不算切群',()=>{
 assert.equal(roomShortcutName('帮我看看这份材料'),null)
 assert.equal(roomShortcutName('C# 和 #标签 混在一起'),null)
 assert.equal(roomShortcutName('#'),null,'光一个 # 不认成空群名')
 assert.equal(roomShortcutName('## 二级标题'),null)
})

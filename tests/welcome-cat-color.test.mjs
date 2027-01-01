// 开屏加菲猫像素脸「加厚 + 橙黄」测试：有色 TTY 走实心像素猫，无色保留原三行兜底
import test from 'node:test'
import assert from 'node:assert/strict'
import {welcome,palette} from '../src/tui/theme.mjs'

const stripSgr=s=>String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'')

test('有色开机卡：猫用橙黄像素实心块画，3 行高、14 格宽，与右侧三行字顶对齐，不撑歪排版',()=>{
 const lines=welcome(palette(true,false),110,'D:/work','模型模式',{rows:30,model:'gpt-6.3-astra',remote:true,access:'全放行',accessId:'full',memory:'记忆 开 · 混元 pro'})
 const head=lines.slice(1,4)
 assert.equal(head.length,3)
 for(const l of head){
  assert.ok(l.includes('38;2;255;186;46')||l.includes('48;2;255;186;46'),'猫身带亮橙黄 RGB(255;186;46)：'+l)
  assert.ok(!stripSgr(l).includes('/\\_/\\'),'有色模式不再用细线 CAT3')
  // 纯文本宽度：左侧 2 空格 + 14 格猫 + 3 空格间隔 + 右侧文字
  assert.ok(stripSgr(l).length>=2+14+3)
 }
 const all=lines.join('\n')
 assert.ok(all.includes('38;2;140;96;24')||all.includes('48;2;140;96;24'),'五官暗部用深橘棕压出层次')
 const divs=lines.filter(l=>l.includes('─'))
 assert.equal(divs.length,2,'仍是两条等宽贯通分隔线')
 assert.equal(divs[0].length-stripSgr(divs[0]).indexOf('─'),divs[1].length-stripSgr(divs[1]).indexOf('─'))
})

test('无色模式：保留原三行 CAT3 记号，不吐 ANSI 像素色码',()=>{
 const w=welcome(palette(false),110,null,null,{rows:30}).join('\n')
 assert.ok(w.includes(' /\\_/\\'))
 assert.ok(!w.includes('\x1b['))
})

test('窄屏降级：橙色小记号兜底，行宽不超出屏幕列数',()=>{
 const w=welcome(palette(true,false),40,null,null,{rows:30,model:'gpt-6.3-astra'})
 assert.ok(w.join('\n').includes('=^._.^='))
 for(const l of w){
  const plain=stripSgr(l)
  assert.ok(plain.length<=40,'窄屏行不超宽：'+plain)
 }
})

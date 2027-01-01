import {tmpdir} from 'node:os'
import {Hub} from '../src/rooms/event-hub.mjs'
import {studio} from '../src/rooms/room-runtime.mjs'
import assert from 'node:assert/strict'
const db=new Hub(':memory:').db,calls=[]
function open(root){return studio({db,root,roster:{私聊:['你','加菲猫','系统']},contacts:{甲:'人物动机',乙:'时间线'},generate:async msgs=>{calls.push(JSON.stringify(msgs));return '观点'+calls.length}})}
let x=open(process.cwd());x.manage('/room',['工作','甲','乙'],'私聊');const set=(...args)=>x.manage('/bot',args,'工作');set('人格','甲','优先人物欲望');set('事实','共同事实77');set('经验','甲','专属纠偏88');await x.start('工作','任务',{mode:'接力'});assert(calls[0].includes('专属纠偏88'));assert(!calls[1].includes('专属纠偏88'));assert(calls.every(s=>s.includes('共同事实77')));x=open(process.cwd());await x.start('工作','时间线',{mode:'自由'});assert.equal(calls.length,3);assert(calls[2].includes('收到交接'));assert(!calls[2].includes('优先人物欲望'));await x.start('工作','检查',{names:['甲']});assert(calls[3].includes('优先人物欲望'));x=open(tmpdir());x.manage('/room',['工作','甲','乙'],'私聊');await x.start('工作','检查',{names:['甲']});assert(!calls.at(-1).includes('共同事实77'));console.log('PASS')

import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parse,compileScript,compileTemplate,compileStyle} from 'vue/compiler-sfc'
import {build,transform} from 'esbuild'
const root=fileURLToPath(new URL('../',import.meta.url)), pack=path.join(root,'vue','VueDesigner')
const [cmd='demo',file]=process.argv.slice(2)
if(cmd==='design'){process.stdout.write(fs.readFileSync(pack+'.md'));process.exit(0)}
if(!['demo','build','stdin','designer'].includes(cmd))throw Error('demo | designer | design | build App.vue')
const source=(cmd==='stdin'?fs.readFileSync(0,'utf8'):cmd==='demo'?fs.readFileSync(new URL('./Muse.vue',import.meta.url),'utf8'):cmd==='build'?fs.readFileSync(file,'utf8'):'')||fs.readFileSync(pack+'.vue','utf8')
function check(r){if(r.errors?.length)throw Error(r.errors.join('\n'));return r}
const filename='App.vue',id='data-v-yipai',d=check(parse(source,{filename})).descriptor
if(!d.template||[d.template,d.script,d.scriptSetup,...d.styles].some(b=>b&&(b.src||b.lang||b.module)))throw Error('请使用内联 template、原生 JS 和 CSS')
const scoped=d.styles.some(b=>b.scoped)
const script=d.script||d.scriptSetup?compileScript(d,{id,genDefaultAs:'__app',fs:{fileExists:()=>false,readFile:()=>undefined}}):{content:'const __app={}',bindings:{}}
const tpl=check(compileTemplate({filename,id,scoped,source:d.template.content,transformAssetUrls:false,compilerOptions:{bindingMetadata:script.bindings}}))
const raw=d.styles.map(b=>check(compileStyle({filename,id,source:b.content,scoped:b.scoped})).code).join('\n')||'body{margin:0}'
const css=await transform(raw,{loader:'css',minify:true})
if(css.warnings.length)throw Error(css.warnings.map(x=>x.text).join(';'))
const contents=`import {createApp as __mount} from 'vue';\n${script.content}\n${tpl.code}\n__app.render=render;${scoped?`__app.__scopeId='${id}';`:''}__mount(__app).mount('#app')`
const result=await build({stdin:{contents,resolveDir:root,sourcefile:'App.vue.js'},bundle:true,write:false,minify:true,format:'iife',define:{__VUE_OPTIONS_API__:'true',__VUE_PROD_DEVTOOLS__:'false',__VUE_PROD_HYDRATION_MISMATCH_DETAILS__:'false'},plugins:[{name:'local',setup(b){b.onResolve({filter:/.*/},a=>{if(a.namespace==='file'&&a.importer.includes('node_modules'))return;if(a.path!=='vue')throw Error('只允许导入 vue')})}}]})
const base=path.join(root,'yipai','vue-output');fs.mkdirSync(base,{recursive:true});const dir=fs.mkdtempSync(path.join(base,'app-'))
const files={};for(const [name,data] of Object.entries({'App.vue':source,'app.js':result.outputFiles[0].contents,'app.css':css.code,'index.html':'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>一拍 · 创作室</title><link rel="stylesheet" href="app.css"><body style="margin:0"><div id="app"></div><script src="app.js"></script></body></html>'})){files[name]=path.join(dir,name);fs.writeFileSync(files[name],data)}console.log(JSON.stringify(files))

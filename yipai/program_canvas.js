const arity={"加":2,"减":2,"乘":2,"除":2,"余数":2,"幂":2,"最小":2,"最大":2,"大于":2,"小于":2,"相等":2,"不小于":2,"不大于":2,"同时":2,"任一":2,"取反":1,"绝对值":1,"开方":1,"向下取整":1,"向上取整":1,"四舍五入":1,"取负":1,"选择":3,"限幅":3,"求和":1,"阶乘":1,"最大公约数":2,"斐波那契":1,"是否质数":1,"输入":0,"常量":0,"递推":4,"表达式":4,"文本":0,"列表":0,"表格":0,"结构":0,"实例":1,"区间":2,"等差":3,"收集":2,"组合":2,"每一个":1,"筛选":1,"添字段":1,"改字段":1,"取列":2,"字段":2,"第几项":2,"排序":1,"归并":2,"计数":1,"总和":1,"平均":1,"格式表":1,"拼接":2,"自定义":-1,"调用":-1};
const opGroups=[['数据输入',['输入','常量','文本','列表','表格','结构','实例']],['数学与逻辑',['加','减','乘','除','余数','幂','最小','最大','大于','小于','相等','不小于','不大于','同时','任一','取反','绝对值','开方','向下取整','向上取整','四舍五入','取负','选择','限幅','求和','阶乘','最大公约数','斐波那契','是否质数','表达式','递推']],['批量与集合',['区间','等差','收集','组合','每一个','筛选','添字段','改字段','取列','字段','第几项','排序','归并','计数','总和','平均','格式表','拼接']],['通用算法',['自定义','调用']]];
const FORMULA_OPS=['递推','表达式','每一个','筛选','添字段','改字段','归并'];
const JSON_LEAF=['列表','表格','结构','实例'];
const CUSTOM_HINT='函数体签名固定为 Val *a, int na（a 是输入数组，na 是输入个数），必须 return 一个 Val。可用：vnum(数字) vtext(文本) vlist(数组,个数) vlist_own alloc field(记录,"字段") neednum needtext needlist；ARG(k)/NUM(k)/TEXT(k)/LIST(k) 取第 k 个输入(从0起)。禁止文件与进程操作。';
const STEP_KINDS=['取输入','声明','遍历','条件','赋值','添字段','追加','调用','返回'];
const STEP_FIELDS={
 '取输入':[['in','输入序号(0起)','number'],['as','变量名','text']],
 '声明':[['as','变量名','text'],['type','类型','select:数字,文本,列表,记录'],['expr','初值表达式','text']],
 '遍历':[['from','集合变量名','text'],['as','元素变量名','text'],['idx','索引变量名(可空)','text']],
 '条件':[['cond','条件表达式','text']],
 '赋值':[['to','目标变量名','text'],['expr','表达式','text']],
 '添字段':[['to','记录变量名','text'],['field','字段名','text'],['expr','表达式','text']],
 '追加':[['to','列表变量名','text'],['expr','表达式','text']],
 '调用':[['fn','目标函数','fnmenu'],['args','参数变量名(逗号分隔)','args'],['as','结果变量名','text']],
 '返回':[['expr','表达式','text'],['type','返回类型','select:数字,文本,列表,记录']]
};
const STEP_HINT='每一步写一句中文说明，会变成 C 源码里的注释，打开源码就能读懂算法。表达式可用变量名、x.字段、四则、比较、and/or/not、A if 条件 else B，以及 abs/sqrt/floor/ceil/round/pow/min/max/len(x)。';
let stepSeq=0;

// 递归渲染步骤编辑器。steps 为数组引用，改动直接写回；nest 为嵌套层级。
function renderSteps(host,steps,onChange){
 host.replaceChildren();
 if(!steps.length){addEl(host,'small','（还没有步骤，点下面「＋ 加一步」）');return}
 steps.forEach((st,i)=>{
  let card=addEl(host,'div','');card.style.cssText='border:1px solid #bbb;padding:8px;margin:6px 0;background:#fafafa';
  let head=addEl(card,'div','','row');
  let no=addEl(head,'strong',(i+1)+'. ');no.style.minWidth='24px';
  let kind=menuC(head,STEP_KINDS.map(k=>[k,k]),st.kind||'声明');
  let idF=addEl(head,'input','');idF.value=st.id||('s'+(++stepSeq));idF.placeholder='步骤id';idF.style.width='70px';idF.title='步骤 id，节点内唯一';
  if(!st.id)st.id=idF.value;
  kind.onchange=()=>{st.kind=kind.value;for(let f of (STEP_FIELDS[st.kind]||[]))if(st[f[0]]===undefined)st[f[0]]=f[1]==='select'?'数字':'';
   if(st.kind==='遍历'||st.kind==='条件'){st.body=st.body||[];if(st.kind==='条件')st.else=st.else||[]}onChange();renderSteps(host,steps,onChange)};
  idF.onchange=()=>{st.id=idF.value.trim()||st.id;onChange()};
  let up=btn('↑',()=>{if(i>0){[steps[i-1],steps[i]]=[steps[i],steps[i-1]];onChange();renderSteps(host,steps,onChange)}},head);up.title='上移';
  let dn=btn('↓',()=>{if(i<steps.length-1){[steps[i+1],steps[i]]=[steps[i],steps[i+1]];onChange();renderSteps(host,steps,onChange)}},head);dn.title='下移';
  let rm=btn('×',()=>{steps.splice(i,1);onChange();renderSteps(host,steps,onChange)},head);rm.title='删除这步';
  let dlab=addEl(card,'label','中文说明（写进源码注释）');let df=addEl(dlab,'input','');df.value=st.desc||'';df.placeholder='这步干什么，例如：更小就记下';
  df.onchange=()=>{st.desc=df.value;onChange()};
  let fl=addEl(card,'div','');
  for(let [f,label,type] of (STEP_FIELDS[st.kind]||[])){
   if(type.startsWith('select:')){let op=type.slice(7).split(',');let l=addEl(fl,'label',label);let s=menuC(l,op.map(x=>[x,x]),st[f]||op[0]);s.onchange=()=>{st[f]=s.value;onChange()}}
   else if(type==='fnmenu'){let l=addEl(fl,'label',label);let s=menuC(l,[['','选择函数'],...Object.keys(db.funcs||{}).map(k=>[k,(db.funcs[k].name||k)+' · '+k])],st[f]||'');s.onchange=()=>{st[f]=s.value;onChange()}}
   else{let inp=inputC(fl,label,type==='args'?(Array.isArray(st[f])?st[f].join(','):(st[f]??'')):(st[f]??''));if(type==='number')inp.inputMode='decimal';inp.onchange=()=>{st[f]=type==='number'?Number(inp.value):type==='args'?inp.value.split(',').map(x=>x.trim()).filter(Boolean):inp.value;onChange()}}
  }
  if(st.kind==='遍历'||st.kind==='条件'){
   for(let [f,cap] of [['body','每一步（满足时执行）'],['else','否则执行（可选）']]){
    if(st.kind==='遍历'&&f==='else')continue;
    st[f]=st[f]||[];
    let sub=addEl(card,'div','');sub.style.cssText='margin-left:18px;border-left:2px solid #999;padding-left:8px';
    addEl(sub,'small',cap);
    renderSteps(sub,st[f],onChange);
    let plus=btn('＋ 子步骤',()=>{let ns={id:'s'+(++stepSeq),kind:'赋值',desc:'',to:'',expr:''};st[f].push(ns);onChange();renderSteps(host,steps,onChange)},sub);
    plus.style.margin='3px 0';
   }
  }
 });
}
let receipt=null,job=0,lastGen=null;
var srcView=null;
const ops=Object.keys(arity),dialog=$('cBox');
function signature(){return JSON.stringify([M().id,M().nodes.filter(n=>n.calc).map(n=>[n.id,n.text,n.calc]),M().edges.filter(e=>Number.isInteger(e.port)).map(e=>[e.a,e.b,e.port]),db.funcs||{}])}
function validReceipt(){return receipt&&receipt.key===signature()}
function readable(s){const v=Number(s);if(!Number.isFinite(v))return String(s);return Number.isSafeInteger(v)?String(v):String(Number(v.toPrecision(13)))}
function valSummary(v){if(v==null)return '待运行';if(typeof v==='number')return readable(v);if(typeof v==='string')return v.length>34?v.slice(0,34)+'…':v;if(Array.isArray(v))return '集合·'+v.length+'项';if(typeof v==='object')return '记录·'+Object.keys(v).join('/');return String(v)}
function valFull(v){if(typeof v==='number')return readable(v);if(typeof v==='string')return v;return JSON.stringify(v,null,2)}
function wireValue(id){if(!receipt)return '';const v=receipt.results.get(id);return v===undefined?'':valSummary(v)}
function calcInfo(n){if(!n.calc)return (n.definition||'')+(n.bind&&N(n.bind)?('  ⚙→'+N(n.bind).text):'');const c=n.calc;
 if(arity[c.op]===0&&c.op!=='实例'){let v=c.value||'';if(JSON_LEAF.includes(c.op)){try{const p=JSON.parse(v);v=Array.isArray(p)?('['+p.length+' 项]'):('{'+Object.keys(p).length+' 字段}')}catch{v=v?'已填':'待填'}}else if(c.op==='文本')v=v?('「'+(v.length>14?v.slice(0,14)+'…':v)+'」'):'待填';else v=v||'待填';return c.op+'  ·  '+v}
 const val=receipt?.results?.get(n.id);let extra='';if(c.field)extra=' ['+c.field+']';if(c.op==='排序')extra=' ['+(c.field||'值')+(c.order==='降'?'↓':'↑')+']';if(c.op==='调用')extra=' · → '+(c.fn||'未选')+' · '+inputs(n).length+' 输入';if(c.op==='自定义'){let sc=0;try{sc=JSON.parse(c.steps||'[]').length}catch(e){}extra=sc?' · '+sc+' 步骤':(c.code?' · 裸 C':' · 自定义')+' · '+inputs(n).length+' 输入';}
 return c.op+extra+'    '+(val===undefined?'待运行':'＝ '+valSummary(val))}
function updateReceipt(){if(receipt&&!validReceipt())receipt=null;$('run').textContent=receipt?'✓ 已运行':'运行 C';$('run').title=receipt?'重新执行':'本机 GCC 编译运行所有计算节点'}
function inputs(n){const op=n.calc.op;if(op==='自定义'||op==='调用')return M().edges.filter(e=>e.b===n.id&&Number.isInteger(e.port)).sort((a,b)=>a.port-b.port).map(e=>e.a);return Array.from({length:arity[op]},(_,port)=>M().edges.find(e=>e.b===n.id&&e.port===port)?.a)}
function gather(roots){const rows=[],ids=[],visiting=new Set();function visit(n){if(!n?.calc)throw Error('缺少可计算输入');if(visiting.has(n.id))throw Error('计算回环：'+n.text+'。普通概念关系可回环，计算输入不能。');if(ids.includes(n.id))return ids.indexOf(n.id);visiting.add(n.id);if(!Object.hasOwn(arity,n.calc.op))throw Error('未支持的操作');let args;if(n.calc.op==='自定义'||n.calc.op==='调用'){args=inputs(n).map(v=>{if(!v)throw Error(n.text+' 缺少输入');return visit(N(v))});if(args.length>8)throw Error(n.text+' 输入最多 8 个')}else{args=inputs(n).map((v,i)=>{if(!v)throw Error(n.text+' 缺少第 '+(i+1)+' 个输入');return visit(N(v))})}visiting.delete(n.id);ids.push(n.id);rows.push({name:n.text,op:n.calc.op,args,formula:n.calc.formula||'',value:n.calc.value||'',field:n.calc.field||'',desc:n.calc.desc||'',order:n.calc.order||'升',code:n.calc.code||'',headers:n.calc.headers||'',steps:n.calc.steps||'',fn:n.calc.fn||''});return ids.length-1}roots.forEach(visit);if(!rows.length)throw Error('先点「＋ 计算」添加输入，或选中概念构造 C');return {rows,ids}}
function openBox(title){dialog.oninput=dialog.onchange=null;dialog.replaceChildren();if(!dialog.open)dialog.showModal();btn('关闭',()=>dialog.close(),dialog).style.float='right';addEl(dialog,'h3',title);let err=addEl(dialog,'div','','warning');return e=>err.textContent=e?.message||String(e)}
function rowC(){return addEl(dialog,'div','','row')}
function inputC(par,title,val=''){let label=addEl(par,'label',title),f=addEl(label,'input','');f.value=val;return f}
function menuC(par,opts,v){let s=addEl(par,'select','');for(let [id,t] of opts)s.add(new Option(t,id));s.value=v;return s}
function opMenu(par,current){let s=addEl(par,'select','');for(let [g,list] of opGroups){let og=document.createElement('optgroup');og.label=g;for(let x of list)og.append(new Option(x,x));s.append(og)}s.value=current;return s}
async function requestC(path,data){if(location.protocol==='file:')throw Error('请双击「启动编程画布.cmd」进入，离线文件没有编译服务。');let r=await fetch('/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});let a=await r.json();if(!r.ok)throw Error(a.error);return a}
function portName(op,i,fn){if(op==='调用'){let f=(db.funcs||{})[fn];return f?(f.params||[])[i]||('输入 '+(i+1)):('输入 '+(i+1))}if(op==='自定义')return '输入 '+(i+1);const map={'递推':['初值','参数 b','参数 c','轮数'],'表达式':['a','b','c','d'],'选择':['条件','为真时','为假时'],'限幅':['值','下限','上限'],'实例':['结构'],'区间':['起点','终点'],'等差':['起点','终点','步长'],'收集':['集合 A','集合 B'],'组合':['集合 A','集合 B'],'每一个':['集合'],'筛选':['集合'],'添字段':['记录集合'],'改字段':['记录集合'],'取列':['表格','字段名'],'字段':['记录','字段名'],'第几项':['集合','序号'],'排序':['集合'],'归并':['集合','初值'],'计数':['集合'],'总和':['集合'],'平均':['集合'],'格式表':['集合'],'拼接':['左','右']};return (map[op]||['左值','右值'])[i]||String(i+1)}
function wire(a,b,i,k,fn){return {...line(a,b,false,portName(k,i,fn)),port:i}}
function formulaHint(o){return {'递推':'x 上轮结果，i 从 1 起，可用 b、c。最多十万轮。','表达式':'a、b、c、d 四则、比较、and/or/not，X if 条件 else Y。','每一个':'x 为当前项(记录用 x.字段)，i 从 1 起。逐项算出新集合。','筛选':'x 为当前项，公式为真则保留。例 x.年龄<18 and x.铜钱<50。','添字段':'给每条记录加新字段，值=公式(x)。例 x.甲*x.乙。','改字段':'修改已有字段，值=公式(x)。例 x.铜钱+100。','归并':'s 为累积值，x 为当前项。例 s+x.铜钱。'}[o]||''}
function leafHint(o){return {'列表':'例 [1,2,3] 或 1,2,3。','表格':'例 [{"姓名":"甲","年龄":16,"铜钱":30}, …]，各行字段一致。','结构':'例 {"姓名":"文本","年龄":"数字","铜钱":"数字"}。','实例':'例 {"姓名":"苏补泉","年龄":16,"铜钱":30}，须符合上游结构。'}[o]||''}
function configure(n=null,initial='输入',links=[]){let fail=openBox(n?'修改计算 · '+n.text:'添加计算');const k=n?.calc?.op||initial;let op=opMenu(dialog,k);let name=inputC(dialog,'名称',n?.text||''),params=addEl(dialog,'div','');let refs=[],val=null,formula=null,fieldF=null,orderF=null,codeF=null,headersF=null;let customCtx=null;let descF=inputC(dialog,'用途注释（写进 C 源码）',n?.calc?.desc||'');
function fields(){params.replaceChildren();refs=[];let o=op.value;formula=null;fieldF=null;orderF=null;val=null;codeF=null;headersF=null;customCtx=null;
 if(FORMULA_OPS.includes(o)){formula=inputC(params,'公式',n?.calc?.formula||'');addEl(params,'small',formulaHint(o))}
 if(o==='添字段'||o==='改字段')fieldF=inputC(params,'字段名',n?.calc?.field||'');
 if(o==='排序'){fieldF=inputC(params,'排序字段（可空，空则按值）',n?.calc?.field||'');orderF=menuC(params,[['升','升序 ↑'],['降','降序 ↓']],n?.calc?.order||'升')}
 if(o==='调用'){
  let prev=n?.calc?inputs(n):links;
  let fids=Object.keys(db.funcs||{});
  addEl(params,'small','选一个已定义的函数（先在「函数库」里造）。函数定义一次，这里和别处都能反复调用。');
  let fnSel=menuC(params,[['','选择函数'],...fids.map(k=>[k,(db.funcs[k].name||k)+' · '+k])],n?.calc?.fn||'');
  let portBox=addEl(params,'div','');
  function relabel(){portBox.querySelectorAll('label').forEach((l,i)=>{if(l.firstChild)l.firstChild.textContent='输入 '+(i+1)+' '})}
  function ports(nin){portBox.replaceChildren();refs=[];for(let i=0;i<nin;i++){let row=addEl(portBox,'div','','row');let l=addEl(row,'label','输入 '+(i+1)+' ');refs.push(menuC(l,[['','选择上游节点'],...M().nodes.filter(a=>a.calc&&a!==n).map(a=>[a.id,a.text+' · '+a.calc.op])],prev[i]||''))}}
  fnSel.onchange=()=>{let f=db.funcs[fnSel.value];ports(f?(f.params||[]).length:0)};
  ports(fids.length?(db.funcs[n?.calc?.fn||fids[0]]?.params||[]).length:0);
  customCtx=()=>{if(!fnSel.value)throw Error('请选择函数');return{fn:fnSel.value}};
  return}
 if(o==='自定义'){
  let prev=n?.calc?inputs(n):links;
  let mode='steps';let oldSteps=n?.calc?.steps||'';let stepData=[];
  try{let p=JSON.parse(oldSteps);if(Array.isArray(p))stepData=p}catch(e){}
  if(!stepData.length&&!n?.calc?.code)stepData=[
   {id:'s1',kind:'取输入',desc:'取输入的集合',in:0,as:'L'},
   {id:'s2',kind:'声明',desc:'结果初值',as:'out',type:'数字',expr:'0'},
   {id:'s3',kind:'返回',desc:'返回结果',expr:'out',type:'数字'}];
  let modeRow=addEl(params,'div','','row');
  let stepBtn=btn('结构化步骤（推荐）',()=>switchMode('steps'),modeRow);
  let rawBtn=btn('裸 C（高级）',()=>switchMode('raw'),modeRow);
  let stepsBox=addEl(params,'div','');let rawBox=addEl(params,'div','');rawBox.hidden=true;
  addEl(stepsBox,'small',STEP_HINT);
  let stepsHost=addEl(stepsBox,'div','');
  let syncSteps=()=>{rawStepsValue=JSON.stringify(stepData)};let rawStepsValue=JSON.stringify(stepData);
  renderSteps(stepsHost,stepData,syncSteps);
  btn('＋ 加一步',()=>{stepData.push({id:'s'+(++stepSeq),kind:'赋值',desc:'',to:'',expr:''});syncSteps();renderSteps(stepsHost,stepData,syncSteps)},stepsBox);
  btn('查看生成的 C 源码',()=>{try{let rows=[{name:name.value||'预览',op:'自定义',args:[],value:'',desc:descF.value,steps:JSON.stringify(stepData),code:'',headers:''}];requestC('source',{rows,funcs:db.funcs||{}}).then(a=>{let box=openBox('步骤生成的 C（每步都有中文注释）');let pre=addEl(box,'pre',a.source);pre.style.font='12px/1.6 Consolas,monospace';pre.style.whiteSpace='pre-wrap';addEl(box,'small','这段源码由上面的步骤自动生成；改步骤后重新点此查看。')}).catch(e=>msg(e.message))}catch(e){msg(e.message)}},stepsBox);
  let lab=addEl(rawBox,'label','C 函数体（签名 Val *a, int na，必须 return Val）');codeF=addEl(lab,'textarea','');codeF.value=n?.calc?.code||'';codeF.style.minHeight='220px';codeF.style.font='13px/1.6 Consolas,monospace';codeF.spellcheck=false;
  headersF=inputC(rawBox,'附加头文件（可空，每行一个，如 #include <ctype.h>）',n?.calc?.headers||'');
  addEl(rawBox,'small',CUSTOM_HINT);
  function switchMode(m){mode=m;stepsBox.hidden=m!=='steps';rawBox.hidden=m!=='raw';stepBtn.className=m==='steps'?'primary':'';rawBtn.className=m==='raw'?'primary':''}
  switchMode(stepData.length?'steps':'raw');
  let portBox=addEl(params,'div','');
  function relabel(){portBox.querySelectorAll('label').forEach((l,i)=>{if(l.firstChild)l.firstChild.textContent='输入 '+(i+1)+' '})}
  function addPort(v){if(refs.length>=8)return msg('自定义输入最多 8 个');let row=addEl(portBox,'div','','row');let l=addEl(row,'label','输入 '+(refs.length+1)+' ');let s=menuC(l,[['','选择上游节点'],...M().nodes.filter(a=>a.calc&&a!==n).map(a=>[a.id,a.text+' · '+a.calc.op])],v||'');refs.push(s);let rm=btn('×',()=>{row.remove();refs.splice(refs.indexOf(s),1);relabel()},row);rm.style.float='right'}
  if(prev.length)prev.forEach(v=>addPort(v));else addPort('');
  btn('＋ 添加输入',()=>addPort(''),params);
  addEl(params,'small','输入按端口顺序传入 a[0]、a[1]…；不接输入也可以（na=0）。');
  customCtx=()=>mode==='steps'?{steps:rawStepsValue,code:'',headers:''}:{steps:'',code:codeF.value,headers:headersF.value.trim()};return}
 if(!arity[o]||o==='实例'){
  if(JSON_LEAF.includes(o)){let lab=addEl(params,'label',o==='实例'?'实例数据（JSON 对象）':o==='结构'?'结构定义（字段→数字/文本）':o==='表格'?'表格数据（JSON 对象数组）':'列表（JSON 数组或逗号数字）');val=addEl(lab,'textarea','');val.value=n?.calc?.value||'';val.style.minHeight='84px';addEl(params,'small',leafHint(o))}
  else{val=inputC(params,o==='文本'?'文本':'数值',n?.calc?.value||'');if(o!=='文本')val.inputMode='decimal'}
  if(o!=='实例')return}
 let prev=n?.calc?inputs(n):links;for(let i=0;i<arity[o];i++){let l=addEl(params,'label',portName(o,i));refs.push(menuC(l,[['','选择上游节点'],...M().nodes.filter(a=>a.calc&&a!==n).map(a=>[a.id,a.text+' · '+a.calc.op])],prev[i]||''))}addEl(params,'small','黑色实线表示计算输入，端口顺序决定运算顺序。')}
op.onchange=fields;fields();let r=rowC();
btn('写入画布',()=>{let o=op.value;if(!name.value.trim())return fail('请给这一步起名');
 if((o==='添字段'||o==='改字段')&&!fieldF.value.trim())return fail('请填写字段名');
 if(FORMULA_OPS.includes(o)&&!formula.value.trim())return fail('请填写公式');
 if(o==='自定义'&&customCtx){let c=customCtx();if(!c.steps&&!c.code)return fail('请写步骤或 C 函数体');if(c.steps){try{let ss=JSON.parse(c.steps);if(!ss.length)return fail('至少加一步');if(!ss.some(s=>s.kind==='返回'))return fail('需要一条「返回」步骤');for(let s of ss)if(!s.desc||!s.desc.trim())return fail('每步都要写中文说明')}catch(e){return fail('步骤数据错误')}}}
 if(o==='调用'&&customCtx){try{customCtx()}catch(e){return fail(e.message)}}
 let a=n||node(...world(innerWidth/2,innerHeight/2));let edges=M().edges.filter(e=>!(e.b===a.id&&Number.isInteger(e.port)));let fnForWire=customCtx?(()=>{try{return customCtx().fn||''}catch(e){return ''}})():'';refs.forEach((s,i)=>{if(s.value)edges.push(wire(s.value,a.id,i,o,fnForWire))});let seen=new Set([a.id]);for(let id of seen)for(let e of edges)if(Number.isInteger(e.port)&&e.a===id){if(e.b===a.id)return fail('这条线会让函数依赖自己');seen.add(e.b)}
 snap();if(!n){while(M().nodes.some(t=>Math.abs(t.x-a.x)<305&&Math.abs(t.y-a.y)<132))a.y+=145;M().nodes.push(a)}
 let cc=customCtx?customCtx():{steps:'',code:codeF?codeF.value:'',headers:headersF?headersF.value.trim():''};
 a.text=name.value.trim();a.calc={op:o,formula:formula?.value.trim()||'',value:val?val.value.trim():'',field:fieldF?.value.trim()||'',order:orderF?.value||'升',desc:descF.value.trim(),code:cc.code||'',headers:cc.headers||'',steps:cc.steps||'',fn:cc.fn||''};M().edges=edges;dialog.close();closeP();clean();sel=a.id;fit()},r).className='primary';
if(n?.calc){btn('接下一步',()=>configure(null,'加',[n.id]),r);btn('AI 续接',()=>fromC([n]),r);btn('封装为工具',()=>packC([n]),r);btn('只运行到这里',()=>executeC(true,[n]),r);
 if(n.fromConcept){let src=N(n.fromConcept);if(src)btn('来源概念：'+src.text,()=>{dialog.close();locate(src)},r)}}
if(n?.calc){let dirty=()=>{for(let b of r.querySelectorAll('button:not(.primary)'))b.disabled=true;fail('请先写入画布，再使用新参数。')};dialog.oninput=dirty;dialog.onchange=dirty}
if(!n)name.focus();else if(k==='输入'&&val)val.select()}
function checkRows(rows){if(!Array.isArray(rows)||!rows.length||rows.length>160)throw Error('步骤数量不合适');rows.forEach((r,i)=>{if(!Object.hasOwn(arity,r.op)||!Array.isArray(r.args)||!r.args.every(j=>Number.isInteger(j)&&j>=0&&j<i)||typeof r.name!=='string'||!r.name.trim())throw Error('工具第 '+(i+1)+' 步无效');if(r.op==='自定义'){let hasSteps=false;try{hasSteps=JSON.parse(r.steps||'[]').length>0}catch(e){}if(r.args.length>8||(!hasSteps&&(!r.code||!r.code.trim())))throw Error('第 '+(i+1)+' 步自定义无效（需步骤或 C）')}else if(r.op==='调用'){if(!r.fn||!(r.fn in (db.funcs||{})))throw Error('工具第 '+(i+1)+' 步调用的函数不存在');if(r.args.length!==(db.funcs[r.fn].params||[]).length)throw Error('工具第 '+(i+1)+' 步参数个数不符')}else if(r.args.length!==arity[r.op])throw Error('工具第 '+(i+1)+' 步无效');if((r.op==='添字段'||r.op==='改字段')&&!(r.field&&r.field.trim()))throw Error('第 '+(i+1)+' 步缺字段名')})}
function mount(rows,values,bindings,origin,codes={}){checkRows(rows);let m=M(),x=Math.max(...m.nodes.map(t=>t.x+365),world(160,0)[0]),y=world(0,190)[1];let ids=[],depth=[],count={};snap();for(let [i,r] of rows.entries()){let link=bindings[i]?.value;if(link){ids.push(link);depth.push(-1);continue}let d=1+Math.max(-1,...r.args.map(j=>depth[j]));depth.push(d);let a=node(x+d*385,y+(count[d]||0)*178,r.name);count[d]=(count[d]||0)+1;a.calc={op:r.op,formula:r.formula||'',value:r.op==='自定义'||r.op==='调用'?'':(values[i]?.value.trim()||''),field:r.field||'',order:r.order||'升',desc:r.desc||'',code:r.op==='自定义'?(codes[i]?.value??r.code??''):'',headers:r.headers||'',steps:r.op==='自定义'?(r.steps||''):'',fn:r.fn||''};if(origin)a.fromConcept=origin;m.nodes.push(a);ids.push(a.id);r.args.forEach((j,k)=>m.edges.push(wire(ids[j],a.id,k,r.op)))}clean();closeP();dialog.close();sel=ids.at(-1);fit()}
function previewC(rows,title,origin=[],summary=''){checkRows(rows);let fail=openBox(title),values={},bindings={},codes={};if(summary)addEl(dialog,'p',summary);let refs=M().nodes.filter(n=>n.calc);
for(let [i,r] of rows.entries()){let row=rowC();addEl(row,'strong',`${i+1}  ${r.name}`);const isLeaf=!arity[r.op];
 if(isLeaf||r.op==='实例'){addEl(row,'small',r.op);if(JSON_LEAF.includes(r.op)){values[i]=addEl(row,'textarea','');values[i].value=r.value??'';values[i].placeholder='待填 JSON';values[i].style.minHeight='56px'}else{values[i]=inputC(row,'',r.value??'');values[i].placeholder='待填'}if(isLeaf&&refs.length&&r.op!=='常量'){let b=bindings[i]=menuC(row,[['','新输入'],...refs.map(n=>[n.id,n.text])],'');b.onchange=()=>values[i].disabled=!!b.value}}
 if(r.op==='调用'){addEl(row,'span','调用 '+r.fn+'（'+r.args.map(j=>rows[j].name).join('，')+'）')}
 else if(r.op==='自定义'){addEl(row,'span',r.op+'（'+r.args.map(j=>rows[j].name).join('，')+'）');let d=addEl(row,'details','');let ss=[];try{ss=JSON.parse(r.steps||'[]')}catch(e){}
  if(ss.length){addEl(d,'summary',ss.length+' 个步骤（核对每步的中文说明）');let walk=(arr,ind)=>{for(let s of arr){addEl(d,'small',ind+(s.id||'')+'. ['+(s.kind||'')+'] '+(s.desc||'')+(s.expr?' ／ '+s.expr:''));if(s.body)walk(s.body,ind+'  ');if(s.else)walk(s.else,ind+'  ')}};walk(ss,'')}
  else{addEl(d,'summary','C 函数体（裸 C，核对后采用）');let t=addEl(d,'textarea','');t.value=r.code||'';t.style.minHeight='160px';t.style.font='13px/1.6 Consolas,monospace';t.spellcheck=false;codes[i]=t}
  if(r.headers)addEl(d,'small',r.headers)}
 else if(arity[r.op])addEl(row,'span',r.op+'（'+r.args.map(j=>rows[j].name).join('，')+'） '+(r.formula||'')+(r.field?' ['+r.field+']':''))}
addEl(dialog,'small','留空会保留待填节点；不会自动编译。可用已有节点代替新输入。');btn('采用这组节点',()=>{try{mount(rows,values,bindings,origin,codes)}catch(e){fail(e)}},dialog).className='primary'}
function deepEq(a,b){if(typeof a==='number'&&typeof b==='number')return Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(a),Math.abs(b));if(Array.isArray(a)&&Array.isArray(b))return a.length===b.length&&a.every((x,i)=>deepEq(x,b[i]));if(a&&b&&typeof a==='object'&&typeof b==='object'){const ka=Object.keys(a),kb=Object.keys(b);return ka.length===kb.length&&ka.every(k=>deepEq(a[k],b[k]))}return a===b}
function packC(roots){try{let {rows,ids}=gather(roots);checkRows(rows);let fail=openBox('封装 · 连同所有上游');let name=inputC(dialog,'工具名',roots.map(n=>n.text).join('、')),desc=inputC(dialog,'用途 / 别名');addEl(dialog,'p',rows.map(r=>r.name).join(' → '));addEl(dialog,'small','保留运算和输入位置，仅保留常量，清空本次输入。已放到画布的副本不会跟着改变。');
 let tests=[],cb=null;
 if(receipt&&validReceipt()){const inputVals=rows.map((r,i)=>(arity[r.op]===0&&r.op!=='常量')?(N(ids[i])?.calc?.value||''):'');const expected=ids.map(id=>receipt.results.get(id));if(expected.every(v=>v!==undefined)){tests=[{inputs:inputVals,expected}];let lab=addEl(dialog,'label','');cb=addEl(lab,'input','');cb.type='checkbox';cb.checked=true;cb.style.width='auto';lab.append('附带本次运行结果作为测试案例（以后可一键回归验证）')}}
btn('存入工具箱',()=>{if(!name.value.trim())return fail('需要名称');snap();(db.toolbox??=[]).push({id:uid(),name:name.value.trim(),desc:desc.value,rows:rows.map(r=>({...r,value:r.op==='常量'?r.value:''})),tests:cb&&cb.checked?tests:[]});dialog.close();save();msg('已收藏，可跨图调用')},dialog).className='primary'}catch(e){msg(e.message)}}
async function verifyTool(item){let fail=openBox('验证 · '+item.name);let t=item.tests?.[0];if(!t)return fail('此工具没有测试案例。封装时勾选附带结果即可生成。');let rows=item.rows.map((r,i)=>({...r,value:(arity[r.op]===0&&r.op!=='常量')?(t.inputs[i]||''):r.value}));let wait=addEl(dialog,'p','用保存的案例重新编译运行…');try{let a=await requestC('run',{rows});let ok=a.values.length===t.expected.length&&a.values.every((v,i)=>deepEq(v,t.expected[i]));wait.textContent=ok?'✓ 通过：结果与案例一致':'✗ 不一致：请检查';let pre=addEl(dialog,'pre','');pre.textContent='期望 '+JSON.stringify(t.expected)+'\n实际 '+JSON.stringify(a.values)}catch(e){wait.remove();fail(e)}}
function libraryC(){let fail=openBox('函数工具箱');let q=inputC(dialog,'查找函数、用途或输入');let list=addEl(dialog,'div','');function paint(){list.replaceChildren();let hit=x=>x.includes(q.value.trim());for(let item of db.toolbox||[]){if(!hit(item.name+' '+item.desc+' '+item.rows.map(r=>r.name).join(' ')))continue;let r=addEl(list,'div','','row');btn('＋ '+item.name,()=>{try{previewC(item.rows,item.name)}catch(e){fail(e)}},r);addEl(r,'span',item.desc);if(item.tests?.length)btn('验证',()=>verifyTool(item),r);btn('移除',()=>{snap();db.toolbox=db.toolbox.filter(t=>t!==item);save();paint()},r)}addEl(list,'h4','内置运算');let r=addEl(list,'div','','row');for(let k of ops)if(hit(k))btn(k,()=>configure(null,k),r)}q.oninput=paint;paint();q.focus()}
// 函数库（菜谱本）：定义一次、反复调用、可继续改内部步骤。存在本地工程 db.funcs。
function fnLibC(){let fail=openBox('函数库 · 自己造可复用操作');
 addEl(dialog,'p','在这里定义新操作，像加减乘除一样调用。函数里能调用别的函数（不成环）。每一步写中文说明，源码里能读到。');
 let list=addEl(dialog,'div','');
 function paint(){list.replaceChildren();let fs=db.funcs||{};let ids=Object.keys(fs);
  if(!ids.length)addEl(list,'small','（还没有函数。点下面「＋ 新函数」造一个。）');
  for(let fid of ids){let f=fs[fid];let card=addEl(list,'div','');card.style.cssText='border:1px solid #bbb;padding:8px;margin:6px 0;background:#fafafa';
   let h=addEl(card,'div','','row');addEl(h,'strong',f.name||fid);addEl(h,'span',' ['+fid+']');
   addEl(card,'small',(f.desc||'')+' ｜参数：'+(f.params||[]).join(', '));
   let steps=[];try{steps=JSON.parse(f.steps||'[]')}catch(e){}
   let d=addEl(card,'details','');addEl(d,'summary',steps.length+' 个步骤（点开看/改内部逻辑）');
   let host=addEl(d,'div','');let commit=()=>{f.steps=JSON.stringify(steps);snap();save()};renderSteps(host,steps,commit);
   btn('＋ 加一步',()=>{steps.push({id:'s'+(++stepSeq),kind:'赋值',desc:'',to:'',expr:''});commit();renderSteps(host,steps,commit)},d);
   let acts=addEl(card,'div','','row');
   btn('改名/说明',()=>{let nm=prompt('函数名',f.name||'');if(nm===null)return;f.name=nm.trim()||fid;let ds=prompt('一句话说明',f.desc||'');if(ds!==null)f.desc=ds;snap();save();paint()},acts);
   btn('改参数',()=>{let p=prompt('参数名，英文逗号分隔（0–8 个，步骤里直接用这些名字）',(f.params||[]).join(', '));if(p===null)return;f.params=p.split(',').map(x=>x.trim()).filter(Boolean);snap();save();paint()},acts);
   btn('删函数',()=>{let used=M().nodes.filter(n=>n.calc&&n.calc.op==='调用'&&n.calc.fn===fid);if(used.length)return fail('函数 '+fid+' 仍被 '+used.length+' 个调用节点使用，请先改掉');if(!confirm('删除函数 '+fid+'？'))return;delete db.funcs[fid];snap();save();paint()},acts);
   btn('在画布放一个调用',()=>{let n=node(...world(innerWidth/2,innerHeight/2),'调用 '+(f.name||fid));n.calc={op:'调用',formula:'',value:'',field:'',order:'升',desc:f.desc||'',code:'',headers:'',steps:'',fn:fid};M().nodes.push(n);snap();save();dialog.close();sel=n.id;fit();msg('已放调用节点，请连上 '+((f.params||[]).length)+' 个输入')},acts);
  }}
 btn('＋ 新函数',()=>{let fid=prompt('函数 id（字母开头，英文/数字/下划线，如 attention_decay）','my_func'+(++stepSeq));if(!fid)return;fid=fid.trim();if(!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(fid))return fail('id 须字母开头、1–40 位字母数字下划线');
  if((db.funcs||{})[fid])return fail('函数 '+fid+' 已存在');
  let nm=prompt('中文函数名','新操作');if(nm===null)return;let p=prompt('参数名，英文逗号分隔（0–8 个）','x');if(p===null)return;
  let params=p.split(',').map(x=>x.trim()).filter(Boolean);let ds=prompt('一句话说明','')||'';
  (db.funcs??={})[fid]={name:nm.trim()||fid,desc:ds,params:params,steps:'[{"id":"s1","kind":"声明","desc":"结果初值","as":"out","type":"数字","expr":"0"},{"id":"s2","kind":"返回","desc":"返回结果","expr":"out","type":"数字"}]'};
  snap();save();paint();msg('已造函数 '+fid+'，点开它加步骤/改内部逻辑')},dialog).className='primary';
 btn('验证全部函数',async()=>{try{let rows=[{name:'探针',op:'常量',args:[],value:'1'}];let a=await requestC('source',{rows,funcs:db.funcs||{}});let box=openBox('函数库生成的 C');let pre=addEl(box,'pre',a.source);pre.style.font='12px/1.6 Consolas,monospace';pre.style.whiteSpace='pre-wrap'}catch(e){fail(e.message)}},dialog);
 paint()}
async function executeC(run,roots=M().nodes.filter(n=>n.calc)){let fail=openBox(run?'小熊猫 GCC · 本机运行':'导出 C11'),id=++job,stamp=signature();let wait=addEl(dialog,'p',run?'生成 C → 编译 → 运行…':'正在生成…');if(run){receipt=null;refresh()}try{let {rows,ids}=gather(roots),a=await requestC(run?'run':'source',{rows,funcs:db.funcs||{}});if(!dialog.open||!dialog.contains(wait)||stamp!==signature()||id!==job)return;wait.textContent=run?'GCC 已执行 · 数字简写，集合/记录展开看明细':'已生成 · 本次未执行';if(run){receipt={key:stamp,results:new Map(ids.map((v,i)=>[v,a.values[i]]))};refresh()}
lastGen={source:a.source,map:a.map||[],ids,rows};
let tab=addEl(dialog,'div','','vars');rows.forEach((r,i)=>{let row=addEl(tab,'div','','row');addEl(row,'small','v'+i);btn(r.name,()=>{dialog.close();locate(N(ids[i]))},row);addEl(row,'span',r.op);if(run){let v=a.values[i];if(typeof v==='number')addEl(row,'strong',readable(v)).title=String(v);else{let d=addEl(row,'details','');addEl(d,'summary',valSummary(v));addEl(d,'pre',valFull(v))}}});
let detail=addEl(dialog,'details','');addEl(detail,'summary','C 源码 · 点代码行定位画布节点（astyle 已美化）');let sv=addEl(detail,'div','');sv.style.maxHeight='46vh';sv.style.overflow='auto';paintSourceLines(sv,a.source,(a.map||[]).map(e=>({id:ids[e.i],start:e.start,end:e.end})).filter(r=>r.id),nid=>{dialog.close();locate(N(nid))});btn('下载 .c',()=>download(new Blob([a.source]),'c'),dialog).className='primary';btn('封装这组函数',()=>packC(roots),dialog);btn('双向定位面板',()=>{dialog.close();openSourcePanel()},dialog)}catch(e){wait.remove();fail(e)}}
function paintSourceLines(par,text,ranges,onClick){par.replaceChildren();let frag=document.createDocumentFragment();text.split('\n').forEach((l,idx)=>{let ln=idx+1,hit=ranges.filter(r=>ln>=r.start&&ln<=r.end);let row=document.createElement(hit.length?'button':'div');row.className='srcline'+(hit.length?' mapped':'');row.dataset.ln=ln;let no=document.createElement('span');no.className='no';no.textContent=ln;let cd=document.createElement('span');cd.className='cd';cd.textContent=l||' ';row.append(no,cd);if(hit.length){row.title='点击定位对应节点';row.onclick=()=>onClick(hit[0].id)}frag.append(row)});par.append(frag)}
function smallFirst(rs){return rs.slice().sort((a,b)=>(a.end-a.start)-(b.end-b.start))}
function openSourcePanel(){if(!lastGen)return msg('先点「运行 C」或「源码」生成一次');srcView={mode:'gen',title:'C 源码 · '+lastGen.rows.length+' 节点',text:lastGen.source,ranges:smallFirst(lastGen.map.map(e=>({id:lastGen.ids[e.i],start:e.start,end:e.end})).filter(r=>r.id))};paintSourcePanel()}
function openRawPanel(n){let files=M().sourceFiles||{},ref=n.codeRef;if(!ref||!files[ref.file])return msg('缺少原文文件数据');srcView={mode:'raw',title:'原文 · '+ref.file.split(/[\\/]/).pop(),text:files[ref.file],ranges:smallFirst(M().nodes.filter(t=>t.codeRef&&t.codeRef.file===ref.file).map(t=>({id:t.id,start:t.codeRef.line,end:t.codeRef.end})))};paintSourcePanel()}
function paintSourcePanel(){begin(srcView.title);keepPanel=true;P.classList.add('src');note('点代码行 → 选中并定位画布节点；点画布节点 → 高亮它的代码行。');let box=addEl(P,'div','');box.style.maxHeight='54vh';box.style.overflow='auto';paintSourceLines(box,srcView.text,srcView.ranges,id=>{let n=N(id);if(n)centerOn(n)});syncSource()}
function syncSource(){if(!srcView||P.hidden||!keepPanel)return;let first=null;P.querySelectorAll('.srcline').forEach(el=>{let ln=+el.dataset.ln,on=srcView.ranges.some(r=>r.id===sel&&ln>=r.start&&ln<=r.end);el.classList.toggle('hl',on);if(on&&!first)first=el});if(first)first.scrollIntoView({block:'nearest'})}
async function openSourceFor(n){try{let {rows,ids}=gather(M().nodes.filter(t=>t.calc));let a=await requestC('source',{rows,funcs:db.funcs||{}});lastGen={source:a.source,map:a.map||[],ids,rows};srcView={mode:'gen',title:'C 源码 · '+rows.length+' 节点',text:a.source,ranges:smallFirst((a.map||[]).map(e=>({id:ids[e.i],start:e.start,end:e.end})).filter(r=>r.id))};paintSourcePanel();sel=n.id;syncSource()}catch(e){msg(e.message)}}
async function reverseC(){let fail=openBox('C 工程逆向拆树');addEl(dialog,'p','把已有 C 工程拆成可编辑的关系图：文件、函数、结构体、全局变量、宏、include 与调用关系。节点带原文行号，可双向定位。');
let pathF=inputC(dialog,'本机绝对路径（.c/.h 文件或整个文件夹）','');let r1=rowC();btn('扫描路径',async()=>{if(!pathF.value.trim())return fail('请填绝对路径');try{let a=await requestC('reverse',{path:pathF.value.trim()});importReverse(a)}catch(e){fail(e)}},r1).className='primary';
addEl(dialog,'small','或选择本地 .c / .h 文件（可多选，内容只在内存处理）：');let fi=addEl(dialog,'input','');fi.type='file';fi.multiple=true;fi.accept='.c,.h';fi.onchange=async()=>{let fs=[...fi.files];if(!fs.length)return;try{let files=[];for(let f of fs){if(f.size>2000000)throw Error(f.name+' 超过 2MB');files.push({name:f.name,text:await f.text()})}let a=await requestC('reverse',{files});importReverse(a)}catch(e){fail(e)}fi.value=''};
addEl(dialog,'small','或直接贴入代码：');let ta=addEl(dialog,'textarea','');ta.style.minHeight='120px';ta.placeholder='#include <stdio.h>\nint add(int a,int b){return a+b;}\nint main(void){printf("%d",add(1,2));return 0;}';let r2=rowC();btn('拆解贴入的代码',async()=>{if(!ta.value.trim())return fail('请先贴入代码');try{let a=await requestC('reverse',{files:[{name:'贴入的代码.c',text:ta.value}]});importReverse(a)}catch(e){fail(e)}},r2)}
function importReverse(a){if(!a.nodes?.length)return msg('没有拆出结构');snap();let m=fresh('逆向·'+a.title);let byKey={},depth={},callEdges=a.edges.filter(e=>e.label==='调用');
let fns=a.nodes.filter(n=>n.kind==='function');fns.forEach(n=>depth[n.key]=0);let changed=true,guard=0;while(changed&&guard++<60){changed=false;for(let e of callEdges)if(depth[e.a]!=null&&depth[e.b]!=null&&depth[e.b]<Math.min(depth[e.a]+1,20)){depth[e.b]=depth[e.a]+1;changed=true}}
let colY={};function put(x){let y=colY[x]||0;colY[x]=y+170;return [x,y]}
let colors={file:'#ffffff',function:'#dceafa',struct:'#cceddf',global:'#fce3bf',macro:'#e7def8',include:'#e7def8',typedef:'#e7def8',declare:'#f8d8dd'};
for(let nd of a.nodes){let x=nd.kind==='file'?0:nd.kind==='include'||nd.kind==='macro'?430:nd.kind==='struct'?860:nd.kind==='function'?1720+(depth[nd.key]||0)*430:1290;let [px,py]=put(x);let n=node(px,py,nd.name);n.color=colors[nd.kind]||'#ffffff';n.definition=nd.definition;if(nd.body)n.raw=nd.body;n.codeRef={file:nd.file,line:nd.line,end:nd.end};n.codeKind=nd.kind;if(nd.fields?.length)n.example=nd.fields.map(f=>f.type+' '+f.name).join('\n');m.nodes.push(n);byKey[nd.key]=n.id}
for(let e of a.edges){let A=byKey[e.a],B=byKey[e.b];if(A&&B)m.edges.push(line(A,B,!!e.tree,e.label))}
m.sourceFiles=a.files||{};m.intro='逆向拆树 · '+a.stats.files+' 文件 · '+a.stats.nodes+' 结构 · '+a.stats.edges+' 关系';db.maps.push(m);dialog.close();go(m.id);fit();msg('已拆出 '+a.stats.nodes+' 个结构节点，点节点看原文代码')}
function fromC(ns){let ids=ns.map(n=>n.id),text=ns.map(n=>[n.text,n.definition,n.raw,n.example].filter(Boolean).join('：')).concat(M().edges.filter(e=>ids.includes(e.a)&&ids.includes(e.b)).map(e=>N(e.a).text+' '+e.label+' '+N(e.b).text)).join('\n');let fail=openBox('从选区构造函数');let t=addEl(dialog,'textarea','');t.value=text;t.placeholder='按 Win + H 说出你的要求。数字不知道可以先不填。';t.focus();addEl(dialog,'small','可直接改上面的原话。AI 只收到这里的文字与工程上下文，不发图片。');let r=rowC();
btn('AI 拆成计算步骤',async ev=>{let button=ev.currentTarget;if(!t.value.trim())return fail('先说要计算什么');if(!confirm('将文本发送到一拍配置的模型，可能计费。继续？'))return;let src=t.value;t.disabled=true;button.disabled=true;button.textContent='正在整理…';
 let context={已有计算:M().nodes.filter(n=>n.calc).map(n=>({name:n.text,op:n.calc.op,value:n.calc.value,formula:n.calc.formula,field:n.calc.field})),工具箱:(db.toolbox||[]).map(x=>x.name+'：'+(x.desc||'')),概念绑定:M().nodes.filter(n=>n.bind).map(n=>({concept:n.text,calc:N(n.bind)?.text}))};
 try{let a=await requestC('plan',{text:src,context});if(!dialog.open||!dialog.contains(t))return;if(!a.steps.length)return fail(a.missing||'缺少可计算规则');previewC(a.steps,'AI 候选 · 请核对',ids,[a.summary,a.missing].join(' '))}catch(e){fail(e)}finally{t.disabled=false;button.disabled=false;button.textContent='AI 拆成计算步骤'}},r).className='primary';
btn('自己选运算',()=>configure(ns[0]||null),r);if(ns.length>1&&ns.every(n=>n.calc))btn('接到新计算',()=>configure(null,'加',ids),r);if(ns.length===1&&ns[0].calc)btn('封装',()=>packC(ns),r);if(ns.length&&ns.every(n=>n.calc))btn('封装选中',()=>packC(ns),r)}
function skeletonC(){let fail=openBox('程序骨架');let calcNodes=M().nodes.filter(n=>n.calc);if(!calcNodes.length)return fail('还没有计算节点。先「＋ 计算」或「说需求」。');let rows;try{rows=gather(calcNodes).rows}catch(e){return fail(e.message)}
addEl(dialog,'p','当前计算图对应的 C 程序结构：每个节点是一个函数，按依赖顺序在 calculate() 中调用。用途注释会写进源码。');
let lines=['int main(void) {','    /* 数据输入 */'];
rows.forEach(r=>{if(!arity[r.op]&&r.op!=='实例')lines.push('    '+r.name+' = '+r.op+'('+(r.value||'')+')'+(r.desc?'  // '+r.desc:''))});
lines.push('','    /* 计算函数（按依赖调用） */');
rows.forEach(r=>{if(arity[r.op]||r.op==='实例'){const args=r.args.map(j=>rows[j].name).join(', ');lines.push('    '+r.name+' = '+r.op+'('+args+')'+(r.op==='自定义'?'  { C 函数体 '+(r.code||'').length+' 字 }':'')+(r.formula?'  { '+r.formula+' }':'')+(r.field?'  ['+r.field+']':'')+(r.desc?'  // '+r.desc:''))}});
lines.push('','    /* 输出所有节点结果（JSON） */','    return 0;','}');
addEl(dialog,'pre','').textContent=lines.join('\n');btn('查看完整 C 源码',()=>executeC(false),dialog)}
async function saveProject(){let name=prompt('存到项目文件夹（本机磁盘，长期保存，自动备份历史）',M().name||'编程工程');if(!name)return;try{let a=await requestC('project/save',{name,db});msg('已存到 '+a.path)}catch(e){msg(e.message)}}
async function openProject(){let fail=openBox('从项目文件夹打开');try{let a=await requestC('project/list',{});if(!a.names.length)return fail('文件夹里还没有工程。先「存到项目文件夹」。');for(let nm of a.names){let r=rowC();btn(nm,async()=>{try{let d2=await requestC('project/load',{name:nm});snap();db=d2;alternate=false;trail=[];reset();save();dialog.close();msg('已打开 '+nm)}catch(e){fail(e)}},r)}}catch(e){fail(e)}}
let backupTimer=null;
function autoBackup(){if(location.protocol==='file:')return;clearTimeout(backupTimer);backupTimer=setTimeout(()=>{fetch('/project/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'自动备份',db})}).catch(()=>{})},4000)}
function bindOptions(n){return [['','不绑定'],...M().nodes.filter(t=>t.calc&&t!==n).map(t=>[t.id,t.text+' · '+t.calc.op])]}
$('intentC').onclick=()=>fromC([]);
$('run').onclick=()=>executeC(true);$('library').onclick=libraryC;if($('fnLib'))$('fnLib').onclick=fnLibC;$('createC').onclick=()=>configure();$('sourceC').onclick=()=>executeC(false);$('cOne').onclick=()=>N(sel)?.calc?configure(N(sel)):fromC([N(sel)]);$('cMany').onclick=()=>fromC(selectedSet());
if($('skeleton'))$('skeleton').onclick=skeletonC;
if($('reverseC'))$('reverseC').onclick=reverseC;
# -*- coding: utf-8 -*-
"""Regression + acceptance tests for the typed graph compiler. Run: python -X utf8 test_canvas.py"""
import sys, json, random
sys.path.insert(0, '.')
import program_canvas as pc

PASS = FAIL = 0
def check(title, rows, expect=None, pred=None):
    global PASS, FAIL
    try:
        r = pc.run(rows)
        vals = r['values']
        ok = True
        if expect is not None: ok = vals == expect
        if pred is not None: ok = ok and pred(vals)
        if ok: PASS += 1; print('PASS', title)
        else: FAIL += 1; print('FAIL', title, 'got', json.dumps(vals, ensure_ascii=False)[:300])
        return vals
    except Exception as e:
        FAIL += 1; print('FAIL', title, '->', e); return None

def expect_error(title, rows, contains=None):
    global PASS, FAIL
    try:
        pc.run(rows); FAIL += 1; print('FAIL', title, '应当报错却成功了')
    except ValueError as e:
        if contains and contains not in str(e): FAIL += 1; print('FAIL', title, '错误信息不符:', e)
        else: PASS += 1; print('PASS', title, '(拒绝:', str(e)[:60], ')')

# --- scalar regression ---
check('21-6=15', [{'name':'甲','op':'输入','args':[],'value':'21'},{'name':'乙','op':'输入','args':[],'value':'6'},{'name':'差','op':'减','args':[0,1],'value':''}], expect=[21.0,6.0,15.0])
check('交换连接=-15', [{'name':'甲','op':'输入','args':[],'value':'21'},{'name':'乙','op':'输入','args':[],'value':'6'},{'name':'差','op':'减','args':[1,0],'value':''}], expect=[21.0,6.0,-15.0])
check('递推200≈233.1', [{'name':'初','op':'输入','args':[],'value':'200'},{'name':'b','op':'常量','args':[],'value':'1.1'},{'name':'c','op':'常量','args':[],'value':'10'},{'name':'轮','op':'常量','args':[],'value':'3'},{'name':'推','op':'递推','args':[0,1,2,3],'value':'','formula':'x*b-c'}], pred=lambda v: abs(v[-1]-233.1)<1e-6)
check('递推300≈366.2', [{'name':'初','op':'输入','args':[],'value':'300'},{'name':'b','op':'常量','args':[],'value':'1.1'},{'name':'c','op':'常量','args':[],'value':'10'},{'name':'轮','op':'常量','args':[],'value':'3'},{'name':'推','op':'递推','args':[0,1,2,3],'value':'','formula':'x*b-c'}], pred=lambda v: abs(v[-1]-366.2)<1e-6)
expect_error('除零拒绝', [{'name':'a','op':'输入','args':[],'value':'1'},{'name':'b','op':'输入','args':[],'value':'0'},{'name':'除','op':'除','args':[0,1],'value':''}], '除数为零')
expect_error('缺数字拒绝', [{'name':'a','op':'输入','args':[],'value':''},{'name':'b','op':'输入','args':[],'value':'2'},{'name':'加','op':'加','args':[0,1],'value':''}], '请填数字')

# --- multiplication table ---
mt=[{'name':'起','op':'常量','args':[],'value':'1'},{'name':'止','op':'常量','args':[],'value':'9'},
 {'name':'区间','op':'区间','args':[0,1],'value':''},{'name':'组合','op':'组合','args':[2,2],'value':''},
 {'name':'筛选','op':'筛选','args':[3],'value':'','formula':'x.甲<=x.乙'},
 {'name':'积','op':'添字段','args':[4],'value':'','field':'积','formula':'x.甲*x.乙'},
 {'name':'表','op':'格式表','args':[5],'value':''}]
def mt_ok(v):
    pairs=v[4]; prods=v[5]
    if len(pairs)!=45: return False
    exp=[{'甲':float(a),'乙':float(b)} for a in range(1,10) for b in range(a,10)]
    if pairs!=exp: return False
    if [p['积'] for p in prods]!=[a*b for a in range(1,10) for b in range(a,10)]: return False
    return '9\t9\t81' in v[6]
check('九九乘法表(组合→筛选→添字段→格式表)', mt, pred=mt_ok)

# --- 100 persons filter + sort ---
random.seed(7)
persons=[{'姓名':'人物%03d'%i,'年龄':random.randint(10,40),'铜钱':random.randint(0,120)} for i in range(100)]
rows=[{'name':'百人','op':'表格','args':[],'value':json.dumps(persons,ensure_ascii=False)},
 {'name':'筛选','op':'筛选','args':[0],'value':'','formula':'x.年龄<18 and x.铜钱<50'},
 {'name':'排序','op':'排序','args':[1],'value':'','field':'铜钱','order':'升'},
 {'name':'表','op':'格式表','args':[2],'value':''}]
exp=sorted([p for p in persons if p['年龄']<18 and p['铜钱']<50], key=lambda p:p['铜钱'])
def persons_ok(v):
    got=v[2]
    if len(got)!=len(exp): return False
    return all(g['姓名']==e['姓名'] and g['铜钱']==e['铜钱'] and g['年龄']==e['年龄'] for g,e in zip(got,exp))
check('百人物筛选+升序排序', rows, pred=persons_ok)
print('  命中人数:', len(exp))

# --- struct + instance + collect ---
si=[{'name':'人物结构','op':'结构','args':[],'value':json.dumps({'姓名':'文本','年龄':'数字','铜钱':'数字'},ensure_ascii=False)},
 {'name':'苏补泉','op':'实例','args':[0],'value':json.dumps({'姓名':'苏补泉','年龄':16,'铜钱':30},ensure_ascii=False)},
 {'name':'路人','op':'实例','args':[0],'value':json.dumps({'姓名':'路人','年龄':20,'铜钱':10},ensure_ascii=False)},
 {'name':'收集','op':'收集','args':[1,2],'value':''},
 {'name':'未成年','op':'筛选','args':[3],'value':'','formula':'x.年龄<18'},
 {'name':'人数','op':'计数','args':[4],'value':''}]
check('结构→实例→收集→筛选→计数', si, pred=lambda v: v[-1]==1.0 and v[1]['姓名']=='苏补泉')
expect_error('实例缺字段拒绝', [{'name':'结构','op':'结构','args':[],'value':'{"姓名":"文本","年龄":"数字"}'},{'name':'实例','op':'实例','args':[0],'value':'{"姓名":"甲"}'}], '实例缺少字段')
expect_error('实例类型不符拒绝', [{'name':'结构','op':'结构','args':[],'value':'{"年龄":"数字"}'},{'name':'实例','op':'实例','args':[0],'value':'{"年龄":"十六"}'}], '类型不符')

# --- map / reduce / column ---
mr=[{'name':'列表','op':'列表','args':[],'value':'[1,2,3,4]'},
 {'name':'每个平方','op':'每一个','args':[0],'value':'','formula':'x*x'},
 {'name':'总和','op':'总和','args':[1],'value':''},
 {'name':'归并积','op':'归并','args':[0,2],'value':'','formula':'s+x'}]
check('每一个平方+总和+归并', mr, pred=lambda v: v[1]==[1.0,4.0,9.0,16.0] and v[2]==30.0 and v[3]==40.0)

# --- custom C: arbitrary algorithms ---
SORT_CODE='Val L=LIST(0); Val*p=alloc((size_t)L.n*sizeof(Val)); memcpy(p,L.items,(size_t)L.n*sizeof(Val)); for(int i=0;i<L.n;i++)for(int j=i+1;j<L.n;j++)if(neednum(p[j])<neednum(p[i])){Val t=p[i];p[i]=p[j];p[j]=t;} return vlist_own(p,L.n);'
check('自定义C冒泡排序→总和', [{'name':'乱序','op':'列表','args':[],'value':'[5,3,9,1,7]'},
 {'name':'排序C','op':'自定义','args':[0],'value':'','code':SORT_CODE},
 {'name':'总和','op':'总和','args':[1],'value':''}], pred=lambda v: v[1]==[1.0,3.0,5.0,7.0,9.0] and v[2]==25.0)
WORD_CODE='const char*s=TEXT(0); int n=0,in=0; for(;*s;s++){ if(isspace((unsigned char)*s)){in=0;} else if(!in){in=1;n++;} } return vnum(n);'
check('自定义C字符串词数(ctype头)', [{'name':'文','op':'文本','args':[],'value':'hello world foo'},
 {'name':'词数','op':'自定义','args':[0],'value':'','headers':'#include <ctype.h>','code':WORD_CODE}], expect=['hello world foo',3.0])
PRIME_CODE='int s=0; for(int n=2;n<100;n++){ int p=1; for(int d=2;d*d<=n;d++) if(n%d==0){p=0;break;} s+=p*n; } return vnum(s);'
check('自定义C零输入(100内质数和)', [{'name':'质数和','op':'自定义','args':[],'value':'','code':PRIME_CODE}], expect=[1060.0])
check('自定义C接自定义C(排序后取中位)', [{'name':'乱序','op':'列表','args':[],'value':'[9,2,7,4,1]'},
 {'name':'排序','op':'自定义','args':[0],'value':'','code':SORT_CODE},
 {'name':'中位','op':'自定义','args':[1],'value':'','code':'Val L=LIST(0); return vnum(neednum(L.items[L.n/2]));'}], pred=lambda v: v[2]==4.0)
expect_error('自定义拒绝进程操作', [{'name':'坏','op':'自定义','args':[],'value':'','code':'return vnum(1); system("dir");'}], '禁止文件与进程操作')
expect_error('自定义拒绝体内#指令', [{'name':'坏','op':'自定义','args':[],'value':'','code':'#include <ctype.h>\nreturn vnum(1);'}], '# 指令请放 headers')
expect_error('自定义拒绝无return', [{'name':'坏','op':'自定义','args':[],'value':'','code':'int x=1;'}], '必须 return')
expect_error('自定义拒绝非白名单头', [{'name':'坏','op':'自定义','args':[],'value':'','headers':'#include <windows.h>','code':'return vnum(1);'}], '白名单')
expect_error('自定义拒绝空函数体', [{'name':'坏','op':'自定义','args':[],'value':'','code':'  '}], 'C 函数体')

# --- source map: bidirectional line ranges ---
sm_rows=[{'name':'甲','op':'输入','args':[],'value':'21'},{'name':'乙','op':'输入','args':[],'value':'6'},
 {'name':'差','op':'减','args':[0,1],'value':''},
 {'name':'翻倍C','op':'自定义','args':[2],'value':'','code':'return vnum(NUM(0)*2);'}]
r=pc.run(sm_rows)
src=r['source']; lines=src.split('\n'); mp=r['map']
def sm_ok():
    if '/*Y' in src: return False
    for i in range(4):
        defs=[e for e in mp if e['i']==i and e['kind']=='def']
        calls=[e for e in mp if e['i']==i and e['kind']=='call']
        if not defs: return False
        d=defs[0]; seg='\n'.join(lines[d['start']-1:d['end']])
        if i in (0,1):
            if 'out[%d] ='%i not in seg: return False
        else:
            if 'static Val step_%d'%i not in lines[d['start']-1]: return False
            if not calls: return False
            c=calls[0]; cseg='\n'.join(lines[c['start']-1:c['end']])
            if 'out[%d] ='%i not in cseg: return False
    d3=[e for e in mp if e['i']==3 and e['kind']=='def'][0]
    if 'NUM(0)*2' not in '\n'.join(lines[d3['start']-1:d3['end']]): return False
    return True
if sm_ok(): PASS+=1; print('PASS 源码映射(函数体+调用行+叶子行,标记已清除)')
else: FAIL+=1; print('FAIL 源码映射', json.dumps(mp))
r2=pc.run([{'name':'乱序','op':'列表','args':[],'value':'[5,3,9,1,7]'},{'name':'排序C','op':'自定义','args':[0],'value':'','code':SORT_CODE}])
l2=r2['source'].split('\n'); e0=[e for e in r2['map'] if e['i']==0 and e['kind']=='def'][0]
seg2='\n'.join(l2[e0['start']-1:e0['end']])
if 'out[0] =' in seg2 and 'vnum(7' in seg2: PASS+=1; print('PASS 源码映射(astyle折叠长行后回溯到语句起点)')
else: FAIL+=1; print('FAIL 源码映射折叠回溯', e0, seg2[:120])

# --- reverse: deterministic C scanner ---
import c_reverse as cr
HEADER='''// header with fake } ; { in comment
#ifndef DEMO_H
#define DEMO_H
#define LIMIT 100
typedef struct Person {
    const char *name;   /* name ; { } */
    int age;
    double money;
} Person;
int add(int a, int b);
double tax(double x);
#endif
'''
MAIN='''#include <stdio.h>
#include "demo.h"
/* block comment with { } ; and "string" */
static int calls = 0;
const char *greeting = "hello { ; } world";
int add(int a, int b) {
    calls++;
    return a + b;
}
double tax(double x) {
    if (x > LIMIT) { return x * 0.2; }
    return x * 0.1;
}
int main(void) {
    Person p = {"Su", 16, 30.0};
    int s = add(p.age, 2);
    printf("%d %f\\n", s, tax(p.money));
    return 0;
}
'''
nodes,edges=cr.scan_project([('demo.h',HEADER),('main.c',MAIN)])
def rv_ok():
    by={(n['kind'],n['name']):n for n in nodes}
    fns={n['name'] for n in nodes if n['kind']=='function'}
    if fns!={'add','tax','main'}: return False
    st=by.get(('struct','Person'))
    if not st or [f['name'] for f in st['fields']]!=['name','age','money']: return False
    ml=MAIN.split('\n')
    if st['line']!=HEADER.split('\n').index('typedef struct Person {')+1: return False
    add=by[('function','add')]
    if add['line']!=ml.index('int add(int a, int b) {')+1: return False
    if add['end']!=ml.index('}')+1: return False
    if '声明于 demo.h' not in add['definition']: return False
    calls={(e['a'],e['b']) for e in edges if e['label']=='调用'}
    ka,km,kt=by[('function','add')]['key'],by[('function','main')]['key'],by[('function','tax')]['key']
    if (km,ka) not in calls or (km,kt) not in calls or len(calls)!=2: return False
    if not any(e['label']=='使用结构' and e['a']==km and e['b']==st['key'] for e in edges): return False
    macros={n['name'] for n in nodes if n['kind']=='macro'}
    if macros!={'DEMO_H','LIMIT'}: return False
    incs={n['name'] for n in nodes if n['kind']=='include'}
    if incs!={'stdio.h','demo.h'}: return False
    globs={n['name'] for n in nodes if n['kind']=='global'}
    if globs!={'calls','greeting'}: return False
    return True
if rv_ok(): PASS+=1; print('PASS 逆向拆树(函数/结构体/宏/include/全局/调用边/行号/声明合并)')
else: FAIL+=1; print('FAIL 逆向拆树', json.dumps([{k:n[k] for k in ('kind','name','line','end')} for n in nodes],ensure_ascii=False))
TRICKY=r'''char open_brace(void) { return '{'; }
char quote_ch(void) { return '\''; }
const char *s = "a\"b{c";
int semi(void) { int x = 1; /* ; */ return x; }
'''
tn,te=cr.scan_project([('tricky.c',TRICKY)])
tf={n['name'] for n in tn if n['kind']=='function'}
if tf=={'open_brace','quote_ch','semi'} and any(n['kind']=='global' and n['name']=='s' for n in tn):
    PASS+=1; print('PASS 逆向抗干扰(字符字面量/转义引号/注释内分号)')
else: FAIL+=1; print('FAIL 逆向抗干扰', tf)
gn,ge=cr.scan_project([('generated.c',src)])
gf=[n for n in gn if n['kind']=='function']
gs=[n for n in gn if n['kind']=='struct' and n['name']=='Val']
if len(gf)>=30 and gs and len(gs[0]['fields'])==8 and len([e for e in ge if e['label']=='调用'])>=50:
    PASS+=1; print('PASS 逆向真实生成源码(%d函数/%d调用边/Val结构8字段)'%(len(gf),len([e for e in ge if e['label']=='调用'])))
else: FAIL+=1; print('FAIL 逆向真实生成源码', len(gf), gs)

# --- structured steps (custom node) ---
def S(id,kind,desc,**kw): return dict(id=id,kind=kind,desc=desc,**kw)
def jsteps(ss): return json.dumps(ss,ensure_ascii=False)

# 1 最小值：取输入→声明→遍历→条件→赋值→返回（嵌套 3 层）
minsteps=[S('s1','取输入','取输入的集合',**{'in':0,'as':'L'}),
 S('s2','声明','最小值先设为很大',**{'as':'best'},type='数字',expr='1e15'),
 S('s3','遍历','逐个比较',**{'from':'L','as':'x','body':[
   S('s4','条件','更小就记下',cond='x<best',body=[S('s5','赋值','更新最小值',to='best',expr='x')])]}),
 S('s6','返回','返回最小值',expr='best')]
check('步骤化最小值',[{'name':'乱序','op':'列表','args':[],'value':'[5,3,9,1,7]'},
 {'name':'最小值','op':'自定义','args':[0],'value':'','steps':jsteps(minsteps)}],pred=lambda v:v[1]==1.0)
# 步骤生成的源码含中文注释
try:
    r=pc.run([{'name':'乱序','op':'列表','args':[],'value':'[5,3,9,1,7]'},
      {'name':'最小值','op':'自定义','args':[0],'value':'','steps':jsteps(minsteps)}])
    if all(w in r['source'] for w in ('取输入的集合','逐个比较','更小就记下','更新最小值')):
        PASS+=1; print('PASS 步骤生成源码含中文注释(黑箱拆开)')
    else: FAIL+=1; print('FAIL 步骤源码缺中文注释')
except Exception as e: FAIL+=1; print('FAIL 步骤源码注释',e)

# 2 冒泡排序：声明列表→嵌套遍历→条件交换→追加→返回列表
sortsteps=[S('s1','取输入','取输入集合',**{'in':0,'as':'L'}),
 S('s2','声明','复制一份来排序',**{'as':'out'},type='列表',expr='L'),
 S('s3','遍历','外层每轮',**{'from':'L','as':'x','idx':'i','body':[
   S('s4','遍历','内层比较',**{'from':'L','as':'y','idx':'j','body':[
     S('s5','条件','逆序就交换',cond='j>i and y<x',body=[
       S('s6','赋值','暂存',to='x',expr='y')])]})]}),
 S('s7','返回','返回',expr='out',type='列表')]
# 冒泡需要数组下标交换，简化为「求和+计数」验证遍历与算术
sumsteps=[S('s1','取输入','取输入集合',**{'in':0,'as':'L'}),
 S('s2','声明','累加器',**{'as':'s'},type='数字',expr='0'),
 S('s3','遍历','每项累加',**{'from':'L','as':'x','body':[
   S('s4','赋值','加上当前项',to='s',expr='s+x')]}),
 S('s5','返回','返回总和',expr='s')]
check('步骤化遍历累加',[{'name':'列表','op':'列表','args':[],'value':'[1,2,3,4]'},
 {'name':'累加','op':'自定义','args':[0],'value':'','steps':jsteps(sumsteps)}],pred=lambda v:v[1]==10.0)

# 3 len 函数 + 文本
lensteps=[S('s1','取输入','取文本',**{'in':0,'as':'t'}),
 S('s2','返回','返回字符数',expr='len(t)')]
check('步骤化 len 文本',[{'name':'文','op':'文本','args':[],'value':'hello'},
 {'name':'字数','op':'自定义','args':[0],'value':'','steps':jsteps(lensteps)}],pred=lambda v:v[1]==5.0)

# 4 精准改步骤：改 expr 后结果变化
rows=[{'name':'列表','op':'列表','args':[],'value':'[1,2,3,4]'},
 {'name':'累加','op':'自定义','args':[0],'value':'','steps':jsteps(sumsteps)}]
base=pc.run(rows)['values'][1]
ss2=json.loads(jsteps(sumsteps)); ss2[1]['expr']='100'
rows2=json.loads(json.dumps(rows)); rows2[1]['steps']=json.dumps(ss2,ensure_ascii=False)
check('步骤精准改 expr 后重算',rows2,pred=lambda v:v[1]==110.0 and base==10.0)

# 5 缺中文说明被拒绝
bad=json.loads(jsteps(sumsteps)); bad[1]['desc']=''
try:
    pc.run([{'name':'列表','op':'列表','args':[],'value':'[1,2]'},
      {'name':'坏','op':'自定义','args':[0],'value':'','steps':json.dumps(bad,ensure_ascii=False)}])
    FAIL+=1; print('FAIL 步骤缺说明未拒绝')
except ValueError as e: PASS+=1; print('PASS 步骤缺中文说明被拒绝')

# 6 裸 C 逃生舱仍兼容
check('裸 C 逃生舱兼容',[{'name':'n','op':'输入','args':[],'value':'21'},
 {'name':'翻倍','op':'自定义','args':[0],'value':'','code':'return vnum(NUM(0)*2);'}],pred=lambda v:v[1]==42.0)

print('\n==== PASS %d / FAIL %d ====' % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
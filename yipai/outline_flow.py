import json,uuid,re
from pathlib import Path
import library_store as lib
import profiles

FORM=json.loads(Path(__file__).with_name('故事梗概表.json').read_text('utf8'))
MOD=FORM['模块']

def voice():
    out={}
    for name in ['叶飞机制风格卡','叶飞机制风格卡-讲理送人型']:
        path=lib.ROOT/'文风库'/(name+'.json')
        if not path.exists():continue
        d=json.loads(lib.read(path))
        if 'mechanisms' in d:
            out[name]=[{k:x.get(k,'') for k in ('trigger','lens','behavior','consequence','reader_gap','boundary')} for x in d['mechanisms'][:4]]
        else:out[name]={k:d.get(k) for k in ('core','boundary')}
    return out

def blank():return dict(version='',modules={},turns=[])

def root(book):
    b=lib.base(book);lib.active(b)
    if not (b/'章节').is_dir() or profiles.load(book)['id']!='novel':raise ValueError('请先建立小说工程')
    return b/'大纲'/'递归'

def read(book,n):
    key=lib.number(n) if n else '全书'
    s=lib.read(root(book)/(key+'.json'));return json.loads(s) if s else blank()

def path_for(scope,number):
    if not re.fullmatch('全书|卷[1-9][0-9]{0,4}|篇章[1-9][0-9]{0,4}|单章|单场戏[1-9][0-9]{0,4}',scope):raise ValueError('范围：全书、卷1、篇章1、单章、单场戏1')
    return {'单章':lib.number(number) if scope=='单章' else ''}.get(scope) or (lib.number(number)+'-'+scope if scope.startswith('单场戏') else scope)

def compact(d):
    return {MOD[k]['名称']:v for k,v in d['modules'].items() if v}

def page(d):
    row=(d['modules'].get('29') or [{}])[0]
    return {k:row.get(k,'待定') for k in MOD['29']['字段']}

def writing(d):
    data=compact(d)
    data.pop('随心口述',None)
    if '一衡九藏' in data:
        data['一衡九藏']=[{k:v for k,v in page(d).items() if k!='旁支' and v!='待定'}]
    return data

def context(book,n):
    with lib.LOCK:
        if not (lib.base(book)/'章节').is_dir() or profiles.load(book)['id']!='novel':return {}
        r=root(book);chapter=read(book,n);result={'全书':writing(read(book,0)),'本章':writing(chapter)}
        for scope in chapter.get('parents',[]):
            key=path_for(scope,n);raw=lib.read(r/(key+'.json'))
            if raw:result[scope]=writing(json.loads(raw))
        for p in sorted(r.glob(lib.number(n)+'-单场戏*.json')):result[p.stem]=writing(json.loads(lib.read(p)))
        result.update(风格机制=voice(),用法=FORM['规则'],九藏说明=FORM['九藏说明'])
        return result

def run(book,number=1,scope='单章',action='read',module=0,values=None,version='',row=0,target='',instruction='',turn=None,parents=None):
    with lib.LOCK:
        r=root(book);key=path_for(scope,number);p=r/(key+'.json');hist=r/'历史'/key
        d=json.loads(lib.read(p)) if p.exists() else blank()
        def older(token):
            if token=="初始":return blank()
            if not re.fullmatch('[a-f0-9]{32}',token):raise ValueError('历史版本号无效')
            return json.loads(lib.read(hist/(token+'.json')))
        if action=='schema':return FORM if not module else dict(module=MOD[str(module)],engines=FORM['反转引擎'])
        if action=='read':return older(target) if target else d
        if action=='page':return dict(version=d['version'],九藏=page(d))
        if action=='history':return {'turns':d['turns']}
        if action=='compare':
            past=older(target);prev=past['modules'];cur=d['modules']
            diff={k:[prev.get(k),cur.get(k)] for k in MOD if prev.get(k)!=cur.get(k)}
            if past.get('parents',[])!=d.get('parents',[]):diff['所属卷篇']=[past.get('parents',[]),d.get('parents',[])]
            return {'diff':diff}
        if version!=d['version']:raise ValueError('梗概已更新，请重读后再改')
        k=str(module);meta=turn or {};values=values or {}
        if action=='restore':
            past=older(target);d.update(modules=past['modules'],parents=past.get('parents',[]));label='回退到 '+target
        elif action=='parents' and scope=='单章':
            if not isinstance(parents,list):raise ValueError('需要上级范围')
            for name in parents:
                if not name.startswith(('卷','篇章')) or not (r/(path_for(name,number)+'.json')).exists():raise ValueError('上级不存在')
            d['parents']=parents;label='所属卷篇'
        elif action in ('patch','append','remove') and k in MOD and module!=27:
            spec=MOD[k];label=spec['名称'];fields=spec['字段'];items=d['modules'].setdefault(k,[])
            if not isinstance(values,dict) or set(values)-set(fields) or not all(isinstance(v,str) for v in values.values()):raise ValueError('字段不符：'+'、'.join(fields))
            if action!='remove' and not values:raise ValueError('没有修改内容')
            if action=='append' and spec['可重复']:row=len(items)
            elif action=='append':raise ValueError('只有17、19、28、30可重复')
            if type(row)!=int or row<0 or row>len(items) or (row and not spec['可重复']):raise ValueError('行号无效')
            if action=='remove':
                if row>=len(items):raise ValueError('记录不存在')
                items.pop(row)
            else:
                if row==len(items):
                    if items and action!='append':raise ValueError('新增请用append')
                    items.append({})
                    if module==17 and row:items[row]['本轮问题']=items[row-1].get('下一轮问题','待定')
                if module==30:
                    if not values['原话'].strip():raise ValueError('原话不能为空')
                    if items[row]:raise ValueError('保留原话，请追加新条')
                    items[row].update(values)
                else:items[row].update({field:v.strip() or '待定' for field,v in values.items()})
            if module==17:
                engines=[]
                for x in items:
                    e=x.get('反转引擎','待定');engines.append(e)
                    if e!='待定' and (e not in FORM['反转引擎'] or engines[-3:]==[e]*3):raise ValueError('请选择A–E，不能连续三轮相同')
                    if x.get('新解释','待定')!='待定' and x.get('可见行动或结果','待定')=='待定':raise ValueError('新解释必须落到行动或结果')
        else:raise ValueError('操作不支持；27由系统自动记录')
        v=uuid.uuid4().hex;nextq=meta.get('下一轮入口') or (values.get('下一轮问题') if module==17 else '') or (page(d)['下一'] if module in (29,30) else '这一处变化会迫使谁做出什么不同的行动？')
        rec=dict.fromkeys(MOD['27']['字段'],'待定');rec.update({field:value for field,value in meta.items() if field in rec});rec.update(版本=v,基线版本=version or '初始',本轮只改=label,具体修改指令=instruction or action,下一轮入口=nextq,失败回退到=version or '初始')
        rec['本轮类型']='回退' if action=='restore' else meta.get('本轮类型','递归' if module==17 else '骨架');rec['保留不动']=meta.get('保留不动','未涉及模块');rec['修改后结果']=meta.get('修改后结果',label+' 已更新')
        d['version']=v;d['turns'].append(rec);hist.mkdir(exist_ok=True,parents=True)
        md='# '+scope+' · 故事梗概表\n\n'+lib.md(compact(d))+'\n\n## Turn\n\n'+lib.md(d['turns'])
        with lib.transaction([p,p.with_suffix('.md'),hist/(v+'.json')]):
            lib.atomic(hist/(v+'.json'),lib.dump(d));lib.atomic(p.with_suffix('.md'),md);lib.atomic(p,lib.dump(d))
        return d


def suggest(book,number,scope,module,row,version,idea='',values=None):
    from agents import invoke,obj,S
    spec=MOD[str(module)]
    if module in (27,30):raise ValueError('记录与作者原话不可试填')
    state=run(book,number,scope)
    if state['version']!=version:raise ValueError('已变化，请重开梗概')
    chapter=(lib.load(number,book) or {}).get('chapter',{})
    req=dict(scope=scope,module=spec,row=row,request=idea,current=values or {},rules=FORM['规则'],
             guide=FORM['九藏说明'],engines=FORM['反转引擎'] if module==17 else {},prior=compact(state),context=context(book,number),
             history=lib.history(number,idea,book),seed=chapter.get('seed',''),spine=chapter.get('spine',''))
    if module==29:req['rules']=FORM['规则']+['只从本范围原话和已确认材料收页，禁止虚构；无依据填待定。']
    fields=spec['字段'];schema=obj(values=obj(**{k:S for k in fields}),next_question=S)
    return invoke('outline_module',req,schema)

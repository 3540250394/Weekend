"""Yipai: local, non-destructive, stdio editing tools. No model client."""
import sys, json, uuid, difflib, re
from pathlib import Path
from typing import Literal
from mcp.server.fastmcp import FastMCP
sys.path.insert(0,str(Path(__file__).resolve().parent))
import library_store as lib
import outline_flow as flow
import profiles
from style_reverse import run as reverse_style

app=FastMCP('yipai',instructions='落日狂想与 ChatCut 联用先读 motion_chatcut；通过独立 chatcut_desktop 核实本地工程，不以本规范代替连接。落日狂想与剪映联用先调用 motion_jianying 读取本地交接规范，再用 motion_design 构思。剪映任务先调用 jianying_guide，再使用独立 jianying MCP；本服务不代提交、导出或消耗积分。HyperFrames 动画任务先调用 motion_design 获取完整视觉规则和剪辑谱，编写代码后用 motion_validate 校验当前工程。Vue 界面任务先 vue_design，再按需求编写单文件组件调用 vue_build，失败按报错修复。thinking 工程先调用 discover(start)，按返回的 next 自主推进到证据边界；只有结果需要人实测才停。小说默认随心构思，允许暂名与一句原话。新章先读brief。随心构思：只接作者舍不得的一点，顺时不打断，卡住沿最后一个具体动作最多问一句，不卡不问。禁止按格盘问、代定、强造反转。先守26边界。口述不是定稿，旁支不入正文。接=沿落点问一句；岔=记停点后跟新念头；回=恢复落点；收=只交一页九藏；复讲=只给一行原词提示，等作者复述。改衡先确认，旧衡放旁支。 synopsis 30追加原话，29收页，正文前给骨架等确认；确认前不成文，不发布。用synopsis逐轮改一处。书稿仅是素材。先读 brief 与素材，Claude 自己构思。编辑产生不可变 take；分叉直接用同一父 take。审查 preview 后，仅在作者明确授权采用该版本时调用 publish。不要调用网页或外部模型。')

def check(book):
    b=lib.base(book)
    if not b.is_dir() or not (b/'章节').is_dir() or b.resolve().parent!=lib.ROOT and b!=lib.ROOT:raise ValueError('未找到书籍')
    lib.active(b);return b

def folder(book):return check(book)/'剪辑台'
def get(book,take):
    if not re.fullmatch('[0-9a-f]{32}',take):raise ValueError('版本号错误')
    return json.loads((folder(book)/(take+'.json')).read_text('utf8'))
def lines(doc):return [x['text'] for x in doc['beats']]
def store(book,data):
    key=uuid.uuid4().hex;f=folder(book);f.mkdir(exist_ok=True)
    doc=data['doc'];text='\n\n'.join(lib.visible(b) for b in doc['beats'] if lib.visible(b));data['take']=key
    lib.atomic(f/(key+'.md'),'# '+doc['title']+' · '+data['label']+'\n\n'+text)
    lib.atomic(f/(key+'.json'),lib.dump(data))
    return dict(take=key,parent=data.get('parent'),beats=len(doc['beats']),words=len(''.join(text.split())))

@app.tool()
def catalog(book:str|None=None)->dict[str,object]:
    """不传参看书架；传书号看目录和候选版本，主书传空串。"""
    if book is None:return {'books':[b for b in lib.books() if not b.get('hidden')]}
    p=profiles.load(book)
    f=folder(book);takes=[]
    for p in sorted(f.glob('*.json'),key=lambda x:x.stat().st_mtime,reverse=True):
        if len(p.stem)==32:
            data=get(book,p.stem);takes.append({k:data.get(k) for k in ('number','label','take','parent')})
    return dict(profile=p,chapters=lib.chapters(book),takes=takes)

@app.tool()
def brief(book:str,number:int,query:str='',skill:Literal['叶飞','voice','write','review','feel','sight','length']='叶飞')->dict[str,object]:
    """查看风味、全书计划、作者钉住和前文。忽略旧输出协议，只借创作手法。"""
    check(book)
    template=profiles.load(book)
    if template['id']!='novel':return dict(profile=template,history=lib.history(number,query,book))
    return dict(synopsis=flow.context(book,number),next='随心口述→收一页→确认骨架→扩写→对照',characters=cast(book),history=lib.history(number,query,book),style=(Path(__file__).parent/'skills'/(skill+'.txt')).read_text('utf8'))

@app.tool()
def search(book:str,phrase:str)->dict[str,object]:
    """跨章精确找词，回传章号及零基拍号。"""
    check(book)
    if not phrase.strip():raise ValueError('缺少查找词')
    hits=[]
    for c in lib.chapters(book):
        for i,t in enumerate(lines(lib.load(c['n'],book)['chapter'])):
            j=t.find(phrase)
            if j>=0:hits.append([c['n'],i,t[max(0,j-70):j+len(phrase)+70]])
            if len(hits)>=50:return dict(hits=hits,truncated=True)
    return dict(hits=hits,truncated=False)

@app.tool()
def inspect_cut(book:str,number:int,take:str='',start:int=0,count:int=60,view:Literal['timeline','prose','tree','outline','facts']='timeline')->dict[str,object]:
    """读取正式版或候选。按零基拍号分页，tree 返回来源是否仍匹配。"""
    check(book);lib.number(number)
    if take:
        a=get(book,take)
        if a['number']!=number:raise ValueError('章号不符')
        d=a['doc']
    else:d=lib.load(number,book)['chapter']
    if view=='tree':return dict(tree=d.get('tree'),current=(d.get('tree') or {}).get('source')==lines(d))
    if view=='outline':return dict(title=d['title'],seed=d.get('seed'),spine=d.get('spine'))
    if start<0 or not 1<=count<=500:raise ValueError('范围错误')
    beats=d['beats'][start:start+count]
    return dict(total=len(d['beats']),start=start,content='\n\n'.join(lib.visible(b) for b in beats if lib.visible(b)) if view=='prose' else lines({'beats':beats}) if view=='facts' else beats)

@app.tool()
def checkout(book:str,number:int,label:str='原始快照',new_title:str='')->dict[str,object]:
    """复制正式章为独立母版；未存在章节必须提供 new_title。"""
    check(book);old=lib.load(number,book)
    if old and new_title:raise ValueError('章号已用')
    if not old and not new_title.strip():raise ValueError('新章需要标题')
    d=old['chapter'] if old else dict(title=new_title,seed='',spine='',images=[],beats=[])
    for b in d['beats']:b.setdefault('clip',uuid.uuid4().hex)
    return store(book,dict(number=number,label=label,version=old and old['version'],doc=d))

@app.tool()
def cut(book:str,take:str,label:str,ops:list[dict])->dict[str,object]:
    """批量非破坏剪辑，返回新 take。每项 op=insert/replace/delete/move/layer/lock/unlock/title/spine/seed。index 为当前零基拍号或 clip ID，move.to 为取出后位置；text 为内容，layer.name 见 profile.get，value 可为数组、数值或文本。bind/unbind 用text绑定/解绑角色key。图层不自动改正文。"""
    a=get(book,take);d=a['doc'];rows=d['beats']
    if not ops:raise ValueError('空操作')
    for o in ops:
        k=o['op'];t=o.get('text','');i=o.get('index')
        if k!='layer' and not isinstance(t,str):raise ValueError('非文本')
        if k in ('title','spine','seed'):
            if not t.strip():raise ValueError('内容不能为空')
            d[k]=t;continue
        if isinstance(i,str):i=next((j for j,b in enumerate(rows) if b.get('clip')==i),-1)
        if type(i)!=int or not 0<=i<len(rows)+(k=='insert'):raise ValueError('选区失效')
        if k=='insert':
            if not t.strip():raise ValueError('空拍')
            rows.insert(i,dict(text=t,clip=uuid.uuid4().hex));continue
        b=rows[i]
        if k=='unlock':b.pop('locked',None);continue
        if b.get('locked'):raise ValueError('此拍已锁，未经作者许可不要解锁')
        if k=='lock':b['locked']=True
        elif k=='layer':b.setdefault('layers',{})[o['name']]=profiles.check(profiles.load(book),o['name'],o.get('value',t))
        elif k in ('bind','unbind') and t.strip():
            people=set(b.get('people',[]));people.add(t) if k=='bind' else people.discard(t);b['people']=sorted(people)
        elif k=='replace' and t.strip():b['text']=t
        elif k=='delete':rows.pop(i)
        elif k=='move' and type(o['to'])==int and 0<=o['to']<len(rows):rows.insert(o['to'],rows.pop(i))
        else:raise ValueError('无效剪辑指令')
    return store(book,dict(a,parent=take,label=label))

@app.tool()
def preview(book:str,take:str,against:str='')->dict[str,object]:
    """与正式章或其他 take 比较，返回实际改动及待复核依赖。"""
    a=get(book,take);n=a['number'];d=a['doc'];live=lib.load(n,book)
    other=get(book,against) if against else None
    if other and other['number']!=n:raise ValueError('只能比较同一章')
    old=other['doc'] if other else live['chapter'] if live else {'beats':[]}
    def sheet(doc):return [lib.dump({k:doc.get(k) for k in ('title','seed','spine','tree')})]+[json.dumps({k:v for k,v in b.items() if k!='clip'},ensure_ascii=False,sort_keys=True) for b in doc['beats']]
    diff=list(difflib.unified_diff(sheet(old),sheet(d),lineterm='',n=1))
    tree=d.get('tree') or {};source=tree.get('source',[]);texts=lines(d)
    stale={x['id'] for x in tree.get('nodes',[]) if x['beat']>=len(texts) or source[x['beat']]!=texts[x['beat']]}
    for e in sorted(tree.get('edges',[]),key=lambda e:e['source']):
        if e['dependent'] and e['source'] in stale:stale.add(e['target'])
    return dict(number=n,title=d['title'],words=len(''.join(''.join(lib.visible(b) for b in d['beats']).split())),diff=diff,conflict=(live and live['version'])!=a['version'],review_nodes=sorted(stale),stale_tree=bool(tree and source!=texts))

@app.tool()
def publish(book:str,take:str,approved:bool=False)->dict[str,object]:
    """仅作者明确批准后发布当前候选；先备份，拒绝覆盖较新版。"""
    if not approved:raise ValueError('需要明确授权')
    a=get(book,take);n=a['number'];d=a['doc'];report=preview(book,take)
    if report['conflict'] or not report['diff']:raise ValueError('版本冲突或无变化')
    if not d['beats'] or (not d.get('spine') and profiles.load(book)['id']=='novel'):raise ValueError('需有章纲与正文')
    return publish_many(book,[take],approved)['published'][0]

@app.tool()
def restore_preview(book:str,take:str)->dict[str,object]:
    """把历史快照作为当前章的回退候选，不直接改稿。"""
    a=get(book,take);current=lib.load(a['number'],book)
    if not current:raise ValueError('正式章不存在')
    return store(book,dict(a,parent=take,label='回退候选',version=current['version']))



def selection(rows,start,stop):
    if not 0<=start<stop<=len(rows):raise ValueError('选区为零基左闭右开范围')
    part=rows[start:stop]
    if any(x.get('locked') for x in part):raise ValueError('选区含锁定拍')
    return part

@app.tool()
def graph_edit(book:str,take:str,ops:list[dict],label:str='改树')->dict[str,object]:
    """批量编辑。op=add/update 传 beat,quote,actor,behavior，可选 target,lens,experience,unspoken,start；update/delete 传 id。link/unlink 传 source,target；reconnect 另传 new_source,new_target。link 需要 kind,basis，可传 cost,dependent。按本批原ID引用，新节点从原长度递增。reset 显式重建。"""
    a=get(book,take);d=a['doc'];src=lines(d);tree=d.get('tree') or dict(nodes=[],edges=[],routes=[],source=src)
    if not ops:raise ValueError('空操作')
    if tree['source']!=src and ops[0]['op']!='reset':raise ValueError('旧树已失效，请先 reset 再重建')
    nodes={n['id']:n for n in tree['nodes']};seq=len(nodes);edges={(e['source'],e['target']):e for e in tree['edges']}
    def editable(i):
        n=nodes[i];selection(d['beats'],n['beat'],n['beat']+1);return n
    for o in ops:
        k=o['op']
        if k=='reset':
            if any(b.get('locked') for b in d['beats']):raise ValueError('存在锁定拍')
            nodes.clear();edges.clear();seq=0;continue
        if k in ('add','update'):
            if k=='add':i=seq;seq+=1;n=dict(id=i,target='',mind=dict(id=i,lens='',experience='',unspoken=''))
            else:i=o['id'];n=editable(i)
            for field in ('actor','behavior','beat','quote','target'):
                if field in o:n[field]=o[field]
            for field in ('lens','experience','unspoken'):
                if field in o:n['mind'][field]=o[field]
            b=n['beat'];selection(d['beats'],b,b+1);q=n['quote'];pos=o.get('start',src[b].find(q))
            if not q.strip() or pos<0 or not src[b].startswith(q,pos) or not n['actor'].strip() or not n['behavior'].strip():raise ValueError('缺少行为、角色或原句锚点')
            n['start']=pos;nodes[i]=n
        elif k=='delete':
            i=o['id'];editable(i)
            for pair in list(edges):
                if i in pair:
                    for j in pair:editable(j)
                    del edges[pair]
            del nodes[i]
        elif k in ('link','unlink','reconnect'):
            pair=(o['source'],o['target']);editable(pair[0]);editable(pair[1])
            old=edges.pop(pair) if k!='link' else {}
            if k=='unlink':continue
            x,y=(o['new_source'],o['new_target']) if k=='reconnect' else pair
            editable(x);editable(y)
            if x==y or (x,y) in edges:raise ValueError('自环或重复边')
            edge=dict(source=x,target=y,kind=o.get('kind',old.get('kind')),basis=o.get('basis',old.get('basis')),cost=o.get('cost',old.get('cost','')),dependent=o.get('dependent',old.get('dependent',False)))
            if not edge['kind'] or not edge['basis'] or type(edge['dependent'])!=bool:raise ValueError('边需要关系类型、依据和布尔依赖标记')
            edges[x,y]=edge
        else:raise ValueError('未知节点指令')
    ordered=sorted(nodes,key=lambda i:(nodes[i]['beat'],nodes[i]['start'],i));ids={i:j for j,i in enumerate(ordered)}
    for i,n in nodes.items():n['mind']['id']=n['id']=ids[i]
    for (x,y),edge in edges.items():
        if edge['dependent'] and ids[x]>=ids[y]:raise ValueError('依赖必须从前提指向后文，不能倒置或循环')
        edge.update(source=ids[x],target=ids[y])
    d['tree']=dict(source=src,nodes=[nodes[i] for i in ordered],edges=list(edges.values()),routes=[])
    if not nodes:d.pop('tree')
    return dict(store(book,dict(a,parent=take,label=label)),id_map={str(i):j for i,j in ids.items()},routes_invalidated=len(tree.get('routes',[])))

@app.tool()
def mask(book:str,take:str,start:int,stop:int,mode:Literal['hide','reveal','substitute'],reader:list[str]|None=None)->dict[str,object]:
    """只修改读者层。[start,stop) 隐藏、还原或逐拍替换呈现，原始事实见 inspect_cut facts。"""
    a=get(book,take);part=selection(a['doc']['beats'],start,stop)
    if mode=='substitute' and (not reader or len(reader)!=len(part)):raise ValueError('需逐拍提供读者所见')
    for j,row in enumerate(part):
        if mode=='reveal':row.pop('mask',None)
        else:row['mask']=dict(source=row['text'],reader='' if mode=='hide' else reader[j])
    return store(book,dict(a,parent=take,label='蒙版 '+mode))

@app.tool()
def rhythm(book:str,take:str,start:int,stop:int,mode:Literal['pause','repeat','escalate','shift','reverse'],texts:list[str]|None=None,layer:str='',basis:str='',cost:str='')->dict[str,object]:
    """零基[start,stop)。pause末尾插停顿；repeat复制选区，可逐拍传变奏texts；escalate提供加码texts、basis、cost；shift用layer切到已写图层（仅呈现）；reverse以texts替换选区并说明basis。"""
    import copy
    a=get(book,take);d=a['doc'];rows=d['beats'];part=selection(rows,start,stop)
    if texts and any(not t.strip() for t in texts):raise ValueError('正文不可空白')
    if mode=='shift':
        for b in part:
            t=b.get('layers',{}).get(layer)
            if not isinstance(t,str) or not t:raise ValueError('换层只能呈现文字图层')
            b['mask']=dict(source=b['text'],reader=t,layer=layer)
    elif mode=='repeat':
        if texts and len(texts)!=len(part):raise ValueError('变奏与选区拍数不同')
        copies=copy.deepcopy(part)
        for j,b in enumerate(copies):
            b['repeat_of']=b['clip'];b['clip']=uuid.uuid4().hex
            if texts:
                if b.get('mask'):raise ValueError('先解除蒙版再改写')
                b['text']=texts[j]
        rows[stop:stop]=copies
    elif mode=='pause':rows.insert(stop,dict(clip=uuid.uuid4().hex,text='……',node=dict(primary_layer='silence',edge='停顿',basis=basis,cost='')))
    else:
        if not texts or not basis.strip() or mode=='escalate' and not cost.strip():raise ValueError('需给出新内容、依据，加码还需要代价')
        if mode=='reverse' and (texts==lines(dict(beats=part)) or any(b.get('mask') for b in part)):raise ValueError('反转必须实际改变事件，且选区不能有蒙版')
        rows[start if mode=='reverse' else stop:stop]=[dict(text=t,clip=uuid.uuid4().hex,node=dict(primary_layer='action',edge='转折' if mode=='reverse' else '递进',basis=basis,cost=cost)) for t in texts]
    return store(book,dict(a,parent=take,label='节奏 '+mode))

def cast(book):return json.loads(lib.read(check(book)/'记忆'/'人物.json') or '{}')

def references(book,key,names,overrides=None):
    overrides=overrides or {};hits=[]
    for n in sorted({x['n'] for x in lib.chapters(book)}|set(overrides)):
        d=overrides.get(n) or lib.load(n,book)['chapter']
        fields=[('章纲',d.get('spine','')),('标题',d.get('title',''))]
        for i,row in enumerate(d['beats']):
            fields.append((i,json.dumps(row,ensure_ascii=False)))
            if key in row.get('people',[]):hits.append(dict(number=n,beat=i,match='绑定',text=row['text'][:100]))
        for node in (d.get('tree') or {}).get('nodes',[]):fields.append(('节点'+str(node['id']),json.dumps(node,ensure_ascii=False)))
        for pos,text in fields:
            if not text:continue
            for word in names:
                offset=text.find(word)
                if offset>=0:
                    hits.append(dict(number=n,beat=pos,match=word,text=text[max(offset-28,0):offset+60]));break
    return hits

@app.tool()
def character(book:str,key:str,profile:str|None=None,aliases:list[str]|None=None)->dict[str,object]:
    """key 为稳定姓名或编号。只传 key 查人物及引用；传 profile 生成设定变更候选，自动查旧名、新别名与显式绑定。用 publish_many 的 character_ids 提交。"""
    if not key.strip():raise ValueError('人物标识不能为空')
    with lib.LOCK:
        old=cast(book).get(key);names=set([key]+(old or {}).get('aliases',[]))
        if aliases is not None:names.update(aliases)
        if any(not x.strip() for x in names):raise ValueError('别名不能为空')
        refs=references(book,key,sorted(names));out=dict(current=old,references=refs,chapters=sorted({r['number'] for r in refs}))
        if profile is not None:
            if not profile.strip():raise ValueError('设定不能为空')
            after=dict(profile=profile,aliases=sorted(names-{key}),version=uuid.uuid4().hex)
            data=dict(key=key,before=old,after=after);token=uuid.uuid4().hex
            f=folder(book);f.mkdir(exist_ok=True)
            lib.atomic(f/('角色-'+token+'.json'),lib.dump(data));lib.atomic(f/('角色-'+token+'.md'),lib.md(data))
            out.update(character_id=token,proposal=after)
        return out

@app.tool()
def publish_many(book:str,takes:list[str],approved:bool=False,character_ids:list[str]|None=None)->dict[str,object]:
    """同书多章及人物卡一起预检，默认预览。仅作者批准后传 approved=true。全批冲突拦截，失败恢复全部文件。"""
    with lib.LOCK:
        root=check(book);plans={};reports=[];paths=[];updates=[];people=cast(book)
        for token in takes:
            a=get(book,token);n=a['number'];d=a['doc'];report=preview(book,token)
            if n in plans or report['conflict'] or not report['diff']:raise ValueError(f'第{n}章重复、冲突或无变更')
            if not d.get('beats') or (not d.get('spine') and profiles.load(book)['id']=='novel'):raise ValueError('需要章纲与正文')
            for b in d['beats']:lib.visible(b)
            plans[n]=a;reports.append(report)
            paths.extend(root/part/(lib.number(n)+ext) for part in ('章节','大纲','记忆') for ext in ('.json','.md'))
        for token in character_ids or []:
            if not re.fullmatch('[0-9a-f]{32}',token):raise ValueError('无效人物候选')
            patch=json.loads(lib.read(folder(book)/('角色-'+token+'.json')));key=patch['key']
            if people.get(key)!=patch['before']:raise ValueError('人物版本冲突')
            people[key]=patch['after'];names=[key]+people[key]['aliases']
            updates.append(dict(**patch,references=references(book,key,names,{n:a['doc'] for n,a in plans.items()})))
        if updates:paths.extend(root/'记忆'/('人物'+ext) for ext in ('.json','.md'))
        if not paths:raise ValueError('没有候选')
        if not approved:return dict(previews=reports,characters=updates)
        backups={n:checkout(book,n,'批量发布前')['take'] if a['version'] else None for n,a in plans.items()}
        published=[]
        with lib.transaction(paths):
            for n,a in plans.items():
                d=a['doc'];d['written']=True
                published.append(dict(lib.save(n,d,a['version'],book),backup=backups[n],number=n))
            if updates:lib.pair('记忆','人物',people,lib.md(people),book)
        return dict(published=published,characters=updates)

@app.tool()
def profile(book:str='',action:Literal['list','get','import','validate']='list',data:dict|None=None)->dict[str,object]:
    """list 模板；get 取工程快照；validate 检查 data；import 新增模板，随后 new_book 传 id。"""
    if action=='list':return {'profiles':sorted(p.stem for p in profiles.ROOT.glob('*.json'))}
    if action=='get':check(book);return profiles.load(book)
    d=profiles.validate(data)
    if action=='import':
        path=profiles.ROOT/(d['id']+'.json')
        with lib.LOCK:
            if path.exists():raise ValueError('模板已存在，请换新 id')
            lib.atomic(path,lib.dump(d))
    return d

@app.tool()
def new_book(title:str,profile:str='novel')->dict[str,object]:
    """按模板ID创建独立工程，支持 novel/lyrics/music/song 及导入的模板。"""
    if not title.strip():raise ValueError('请输入标题')
    profiles.builtin(profile)
    out=lib.create_book(title,profile)
    if profile=='novel':out.update(next='已有原话直接承接，确认后 synopsis(scope=全书,module=30,action=append) 记原话。')
    return out

@app.tool()
def ledger(book:str,tables:list[int]|None=None,query:str='',changes:list[dict]|None=None,offset:int=0,limit:int=30)->dict[str,object]:
    """创作数据管理。只传书号查字段目录。tables=[1,5]批量读指定账，query跨账查词。1期待2认知3知情4审美5伏笔6节奏7盲读8资源9经验10生产。changes=[{"table":5,"values":{"线索":"旧伞","来源":"第1章"}}]新增；修改另传id及查询返回的version，批量同成同败。写入只回执，另传tables可同时读。"""
    import ledger as records
    return records.run(book,tables,query,changes or [],offset,limit)

@app.tool()
def discover(book:str,action:Literal['start','predict','observe','read'],data:dict,take:str='',number:int=1)->dict[str,object]:
    """效果优先。start: data={goal:用户原话}。predict: {concept,rule,alternative,case,prediction,rival,boundary} 全为文本。observe: {actual,source,kind:实测/用户反馈/模拟}。read: {}。传上一步take。只存候选。"""
    check(book)
    if profiles.load(book)['id']!='thinking':raise ValueError('需要 thinking 工程')
    def text(k):
        x=data.get(k)
        if not isinstance(x,str) or not x.strip():raise ValueError('缺少 '+k)
        return x.strip()
    if action=='start':
        goal=text('goal');lib.number(number)
        a=lib.load(number,book)
        if a:raise ValueError('请用空分支，不覆盖已有主题')
        d=dict(title=goal[:48],seed=goal,spine=goal,beats=[],trials=[])
        a=dict(doc=d,number=number,version=None)
    else:
        a=get(book,take);d=a['doc'];trials=d['trials'];a['parent']=take
        if action=='predict':
            if trials and 'actual' not in trials[-1]:raise ValueError('已有预测待核对，不可改写')
            trial={k:text(k) for k in 'concept rule alternative case prediction rival boundary'.split()}
            if trial['prediction']==trial['rival'] or trial['rule']==trial['alternative']:raise ValueError('两种解释必须能被观察区分')
            if any(t['case']==trial['case'] for t in trials):raise ValueError('请换未用过的样例')
            trials.append(trial)
        elif action=='observe':
            if not trials or 'actual' in trials[-1]:raise ValueError('需先锁定新的预测')
            trial=trials[-1];actual=text('actual');kind=text('kind');source=text('source')
            if kind not in ('实测','用户反馈','模拟'):raise ValueError('来源类别不明')
            outcome='符合主预测' if actual==trial['prediction'] else '符合替代预测' if actual==trial['rival'] else '均未命中'
            trial.update(actual=actual,kind=kind,source=source,outcome=outcome,status='未验' if kind=='模拟' else '本例'+outcome)
    trials=d['trials'];last=trials[-1] if trials else {}
    if not trials:nxt='助手从目标提取可观察判准，找一对有差异的实例，提出可复用规则和竞争解释。找未用样例，先 predict 锁定两个不同的结果标签，不向用户索要表格。'
    elif 'actual' not in last:nxt='用独立材料、实际运行或用户反馈核对，observe 原样记录结果和可复查出处。不能独立检验就停在未验，不自编实测。'
    elif last['kind']=='模拟':nxt='模拟不能作证，停止并说明缺哪项外部观察。'
    elif len(trials)>=3:nxt='停止自动尝试。交付具体可用作品、适用条件、失败例和待验项。'
    else:nxt='比较目标效果与解释是否分别成立。命中则换场景测试边界；未命中则保留反例、修订规则。仅有新证据机会才再预测，否则交付。'
    info=dict(goal=d['seed'],trials=trials,next=nxt,status=last.get('status','未验'))
    if action=='read':return info
    body='目标：'+d['seed']+'\n\n'+lib.md(trials)+'\n\n下一步：'+nxt
    d['beats']=[dict(text=body,clip=uuid.uuid4().hex,layers=dict(goal=d['seed'],status=info['status'],experiment=info))]
    return dict(**store(book,dict(a,label='概念实验 · '+action)),**info)

@app.tool()
def style_lab(action:Literal['analyze','reverse','save','read','compare','list'],text:str='',name:str='',reference:str='',notes:str='',book:str|None=None,number:int=1)->dict[str,object]:
    """文风逆向。传 text 或 book+number。analyze 后复读例句与反例，区分文体和题材；save 传新 name 和 notes 写下有出处的手法/限制。read 按 name 取卡，compare 按 reference 对比新文减参考，不以数值替代审美。"""
    if action=='reverse':
        if not text and book is not None:
            check(book);text='\n\n'.join(lib.visible(b) for b in lib.load(number,book)['chapter']['beats'])
        d=reverse_style(text);d.update(name=name,notes=notes)
        if name:
            root=lib.ROOT/'文风库';root.mkdir(exist_ok=True);j=root/(name+'.json');m=j.with_suffix('.md')
            if j.exists() or m.exists():raise ValueError('文风卡已存在，请换版本名')
            with lib.transaction([j,m]):lib.atomic(j,lib.dump(d));lib.atomic(m,'# '+name+' · 机制逆向\n\n'+lib.md(d))
        return d
    import style_lab as lab
    if not text and book is not None and action in ('analyze','compare','save'):
        check(book);text='\n\n'.join(lib.visible(b) for b in lib.load(number,book)['chapter']['beats'])
    return lab.run(action,text,name,reference,notes)

@app.tool()
def synopsis(book:str,number:int=1,scope:str='单章',action:Literal['schema','read','page','patch','append','remove','parents','history','compare','restore']='read',module:int=0,values:dict|None=None,version:str='',row:int=0,target:str='',instruction:str='',turn:dict|None=None,parents:list[str]|None=None)->dict[str,object]:
    """随心构思：30 append 原话，29 patch 一页九藏；page 读已存九藏，不自动生成。范围全书/卷1/篇章1/单章/单场戏1。schema查字段。先read，改动带version，每次一模块。17、19、28、30可append；row从0起。27自动记，turn可填代价、复验等。parents关联已有卷篇。compare/restore传历史target。先展示提案，作者点头再保存。"""
    check(book);return flow.run(book,number,scope,action,module,values,version,row,target,instruction,turn,parents)

@app.tool()
def tree_compare(book:str,take:str,bindings:dict[str,int],rule_a:dict,rule_b:dict)->dict[str,object]:
    """对指定 take 的树图做数值机制对照。bindings 为 {输入名: 本 take 节点 id}；每条原句须有且只有一个十进制数。规则使用 cognition 的 {nodes,output}，args 用 @输入名或前序节点 id。两套规则使用同一批输入并实际编译运行；成功后另存候选 take，不改原稿。结果仅为模型模拟。"""
    from tempfile import TemporaryDirectory
    from cognition import kernel as k

    a=get(book,take)
    doc=a['doc']; tree=doc.get('tree')
    if not tree or tree.get('source')!=lines(doc):
        raise ValueError('该 take 没有有效树图，请先用 graph_edit 保存带原句锚点的树')
    if not 1<=len(bindings)<=20:
        raise ValueError('需要 1–20 项输入绑定')
    nodes={n['id']:n for n in tree['nodes']}
    anchored={}
    for name,nid in bindings.items():
        n=nodes.get(nid)
        if n is None:
            raise ValueError(f'输入 {name} 引用了当前 take 不存在的节点 {nid}')
        quote=n['quote']; beat=n['beat']; start=n['start']
        if not quote.strip() or not 0<=beat<len(tree['source']) or start<0 or not tree['source'][beat].startswith(quote,start):
            raise ValueError(f'输入 {name} 的原句锚点失效')
        # Intentionally narrow: no inferred units, percentages, ranges or grouped numbers.
        numbers=re.findall(r'[+-]?[0-9]+(?:\.[0-9]+)?',quote)
        if len(numbers)!=1 or re.search(r'[%％万亿]|[0-9][eE][+-]?[0-9]',quote):
            raise ValueError(f'输入 {name} 需要一个无倍率歧义的十进制数：{quote}')
        anchored[name]={'take':take,'node_id':nid,'beat':beat,'start':start,
                        'quote':quote,'value':float(numbers[0]) if '.' in numbers[0] else int(numbers[0])}
    with TemporaryDirectory(prefix='yipai-tree-') as tmp:
        root=Path(tmp)
        for name, src in anchored.items():
            k.concept_create(root,name=name,kind='value',value=src['value'],definition=src['quote'])
        target=k.concept_create(root,name='机制输出',kind='derived',calc=rule_a)
        uid=target['uid']
        k.experiment_fork(root,'candidate',from_branch='main')
        k.concept_update(root,uid,branch='candidate',expect_rev=target['rev'],patch={'calc':rule_b})
        frozen={'@'+name:src['value'] for name,src in anchored.items()}
        comparison=k.experiment_compare(root,'main','candidate',uid,inputs=frozen)
        runs={side:k.run_read(root,comparison['run_'+side]) for side in ('a','b')}
    evidence={'kind':'模拟','source_take':take,'inputs':anchored,'rule_a':rule_a,'rule_b':rule_b,
              'a':comparison['a'],'b':comparison['b'],'diff':comparison['diff'],
              'source_sha256':{side:r['source_sha256'] for side,r in runs.items()}}
    doc.setdefault('tree_experiments',[]).append(evidence)
    result=store(book,dict(a,parent=take,label='树图机制对照'))
    return dict(result,experiment=evidence)


from cognition.studio_lab import install_lab
install_lab(app,folder,get,lines)

@app.tool()
def vue_design() -> str:
    """获取一拍 Vue 功能设计规则和完整原提示词。新功能用 A，工作台协议用 B。"""
    from pathlib import Path
    return (Path(__file__).resolve().parents[1]/'vue'/'VueDesigner.md').read_text(encoding='utf8')

@app.tool()
def vue_build(source: str = '') -> dict:
    """编译 Vue 3 单文件组件（script setup JS，限 import vue，内联 style），返回 HTML、CSS、JS 路径。留空构建原工作台。"""
    import subprocess, json
    from pathlib import Path
    result = subprocess.run(['node', str(Path(__file__).with_name('vue.mjs')), 'stdin'], input=source.encode(), capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError(result.stderr.decode('utf8', 'replace')[:3000])
    return json.loads(result.stdout)

@app.tool()
def motion_design() -> dict:
    """读取东方诗性视觉引擎完整原稿、PixiJS 规则、剪辑谱及 HyperFrames 入口路径。"""
    from motion import design
    return design()

@app.tool()
async def motion_validate(full: bool = False) -> dict:
    """校验本地 visual-engine 工程。默认静态 lint；full=True 启动 HyperFrames 浏览器检查，不导出或发布。"""
    import anyio
    from motion import run
    return await anyio.to_thread.run_sync(run, 'check' if full else 'lint')

@app.tool()
def motion_chatcut() -> dict:
    """读取落日狂想交接给 ChatCut Desktop 的规则，不操作工程。"""
    from motion import run
    return run('chatcut')

@app.tool()
def motion_jianying() -> dict:
    """读取落日狂想到剪映的交接规则；只读，不创建工程或提交任务。"""
    from motion import run
    return run('jianying')

@app.tool()
def jianying_guide(reference: str = '') -> str:
    """读取已安装的 jianying-create 技能；reference 留空读取主文档，或填写 references 下的文件名。"""
    root = Path.home() / '.claude' / 'skills' / 'jianying-create'
    if not reference:
        return (root / 'SKILL.md').read_text(encoding='utf8')
    allowed = {p.name: p for p in (root / 'references').glob('*.md')}
    if reference not in allowed:
        raise ValueError('未知剪映参考文档')
    return allowed[reference].read_text(encoding='utf8')

@app.tool()
def audit_voice(book:str,number:int|None=None,start:int=0,stop:int|None=None,limit:int=20)->dict[str,object]:
    """视角审计：主视角是谁、哪一拍偷换人称。对白里的人称不算，引号跨拍也认。只读，不改稿。"""
    import audit
    return audit.voice(book,number,start,stop,limit)

@app.tool()
def audit_ai(book:str,number:int|None=None,limit:int=6)->dict[str,object]:
    """AI 味体检：句长均匀度、套话密度、段长节奏算 0-100 分，越高越像机器。只读。"""
    import audit
    return audit.ai(book,number,limit)

@app.tool()
def audit_leak(book:str,number:int|None=None,window:int=2,limit:int=20)->dict[str,object]:
    """穿帮：账本03写了谁不知道什么，正文里他却提了这件事，就揪出来。账本是空的就直说空，不瞎报。"""
    import audit
    return audit.leak(book,number,window,limit)

@app.tool()
def audit_foreshadow(book:str,due_after:int=20,limit:int=20)->dict[str,object]:
    """伏笔到期：账本05里埋了以后没动静的线索按沉寂章数排队，过了阈值喊该收了。只读。"""
    import audit
    return audit.foreshadow(book,due_after,limit)

@app.tool()
def asof(book:str,number:int)->dict[str,object]:
    """按章回看：只给截至第 number 章已经成立的账，后面的设定藏起来，别拿未来当现在的前提。"""
    import audit
    return audit.asof(book,number)

if __name__=='__main__':app.run(transport='stdio')

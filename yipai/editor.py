import re
import library_store as library
import outline_flow as flow
from agents import scout,invoke,PLAN,EDIT,REVIEW


def apply_tools(before,ops,compose=False):
    rows=list(before); diff=[]; red=compose
    if not ops or len(ops)>max(32,len(before)):raise ValueError('工具数量不合规')
    if compose and (len(ops)!=len(rows) or any(o['tool']!='replace' or o['index']!=i for i,o in enumerate(ops))):raise ValueError('骨架未逐拍对应')
    for op in ops:
        k,i,j,t,level=(op[x] for x in ('tool','index','to','text','level'))
        if type(i)!=int or type(j)!=int or not 0<=i<len(rows)+(k=='insert'):raise ValueError('拍位越界')
        if k!='move' and j!=0:raise ValueError('无效落点')
        old='' if k=='insert' else rows[i]['text']
        if k in ('move','delete'):
            if t:raise ValueError('移动或删除不得夹带正文')
            red=True; item=rows.pop(i)
            if k=='move':
                if not 0<=j<=len(rows):raise ValueError('移动越界')
                rows.insert(j,item)
        else:
            if not t.strip() or (op['node']['edge']=='因果' and not op['node']['basis'].strip()):raise ValueError('正文或因果依据为空')
            green=level=='green' and ((k=='insert' and t=='……') or (k=='replace' and t.split()==old.split()))
            yellow=level=='yellow' and k=='insert'
            red |= not (green or yellow)
            item={**(rows[i] if k=='replace' else {}),'text':t,'node':op['node']}
            if yellow:item['yellow']=True
            if k=='insert':rows.insert(i,item)
            else:rows[i]=item
        diff.append(dict(tool=k,index=i,to=j,before=old,after=t))
    if not rows:raise ValueError('不能清空全章')
    return dict(beats=rows,diff=diff,red=red)


from agents import obj,arr,S,NODE

BLOCK=obj(parts=arr(obj(text=S,node=NODE)),question=S)

def count(text):
    return len(''.join(text.split()))

def controlled(ctx,images,target):
    rows=ctx['chapter']['beats']; n=len(rows)
    if not n or any(not r['text'].strip() for r in rows):raise ValueError('请先填好空拍')
    ops=[];used=0;tol=target//20
    # 两批封顶，短章不拆；只续传上一段的结尾。
    split=(n+1)//2 if n>1 and target>=1000 else n
    for start in range(0,n,split):
        end=min(n,start+split);remaining=target-used
        quota=max(end-start,round(remaining*(end-start)/(n-start)))
        block=dict(action='续写指定范围',synopsis=ctx.get('synopsis'),notes=ctx['notes'],seed=ctx['chapter']['seed'],
                   history=ctx.get('history',{}),spine=ctx['chapter']['spine'],source=[r['text'] for r in rows[start:end]],
                   preceding=ops[-1]['text'][-240:] if ops else '',start=start,
                   target=target,used=used,remaining=remaining,block_budget=quota)
        result=invoke('length',block,BLOCK)
        if result['question'].strip():return {'question':result['question']}
        if len(result['parts'])!=end-start:raise ValueError('分段与骨架不对应，未改稿')
        for item in result['parts']:
            ops.append(dict(tool='replace',index=len(ops),to=0,level='red',**item))
            used+=count(item['text'])
    draft=apply_tools(rows,ops,True)
    if abs(target-used)>tol and n>1:
        # 只重写最长的一拍，不允许模型触碰相邻正文。
        i=max(range(n),key=lambda j:count(ops[j]['text']))
        size=count(ops[i]['text']); goal=max(1,size+target-used)
        repair=dict(action='只修一拍',synopsis=ctx.get('synopsis'),source=[rows[i]['text']],block_budget=goal,
                    original=ops[i]['text'],preceding=ops[i-1]['text'][-120:] if i else '',
                    following=ops[i+1]['text'][:120] if i+1<n else '')
        res=invoke('length',repair,BLOCK)
        if not res['question'].strip() and len(res['parts'])==1:
            item=res['parts'][0];new=used-size+count(item['text'])
            if item['text'].strip() and abs(new-target)<abs(used-target):
                ops[i].update(item);used=new;draft=apply_tools(rows,ops,True)
    if abs(used-target)>tol:
        raise ValueError(f'本次 {used} 字，目标 {target} ± {tol} 字，已停止追加调用，原稿未动')
    check=invoke('review',{**ctx,'draft':[r['text'] for r in draft['beats']]},REVIEW,images)
    if not check['ok']:raise ValueError('验味未过，原稿未动：'+(check['question'] or check['note'])[:120])
    return dict(**draft,actual=used,target=target,question=check['question'],taste=check['note'],notes=ctx['notes'],history=ctx.get('history',{}))

def edit(payload):
    action=payload['action']; c=payload['chapter']; images=c.get('images',[])
    if action not in ('outline','compose','optimize'):raise ValueError('未知动作')
    if not isinstance(images,list) or any(not re.fullmatch(r'data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+',u) for u in images):raise ValueError('图片格式错误')
    if not images and not c.get('seed','').strip():raise ValueError('缺少漫画或梗概')
    if action!='outline' and not c.get('spine'):raise ValueError('请先定主线')
    ctx=dict(action=action,idea=payload.get('idea',''),chapter={k:c.get(k) for k in ('title','seed','spine','beats')})
    if type(payload.get('selected'))==int:ctx['selected']=payload['selected']
    target=c.get('target') if action=='compose' else None
    if target is not None and (type(target)!=int or not 100<=target<=20000):raise ValueError('目标须为100至20000的整数')
    n=payload.get('number');book=payload.get('book') or None
    if n is not None:
        ctx['synopsis']=flow.context(book,n)
        ctx['history']=library.history(n,ctx['idea']+' '+c.get('seed','')+' '+c.get('spine',''),book)
    ctx['notes']=scout(ctx,images)
    if n is not None:library.snapshot(n,action,ctx,book)
    if target:return controlled(ctx,images,target)
    plan=action=='outline'
    for attempt in range(2):
        result=invoke('write',ctx,PLAN if plan else EDIT)
        if result['question'].strip():return {'question':result['question']}
        try:
            if plan:
                if not result['outline'] or any(not v.strip() for v in result['outline']):raise ValueError('缺少骨架')
                draft={'outline':result['outline']}
            else:draft=apply_tools(c['beats'],result['ops'],action=='compose')
        except ValueError as e:
            if attempt:raise
            ctx['repair']=str(e); continue
        if attempt and isinstance(ctx.get('repair'),dict) and result==ctx['repair']['previous']:
            raise ValueError('返修没有变化，保留原稿：'+ctx['repair']['fix'][:120])
        check=invoke('review',{**ctx,'draft':draft},REVIEW,images)
        if check['ok']:
            if not plan:draft['red'] |= check['red'] or bool(check['question'].strip())
            return {**draft,'question':check['question'],'taste':check['note'],'notes':ctx['notes'],'history':ctx.get('history',{})}
        if check['question'].strip():return {'question':check['question']}
        ctx['repair']={'previous':result,'fix':check['note']}
    raise ValueError('验味未过，未改原稿：'+check['note'][:140])

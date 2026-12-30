import json
import library_store as lib
import outline_flow as flow
from agents import invoke,obj,arr,enum,I,S,OP
from editor import apply_tools

SCHEMA=obj(mode=enum('chat','read','search','story','simulate','prose','edit'),answer=S,number=I,keyword=S,ops=arr(OP))

def log(book):
    return json.loads(lib.read(lib.base(book)/'记忆'/'搭档.json') or '[]')

def respond(req):
    book=req.get('book') or None
    n=req['number'];lib.number(n)
    with lib.LOCK:
        lib.active(lib.base(book),n)
        turns=log(book)
    if req.get('historyOnly'):return {'turns':turns[-30:]}
    message=req['message'].strip()
    if not message:raise ValueError('请输入想法')
    rows=req['beats'];texts=[r['text'] for r in rows]
    catalog=lib.chapters(book)
    ctx=dict(synopsis=flow.context(book,n),message=message,number=n,selected=req.get('selected',-1),beats=texts,spine=req.get('spine',''),tree=req.get('tree'),history=lib.history(n,message,book),catalog=catalog,conversation=turns[-10:])
    refs=[];proposal={}
    for attempt in range(3):
        r=invoke('partner',ctx,SCHEMA);mode=r['mode'];answer=r['answer']
        if mode=='read':
            target=r['number'] or n
            chapter=rows if target==n else (lib.load(target,book) or {}).get('chapter',{}).get('beats',[])
            if not chapter:raise ValueError('这章还没有正文')
            answer='\n\n'.join(lib.visible(b) for b in chapter if lib.visible(b));refs.append(target);break
        if mode=='search':
            if attempt==2:raise ValueError('检索达到上限，请缩小范围')
            hits=[];term=r['keyword'].strip()
            for c in catalog:
                if r['number'] and c['n']!=r['number']:continue
                data=rows if c['n']==n else lib.load(c['n'],book)['chapter']['beats']
                for i,b in enumerate(data):
                    pos=b['text'].find(term)
                    if pos>=0 and (term or r['number']):
                        hits.append([c['n'],i,b['text'][max(0,pos-120):pos+320]])
                        if c['n'] not in refs:refs.append(c['n'])
                    if len(hits)>=20:break
                if len(hits)>=20:break
            ctx.setdefault('results',[]).append(dict(term=term,hits=hits));continue
        if mode=='edit':
            proposal=apply_tools(rows,r['ops']);proposal['red']=True
        if mode=='prose' and answer.strip():
            proposal=dict(beats=[{'text':t.strip()} for t in answer.splitlines() if t.strip()],diff=[dict(tool='replace',index=0,before='\n\n'.join(texts),after=answer)],red=True)
        break
    if not answer.strip():raise ValueError('搭档没有返回内容')
    turn=dict(number=n,message=message,mode=mode,answer=answer,refs=refs)
    if proposal:turn['candidate']=[b['text'] for b in proposal['beats']]
    with lib.LOCK:
        lib.active(lib.base(book),n);lib.init(book);turns=log(book)+[turn]
        lib.pair('记忆','搭档',turns,lib.md(turns),book)
    return dict(turn=turn,**proposal)

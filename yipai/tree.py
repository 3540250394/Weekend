from agents import invoke,pool,obj,arr,S,I,enum,B

ACTION=obj(beat=I,quote=S,actor=S,behavior=S,target=S)
MIND=obj(id=I,lens=S,experience=S,unspoken=S)
LINK=obj(source=I,target=I,kind=enum('因果','承诺','见撞','见变','对比','递进','转折','条件','呼应'),basis=S,cost=S,dependent=B)
ROUTE=obj(id=I,label=S,premise=S,scene=S,impact=S)

def build(payload):
    rows=payload['beats']
    if not isinstance(rows,list) or not rows or not all(isinstance(t,str) and t.strip() for t in rows):raise ValueError('请先填好空拍')
    if sum(map(len,rows))>50000:raise ValueError('单次深拆最多五万字符')
    ctx={'beats':list(enumerate(rows))}
    parts=invoke('actions',ctx,obj(nodes=arr(ACTION)))['nodes']
    last=(-1,0);seen=set()
    for i,n in enumerate(parts):
        b=n['beat'];q=n['quote']
        if not 0<=b<len(rows) or b<last[0] or not q.strip():raise ValueError('行为锚点不合法')
        pos=rows[b].find(q,last[1] if last[0]==b else 0)
        if pos<0:raise ValueError('引句与原文不符，未替换旧树')
        n.update(id=i,start=pos);seen.add(b);last=(b,pos+len(q))
    if len(seen)!=len(rows):raise ValueError('有拍遗漏，未替换旧树')
    ctx['nodes']=parts
    minds=pool.submit(invoke,'minds',ctx,obj(items=arr(MIND)))
    links=pool.submit(invoke,'links',ctx,obj(edges=arr(LINK)))
    items=minds.result()['items'];edges=links.result()['edges']
    if sorted(x['id'] for x in items)!=list(range(len(parts))):raise ValueError('角色视角未对齐')
    used=set()
    for edge in edges:
        a,b=edge['source'],edge['target']
        if not 0<=a<b<len(parts) or (a,b) in used or not edge['basis'].strip():raise ValueError('关系缺少依据、重复或指向错误')
        used.add((a,b))
    if len(parts)>1 and not edges:raise ValueError('缺少节点关系')
    for x in items:parts[x['id']]['mind']=x
    routes=invoke('routes',{**ctx,'edges':edges},obj(routes=arr(ROUTE)))['routes']
    if len({r['label'] for r in routes})<2 or any(not 0<=r['id']<len(parts) or not r['scene'].strip() for r in routes):raise ValueError('缺少可试演的不同路线')
    for r in routes:
        n=parts[r['id']];b=n['beat'];p=n['start'];q=n['quote']
        if r['scene'].strip()==q.strip():raise ValueError('试演与原句相同')
        r['after']=rows[b][:p]+r['scene']+rows[b][p+len(q):]
    return dict(source=rows,nodes=parts,edges=edges,routes=routes)

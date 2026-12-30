"""象 IR：本地编译，不执行输入代码，不联网。"""
from pathlib import Path
import json,sys,shlex,re

def compile_ir(src):
    ir={k:{} for k in ['素材','概念','场景']}; C=ir['概念']; S=ir['场景']; A=ir['素材']
    def need(ok,msg):
        if not ok:raise ValueError(f'第{n}行：{msg}')
    def pairs(xs):
        data={}
        for item in xs:
            k,_,v=item.partition('=');need(k.isidentifier() and v and k not in data,'字段缺值或重复：'+item);data[k]=v
        need(data,'缺字段');return data
    for n,line in enumerate(src.splitlines(),1):
        if not line.strip() or line.lstrip().startswith('#'):continue
        op,*args=shlex.split(line);need(args,'缺参数');key,*a=args;body=' '.join(a)
        if op=='意':ir['意图']=' '.join(args)
        elif op=='摄':
            need(key not in A and len(a)>=2 and a[0] in ('取材','虚构','观察'),'素材编号、类型或出处错误');ref,_,raw=' '.join(a[1:]).partition('｜');need(ref and raw,'需出处｜原象');A[key]=dict(性质=a[0],出处=ref,原象=raw)
        elif op=='定':
            need(key not in C and body,'概念重名或空定义');C[key]={'定义':body,'造词候选':[]}
        elif op in ('试','换'):
            need(key not in S and len(a)>1,'场景重名或缺参');parent=a[0];fields=pairs(a[1:]);base={}
            if op=='换':
                need(parent in S,'找不到母场景');base=S[parent]['字段'];need(fields.keys()<=base.keys(),'换只能改已有字段');cid=S[parent]['概念']
            else:cid=parent
            need(cid in C,'未知概念');S[key]=dict(概念=cid,字段={**base,**fields},母场景=parent if op=='换' else None)
        else:
            need(key in C and body,'先定义概念并补参数');c=C[key];need(op=='组' or op not in c,'重复指令')
            if op=='因':
                c[op]=pairs(a);need(set(c[op].values())<={'是','否'},'条件只允许是或否')
            elif op=='锚':need(all(x in A for x in a),'来源不存在');c[op]=a
            elif op=='组':
                need(len(a)>=2,'需词名和解释');c['造词候选'].append(dict(词=a[0],拟义=' '.join(a[1:]),性质='创作提案，不作证据'))
            elif op=='猜':
                x,_,y=body.partition('｜');need(x.strip() and y.strip() and x.strip()!=y.strip(),'请给不同的两种预测');c[op]=[x,y]
            elif op in ('显','验'):c[op]=body
            else:need(False,'未知指令 '+op)
    need('意图' in ir and S,'缺意图或场景');ops=[];cards=[]
    for cid,c in C.items():need(set('因锚显验猜')<=c.keys(),cid+' 缺必要指令')
    for i,(name,row) in enumerate(S.items()):
        c=C[row['概念']];f=row['字段'];bad=[];unk=[]
        for k,v in c['因'].items():
            got=f.get(k,'未知');need(got in ('是','否','未知'),'条件值无效 '+k)
            if got=='未知':unk.append(k)
            elif v!=got:bad.append(k)
        def bind(m):
            k=m[1];need(k in f,'缺少画面字段 '+k);return f[k]
        scene=re.sub(r'\{(\w+)\}',bind,c['显']);state='不匹配' if bad else '待补' if unk else '匹配';row.update(画面=scene,规则判定=state,冲突=bad,缺项=unk,读者效果='未验');cards.append(f'{i+1}. {scene}')
        layers=dict(goal=ir['意图'],definition=c['定义'],question=c['验'],prediction=' / '.join(c['猜']),experiment=dict(场景=name,记录=row,概念卡=c,取材={x:A[x] for x in c['锚']}),status=state+'；读者效果未验')
        ops.append(dict(op='insert',index=i,text=scene));ops.extend(dict(op='layer',index=i,name=k,value=v) for k,v in layers.items())
    return ir,ops,cards
if __name__=='__main__':
    path=Path(sys.argv[1]);ir,ops,cards=compile_ir(path.read_text(encoding='utf-8-sig'));d=path.with_suffix('.out');d.mkdir(exist_ok=True)
    for name,obj in [('ir',ir),('cut',ops)]: (d/(name+'.json')).write_text(json.dumps(obj,ensure_ascii=False,indent=2),encoding='utf8')
    (d/'盲读.txt').write_text('\n\n'.join(dict.fromkeys(x.split('. ',1)[1] for x in cards)),encoding='utf-8-sig')
    for k,v in ir['场景'].items():print(k,v['规则判定'],v['画面'])

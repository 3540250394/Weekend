import re
from agents import invoke, obj, arr, I, S, NODE

SCHEMA=obj(parts=arr(obj(end=I,summary=S,node=NODE)),edits=arr(obj(index=I,before=S,after=S)))

def reverse(req):
    text=req.get('text')
    if not isinstance(text,str) or not text.strip():raise ValueError('请先粘贴完整章节')
    if len(text)>50000:raise ValueError('单章最多5万字符，请分章处理')
    # Keep source slices intact. Numbered units are paragraph/sentence candidates, not beats.
    units=[u for u in re.split(r'\n+|(?<=[。！？])(?=[^”’」』\n])',text) if u.strip()]
    result=invoke('reverse',{'units':list(enumerate(units))},SCHEMA)
    start=0;pos=0;beats=[];outline=[];diff=[]
    for part in result['parts']:
        end=part['end'];summary=part['summary'].strip()
        if type(end)!=int or not start<=end<len(units) or not summary:raise ValueError('拆拍范围无效，原文未动')
        for unit in units[start:end+1]:pos=text.index(unit,pos)+len(unit)
        first=beats[-1]['stop'] if beats else 0
        beats.append(dict(text=text[first:pos].strip(),node=part['node'],start=first,stop=pos))
        outline.append(summary);start=end+1
    if start!=len(units):raise ValueError('拆拍未覆盖章尾，原文未动')
    # Charge the entire edited span, including insertions. No overlapping edits.
    size=len(''.join(text.split()));spent=0;seen=set()
    for patch in result['edits']:
        i=patch['index'];old=patch['before'];new=patch['after']
        if type(i)!=int or not 0<=i<len(beats) or i in seen:continue
        src=beats[i]['text'];cost=max(len(old),len(new))
        if not old.strip() or not new.strip() or old==new or src.count(old)!=1 or (spent+cost)*10>size:continue
        if re.findall(r'\d+',old)!=re.findall(r'\d+',new):continue
        dest=src.replace(old,new,1);spent+=cost;seen.add(i)
        diff.append(dict(tool='replace',index=i,before=src,after=dest))
    return dict(beats=beats,spine='\n'.join(outline),diff=diff,kept=100-spent*100//size-(1 if spent*100%size else 0),skipped=len(result['edits'])-len(diff))

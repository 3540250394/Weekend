"""Paragraph boundaries and optional local corrections, never regenerate the source."""
import re
from agents import invoke,obj,arr,I,S

SCHEMA=obj(break_after=arr(I),edits=arr(obj(index=I,before=S,after=S)))

def split(text):
    # Retain punctuation and in-line spaces. Hard blank lines are mandatory breaks.
    units=[];hard=set();quoted=False
    for line in text.replace('\r\n','\n').replace('\r','\n').split('\n'):
        line=line.strip()
        if not line:
            if units:hard.add(len(units)-1)
            continue
        start=0
        for i,c in enumerate(line):
            if c in '“「『':quoted=True
            if c in '”」』':quoted=False
            if quoted:continue
            following=line[i+1:i+2]
            if c in '。！？!?；…”」』' and following and following not in '。！？!?…”」』，、：':
                units.append(line[start:i+1]);start=i+1
        if line[start:]:units.append(line[start:])
    return units,hard

def polish(req):
    text=req['text']
    if not isinstance(text,str) or not text.strip() or len(text)>50000:raise ValueError('请放入 1 至 50000 字正文')
    units,hard=split(text);breaks=set(hard);edits=[]
    if req.get('local') is True:
        breaks.update(range(len(units)))
    else:
        for start in range(0,len(units),120):
            block=units[start:start+120]
            result=invoke('polish',dict(sentences=list(enumerate(block)),previous=units[max(0,start-2):start],following=units[start+120:start+122]),SCHEMA)
            for i in result['break_after']:
                if type(i)!=int or not 0<=i<len(block):raise ValueError('分段编号无效，请改用本地排版')
                breaks.add(start+i)
            for e in result['edits']:
                if 0<=e['index']<len(block):edits.append(dict(e,index=start+e['index']))
    breaks.add(len(units)-1)
    revised=units.copy();seen=set();changed=0
    for e in edits:
        i,x,y=e['index'],e['before'],e['after']
        if i in seen or not x.strip() or not y.strip() or x==y or units[i].count(x)!=1:continue
        if max(len(x),len(y))>32 or re.findall(r'\d+|[“”「」『』\r\n]',x)!=re.findall(r'\d+|[“”「」『』\r\n]',y):continue
        if changed+max(len(x),len(y))>max(5,len(text)//10):continue
        changed+=max(len(x),len(y));seen.add(i);revised[i]=units[i].replace(x,y,1)
    paragraphs=[];a=0
    for b in sorted(breaks):
        paragraphs.append(dict(original=''.join(units[a:b+1]).strip(),revised=''.join(revised[a:b+1]).strip()));a=b+1
    if ''.join(text.split())!=''.join(''.join(x['original'] for x in paragraphs).split()):raise ValueError('原文校对未通过')
    return dict(paragraphs=paragraphs,changes=len(seen))

"""Local Chinese prose fingerprint. Line numbers are 1-based, empty lines count."""
import re,statistics,json,hashlib
from pathlib import Path
from collections import Counter
import library_store as lib

RULES={
 '短问接念':(r'^[^。！？，]{1,10}[？?][”」]?$', '抓住刚听到的一个词，让下一句给出人物自己的解释。不要只堆问号。'),
 '改口':(r'或者说|准确地说|确切地说|换句话说|说错了', '先让读者形成判断，再修正一个关键动词。两句若同义就合并。'),
 '因果落点':(r'^(所以|于是|因而|正因如此)', '把理由放在前文，另起一段让人物做出决定；缺前因时不要硬加所以。'),
 '口头转念':(r'^[“「]?(嗯|唔|咦|哦|诶|啊)[，。！？…]', '只在发现、犹豫或自我纠正时留下语气词。'),
 '时间跳切':(r'^(?:过了|不一会|次日|翌日|[一二两三四五六七八九十百半\d]+个?(?:天|日|月|年|星期|小时|时辰)后)', '无须交代的时间一笔跳过，下一段交代变化。'),
 '解释转向':(r'^(不过|然而|但是|可惜|只是|偏偏)', '保留上一句的预期，让下一句落到一个具体限制上。')}

def clean(s):return re.sub(r'[^\w\u3400-\u9fff]','',s)

def analyze(text):
    rows=[(i,s.strip()) for i,s in enumerate(text.splitlines(),1) if clean(s)]
    if not rows:raise ValueError('没有可分析文字')
    sentences=[len(clean(x)) for _,s in rows for x in re.split('[。！？!?]+',s) if clean(x)]
    n=len(rows);sizes=[len(clean(s)) for _,s in rows];marks=Counter(c for c in text if c in '，。！？；：…—')
    metrics=dict(有效行=n,句数=len(sentences),句长中位数=statistics.median(sentences),行长中位数=statistics.median(sizes),短行百分比=round(100*sum(x<=10 for x in sizes)/n,1),引语起行百分比=round(100*sum(s.startswith(('“','「','"')) for _,s in rows)/n,1),问号数=marks['？']+text.count('?'))
    patterns={}
    for name,(pattern,tip) in RULES.items():
        hits=[j for j,(_,s) in enumerate(rows) if re.search(pattern,s)]
        examples=[dict(line=rows[j][0],quote=rows[j][1][:90],next=rows[j+1][1][:90] if j+1<n else '') for j in hits[:3]]
        patterns[name]=dict(count=len(hits),per100=round(100*len(hits)/n,2),examples=examples,suggestion=tip if hits else '')
    return dict(version=1,source_id=hashlib.sha256(text.encode()).hexdigest(),metrics=metrics,punctuation=dict(marks),patterns=patterns,
        openings=Counter(s[:2] for _,s in rows if len(s)>2).most_common(10),
        boundary='每个含文字的非空行算一行；按句末标点切句，长度不含空白和标点。引语起行不等于对白占比。匹配可重叠，建议是待复核写法，不证明作者意图。'+('样本偏短，仅供观察。' if n<20 else ''))

def report(d):
    lines=['# 文风逆向 · '+d['name'],d['boundary'],'｜'.join(f'{k}：{v}' for k,v in d['metrics'].items())]
    for k,x in d['patterns'].items():
        lines.append(f"## {k} · {x['count']} 行")
        if x['count']:lines.append(x['suggestion'])
        for hit in x['examples']:lines.append(f"- 第{hit['line']}行：{hit['quote']} → {hit['next']}")
    if d.get('notes'):lines.extend(['## 人工或助手复读意见',d['notes']])
    return '\n\n'.join(lines)+'\n'

def run(action,text,name,reference,notes):
    root=lib.ROOT/'文风库'
    if action=='list':return {'names':sorted(p.stem for p in root.glob('*.json'))}
    def path(k):
        if not re.fullmatch(r'[\w-]{1,48}',k):raise ValueError('卡名只用中英文、数字、下划线或短横线')
        return root/(k+'.json')
    with lib.LOCK:
        if action=='read':return json.loads(lib.read(path(name)))
        d=analyze(text);d.update(name=name,notes=notes)
        if action=='compare':
            ref=json.loads(lib.read(path(reference)))
            d['delta']={k:round(v-ref['metrics'][k],2) for k,v in d['metrics'].items() if k not in ('有效行','句数','问号数')}
            d['delta_per100']={k:round(v['per100']-ref['patterns'][k]['per100'],2) for k,v in d['patterns'].items()}
        if action=='save':
            j=path(name);m=j.with_suffix('.md');root.mkdir(exist_ok=True)
            if j.exists() or m.exists():raise ValueError('卡已存在，请换版本名')
            with lib.transaction([j,m]):lib.atomic(j,lib.dump(d));lib.atomic(m,report(d))
        return d

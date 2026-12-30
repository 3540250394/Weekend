"""One local book per root. Only numbered chapters, never caller-supplied paths."""
import json, os, shutil, threading, uuid, re
from pathlib import Path

ROOT=Path(os.getenv('YIPAI_LIBRARY') or Path(__file__).resolve().parents[1]/'一拍书稿').resolve()
from filelock import FileLock
from contextlib import contextmanager

class BookLock:
    # 整库互斥，嵌套读写复用同一进程锁。异常退出后下次访问先恢复。
    def __init__(self):
        self.guard=threading.RLock();self.depth=0
    def __enter__(self):
        with self.guard:
            if not self.depth:
                ROOT.mkdir(parents=True,exist_ok=True)
                self.file=FileLock(str(ROOT/'.studio.lock'),timeout=30)
                self.file.acquire()
                try:recover()
                except BaseException:
                    self.file.release();raise
            self.depth+=1;self.guard.acquire()
        return self
    def __exit__(self,*args):
        self.depth-=1
        try:
            if not self.depth:self.file.release()
        finally:self.guard.release()

LOCK=BookLock()

def recover():
    journal=ROOT/'.studio-pending.json'
    if not journal.exists():return
    for entry in json.loads(journal.read_text('utf8')):
        p=ROOT/entry['path']
        if not p.resolve().is_relative_to(ROOT.resolve()):raise ValueError('事务路径错误')
        if entry['old'] is None:p.unlink(missing_ok=True)
        else:
            import base64
            original=base64.b64decode(entry['old'])
            if not p.exists() or p.read_bytes()!=original:
                tmp=p.with_name(uuid.uuid4().hex+'.tmp');tmp.write_bytes(original);tmp.replace(p)
    journal.unlink()

@contextmanager
def transaction(paths):
    import base64
    with LOCK:
        journal=ROOT/'.studio-pending.json'
        if journal.exists():raise RuntimeError('禁止嵌套事务')
        entries=[]
        for p in paths:
            if not p.resolve().is_relative_to(ROOT.resolve()):raise ValueError('越界写入')
            entries.append(dict(path=str(p.relative_to(ROOT)),old=base64.b64encode(p.read_bytes()).decode() if p.exists() else None))
        atomic(journal,json.dumps(entries))
        try:
            yield
            journal.unlink()
        except BaseException:
            recover();raise

def visible(row):
    mask=row.get('mask')
    if not mask:return row['text']
    if mask['source']!=row['text']:raise ValueError('蒙版依赖的正文已变，请先更新或移除蒙版')
    return mask['reader']

META='书.json'

def base(book=None):
    """书库根下的一个书目录；空书号即书库根（旧稿所在）。"""
    if not book:return ROOT
    if not isinstance(book,str) or not re.fullmatch(r'[0-9a-zA-Z_-]{1,32}',book):raise ValueError('书号不合法')
    return ROOT/book

BIN='回收站'

def state(b):return json.loads(read(b/'书架状态.json') or '{}')

def move_chapter(b,n,to_bin):
    """章节文件在 章节/ 与 回收站/ 之间搬，腾出章号可重新使用。"""
    key=number(n);src=b/('章节' if to_bin else BIN);dst=b/(BIN if to_bin else '章节')
    dst.mkdir(parents=True,exist_ok=True)
    for ext in ('.json','.md'):
        p=src/(key+ext)
        if p.is_file():p.replace(dst/(key+ext))

    rec=b/'大纲'/'递归';archive=b/BIN/'递归'
    old,new=(rec,archive) if to_bin else (archive,rec)
    for file in old.glob(key+'*'):
        if file.is_file():
            new.mkdir(exist_ok=True,parents=True);file.replace(new/file.name)

def heal(b):
    """旧版回收站只在状态里记号：把遗留的已删章真正搬进回收站，解除章号占用。"""
    st=state(b);removed=st.get('removed')
    if not removed:return
    for n in removed:
        if type(n)==int:move_chapter(b,n,True)
    st.pop('removed',None);atomic(b/'书架状态.json',dump(st))

def active(b,n=None):
    if state(b).get('hidden'):raise ValueError('已移入回收站，请先恢复')

def manage(req):
    with LOCK:
        book=req.get('book','');b=base(book);action=req['action']
        if not (b/'章节').is_dir():raise ValueError('找不到这本书')
        heal(b);st=state(b);selected=req.get('numbers')
        if action=='rename':
            name=req['title'].strip()
            if not 1<=len(name)<=40:raise ValueError('书名需为1至40字')
            meta=json.loads(read(b/META) or '{}');meta['title']=name;atomic(b/META,dump(meta))
        elif action in ('trash','restore'):
            if selected is None:st['hidden']=action=='trash'
            else:
                for n in selected:
                    if action=='trash':
                        if not (b/'章节'/(number(n)+'.json')).is_file():raise ValueError('章节不存在')
                        move_chapter(b,n,True)
                    else:
                        if not (b/BIN/(number(n)+'.json')).is_file():raise ValueError('回收站里没有这一章')
                        if (b/'章节'/(number(n)+'.json')).is_file():raise ValueError(f'第 {n} 章号已被占用，先移走新章再恢复')
                        move_chapter(b,n,False)
            atomic(b/'书架状态.json',dump(st))
        elif action=='purge':
            if selected is None:
                if not st.get('hidden'):raise ValueError('回收站里没有这本书')
                if b==ROOT:raise ValueError('主书目录不能整本删除')
                shutil.rmtree(b)
                return {'ok':True}
            keys=[]
            for n in selected:
                key=number(n)
                if not (b/BIN/(key+'.json')).is_file():raise ValueError('回收站里没有这一章')
                keys.append((n,key))
            for n,key in keys:
                for folder in ('大纲','章节','记忆','上下文'):
                    d=b/folder
                    if not d.is_dir():continue
                    for p in list(d.glob(key+'.*'))+list(d.glob(key+'-*')):
                        if p.is_file():p.unlink()
                for p in list((b/BIN).glob(key+'.*')):
                    if p.is_file():p.unlink()
        else:raise ValueError('未知操作')
        return {'ok':True}

def init(book=None):
    b=base(book);b.mkdir(parents=True,exist_ok=True)
    for folder in ('大纲','章节','记忆','上下文'):
        (b/folder).mkdir(exist_ok=True)
    for name in ('大纲/全书.md','记忆/作者钉住.md'):
        path=b/name
        if not path.exists():path.touch()

def number(n):
    if type(n)!=int or not 1<=n<=99999:raise ValueError('章号应在1至99999之间')
    return f'{n:05d}'

def dump(obj):return json.dumps(obj,ensure_ascii=False,indent=2)

def atomic(p,text):
    temp=p.with_name(uuid.uuid4().hex+'.tmp')
    temp.write_text(text,encoding='utf8');temp.replace(p)

def md(x):
    if isinstance(x,dict):return '\n\n'.join(f'**{k}**  \n{md(v)}' for k,v in x.items())
    if isinstance(x,list):return '\n'.join('- '+md(v) for v in x)
    return str(x) if x is not None else ''

def pair(folder,key,data,text,book=None):
    p=base(book)/folder/key
    atomic(p.with_suffix('.md'),text+'\n');atomic(p.with_suffix('.json'),dump(data))

def read(p):return p.read_text(encoding='utf-8-sig') if p.is_file() else ''

def load(n,book=None):
    with LOCK:
        b=base(book);heal(b);active(b,n)
        raw=read(b/'章节'/(number(n)+'.json'))
        return json.loads(raw) if raw else None

def save(n,doc,version,book=None):
    with LOCK:
        init(book);key=number(n);old=load(n,book)
        if (old or {}).get('version')!=version:raise ValueError('此章已有更新，未覆盖。请重新打开该章')
        title=doc['title']; rows=doc['beats']; text='\n\n'.join(visible(b) for b in rows if visible(b))
        outline={k:doc.get(k,'') for k in ('seed','proposal','spine','target')}
        memory={k:doc.get(k) for k in ('notes','taste','pendingIdea','idea','history','diff','tree','chosenRoute') if k in doc}
        memory['正文末尾']=text[-400:];memory['非空白字数']=len(''.join(text.split()))
        memory['拍注']=[{k:v for k,v in b.items() if k!='text'} for b in rows]
        v=uuid.uuid4().hex
        pair('大纲',key,outline,'# '+title+' · 章纲\n\n'+md(outline),book)
        pair('记忆',key,memory,'# '+title+' · 工作手记（非设定）\n\n'+md(memory),book)
        pair('章节',key,dict(version=v,chapter=doc),'# '+title+'\n\n'+text,book)
        return {'version':v}

def history(n,query,book=None):
    with LOCK:
        b=base(book);heal(b);active(b,n);key=number(n); items={}
        for label,path,cap in [('全书计划','大纲/全书.md',650),('作者明确','记忆/作者钉住.md',600)]:
            text=read(b/path).strip()
            if text:items[label]=text[:cap]
        # 只从已写的旧章摘原句，不把候选章纲或编辑批注升格为事实。
        words=set(re.findall(r'(?=([一-鿿]{2}))',query[:4000]));rank=[]
        for f in sorted((b/'章节').glob('?????.json'),reverse=True):
            if not f.stem.isdigit() or f.stem>=key:continue
            c=json.loads(read(f))['chapter']
            if not c.get('written'):continue
            lines=[b['text'] for b in c['beats']]
            if '前章' not in items:items['前章']=f.stem+'：'+'\n'.join(lines)[-500:]
            for line in lines:
                score=len(words.intersection(re.findall(r'(?=([一-鿿]{2}))',line)))
                if score>=2 and line not in items['前章']:rank.append((score,f.stem,line[:180]))
        if rank:items['旧章相关原句']=[f'{k}：{t}' for _,k,t in sorted(rank,reverse=True)[:3]]
        return items

def snapshot(n,action,ctx,book=None):
    with LOCK:
        b=base(book);heal(b);active(b,n);init(book);key=number(n)+'-'+action
        pair('上下文',key,ctx,'# '+key+' · 最近一次输入（非定稿）\n\n'+md(ctx),book)

def chapters(book=None,all_rows=False):
    """一本书的章节卡片数据：章号、标题、字数、是否已成文。"""
    with LOCK:
        b=base(book);heal(b);rows=[]
        dirs=[(b/'章节',False)]+([(b/BIN,True)] if all_rows else [])
        for folder,deleted in dirs:
            for f in sorted(folder.glob('?????.json')):
                if not f.stem.isdigit():continue
                try:c=json.loads(read(f)).get('chapter') or {}
                except json.JSONDecodeError:continue
                text=''.join(x.get('text','') for x in c.get('beats') or [])
                rows.append(dict(n=int(f.stem),deleted=deleted,title=c.get('title') or f'第 {int(f.stem)} 章',
                                 words=len(''.join(text.split())),written=bool(c.get('written'))))
        return sorted(rows,key=lambda r:(r['n'],r['deleted']))

def title_of(b):
    try:return json.loads(read(b/META)).get('title') or '未命名书'
    except (json.JSONDecodeError,AttributeError):return '未命名书'

def books():
    """书库首页：书库根旧稿算第一本（书号空），其余每本一个子目录。"""
    with LOCK:
        init();found=[]
        if any((ROOT/'章节').glob('?????.json')):
            found.append(ROOT)
        for d in sorted(ROOT.iterdir()):
            if d.is_dir() and (d/'章节').is_dir():found.append(d)
        out=[]
        for b in found:
            rows=chapters(None if b==ROOT else b.name)
            out.append(dict(id='' if b==ROOT else b.name,title='主书' if b==ROOT and not (b/META).exists() else title_of(b),hidden=bool(state(b).get('hidden')),
                            chapters=len(rows),words=sum(r['words'] for r in rows)))
        return out

def create_book(title,profile="novel"):
    with LOCK:
        init();title=(str(title or '').strip() or '未命名书')[:40];key=uuid.uuid4().hex[:8]
        b=ROOT/key
        b.mkdir(parents=True);atomic(b/META,dump(dict(title=title,profile=profile)))
        import ledger,profiles
        try:
            init(key);atomic(b/'profile.json',dump(profiles.builtin(profile)));ledger.ensure(key)
        except Exception:
            shutil.rmtree(b);raise
        return dict(id=key,title=title)

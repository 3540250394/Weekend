import base64, io, json, os, re, sqlite3, sys, uuid
from pathlib import Path
from contextlib import closing
from PIL import Image, ImageEnhance

ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get('XIANG_HOME', ROOT/'作品'))
HOME.mkdir(parents=True, exist_ok=True)

def png(im):
    b=io.BytesIO(); im.save(b,'PNG'); return base64.b64encode(b.getvalue()).decode()

def defaults():
    return {'乘法表':{'上限':9,'实现':'循环','形状':'三角'},
            '图片':{'亮度百分比':130,'原图':[png(Image.new('RGB',(96,64),c)) for c in ['#427453','#694e83']]},
            '人物':{'人物':{'苏补泉':'能多活几年','叶飞':'自己做主'},'事件':['得到秘籍','失去机会']},
            '借喜':{'定义':'别人抱怨的麻烦，恰好证明我得到了曾求不得的东西。','来源':'对话 · 苏补泉羡慕老人能活到八十六岁（虚构素材）','条件':{'旁人嫌':'是','曾求':'是','能作证':'是'},'画面':'邻居说：“三个孩子吵得头疼。”老周把助听器又调响了一格。','往事':'他曾以为再也听不到孙辈的声音。','预测':'读者会看出他珍惜吵闹','另一种':'读者只觉得他没听清'}}

def table(n,impl,shape):
    if type(n)!=int or not 1<=n<=100:raise ValueError('上限为 1–100 的整数')
    if shape not in ('三角','方阵'):raise ValueError('形状选三角或方阵')
    def cols(i):return range(1,(i if shape=='三角' else n)+1)
    if impl=='推导':return [[j*i for j in cols(i)] for i in range(1,n+1)]
    if impl!='循环':raise ValueError('实现未提供，未运行')
    result=[]
    for i in range(1,n+1):
        row=[]
        for j in cols(i):row.append(j*i)
        result.append(row)
    return result

def compute(k,c):
    if k=='乘法表':return table(c['上限'],c['实现'],c['形状'])
    if k=='图片':
        v=c['亮度百分比'];out=[]
        if type(v)!=int or not 0<=v<=300 or not 1<=len(c['原图'])<=20:raise ValueError('需 1–20 张图，亮度 0–300')
        for encoded in c['原图']:
            with Image.open(io.BytesIO(base64.b64decode(encoded,validate=True))) as im:
                if im.width*im.height>16000000:raise ValueError('单图超过1600万像素')
                out.append(png(ImageEnhance.Brightness(im.convert('RGBA')).enhance(v/100)))
        return out
    if k=='人物':
        if not isinstance(c['人物'],dict) or not isinstance(c['事件'],list) or not 1<=len(c['人物'])*len(c['事件'])<=400:raise ValueError('组合数量需为1–400')
        return [f'候选｜{a}遇到「{e}」，第一句：“这事能让我{goal}吗？”' for a,goal in c['人物'].items() for e in c['事件']]
    if k=='借喜':
        cond=c['条件'];keys=('旁人嫌','曾求','能作证')
        if set(cond)-set(keys) or set(cond.values())-{'是','否','未知'}:raise ValueError('请核对条件，值只能是：是、否、未知')
        if c['预测']==c['另一种']:raise ValueError('两种预测必须可区分')
        hits=[cond.get(x,'未知') for x in keys]
        return {'判定':'不匹配' if '否' in hits else '待补' if '未知' in hits else '匹配','读者效果':'未验','呈现':c['画面']}
    raise ValueError('未实现的类型')

def db(name):
    if not re.fullmatch(r'[\w-]{1,50}',name):raise ValueError('名称只允许汉字、字母、数字、横线、下划线')
    f=HOME/(name+'.xiang')
    if f.is_symlink():raise ValueError('不支持链接')
    con=sqlite3.connect(f);con.execute('CREATE TABLE IF NOT EXISTS versions(v INTEGER PRIMARY KEY, parent INTEGER, kind TEXT, data TEXT, result TEXT)');return con

def read(name,v=0):
    with closing(db(name)) as con:
        r=con.execute('SELECT * FROM versions WHERE v=? OR ?=0 ORDER BY v DESC LIMIT 1',(v,v)).fetchone()
    if not r:raise ValueError('找不到版本')
    return dict(version=r[0],parent=r[1],kind=r[2],data=json.loads(r[3]),result=json.loads(r[4]))

def save(name,k,data,expected,parent=None):
    if set(data)!=set(defaults()[k]):raise ValueError('字段缺失或多余，请先读取本类样本')
    result=compute(k,data)
    with closing(db(name)) as con,con:
        con.execute('BEGIN IMMEDIATE');v=con.execute('SELECT coalesce(max(v),0) FROM versions').fetchone()[0]
        if v!=expected:raise ValueError('版本冲突，重新读取后再改')
        if parent is None:parent=v
        if not 0<=parent<=v or (v and not parent):raise ValueError('父版本不存在')
        if v and con.execute('SELECT kind FROM versions WHERE v=?',(v,)).fetchone()[0]!=k:raise ValueError('不同类型请另建工程')
        con.execute('INSERT INTO versions VALUES(?,?,?,?,?)',(v+1,parent,k,json.dumps(data),json.dumps(result)))
    return read(name,v+1)

def export(name,v=0):
    r=read(name,v);k=r['kind'];c=r['data'];z=r['result'];dest=HOME/f'{name}-v{r["version"]}-{uuid.uuid4().hex[:8]}';dest.mkdir()
    def put(file,s): (dest/file).write_text(s,encoding='utf8')
    if k=='乘法表':
        (dest/'src').mkdir();put('Cargo.toml','[package]\nname="xiang_table"\nversion="0.1.0"\nedition="2021"\n')
        n=c['上限'];limit='i' if c['形状']=='三角' else 'n'
        put('src/main.rs',f'''fn main() {{
    let n: u32 = {n};
    for i in 1..=n {{
        for j in 1..={limit} {{ print!("{{}} ", i*j); }}
        println!();
    }}
}}
''');put('结果.tsv','\n'.join('\t'.join(map(str,row)) for row in z))
    elif k=='图片':
        for i,x in enumerate(z): (dest/f'{i+1}.png').write_bytes(base64.b64decode(x))
    else:
        rows=z if k=='人物' else [z['呈现']];ops=[]
        for i,t in enumerate(rows):
            ops.append(dict(op='insert',index=i,text=t))
            ops.append(dict(op='layer',index=i,name='experiment',value={'输入':c,'版本':r['version']}))
            ops.append(dict(op='layer',index=i,name='status',value='创作候选，未验'))
        put('cut.json',json.dumps(ops,ensure_ascii=False,indent=2));put('盲读.txt','\n'.join(rows))
    return str(dest)

def serve():
    from mcp.server.fastmcp import FastMCP
    m=FastMCP('xiang')
    @m.tool()
    def samples()->dict[str,object]:
        '''查看四种输入样本与已存工程。'''
        return {'templates':defaults(),'projects':[p.stem for p in HOME.glob('*.xiang')]}
    @m.tool()
    def inspect(name:str,version:int=0)->dict[str,object]:
        '''读取版本，0 为最新。'''
        return read(name,version)
    @m.tool()
    def apply(name:str,kind:str,data:dict,expected:int,parent:int|None=None)->dict[str,object]:
        '''按样本传完整输入并重算。新建 expected=0，修改传当前版本号。'''
        return save(name,kind,data,expected,parent)
    @m.tool()
    def output(name:str,version:int=0)->dict[str,object]:
        '''导出到新的本地目录，不发布、不运行外部代码。'''
        return {'folder':export(name,version)}
    m.run()

if __name__=='__main__':
    if '--mcp' in sys.argv:serve()
    else:
        import runpy
        runpy.run_path(str(ROOT/'window.py'),init_globals=globals().copy(),run_name='__gui__')

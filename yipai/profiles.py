import json,re
from pathlib import Path
import library_store as lib
ROOT=Path(__file__).parent/'profiles'
TYPES={'integer':(int,), 'string':(str,), 'number':(int,float), 'array':(list,), 'object':(dict,), 'boolean':(bool,)}

def validate(d):
    if not isinstance(d,dict) or not re.fullmatch('[a-z][a-z0-9_-]{0,31}',d.get('id','')):raise ValueError('模板ID不合法')
    if not d.get('name') or not isinstance(d.get('layers'),dict):raise ValueError('需要name和layers')
    for k,v in d['layers'].items():
        if not k or not isinstance(v,dict) or v.get('type') not in TYPES:raise ValueError('字段类型错误：'+k)
    for name,cols in d.get('ledgers',{}).items():
        if not re.fullmatch(r'[\w-]{1,40}',name) or not isinstance(cols,list) or not cols or not all(isinstance(c,str) and c.strip() for c in cols) or len(set(cols+['编号','来源','_version']))!=len(cols)+3:raise ValueError('账本定义错误')
    d.setdefault('version',1);return d

def builtin(name):
    if not re.fullmatch('[a-z][a-z0-9_-]{0,31}',name):raise ValueError('模板名不合法')
    p=ROOT/(name+'.json')
    data=validate(json.loads(p.read_text('utf8')))
    if data['id']!=name:raise ValueError('模板文件名与id不符')
    return data

def load(book):
    p=lib.base(book)/'profile.json'
    return validate(json.loads(lib.read(p))) if p.is_file() else builtin('novel')

def fields(book,default):
    d=load(book)
    if d['id']=='novel':return default
    return {f'{i:02d}-{name}':['编号',*cols,'来源'] for i,(name,cols) in enumerate((d.get('ledgers') or {'创作记录':['内容']}).items(),1)}

def check(d,name,value):
    spec=d['layers'].get(name)
    if not spec or type(value) not in TYPES[spec['type']]:raise ValueError('图层不存在或值类型不符：'+name)
    return value

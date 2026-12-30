from think import focus
import json, os, urllib.request, urllib.error
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from jsonschema import validate

ROOT=Path(__file__).resolve().parent
pool=ThreadPoolExecutor(max_workers=6)
def read(path): return (ROOT/path).read_text(encoding='utf8')
def obj(**fields):return dict(type='object',properties=fields,required=list(fields),additionalProperties=False)
def enum(*items):return dict(type='string',enum=list(items))
def arr(item):return dict(type='array',items=item)
S={'type':'string'};B={'type':'boolean'};I={'type':'integer'}
OBS=obj(anchor=S,facts=arr(S),unknown=arr(S))
VOICE=obj(lens_meaning=S,experience=S,unspoken=S,echo=S)
LEVEL=enum('green','yellow','red')
NODE=obj(primary_layer=enum('action','dialogue','lens','experience','unspoken','silence','narration'),edge=enum('起','递进','转折','因果','对比','条件','并列','见撞','见变','见植'),basis=S,cost=S)
OP=obj(tool=enum('insert','replace','delete','move'),index=I,to=I,text=S,level=LEVEL,node=NODE)
EDIT=obj(ops=arr(OP),question=S)
PLAN=obj(outline=arr(S),question=S)
REVIEW=obj(ok=B,red=B,note=S,question=S)

def unique(items):
    d=dict(items)
    if len(d)!=len(items):raise ValueError('重复键')
    return d

def invoke(role,data,schema,images=()):
    base=os.environ.get('YIPAI_BASE','').rstrip('/')
    model=os.getenv('YIPAI_'+role.upper()) or os.getenv('YIPAI_MODEL')
    if not base or not model:
        cfg=ROOT/'text_model.json'
        if cfg.is_file():
            import json as _json
            setting=_json.loads(cfg.read_text('utf8'));base=setting['base_url'].rstrip('/');model=setting['model']
            try:
                from pathlib import Path as _Path
                project=ROOT.parent/'config.json'; raw=_json.loads(project.read_text('utf8'))
                if not os.getenv('YIPAI_KEY') and raw.get('api_key'):os.environ['YIPAI_KEY']=raw['api_key']
            except Exception:pass
    if not base or not model:raise ValueError('请先配置文本模型 YIPAI_BASE 和 YIPAI_MODEL')
    prompt=('' if role in ('concept','c_rules') else read('交付约束.txt'))+read('skills/'+role+'.txt')
    if role not in ('sight','feel','polish','concept','c_rules'):prompt+=read('skills/style.txt')
    if role=='write':prompt+=read('tools.txt')
    if role=='partner':prompt+=read('tools.txt').split('正常question空字符串；')[-1]
    if role not in ('concept','c_rules'):prompt+=focus(role,data)
    content=[dict(type='text',text=json.dumps(data,ensure_ascii=False))]
    content.extend(dict(type='image_url',image_url=dict(url=u)) for u in images)
    fmt=dict(type='json_schema',json_schema=dict(name=role,strict=True,schema=schema))
    payload=dict(model=model,response_format=fmt,messages=[dict(role='system',content=prompt),dict(role='user',content=content)])
    headers={'Content-Type':'application/json'}
    if os.getenv('YIPAI_KEY'):headers['Authorization']='Bearer '+os.environ['YIPAI_KEY']
    req=urllib.request.Request(base+'/chat/completions',json.dumps(payload).encode(),headers)
    try:
        with urllib.request.urlopen(req,timeout=float(os.getenv('YIPAI_TIMEOUT','3600'))) as res:raw=json.load(res)['choices'][0]['message']['content']
    except urllib.error.URLError as e:
        if isinstance(e.reason,TimeoutError):raise TimeoutError(str(e.reason)) from e
        raise
    result=json.loads(raw,object_pairs_hook=unique)
    validate(result,schema)
    return result

def scout(context,images):
    jobs={role:pool.submit(invoke,role,context,OBS,images) for role in ('sight','feel')}
    notes={role:job.result() for role,job in jobs.items()}
    notes['voice']=invoke('voice',{**context,**notes},VOICE)
    return notes

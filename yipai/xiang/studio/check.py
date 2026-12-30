import os,sys,runpy,asyncio,tempfile,shutil,subprocess,json,io,base64
from pathlib import Path
from PIL import Image
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
root=Path(__file__).resolve().parent;app=root/'app.py'
async def wire():
    async with stdio_client(StdioServerParameters(command=sys.executable,args=['-I',str(app),'--mcp'],env=dict(os.environ))) as (r,w):
        async with ClientSession(r,w) as c:
            await c.initialize();assert len((await c.list_tools()).tools)==4
            data={'上限':3,'形状':'三角','实现':'循环'}
            x=await c.call_tool('apply',dict(name='wire',kind='乘法表',data=data,expected=0));assert not x.isError,x
            x=await c.call_tool('inspect',{'name':'wire'});assert x.structuredContent['result'][-1]==[3,6,9],x
with tempfile.TemporaryDirectory() as td:
    os.environ['XIANG_HOME']=td
    m=runpy.run_path(str(app),run_name='engine');save=m['save'];read=m['read'];export=m['export'];d=m['defaults']();calc=m['compute']
    t=d['乘法表'];r=save('test','乘法表',t,0);z=r['result'];assert sum(map(len,z))==45 and z[-1][-1]==81
    t['实现']='推导';assert save('test','乘法表',t,1)['result']==z
    t['上限']=4;assert len(save('test','乘法表',t,2)['result'])==4 and read('test',1)==r
    try:save('test','乘法表',t,1)
    except ValueError:pass
    else:raise AssertionError('stale write')
    assert read('test')['version']==3;print('PASS table/history/conflict')
    a=d['图片'];a['亮度百分比']=0;rr=save('pics','图片',a,0);assert len(rr['result'])==2
    for val in rr['result']:assert Image.open(io.BytesIO(base64.b64decode(val))).getpixel((0,0))==(0,0,0,255)
    assert read('pics')['data']==d['图片'] and len(list(Path(export('pics')).glob('*.png')))==2;print('PASS PNG batch')
    assert len(save('cast','人物',d['人物'],0)['result'])==4
    a=d['借喜'];spec=json.loads((root.parent.parent/'profiles/thinking.json').read_text(encoding='utf8'))['layers']
    for i,(v,w) in enumerate(zip(['是','否','未知'],['匹配','不匹配','待补'])):
        a['条件']['曾求']=v;rr=save('concept','借喜',a,i);assert rr['result']['判定']==w and rr['result']['读者效果']=='未验'
    for name in ('cast','concept'):
        ops=json.loads((Path(export(name))/'cut.json').read_text(encoding='utf8'));assert all(spec[o['name']]['type']==('object' if isinstance(o['value'],dict) else 'string') for o in ops if o['op']=='layer')
    print('PASS cast/concept/exports');asyncio.run(wire());print('PASS MCP')
    subprocess.run([sys.executable,'-I',str(app)],env={**os.environ,'XIANG_SMOKE':'1'},check=True,timeout=25);print('PASS UI')
    dest=export('test',1);cargo=shutil.which('cargo') or Path.home()/'.cargo/bin/cargo.exe'
    assert (Path(dest)/'src/main.rs').exists();print('PASS Rust export')
    if Path(cargo).exists():
        res=subprocess.run([str(cargo),'run','--offline','--quiet'],cwd=dest,timeout=60,text=True,capture_output=True,errors='replace')
        if res.returncode:
            print(res.stderr[:700]);sys.exit('Rust NOT VERIFIED')
        assert [list(map(int,l.split())) for l in res.stdout.splitlines()]==z;print('PASS Rust')
    else:print('SKIP Cargo not found; source exported')

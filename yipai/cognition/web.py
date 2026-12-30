"""一拍·演法本地界面（无 AI 模式）：与 MCP 共用 cognition.kernel.dispatch。

用法：python -I -X utf8 yipai/cognition/web.py --root <工程目录> --port 8795
"""
from __future__ import annotations
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cognition import kernel

PAGE = r'''<!doctype html><meta charset="utf-8"><title>一拍·演法 · 可执行概念树</title>
<style>
body{max-width:1100px;margin:0 auto;padding:24px;font:15px/1.6 system-ui,sans-serif;background:#f7f5f0;color:#1c2b2d}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:18px 0 8px}
small{color:#667}b{color:#0b5c63}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
input,select,textarea,button{font:inherit;padding:5px 8px;border:1px solid #c9d2d0;border-radius:5px;background:#fff}
button{cursor:pointer;background:#e6f3f2;border-color:#9ec7c4}button:hover{background:#d3ebe9}
pre{background:#fff;border:1px solid #d9dfdd;border-radius:6px;padding:12px;overflow:auto;max-height:360px;white-space:pre-wrap}
#list{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:8px}
.card{background:#fff;border:1px solid #d9dfdd;border-radius:6px;padding:8px 10px;cursor:pointer}
.card:hover{border-color:#0b5c63}.badge{float:right;font-size:12px;color:#0b5c63}
</style>
<h1>一拍·演法 · 可执行概念树</h1>
<small>确定性内核 / 无 AI 模式 / 与 MCP 共用同一份领域状态</small>
<div class="row" style="margin:12px 0">
分支 <input id="branch" value="main" style="width:120px">
<button onclick="refresh()">刷新</button>
<button onclick="call('experiment_fork',{name:prompt('新分支名'),from_branch:el('branch').value})">分叉</button>
<button onclick="call('test_run',{branch:el('branch').value})">跑全部样例/反例</button>
</div>
<h2>概念树 <small id="stat"></small></h2><div id="list"></div>
<h2>概念操作</h2>
<div class="row">
UID <input id="uid" style="width:170px" placeholder="点击上方卡片">
名称 <input id="name" style="width:150px">
取值 <input id="value" style="width:120px" placeholder="数字/文本/JSON">
版本 <input id="rev" style="width:60px" placeholder="r">
<button onclick="upd()">按版本修改</button>
<button onclick="call('concept_check',{uid:el('uid').value,branch:el('branch').value})">检查</button>
<button onclick="call('model_run',{uid:el('uid').value,branch:el('branch').value,inputs:buildInputs()})">运行</button>
<button onclick="call('model_trace',{run_id:prompt('运行编号 r_...')})">追溯</button>
<button onclick="call('concept_read',{uid:el('uid').value,branch:el('branch').value})">读定义</button>
<button onclick="call('model_impact',{uid:el('uid').value,branch:el('branch').value})">影响范围</button>
</div>
<div class="row" style="margin-top:8px">
输入覆盖（@概念名=数字或JSON，每行一条）<textarea id="inputs" rows="2" style="width:520px" placeholder="@每20毫秒峰值=[1,0,0,...]"></textarea>
<button onclick="call('input_from_audio',{path:prompt('WAV 绝对路径')})">读录音峰值</button>
</div>
<h2>结果</h2><pre id="out">点击概念或运行操作后显示真实内核返回。</pre>
<script>
const el=id=>document.getElementById(id);
function buildInputs(){const o={};for(const line of el('inputs').value.split('\n')){const i=line.indexOf('=');if(i<1)continue;const k=line.slice(0,i).trim(),v=line.slice(i+1).trim();try{o[k]=JSON.parse(v)}catch(e){o[k]=v}}return o}
function show(d){el('out').textContent=typeof d==='string'?d:JSON.stringify(d,null,2)}
async function call(tool,args){try{const r=await fetch('/api/dispatch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tool,args})});const j=await r.json();show(r.ok?j:{error:j});if(tool==='concept_update'||tool==='revision_restore')refresh()}catch(e){show({error:String(e)})}}
function upd(){const uid=el('uid').value,rev=Number(el('rev').value),v=el('value').value;let val=v;try{val=JSON.parse(v)}catch(e){}const patch={};if(el('name').value)patch.name=el('name').value;if(v!=='')patch.value=val;call('concept_update',{uid,expect_rev:rev,patch,branch:el('branch').value})}
async function refresh(){const r=await fetch('/api/dispatch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tool:'concept_list',args:{branch:el('branch').value}})});const j=await r.json();if(!Array.isArray(j)){show(j);return}el('stat').textContent='· '+j.length+' 个概念';el('list').innerHTML=j.map(x=>`<div class="card" onclick="pick('${x.uid}',${x.rev})"><span class="badge">r${x.rev} · ${x.status}</span><b>${x.name}</b><br><small>${x.uid} · ${x.kind}${x.unit?' · '+x.unit:''}</small></div>`).join('')}
function pick(uid,rev){el('uid').value=uid;el('rev').value=rev;call('concept_read',{uid,branch:el('branch').value})}
refresh();
</script>'''


class Handler(BaseHTTPRequestHandler):
    root: Path = None

    def reply(self, status, data, ctype='application/json'):
        raw = data.encode('utf8') if isinstance(data, str) else data
        self.send_response(status)
        self.send_header('Content-Type', ctype + '; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Frame-Options', 'DENY')
        self.end_headers()
        self.wfile.write(raw)

    def check_host(self):
        host = '127.0.0.1:' + str(self.server.server_port)
        return self.headers.get('Host') == host and self.headers.get('Origin', 'http://' + host) == 'http://' + host

    def do_GET(self):
        if not self.check_host() or self.path not in ('/', '/index.html'):
            return self.send_error(403)
        self.reply(200, PAGE, 'text/html')

    def do_POST(self):
        if not self.check_host() or self.path != '/api/dispatch':
            return self.send_error(403)
        try:
            n = int(self.headers['Content-Length'])
            if not 0 < n <= 2000000:
                return self.send_error(413)
            d = json.loads(self.rfile.read(n).decode('utf8'))
            res = json.loads(kernel.dispatch(self.root, d.get('tool'), d.get('args')))
            return self.reply(200, json.dumps(res, ensure_ascii=False))
        except Exception as e:
            return self.reply(400, json.dumps({'error': str(e)[:1200]}, ensure_ascii=False))

    def log_message(self, *a):
        pass


def serve(root, port=8795):
    Handler.root = Path(root).resolve()
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    return srv


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    root = argv[argv.index('--root') + 1] if '--root' in argv else kernel.ROOT / '认知工程'
    port = int(argv[argv.index('--port') + 1]) if '--port' in argv else 8795
    srv = serve(root, port)
    print('http://127.0.0.1:' + str(port) + '/  工程：' + str(srv.Handler.root), flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()

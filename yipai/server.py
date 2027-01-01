import json,webbrowser,os
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from jsonschema import ValidationError
from agents import ROOT
from editor import edit
from reverse import reverse
from tree import build
from partner import respond
from polish import polish
import outline_flow as flow
import library_store as library

from program_canvas import Handler as CanvasHandler

class Handler(CanvasHandler):
    def story_reply(self,status,data,mime=None):
        html=isinstance(data,bytes)
        body=data if html else json.dumps(data,ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type',(mime or ('text/html' if html else 'application/json'))+'; charset=utf-8')
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.end_headers();self.wfile.write(body)
    def do_GET(self):
        path=self.path.partition('?')[0]
        if path=='/canvas':
            return self.story_reply(200,(ROOT.parent/'yipai/program-canvas.html').read_bytes())
        if path in ('/graph/state','/yipai/program_canvas.js'):
            return super().do_GET()
        if path=='/favicon.ico':
            self.send_response(204)
            self.end_headers()
            return
        if path=='/yipai.css':
            try:
                data=(ROOT.parent/'yipai/styles.css').read_bytes()
            except FileNotFoundError:
                return self.story_reply(404,{'error':'Missing yipai.css'})
            return self.story_reply(200,data,'text/css')
        if path!='/':return self.story_reply(404,{'error':'没有此页面'})
        self.story_reply(200,(ROOT.parent/'yipai/index.html').read_bytes())
    def do_POST(self):
        if self.path in ('/run','/source','/reverse','/plan','/project/save','/project/load','/project/list','/api/cstudio/concept') or self.path.startswith('/graph/'):
            return super().do_POST()
        host='127.0.0.1:'+str(self.server.server_port)
        if self.path not in ('/api/polish','/api/suggest','/api/synopsis','/api/partner','/api/tree','/api/story','/api/reverse','/api/save','/api/load','/api/manage','/api/books','/api/book','/api/chapters') or self.headers.get('Host')!=host or self.headers.get('Origin','http://'+host)!='http://'+host or self.headers.get_content_type()!='application/json':return self.story_reply(403,{'error':'仅接受本机页面 JSON'})
        try:
            size=int(self.headers.get('Content-Length',0))
            if not 0<size<=32*1024**2:raise ValueError('请求需在32 MiB以内')
            req=json.loads(self.rfile.read(size))
            if self.path=='/api/save':out=library.save(req['number'],req['chapter'],req.get('version'),req.get('book') or None)
            elif self.path=='/api/load':out=library.load(req['number'],req.get('book') or None) or {}
            elif self.path=='/api/manage':out=library.manage(req)
            elif self.path=='/api/books':out={'books':library.books()}
            elif self.path=='/api/polish':out=polish(req)
            elif self.path=='/api/suggest':out=flow.suggest(**req)
            elif self.path=='/api/synopsis':out=flow.run(**req)
            elif self.path=='/api/book':
                out=library.create_book(req.get('title'))
                if req.get('idea'):flow.run(out['id'],scope='全书',action='append',module=30,values={'原话':req['idea']},instruction='确认开书')
            elif self.path=='/api/chapters':out={'chapters':library.chapters(req.get('book') or None,req.get('all') is True)}
            elif self.path=='/api/partner':out=respond(req)
            elif self.path=='/api/tree':out=build(req)
            elif self.path=='/api/reverse':out=reverse(req)
            else:out=edit(req)
        except HTTPError as e:return self.story_reply(502,{'error':f'模型服务 HTTP {e.code}，请检查配置及严格输出支持'})
        except TimeoutError:return self.story_reply(504,{'error':'模型响应超时，请重试或调大 YIPAI_TIMEOUT（秒）'})
        except (ValidationError,json.JSONDecodeError):return self.story_reply(422,{'error':'JSON 不符合合同，未修改原稿'})
        except ValueError as e:return self.story_reply(422,{'error':str(e)[:200]})
        except Exception as e:return self.story_reply(502,{'error':'处理失败，原稿未动：'+type(e).__name__})
        self.story_reply(200,out)

def configure_local():
    path=ROOT.parent/'ai.txt'
    if not path.is_file():return
    lines=[x.strip() for x in path.read_text('utf-8-sig').splitlines() if x.strip()]
    model='gpt-6.3-astra'
    if model not in lines or not lines[0].startswith('https://') or not lines[1].startswith('sk-'):
        raise ValueError('请检查 ai.txt 的地址、密钥和 6.3 型号')
    url=lines[0].rstrip('/').removesuffix('/chat/completions')
    os.environ.update(YIPAI_BASE=url if url.endswith('/v1') else url+'/v1',YIPAI_KEY=lines[1],YIPAI_MODEL=model)
    for role in ('SIGHT','FEEL','VOICE','WRITE','LENGTH','REVIEW','REVERSE','ACTIONS','MINDS','LINKS','ROUTES','PARTNER'):
        os.environ['YIPAI_'+role]=model

if __name__=='__main__':
    configure_local()
    server=ThreadingHTTPServer(('127.0.0.1',8787),Handler)
    url='http://127.0.0.1:8787/'
    from threading import Thread
    print(url,flush=True)
    with server:
        Thread(target=webbrowser.open,args=(url,),daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass

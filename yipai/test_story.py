import unittest,threading,json,urllib.request,os,io
from unittest.mock import patch
import agents,server,editor
from jsonschema import ValidationError

def op(tool='insert',index=1,text='人呢？',level='yellow',to=0):
    return dict(tool=tool,index=index,to=to,text=text,level=level,node=dict(primary_layer='unspoken',edge='见变',basis='想到山',cost=''))

class Test(unittest.TestCase):
    def test_tools(self):
        rows=[dict(text='山'),dict(text='人')]
        self.assertFalse(editor.apply_tools(rows,[op()])['red'])
        self.assertTrue(editor.apply_tools(rows,[op(level='green')])['red'])
        self.assertTrue(editor.apply_tools(rows,[op('delete',0,'')])['red'])
        self.assertEqual(editor.apply_tools(rows,[op('move',1,'')])['beats'][0]['text'],'人')
        self.assertEqual(len(rows),2)
        with self.assertRaises(ValueError):editor.apply_tools(rows,[op(index=3)])
    def test_json(self):
        with self.assertRaises(ValueError):json.loads('{"a":1,"a":2}',object_pairs_hook=agents.unique)
        with self.assertRaises(ValidationError):agents.validate({'outline':[],'question':'','extra':1},agents.PLAN)
    def test_http(self):
        gate=threading.Barrier(2,timeout=4)
        def mock(req,timeout):
            raw=json.loads(req.data);fmt=raw['response_format']['json_schema'];self.assertTrue(fmt['strict']);role=fmt['name']
            action=json.loads(raw['messages'][1]['content'][0]['text'])['action']
            if role in ('sight','feel'):
                gate.wait();data=dict(anchor='山',facts=[],unknown=[])
            elif role=='voice':data=dict(lens_meaning='能搬山',experience='纳闷',unspoken='山？',echo='人呢？')
            elif role=='review':data=dict(ok=True,red=False,note='留白',question='')
            elif action=='outline':data=dict(outline=['山'],question='')
            else:data=dict(ops=[op('replace',0) if action=='compose' else op()],question='')
            return io.BytesIO(json.dumps(dict(choices=[dict(message=dict(content=json.dumps(data)))])).encode())
        with server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler) as http:
            threading.Thread(target=http.serve_forever,daemon=True).start()
            url='http://127.0.0.1:'+str(http.server_port)+'/'
            self.assertIn('按骨架写成小说',urllib.request.urlopen(url).read().decode())
            original=urllib.request.urlopen
            def dispatch(req,*a,**kw):
                if isinstance(req,urllib.request.Request) and req.full_url.startswith('https://mock.invalid/'):return mock(req,**kw)
                return original(req,*a,**kw)
            with patch.dict(os.environ,YIPAI_BASE='https://mock.invalid',YIPAI_MODEL='mock'),patch('urllib.request.urlopen',dispatch):
                for action in ('outline','compose','optimize'):
                    payload=dict(action=action,chapter=dict(seed='搬山',spine='山',beats=[dict(text='山')]))
                    req=urllib.request.Request(url+'api/story',json.dumps(payload).encode(),{'Content-Type':'application/json'})
                    data=json.load(original(req));self.assertIn('notes',data)
                    if action!='outline':self.assertEqual(data['red'],action=='compose')
            http.shutdown()
if __name__=='__main__':unittest.main()

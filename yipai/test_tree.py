import unittest, tree, threading, server, json, urllib.request
from unittest.mock import patch

class TreeTest(unittest.TestCase):
    def test_chain(self):
        gate=threading.Barrier(2,timeout=3)
        def fake(role,ctx,schema):
            if role=='actions':return {'nodes':[dict(beat=i//2,quote=q,actor='甲',target='乙',behavior='回应') for i,q in enumerate(['拦住','说得对','动手'])]}
            if role in ('links','minds'):gate.wait()
            if role=='minds':return {'items':[dict(id=i,lens='可能',experience='',unspoken='') for i in range(3)]}
            if role=='links':return {'edges':[dict(source=0,target=2,basis='约定在先',kind='承诺',dependent=True,cost='')]} 
            return {'routes':[dict(id=1,label=t,premise='候选',scene=t,impact='承诺变化') for t in ['等等','我自己来']]}
        with patch('tree.invoke',fake),server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler) as h:
            threading.Thread(target=h.serve_forever,daemon=True).start()
            try:
                req=urllib.request.Request(f'http://127.0.0.1:{h.server_port}/api/tree',json.dumps({'beats':['拦住。说得对。','动手。']}).encode(),{'Content-Type':'application/json'})
                out=json.load(urllib.request.urlopen(req));self.assertEqual(out['routes'][0]['after'],'拦住。等等。');self.assertEqual(out['source'][0],'拦住。说得对。');self.assertEqual(out['edges'][0]['target'],2)
            finally:h.shutdown()
    def test_invented_quote(self):
        with patch('tree.invoke',return_value={'nodes':[dict(beat=0,quote='虚构')]}),self.assertRaises(ValueError):tree.build({'beats':['原文']})

import unittest,tempfile
from pathlib import Path
from unittest.mock import patch
import studio_mcp as m
import library_store as l

class Studio(unittest.TestCase):
 def setUp(self):
    t=tempfile.TemporaryDirectory();self.addCleanup(t.cleanup);p=patch.object(l,'ROOT',Path(t.name));p.start();self.addCleanup(p.stop);l.init()
    self.ts=[]
    for i,text in enumerate(['克小姐','她'] ,1):
        l.save(i,dict(title='第一幕',spine='考验',beats=[dict(text=x) for x in [text,'退后','动手']]),None)
        self.ts.append(m.checkout('',i)['take'])
 def test_graph(self):
    add=[dict(op='add',beat=i,quote=x,actor='甲',behavior='试探') for i,x in enumerate(['克小姐','退后','动手'])]
    k=m.graph_edit('',self.ts[0],add+[dict(op='link',source=0,target=1,kind='前提',dependent=True,basis='承诺')])['take']
    j=m.graph_edit('',k,[dict(op='reconnect',source=0,target=1,new_source=0,new_target=2),dict(op='delete',id=1)])['take']
    self.assertEqual(m.inspect_cut('',1,j,view='tree')['tree']['edges'][0]['target'],1)
    with self.assertRaises(ValueError):m.graph_edit('',j,[dict(op='link',source=1,target=0,kind='原因',basis='错误',dependent=True)])
    m.publish('',j,True)
 def test_mask(self):
    k=m.mask('',self.ts[0],0,1,'hide')['take'];m.publish('',k,True)
    self.assertNotIn('克小姐',m.inspect_cut('',1,view='prose')['content']);self.assertEqual(m.inspect_cut('',1,view='facts')['content'][0],'克小姐');self.assertNotIn('克小姐',(l.ROOT/'章节/00001.md').read_text('utf8'))
 def test_rhythm(self):
    k=m.cut('',self.ts[0],'心声',[dict(op='layer',name='lens',index=0,text='别过来')])['take']
    for mode,size in [('pause',4),('repeat',4),('shift',3),('escalate',4),('reverse',3)]:
        x=m.rhythm('',k,0,1,mode,['换招'],'lens','因','价')
        self.assertEqual(x['beats'],size)
 def test_batch(self):
    takes=[m.cut('',t,'标记',[dict(op='bind',index=0,text='K')])['take'] for t in self.ts]
    cid=m.character('','K','嘴硬',['克小姐'])['character_id'];old=l.save
    def fail(n,*args):
        res=old(n,*args)
        if n==2:raise OSError('故障注入')
        return res
    def snapshot():return {p:p.read_bytes() for f in ['章节','大纲','记忆'] for p in (l.ROOT/f).iterdir()}
    before=snapshot()
    with patch.object(l,'save',fail),self.assertRaises(OSError):m.publish_many('',takes,True,[cid])
    self.assertEqual(snapshot(),before)
    m.publish_many('',takes,True,[cid]);self.assertEqual(m.character('','K')['chapters'],[1,2]);self.assertEqual(m.brief('',1)['characters']['K']['profile'],'嘴硬')
    with self.assertRaises(ValueError):m.publish_many('',takes,True)

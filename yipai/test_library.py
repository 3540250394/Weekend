import tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import library_store as lib

class Books(unittest.TestCase):
    def test_restore(self):
        with tempfile.TemporaryDirectory() as tmp,patch.object(lib,'ROOT',Path(tmp)):
            c=dict(title='山',seed='口述',written=True,beats=[dict(text='一座山。')],pendingIdea='想法')
            a=lib.save(1,c,None)
            self.assertEqual(lib.load(1)['chapter'],c)
            with self.assertRaises(ValueError):lib.save(1,c,None)
            lib.save(1,c,a['version'])
            lib.save(3,dict(c,title='未来',beats=[dict(text='未来')]),None)
            lib.save(2,dict(c,written=False),None)
            h=lib.history(3,'一座山')
            self.assertIn('00001',h['前章']);self.assertNotIn('未来',str(h))
            lib.snapshot(3,'compose',h)
            for folder in ['大纲','章节','记忆','上下文']:
                for ext in ['md','json']:
                    self.assertTrue(list((Path(tmp)/folder).glob('0000*.'+ext)))
            with self.assertRaises(ValueError):lib.load('../')

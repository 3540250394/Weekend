"""一拍·演法 验证集：两份长文里的全部硬验收，逐条可跑。

运行：
    python -I -X utf8 -m unittest discover -s yipai/cognition -p 'test_*.py' -v
测试在临时隔离目录建工程，只读取固定录音，不调用任何模型，不写正式程序。
"""
from __future__ import annotations
import json, os, sys, tempfile, unittest, uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT.parent))

try:
    from cognition import kernel as KMOD
except ImportError:
    KMOD = None

from cognition import fixtures as F


def K():
    if KMOD is None:
        raise AssertionError('缺口：可执行内核 cognition/kernel.py 尚未实现')
    return KMOD


class Base(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        self.K = K()
        self.uid = None

    def tearDown(self):
        self.td.cleanup()

    def tree(self, **kw):
        self.uid = F.build_tree(self.K, self.root, **kw)
        return self.uid

    def real_input(self):
        return self.K.input_from_audio(F.AUDIO)


class TestVerticalAudio(Base):
    """垂直验收：真实原声 + 结构化中文步骤 + 真实 GCC。"""

    def test_v01_500ms_real_audio(self):
        u = self.tree(keep_ms=500)
        run = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cuts = run['value']
        self.assertEqual(cuts, F.EXPECT_500)
        rate, x, _, hop = F.peaks()
        y, _ = F.cut_samples(x, cuts, hop)
        self.assertAlmostEqual(len(y) / rate, F.DUR_500, delta=0.001)
        self.assertEqual(y[:239 * hop], x[:239 * hop])
        self.assertEqual(y[239 * hop:], x[313 * hop:])
        self.assertEqual([v for v in y if v != 0], [v for v in x if v != 0])
        self.assertIn('逐帧扫描峰值', run['source'])
        self.assertTrue(run['source_sha256'])
        self.assertAlmostEqual(self.K.model_run(self.root, u['剪掉时长'],
                                                inputs={u['每20毫秒峰值']: F.audio_input()})['value'], 1480)

    def test_v02_200ms_from_tree_edit_only(self):
        u = self.tree(keep_ms=500)
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.K.experiment_fork(self.root, '紧凑200', from_branch='main')
        old = self.K.concept_read(self.root, u['长停顿保留时长'], branch='紧凑200')
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=old['rev'],
                              patch={'value': 200}, branch='紧凑200', note='只改树图一行：500→200')
        r2 = self.K.model_run(self.root, u['剪辑区间'], branch='紧凑200',
                              inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r2['value'], F.EXPECT_200)
        rate, x, _, hop = F.peaks()
        y, _ = F.cut_samples(x, r2['value'], hop)
        self.assertAlmostEqual(len(y) / rate, F.DUR_200, delta=0.001)
        self.assertAlmostEqual(F.DUR_500 - F.DUR_200, 0.300, delta=0.001)
        cmp = self.K.experiment_compare(self.root, 'main', '紧凑200', u['剪辑区间'],
                                        inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(cmp['a'], F.EXPECT_500)
        self.assertEqual(cmp['b'], F.EXPECT_200)
        self.assertIn(u['长停顿保留时长'], [d['uid'] for d in cmp['diff']])
        self.K.revision_restore(self.root, u['长停顿保留时长'], old['rev'], branch='紧凑200')
        r3 = self.K.model_run(self.root, u['剪辑区间'], branch='紧凑200',
                              inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r3['value'], F.EXPECT_500)
        self.assertEqual(r3['source_sha256'], r1['source_sha256'])

    def test_v03_synthetic_cases_rule_not_hardcoded(self):
        u = self.tree(keep_ms=500)
        cases = [
            ('全静音', [0] * 500, []),
            ('无静音', [1] * 500, []),
            ('多个长停顿', [1] + [0] * 45 + [1] + [0] * 10 + [1] + [0] * 40 + [1], [13, 33, 70, 85]),
            ('边界·恰好800毫秒', [1] + [0] * 40 + [1], [13, 28]),
            ('边界·差一帧不足800毫秒', [1] + [0] * 39 + [1], []),
            ('开头静音不剪', [0] * 60 + [1, 2, 3], []),
            ('结尾静音不剪', [1, 2, 3] + [0] * 60, []),
            ('负值算有声', [-1] + [0] * 40 + [-1], [13, 28]),
        ]
        for name, levels, expect in cases:
            self.K.counterexample_add(self.root, u['剪辑区间'], name=name,
                                      inputs={u['每20毫秒峰值']: levels}, expect=expect,
                                      kind='边界' if '边界' in name else '例证')
        rep = self.K.test_run(self.root, u['剪辑区间'])
        self.assertEqual(rep['failed'], 0, msg=json.dumps(rep['results'], ensure_ascii=False))
        self.assertEqual(rep['passed'], len(cases))

    def test_v04_no_handwritten_c_body(self):
        u = self.tree(keep_ms=500)
        rev = self.K.concept_read(self.root, u['口播剪辑规则'])
        for node in rev['calc']['nodes']:
            self.assertNotIn('code', node)
            self.assertTrue(node.get('steps'))
        run = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(run['value'], F.EXPECT_500)
        self.assertEqual(run['backend'], 'c')


class TestDestructive(Base):
    """十项破坏性验收（01-10）。"""

    def test_01_no_ai_rerun(self):
        u = self.tree()
        keys = [k for k in os.environ if k.startswith('YIPAI_')]
        saved = {k: os.environ.pop(k) for k in keys}
        try:
            r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
            r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
            self.assertEqual(r1['value'], r2['value'])
            self.assertEqual(r1['source_sha256'], r2['source_sha256'])
        finally:
            os.environ.update(saved)

    def test_02_rule_edit_changes_result(self):
        u = self.tree(keep_ms=500)
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cur = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 200})
        r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertNotEqual(r1['value'], r2['value'])
        self.assertNotEqual(r1['source_sha256'], r2['source_sha256'])

    def test_03_rename_keeps_behavior_and_validity(self):
        u = self.tree()
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cur = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'],
                              patch={'name': '长停顿留白时长'})
        r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r1['value'], r2['value'])
        self.assertEqual(r1['source_sha256'], r2['source_sha256'])
        self.assertFalse(self.K.run_read(self.root, r1['run_id'])['stale'])

    def test_04_unrelated_branch_unchanged(self):
        u = self.tree()
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cur = self.K.concept_read(self.root, u['背景音乐音量'])
        self.K.concept_update(self.root, u['背景音乐音量'], expect_rev=cur['rev'], patch={'value': 90})
        self.K.concept_create(self.root, name='与剪辑无关的概念', kind='value', value=7,
                              definition='挂在无关树枝上的取值')
        r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r1['value'], r2['value'])
        self.assertEqual(r1['source_sha256'], r2['source_sha256'])
        self.assertFalse(self.K.run_read(self.root, r1['run_id'])['stale'])

    def test_05_delete_required_premise_blocked(self):
        u = self.tree()
        cur = self.K.concept_read(self.root, u['单帧时长'])
        self.K.concept_delete(self.root, u['单帧时长'], expect_rev=cur['rev'])
        chk = self.K.concept_check(self.root, u['剪辑区间'])
        self.assertFalse(chk['ready'])
        self.assertIn(u['单帧时长'], [m['uid'] for m in chk['missing']])
        with self.assertRaises(ValueError) as ctx:
            self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertIn('单帧时长', str(ctx.exception))

    def test_06_insert_before_no_misbind(self):
        u = self.tree()
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        new = self.K.concept_create(self.root, name='插在最前面的概念', kind='value', value=1,
                                    definition='故意在树图前面插入新节点')
        self.assertNotEqual(new['uid'], u['单帧时长'])
        self.assertEqual(self.K.concept_read(self.root, u['长停顿保留时长'])['uid'], u['长停顿保留时长'])
        r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r1['value'], r2['value'])
        # 真实 graph_edit 插入前文会重编号；按旧数字 id 绑定必须被拦下
        import types
        mcp = sys.modules.get('mcp') or types.ModuleType('mcp')
        srv = types.ModuleType('mcp.server')
        fm = types.ModuleType('mcp.server.fastmcp')
        class FastMCP:
            def __init__(self, *a, **k): pass
            def tool(self, fn=None, **k):
                return (fn if fn is not None else (lambda f: f))
        fm.FastMCP = FastMCP
        sys.modules['mcp'] = mcp
        sys.modules['mcp.server'] = srv
        sys.modules['mcp.server.fastmcp'] = fm
        mcp.server = srv
        srv.fastmcp = fm
        import library_store as lib, studio_mcp as st
        lib.ROOT = self.root / 'books'
        lib.init()
        book = lib.create_book('重编号验收')['id']
        doc = dict(title='重编号', seed='', spine='', images=[],
                   beats=[dict(text=f'第{i}拍内容。', clip=uuid.uuid4().hex) for i in range(4)])
        lib.save(1, doc, None, book)
        take = st.checkout(book, 1, '母版')['take']
        r0 = st.graph_edit(book, take, [{'op': 'add', 'beat': i, 'quote': f'第{i}拍内容。',
                                         'actor': '甲', 'behavior': '说'} for i in range(3)], label='建树')
        self.assertEqual([n['id'] for n in st.inspect_cut(book, 1, r0['take'], view='tree')['tree']['nodes']], [0, 1, 2])
        r_ins = st.cut(book, r0['take'], '插前文', [{'op': 'insert', 'index': 0, 'text': '新增前文。'}])
        # 把锚点同步到新正文（模拟人工确认旧树映射仍有效），再前插一个树节点
        p = self.root / 'books' / book / '剪辑台' / (r_ins['take'] + '.json')
        data = json.loads(p.read_text('utf8'))
        data['doc']['tree']['source'] = [b['text'] for b in data['doc']['beats']]
        p.write_text(json.dumps(data, ensure_ascii=False), 'utf8')
        r_new = st.graph_edit(book, r_ins['take'], [{'op': 'add', 'beat': 0, 'quote': '新增前文。',
                                                     'actor': '甲', 'behavior': '说'}], label='前插节点')
        self.assertEqual(r_new['id_map']['2'], 3)
        nodes = st.inspect_cut(book, 1, r_new['take'], view='tree')['tree']['nodes']
        old_node = next(n for n in nodes if n['id'] == 2)
        shifted = next(n for n in nodes if n['id'] == 3)
        self.assertEqual(old_node['quote'], '第1拍内容。')
        self.assertEqual(shifted['quote'], '第2拍内容。')
        chk = self.K.tree_anchor_check(self.root, bound_quote='第2拍内容。',
                                       current_quote=old_node['quote'], display_id=2, current_display_id=2)
        self.assertFalse(chk['ok'])
        self.assertIn('错位', chk['reason'])
        chk2 = self.K.tree_anchor_check(self.root, bound_quote='第2拍内容。',
                                        current_quote=shifted['quote'], display_id=2, current_display_id=3)
        self.assertTrue(chk2['ok'])

    def test_07_public_function_impact(self):
        u = self.tree()
        cur = self.K.concept_read(self.root, u['口播剪辑规则'])
        old_steps = json.loads(json.dumps(cur['calc']['nodes'][0]['steps'], ensure_ascii=False))
        patched = old_steps
        patched[6]['body'][0]['body'][0]['body'][0]['cond'] = '(start > 0) and ((i - start) > thr)'
        self.K.concept_update(self.root, u['口播剪辑规则'], expect_rev=cur['rev'],
                              patch={'calc': {'nodes': [dict(cur['calc']['nodes'][0], steps=patched)],
                                              'output': cur['calc']['output']}}, note='公共规则门槛改为严格大于')
        imp = self.K.model_impact(self.root, u['口播剪辑规则'])
        affected = {x['uid'] for x in imp['dependents']}
        self.assertTrue({u['剪辑区间'], u['剪掉帧数'], u['剪掉时长']} <= affected)

    def test_08_old_result_marked_stale(self):
        u = self.tree()
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cur = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 200})
        old = self.K.run_read(self.root, r1['run_id'])
        self.assertTrue(old['stale'])
        self.assertIn(u['长停顿保留时长'], [c['uid'] for c in old['changed']])
        self.assertEqual(old['value'], F.EXPECT_500)

    def test_09_restore_reproduces_old_result(self):
        u = self.tree()
        r1 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        cur = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 200})
        r2 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertNotEqual(r1['value'], r2['value'])
        self.K.revision_restore(self.root, u['长停顿保留时长'], cur['rev'])
        r3 = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        self.assertEqual(r3['value'], r1['value'])
        self.assertEqual(r3['source_sha256'], r1['source_sha256'])

    def test_10_counterexample_exposes_wrong_implementation(self):
        u = self.tree(keep_ms=500)
        self.K.counterexample_add(self.root, u['剪辑区间'], name='边界·恰好800毫秒必须剪',
                                  inputs={u['每20毫秒峰值']: [1] + [0] * 40 + [1]}, expect=[13, 28],
                                  kind='反例', note='门槛写严一格就会漏剪')
        rep = self.K.test_run(self.root, u['剪辑区间'])
        self.assertEqual(rep['failed'], 0, msg=json.dumps(rep['results'], ensure_ascii=False))
        self.K.experiment_fork(self.root, '错版-严格大于', from_branch='main')
        cur = self.K.concept_read(self.root, u['口播剪辑规则'], branch='错版-严格大于')
        steps = json.loads(json.dumps(cur['calc']['nodes'][0]['steps'], ensure_ascii=False))
        steps[6]['body'][0]['body'][0]['body'][0]['cond'] = '(start > 0) and ((i - start) > thr)'
        self.K.concept_update(self.root, u['口播剪辑规则'], expect_rev=cur['rev'],
                              patch={'calc': {'nodes': [dict(cur['calc']['nodes'][0], steps=steps)],
                                              'output': cur['calc']['output']}}, branch='错版-严格大于')
        bad = self.K.test_run(self.root, u['剪辑区间'], branch='错版-严格大于')
        self.assertEqual(bad['failed'], 1, msg=json.dumps(bad['results'], ensure_ascii=False))
        self.assertFalse(bad['results'][0]['passed'])
        self.assertEqual(self.K.concept_check(self.root, u['剪辑区间'], branch='错版-严格大于')['status'], '存在反例')


class TestGuarantees(Base):
    """架构硬约束：身份、关系分层、版本前提、追溯、双入口一致性。"""

    def test_g01_uid_stable_and_display_id_separate(self):
        u = self.tree()
        a = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=a['rev'],
                              patch={'name': '改名后的保留时长'})
        b = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.assertEqual(a['uid'], b['uid'])
        self.assertEqual(b['rev'], a['rev'] + 1)
        self.assertIsInstance(b['display_id'], int)

    def test_g02_declarative_relation_not_executed(self):
        u = self.tree()
        self.K.concept_link(self.root, u['口播节奏'], u['剪辑区间'], kind='因果', basis='过长停顿影响节奏')
        chk = self.K.concept_check(self.root, u['口播节奏'])
        self.assertFalse(chk['ready'])
        with self.assertRaises(ValueError):
            self.K.model_run(self.root, u['口播节奏'])

    def test_g03_unknown_not_silently_zero(self):
        u = self.tree()
        with self.assertRaises(ValueError) as ctx:
            self.K.model_run(self.root, u['剪辑区间'])
        self.assertIn('每20毫秒峰值', str(ctx.exception))

    def test_g04_version_precondition(self):
        u = self.tree()
        cur = self.K.concept_read(self.root, u['长停顿保留时长'])
        self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 300})
        with self.assertRaises(ValueError) as ctx:
            self.K.concept_update(self.root, u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 100})
        self.assertIn('版本冲突', str(ctx.exception))

    def test_g05_trace_to_definitions_and_input(self):
        u = self.tree()
        inp = F.audio_input()
        r = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: inp})
        tr = self.K.model_trace(self.root, r['run_id'])
        self.assertEqual(tr['result'], F.EXPECT_500)
        self.assertIn(u['长停顿保留时长'], [d['uid'] for d in tr['deps']])
        self.assertIn(u['口播剪辑规则'], [d['uid'] for d in tr['deps']])
        src = tr['inputs'][u['每20毫秒峰值']]
        self.assertEqual(src['sha256'], inp['sha256'])

    def test_g06_mcp_and_ui_same_store(self):
        u = self.tree()
        a = self.K.model_run(self.root, u['剪辑区间'], inputs={u['每20毫秒峰值']: F.audio_input()})
        bridge = getattr(KMOD, 'dispatch', None)
        if bridge is None:
            raise AssertionError('缺口：MCP/界面统一入口 cognition.kernel.dispatch 尚未实现')
        b = json.loads(bridge(self.root, 'model_run', {'uid': u['剪辑区间'],
                                                      'inputs': {'@每20毫秒峰值': F.audio_input()}}))
        self.assertEqual(a['value'], b['value'])
        self.assertEqual(a['source_sha256'], b['source_sha256'])
        c = json.loads(bridge(self.root, 'concept_read', {'uid': u['长停顿保留时长']}))
        self.assertEqual(c['value'], 500)

    def test_g07_mcp_process_and_web_ui_same_state(self):
        """真实 MCP stdio 进程与本地网页接口操作同一份领域状态。"""
        import subprocess, threading, urllib.request
        from cognition import web
        u = self.tree()
        srv = web.serve(self.root, 0)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = 'http://127.0.0.1:' + str(srv.server_port)
        proc = subprocess.Popen([sys.executable, '-I', '-X', 'utf8',
                                 str(ROOT / 'cognition' / 'mcp.py'), '--root', str(self.root)],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf8')
        def rpc(mid, method, params=None):
            proc.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'method': method,
                                         'params': params or {}}, ensure_ascii=False) + '\n')
            proc.stdin.flush()
            return json.loads(proc.stdout.readline())['result']
        def http(tool, args):
            req = urllib.request.Request(base + '/api/dispatch',
                                         json.dumps({'tool': tool, 'args': args}, ensure_ascii=False).encode('utf8'),
                                         {'Content-Type': 'application/json'}, method='POST')
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode('utf8'))
        try:
            rpc(1, 'initialize', {'protocolVersion': '2024-11-05'})
            names = {t['name'] for t in rpc(2, 'tools/list')['tools']}
            self.assertTrue({'concept_read', 'concept_update', 'model_run', 'test_run'} <= names)
            r_http = http('model_run', {'uid': u['剪辑区间'],
                                        'inputs': {'@每20毫秒峰值': F.audio_input()}})
            r_mcp = json.loads(rpc(3, 'tools/call', {'name': 'model_run', 'arguments': {
                'uid': u['剪辑区间'], 'inputs': {'@每20毫秒峰值': F.audio_input()}}})['content'][0]['text'])
            self.assertEqual(r_http['value'], F.EXPECT_500)
            self.assertEqual(r_mcp['value'], r_http['value'])
            self.assertEqual(r_mcp['source_sha256'], r_http['source_sha256'])
            cur = json.loads(rpc(4, 'tools/call', {'name': 'concept_read',
                                                   'arguments': {'uid': u['长停顿保留时长']}})['content'][0]['text'])
            http('concept_update', {'uid': u['长停顿保留时长'], 'expect_rev': cur['rev'], 'patch': {'value': 200}})
            via_mcp = json.loads(rpc(5, 'tools/call', {'name': 'concept_read',
                                                       'arguments': {'uid': u['长停顿保留时长']}})['content'][0]['text'])
            self.assertEqual(via_mcp['value'], 200)
            r2 = json.loads(rpc(6, 'tools/call', {'name': 'model_run', 'arguments': {
                'uid': u['剪辑区间'], 'inputs': {'@每20毫秒峰值': F.audio_input()}}})['content'][0]['text'])
            self.assertEqual(r2['value'], F.EXPECT_200)
            self.assertTrue(http('run_read', {'run_id': r_mcp['run_id']})['stale'])
        finally:
            proc.stdin.close()
            proc.stdout.close()
            proc.wait(timeout=10)
            srv.shutdown()
            srv.server_close()


if __name__ == '__main__':
    unittest.main(verbosity=2)

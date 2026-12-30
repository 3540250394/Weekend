"""一拍·演法 V1.0 最高严格度独立验收验证集。

运行（必须用带 mcp 依赖的解释器）：
    "C:/Python314/python.exe" -I -X utf8 -m unittest discover -s yipai/cognition -p 'test_v1.py' -v

原则：
- 计算链路一律走正式 MCP 入口 studio_mcp.py（FastMCP），不直接调 Python 内核冒充 MCP。
- 预期答案全部由本文件内的独立参考实现给出，不写进被测程序。
- 材料准备（建书、写原始章节）属于用户提供素材，允许直接落盘。
"""
from __future__ import annotations
import collections, json, os, queue, random, subprocess, sys, tempfile, threading, time, unittest, uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
PY = sys.executable
BOOKS_ENV = 'YIPAI_LIBRARY'


# ---------------- 独立参考实现（验收方私有，绝不进入被测系统） ----------------

def ref_fatigue(seq, f0=20, mode='streak'):
    f, s, out = f0, 0, []
    for a in seq:
        if a > 0:
            hot = (s >= 3) if mode == 'streak' else (f >= 50)
            f = min(100, f + (20 if hot else 10))
            s += 1
        else:
            f = max(0, f - 15)
            s = 0
        out.append(f)
    return out


def ref_price(n):
    if n <= 10:
        return 5 * n
    if n <= 50:
        return 50 + 4 * (n - 10)
    return 210 + 3 * (n - 50)


FATIGUE_STEPS = [
    {'id': 'f1', 'kind': '取输入', 'desc': '取动作序列：1工作，0休息', 'in': 0, 'as': 'acts'},
    {'id': 'f2', 'kind': '取输入', 'desc': '取初始疲劳', 'in': 1, 'as': 'f0'},
    {'id': 'f3', 'kind': '声明', 'desc': '当前疲劳', 'as': 'f', 'type': '数字', 'expr': 'f0'},
    {'id': 'f4', 'kind': '声明', 'desc': '连续工作小时数（内部状态）', 'as': 'streak', 'type': '数字', 'expr': '0'},
    {'id': 'f5', 'kind': '声明', 'desc': '每一步结束后的疲劳轨迹', 'as': 'trace', 'type': '列表', 'expr': '[]'},
    {'id': 'f6', 'kind': '遍历', 'desc': '按时间步推进', 'from': 'acts', 'as': 'act', 'idx': 'i', 'body': [
        {'id': 'g1', 'kind': '条件', 'desc': '这一小时在工作', 'cond': 'act > 0', 'body': [
            {'id': 'h1', 'kind': '条件', 'desc': '连续工作已超过三小时，每小时加20', 'cond': 'streak >= 3', 'body': [
                {'id': 'h2', 'kind': '赋值', 'desc': '疲劳加20并不超过100', 'to': 'f', 'expr': 'min(100, f + 20)'}
            ], 'else': [
                {'id': 'h3', 'kind': '赋值', 'desc': '正常每小时加10', 'to': 'f', 'expr': 'min(100, f + 10)'}
            ]},
            {'id': 'h4', 'kind': '赋值', 'desc': '连续工作小时加1', 'to': 'streak', 'expr': 'streak + 1'}
        ], 'else': [
            {'id': 'h5', 'kind': '赋值', 'desc': '休息恢复15点并不低于0', 'to': 'f', 'expr': 'max(0, f - 15)'},
            {'id': 'h6', 'kind': '赋值', 'desc': '休息打断连续工作', 'to': 'streak', 'expr': '0'}
        ]},
        {'id': 'g2', 'kind': '追加', 'desc': '记录本步疲劳', 'to': 'trace', 'expr': 'f'}
    ]},
    {'id': 'f7', 'kind': '返回', 'desc': '返回逐步疲劳轨迹', 'type': '列表', 'expr': 'trace'}
]


def fatigue_calc():
    return {'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@动作序列', '@初始疲劳'],
                       'steps': json.loads(json.dumps(FATIGUE_STEPS)), 'desc': '疲劳随工作与休息逐步变化'}],
            'output': 'm1'}


def fatigue_calc_current():
    steps = json.loads(json.dumps(FATIGUE_STEPS))
    steps[5]['body'][0]['body'][0]['cond'] = 'f >= 50'
    return {'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@动作序列', '@初始疲劳'],
                       'steps': steps, 'desc': '疲劳增量取决于当前疲劳而非连续工时'}],
            'output': 'm1'}


# ---------------- 真实 MCP 客户端 ----------------

class Client:
    def __init__(self, books):
        env = dict(os.environ)
        env[BOOKS_ENV] = str(books)
        env['PYTHONIOENCODING'] = 'utf-8'
        self.p = subprocess.Popen([PY, '-I', '-X', 'utf8', str(ROOT / 'studio_mcp.py')],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=env, cwd=str(ROOT))
        self.mid = 0
        self.q = queue.Queue()
        self._dead = threading.Event()
        self._err_tail = collections.deque(maxlen=200)
        self._reader = threading.Thread(target=self._pump, daemon=True)
        self._reader.start()
        # Windows 匿名管道缓冲很小，stderr 必须持续排水，否则服务端日志写满管道会死锁
        self._err_reader = threading.Thread(target=self._pump_err, daemon=True)
        self._err_reader.start()
        self.rpc('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {},
                                'clientInfo': {'name': 'v1-acceptance', 'version': '1.0'}})
        self.notify('notifications/initialized')

    def _pump(self):
        try:
            for line in self.p.stdout:
                try:
                    self.q.put(json.loads(line.decode('utf8')))
                except ValueError:
                    continue
        finally:
            self._dead.set()
            self.q.put(None)

    def _pump_err(self):
        try:
            for line in self.p.stderr:
                self._err_tail.append(line.decode('utf8', 'replace').rstrip())
        except Exception:
            pass

    def _err_text(self):
        return '\n'.join(self._err_tail)[-2000:]

    def _send(self, obj):
        self.p.stdin.write((json.dumps(obj, ensure_ascii=False) + '\n').encode('utf8'))
        self.p.stdin.flush()

    def notify(self, method, params=None):
        self._send({'jsonrpc': '2.0', 'method': method, 'params': params or {}})

    def rpc(self, method, params=None, timeout=120):
        self.mid += 1
        mid = self.mid
        self._send({'jsonrpc': '2.0', 'id': mid, 'method': method, 'params': params or {}})
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0:
                raise TimeoutError('MCP 响应超时：' + method + ' ' + json.dumps(params or {}, ensure_ascii=False)[:300])
            try:
                msg = self.q.get(timeout=min(left, 5))
            except queue.Empty:
                if self._dead.is_set():
                    raise RuntimeError('MCP 进程退出：' + self._err_text())
                continue
            if msg is None:
                raise RuntimeError('MCP 进程退出：' + self._err_text())
            if msg.get('id') == mid:
                if 'error' in msg:
                    raise RuntimeError('MCP 错误：' + json.dumps(msg['error'], ensure_ascii=False))
                return msg['result']

    def call(self, tool, args, timeout=180):
        res = self.rpc('tools/call', {'name': tool, 'arguments': args}, timeout=timeout)
        if res.get('isError'):
            txt = ''.join(c.get('text', '') for c in res.get('content', []))
            raise ValueError(txt)
        if res.get('structuredContent') is not None:
            sc = res['structuredContent']
            return sc.get('result', sc) if isinstance(sc, dict) else sc
        txt = ''.join(c.get('text', '') for c in res.get('content', []))
        return json.loads(txt)

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(timeout=10)
        except Exception:
            self.p.kill()
        finally:
            try:
                self.p.stdout.close()
                self.p.stderr.close()
            except Exception:
                pass


def make_book(books, title, beats):
    import library_store as lib
    lib.ROOT = Path(books)
    lib.init()
    book = lib.create_book(title)['id']
    doc = dict(title=title, seed='', spine='', images=[],
               beats=[dict(text=t, clip=uuid.uuid4().hex) for t in beats])
    lib.save(1, doc, None, book)
    return book


class Base(unittest.TestCase):
    beats = ['叶飞目前拥有100枚金币，购买装备花费25枚金币，完成任务获得40枚金币。']

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        self.books = self.root / 'books'
        self.client = Client(self.books)
        self.book = make_book(self.books, '验收工程', self.beats)
        self.take = self.client.call('checkout', {'book': self.book, 'number': 1, 'label': '母版'})['take']

    def tearDown(self):
        self.client.close()
        self.td.cleanup()

    def cog(self, action, **data):
        return self.client.call('cognition', {'book': self.book, 'action': action, 'data': data})['result']

    def home(self):
        import library_store as lib
        return lib.ROOT / self.book / '剪辑台' / '演法'

    def build_fatigue(self, book=None):
        cog = self.cog if book is None else (lambda a, **d: self.client.call(
            'cognition', {'book': book, 'action': a, 'data': d})['result'])
        u = {}
        u['动作序列'] = cog('concept_create', name='动作序列', kind='input', type='list',
                          definition='每小时的动作：1工作，0休息')['uid']
        u['初始疲劳'] = cog('concept_create', name='初始疲劳', kind='value', value=20, unit='疲劳点',
                          definition='一开始有20点疲劳')['uid']
        u['疲劳机制'] = cog('concept_create', name='疲劳机制', kind='mechanism', unit='疲劳点',
                          definition='工作增疲劳，休息恢复并打断连续工作', calc=fatigue_calc())['uid']
        return u

    def run_fatigue(self, u, seq, book=None):
        cog = self.cog if book is None else (lambda a, **d: self.client.call(
            'cognition', {'book': book, 'action': a, 'data': d})['result'])
        return cog('model_run', uid=u['疲劳机制'], inputs={'@动作序列': seq})


# ---------------- 第二章 反套壳 ----------------

class TestA(Base):
    def test_A01_real_mcp_entry_and_persistence(self):
        tools = {t['name'] for t in self.client.rpc('tools/list')['tools']}
        need = {'cognition', 'tree_concept', 'tree_compare', 'mechanism',
                'seek_counterexample', 'search_report', 'graph_edit', 'discover', 'inspect_cut'}
        self.assertTrue(need <= tools, '缺少正式工具：' + str(sorted(need - tools)))
        r = self.cog('concept_create', name='持久化探针', kind='value', value=7, definition='重启后仍应在')
        uid = r['uid']
        self.assertEqual(self.cog('concept_read', uid=uid)['value'], 7)
        self.client.close()
        self.client = Client(self.books)
        self.assertEqual(self.cog('concept_read', uid=uid)['value'], 7)

    def test_A02_real_chain_and_request_log(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 0, 1]
        run = self.run_fatigue(u, seq)
        self.assertEqual(run['value'], ref_fatigue(seq))
        tr = self.cog('model_trace', run_id=run['run_id'])
        self.assertEqual(tr['result'], ref_fatigue(seq))
        self.assertIn(u['初始疲劳'], [d['uid'] for d in tr['deps']])
        self.assertTrue(tr['source_sha256'])
        self.assertEqual(tr['inputs'][u['动作序列']]['value'], seq)
        log = self.home() / '请求日志.jsonl'
        self.assertTrue(log.is_file(), '缺少原始 MCP 请求日志')
        entries = [json.loads(x) for x in log.read_text('utf8').splitlines() if x.strip()]
        creates = [e for e in entries if e.get('action') == 'concept_create' and e.get('data', {}).get('name') == '疲劳机制']
        self.assertTrue(creates, '请求日志未保留原始构造请求')
        self.assertEqual(creates[0]['data']['calc'], fatigue_calc())

    def test_A03_single_variable_change(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 1]
        r1 = self.run_fatigue(u, seq)
        cur = self.cog('concept_read', uid=u['初始疲劳'])
        self.cog('concept_update', uid=u['初始疲劳'], expect_rev=cur['rev'], patch={'value': 30})
        r2 = self.run_fatigue(u, seq)
        self.assertEqual(r2['value'], ref_fatigue(seq, f0=30))
        self.assertNotEqual(r1['value'], r2['value'])
        self.assertEqual(r2['inputs'][u['动作序列']]['value'], seq)
        old = self.cog('concept_read', uid=u['初始疲劳'], rev=cur['rev'])
        self.assertEqual(old['value'], 20)
        self.cog('revision_restore', uid=u['初始疲劳'], rev=cur['rev'])
        r3 = self.run_fatigue(u, seq)
        self.assertEqual(r3['value'], r1['value'])
        self.assertEqual(r3['source_sha256'], r1['source_sha256'])

    def test_A04_irrelevant_changes_do_not_touch_result(self):
        u = self.build_fatigue()
        seq = [1, 0, 1, 1, 0, 1, 1]
        r1 = self.run_fatigue(u, seq)
        cur = self.cog('concept_read', uid=u['疲劳机制'])
        self.cog('concept_update', uid=u['疲劳机制'], expect_rev=cur['rev'],
                 patch={'name': '改名的疲劳机制', 'definition': '改了的说明文字', 'note': '作者批注变了'})
        self.cog('concept_create', name='无关概念', kind='value', value=999, definition='无关树枝')
        self.cog('concept_create', name='无关批注', kind='note', definition='不参与计算的批注')
        self.cog('experiment_fork', name='无关分支')
        r2 = self.run_fatigue(u, seq)
        self.assertEqual(r2['value'], r1['value'])
        self.assertFalse(self.cog('run_read', run_id=r1['run_id'])['stale'])

    def test_A05_no_ai_full_cycle(self):
        src = (ROOT / 'cognition' / 'kernel.py').read_text('utf8') + (ROOT / 'cognition' / 'studio_lab.py').read_text('utf8')
        for bad in ('openai', 'anthropic', 'requests.post', 'httpx', 'urllib.request'):
            self.assertNotIn(bad, src, '执行内核混入模型/网络依赖：' + bad)
        u = self.build_fatigue()
        seq = [1, 1, 0, 1]
        r1 = self.run_fatigue(u, seq)
        self.cog('experiment_fork', name='无AI分支')
        cur = self.cog('concept_read', uid=u['初始疲劳'], branch='无AI分支')
        self.cog('concept_update', uid=u['初始疲劳'], expect_rev=cur['rev'], patch={'value': 40}, branch='无AI分支')
        r2 = self.run_fatigue(u, seq, book=None) if False else self.client.call(
            'cognition', {'book': self.book, 'action': 'model_run',
                          'data': {'uid': u['疲劳机制'], 'branch': '无AI分支', 'inputs': {'@动作序列': seq}}})['result']
        self.assertEqual(r2['value'], ref_fatigue(seq, f0=40))
        self.cog('revision_restore', uid=u['初始疲劳'], rev=cur['rev'], branch='无AI分支')
        rep = self.cog('test_run', uid=u['疲劳机制'])
        self.assertIn('passed', rep)
        self.assertEqual(self.cog('run_read', run_id=r1['run_id'])['value'], ref_fatigue(seq))


# ---------------- 第三章 原创机制 ----------------

class TestB(Base):
    def test_B01_fatigue_via_mcp_and_100_random_sequences(self):
        u = self.build_fatigue()
        table = [([], 20), ([1], 30), ([1, 1], 40), ([1, 1, 1], 50), ([1, 1, 1, 1], 70),
                 ([1, 1, 1, 1, 1], 90), ([1, 1, 1, 1, 1, 1], 100),
                 ([1, 1, 1, 1, 1, 1, 0], 85), ([1, 1, 1, 1, 1, 1, 0, 1], 95),
                 ([1, 1, 1, 1, 1, 1, 0, 1] + [0] * 10, 0)]
        for seq, last in table:
            if not seq:
                self.assertEqual(self.cog('concept_read', uid=u['初始疲劳'])['value'], last)
                continue
            run = self.run_fatigue(u, seq)
            self.assertEqual(run['value'], ref_fatigue(seq), '口述标准表不符：' + str(seq))
            self.assertEqual(run['value'][-1], last)
        rev = self.cog('concept_read', uid=u['疲劳机制'])
        for n in rev['calc']['nodes']:
            self.assertNotIn('code', n, '不允许手写 C 函数体')
            self.assertTrue(n.get('steps'))
        rng = random.Random(20261222)
        for k in range(100):
            seq = [rng.randint(0, 1) for _ in range(rng.randint(1, 200))]
            run = self.run_fatigue(u, seq)
            self.assertEqual(run['value'], ref_fatigue(seq), '随机序列第%d组逐步状态不符' % (k + 1))

    def test_B02_mechanism_replacement_not_parameter(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 0, 1]
        ra = self.run_fatigue(u, seq)
        self.assertEqual(ra['value'][-1], 65)
        self.cog('experiment_fork', name='当前疲劳模型')
        cur = self.cog('concept_read', uid=u['疲劳机制'], branch='当前疲劳模型')
        self.cog('concept_update', uid=u['疲劳机制'], expect_rev=cur['rev'],
                 patch={'calc': fatigue_calc_current()}, branch='当前疲劳模型', note='只替换疲劳增加规则')
        rb = self.client.call('cognition', {'book': self.book, 'action': 'model_run',
                                            'data': {'uid': u['疲劳机制'], 'branch': '当前疲劳模型',
                                                     'inputs': {'@动作序列': seq}}})['result']
        self.assertEqual(rb['value'][-1], 75)
        self.assertEqual(rb['value'], ref_fatigue(seq, mode='current'))
        cmp = self.cog('experiment_compare', a='main', b='当前疲劳模型', uid=u['疲劳机制'],
                       inputs={'@动作序列': seq})
        fd = cmp.get('first_diff')
        self.assertIsNotNone(fd, '缺少首次差异定位')
        self.assertEqual(fd['step'], 6)
        self.assertEqual(fd['a'], 65)
        self.assertEqual(fd['b'], 75)
        main_rev = self.cog('concept_read', uid=u['疲劳机制'])
        # 内核内部用稳定 UID 存引用；比较时还原成人能读的 @概念名，语义等价才算原始机制保留
        back = {v: '@' + k for k, v in u.items()}
        shown = json.loads(json.dumps(main_rev['calc']))
        for n in shown['nodes']:
            n['args'] = [back.get(a, a) for a in n.get('args', [])]
        self.assertEqual(shown, fatigue_calc(), '原始机制必须保留')
        rest_same = [s for s in FATIGUE_STEPS if s['id'] in ('h5', 'h6')]
        new_steps = fatigue_calc_current()['nodes'][0]['steps']
        self.assertEqual([s for s in new_steps if s['id'] in ('h5', 'h6')], rest_same, '恢复规则不得改变')


# ---------------- 第四章 树图参与计算 ----------------

class TestC(Base):
    def bind_balance(self):
        quotes = ['叶飞目前拥有100枚金币', '购买装备花费25枚金币', '完成任务获得40枚金币']
        r = self.client.call('graph_edit', {'book': self.book, 'take': self.take, 'label': '建树',
                                            'ops': [{'op': 'add', 'beat': 0, 'quote': q, 'actor': '叶飞',
                                                     'behavior': b} for q, b in zip(quotes, ('拥有', '花费', '获得'))]})
        take = r['take']
        u = {}
        for name, nid, q in zip(('初始金币', '花费', '获得'), range(3), quotes):
            u[name] = self.client.call('tree_concept', {'book': self.book, 'take': take, 'node': nid,
                                                        'name': name, 'quote': q, 'numeric': True,
                                                        'unit': '金币'})['uid']
        u['余额'] = self.cog('concept_create', name='余额', kind='derived', unit='金币',
                           calc={'nodes': [{'id': 'n1', 'op': '减', 'args': ['@初始金币', '@花费']},
                                           {'id': 'n2', 'op': '加', 'args': ['n1', '@获得']}], 'output': 'n2'})['uid']
        return u, take

    def test_C01_source_binding_and_backtrace(self):
        u, take = self.bind_balance()
        run = self.cog('model_run', uid=u['余额'])
        self.assertEqual(run['value'], 115)
        tr = self.cog('model_trace', run_id=run['run_id'])
        deps = {d['uid']: d for d in tr['deps']}
        src = deps[u['花费']].get('sources') or []
        self.assertTrue(src, '追溯缺少来源')
        self.assertEqual(src[0]['take'], take)
        self.assertEqual(src[0]['quote'], '购买装备花费25枚金币')
        self.assertEqual(src[0]['book'], self.book)
        self.assertIn('node', src[0])

    def test_C02_duplicate_quote_never_auto_binds(self):
        beats = ['叶飞获得100枚金币。', '王强获得100枚金币。', '叶飞获得100枚金币。']
        book = make_book(self.books, '重复引文', beats)
        take = self.client.call('checkout', {'book': book, 'number': 1, 'label': '母版'})['take']
        r = self.client.call('graph_edit', {'book': book, 'take': take, 'label': '建树', 'ops': [
            {'op': 'add', 'beat': 0, 'quote': '叶飞获得100枚金币', 'actor': '叶飞', 'behavior': '获得'},
            {'op': 'add', 'beat': 1, 'quote': '王强获得100枚金币', 'actor': '王强', 'behavior': '获得'},
            {'op': 'add', 'beat': 2, 'quote': '叶飞获得100枚金币', 'actor': '叶飞', 'behavior': '获得'}]})
        take = r['take']
        chk = self.client.call('tree_rebind', {'book': book, 'take': take, 'quote': '叶飞获得100枚金币'})
        self.assertEqual(chk['status'], '待确认')
        self.assertGreaterEqual(len(chk['candidates']), 2)
        ins = self.client.call('cut', {'book': book, 'take': take, 'label': '插前文',
                                       'ops': [{'op': 'insert', 'index': 0, 'text': '叶飞获得100枚金币。'}]})
        # 人工确认锚点迁移到新正文（与既有验收 test_06 相同做法），再前插一个复制原句的树节点
        p = self.books / book / '剪辑台' / (ins['take'] + '.json')
        data = json.loads(p.read_text('utf8'))
        data['doc']['tree']['source'] = [b['text'] for b in data['doc']['beats']]
        for n in data['doc']['tree']['nodes']:
            n['beat'] += 1
        p.write_text(json.dumps(data, ensure_ascii=False), 'utf8')
        copied = self.client.call('graph_edit', {'book': book, 'take': ins['take'], 'label': '复制原句', 'ops': [
            {'op': 'add', 'beat': 0, 'quote': '叶飞获得100枚金币', 'actor': '叶飞', 'behavior': '获得'}]})
        chk2 = self.client.call('tree_rebind', {'book': book, 'take': copied['take'], 'quote': '叶飞获得100枚金币'})
        self.assertEqual(chk2['status'], '待确认')
        self.assertGreaterEqual(len(chk2['candidates']), 3)
        gone = self.client.call('tree_rebind', {'book': book, 'take': copied['take'], 'quote': '不存在的句子'})
        self.assertEqual(gone['status'], '失配')

    def test_C03_source_edit_vs_rule_edit(self):
        u, take = self.bind_balance()
        r1 = self.cog('model_run', uid=u['余额'])
        renamed = self.client.call('graph_edit', {'book': self.book, 'take': take, 'label': '改姓名', 'ops': [
            {'op': 'update', 'id': 0, 'actor': '叶凡'}]})
        self.assertEqual(self.cog('model_run', uid=u['余额'])['value'], 115)
        edited = self.client.call('cut', {'book': self.book, 'take': renamed['take'], 'label': '25改30', 'ops': [
            {'op': 'replace', 'index': 0, 'text': '叶飞目前拥有100枚金币，购买装备花费30枚金币，完成任务获得40枚金币。'}]})
        chk = self.client.call('tree_rebind', {'book': self.book, 'take': edited['take'], 'quote': '购买装备花费25枚金币'})
        self.assertEqual(chk['status'], '失配')
        old_src = self.cog('concept_read', uid=u['花费'])['sources']
        self.assertEqual(old_src[0]['quote'], '购买装备花费25枚金币', '旧绑定必须保留历史来源')
        self.assertTrue(self.cog('run_read', run_id=r1['run_id'])['stale'] is False, '原文未显式更新前旧结果仍对应旧定义')
        new_take = self.client.call('graph_edit', {'book': self.book, 'take': edited['take'], 'label': '重建', 'ops': [
            {'op': 'reset'},
            {'op': 'add', 'beat': 0, 'quote': '叶飞目前拥有100枚金币', 'actor': '叶飞', 'behavior': '拥有'},
            {'op': 'add', 'beat': 0, 'quote': '购买装备花费30枚金币', 'actor': '叶飞', 'behavior': '花费'},
            {'op': 'add', 'beat': 0, 'quote': '完成任务获得40枚金币', 'actor': '叶飞', 'behavior': '获得'}]})['take']
        u['花费新版'] = self.client.call('tree_concept', {'book': self.book, 'take': new_take, 'node': 1,
                                                    'name': '花费新版', 'quote': '购买装备花费30枚金币',
                                                    'numeric': True, 'unit': '金币'})['uid']
        cur = self.cog('concept_read', uid=u['余额'])
        self.cog('concept_update', uid=u['余额'], expect_rev=cur['rev'], patch={'calc': {
            'nodes': [{'id': 'n1', 'op': '减', 'args': ['@初始金币', '@花费新版']},
                      {'id': 'n2', 'op': '加', 'args': ['n1', '@获得']}], 'output': 'n2'}})
        r2 = self.cog('model_run', uid=u['余额'])
        self.assertEqual(r2['value'], 110)
        self.assertTrue(self.cog('run_read', run_id=r1['run_id'])['stale'])
        wrong = self.cog('concept_read', uid=u['余额'])
        self.cog('concept_update', uid=u['余额'], expect_rev=wrong['rev'], patch={'calc': {
            'nodes': [{'id': 'n1', 'op': '加', 'args': ['@初始金币', '@花费新版']},
                      {'id': 'n2', 'op': '加', 'args': ['n1', '@获得']}], 'output': 'n2'}}, note='把支出错改成收入')
        r3 = self.cog('model_run', uid=u['余额'])
        self.assertEqual(r3['value'], 170)
        imp = self.cog('model_impact', uid=u['花费新版'])
        self.assertIn(u['余额'], [d['uid'] for d in imp['dependents']])

    def test_C04_unknown_and_ambiguous_never_become_exact(self):
        cases = {'大概一百枚金币': 'approximate', '不到100枚金币': 'range', '100到200枚金币': 'range',
                 '100枚金币和30枚银币': 'unit_mixed', '三成收入': 'needs_reference',
                 '比昨天多20%': 'needs_reference', '十万左右': 'approximate', '负15': 'exact'}
        for text, status in cases.items():
            q = self.cog('classify_quantity', text=text)
            self.assertEqual(q['status'], status, text + ' 分类错误：' + json.dumps(q, ensure_ascii=False))
            self.assertEqual(q['exact'], status == 'exact')
        self.assertEqual(self.cog('classify_quantity', text='负15')['value'], -15)
        beats = ['不到100枚金币。']
        book = make_book(self.books, '歧义数据', beats)
        take = self.client.call('checkout', {'book': book, 'number': 1, 'label': '母版'})['take']
        r = self.client.call('graph_edit', {'book': book, 'take': take, 'label': '建树', 'ops': [
            {'op': 'add', 'beat': 0, 'quote': '不到100枚金币', 'actor': '叶飞', 'behavior': '拥有'}]})
        with self.assertRaises(ValueError):
            self.client.call('tree_concept', {'book': book, 'take': r['take'], 'node': 0,
                                              'name': '歧义金币', 'quote': '不到100枚金币', 'numeric': True})


# ---------------- 第五章 封装与跨工程复用 ----------------

class TestD(Base):
    def test_D01_cross_project_reuse_frozen(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 0, 1]
        self.assertEqual(self.run_fatigue(u, seq)['value'], ref_fatigue(seq))
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': u['疲劳机制']})
        key = pkg['key']
        bookB = make_book(self.books, '劳动效率模拟', ['劳动效率素材。'])
        self.client.call('checkout', {'book': bookB, 'number': 1, 'label': '母版'})
        cogB = lambda a, **d: self.client.call('cognition', {'book': bookB, 'action': a, 'data': d})['result']
        cogB('concept_create', name='动作序列', kind='input', type='list', definition='劳动动作序列')
        cogB('concept_create', name='初始疲劳', kind='value', value=20, unit='疲劳点', definition='初始疲劳')
        used = self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': key,
                                              'source_book': self.book, 'name': '复用疲劳机制',
                                              'bindings': {'动作序列': '@动作序列', '初始疲劳': '@初始疲劳'}})
        run = cogB('model_run', uid=used['uid'], inputs={'@动作序列': seq})
        self.assertEqual(run['value'], ref_fatigue(seq))
        tr = cogB('model_trace', run_id=run['run_id'])
        self.assertTrue(any(key in json.dumps(d.get('sources') or [], ensure_ascii=False) for d in tr['deps']),
                        '复用必须能追溯原始机制编号')
        self.assertEqual(pkg['rev'], self.cog('concept_read', uid=u['疲劳机制'])['rev'])

    def test_D02_five_layers_and_freeze_closure(self):
        u = self.build_fatigue()
        last_steps = [
            {'id': 'l1', 'kind': '取输入', 'desc': '取疲劳轨迹', 'in': 0, 'as': 'tr'},
            {'id': 'l2', 'kind': '声明', 'desc': '最后一步疲劳', 'as': 'last', 'type': '数字', 'expr': '0'},
            {'id': 'l3', 'kind': '遍历', 'desc': '走到最后', 'from': 'tr', 'as': 'v', 'idx': 'i', 'body': [
                {'id': 'l4', 'kind': '赋值', 'desc': '覆盖为当前值', 'to': 'last', 'expr': 'v'}]},
            {'id': 'l5', 'kind': '返回', 'desc': '返回最终疲劳', 'type': '数字', 'expr': 'last'}]
        u['最终疲劳'] = self.cog('concept_create', name='最终疲劳', kind='derived', unit='疲劳点',
                               calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@疲劳机制'],
                                                'steps': last_steps, 'desc': '取轨迹最后一步'}], 'output': 'm1'})['uid']
        u['工作效率'] = self.cog('concept_create', name='工作效率', kind='derived',
                               calc={'nodes': [{'id': 'n0', 'op': '常量', 'value': 100},
                                               {'id': 'n1', 'op': '减', 'args': ['n0', '@最终疲劳']}], 'output': 'n1'})['uid']
        u['商品产量'] = self.cog('concept_create', name='商品产量', kind='derived',
                               calc={'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                                               {'id': 'n1', 'op': '乘', 'args': ['@工作效率', 'n0']}], 'output': 'n1'})['uid']
        u['人物收入'] = self.cog('concept_create', name='人物收入', kind='derived',
                               calc={'nodes': [{'id': 'n0', 'op': '常量', 'value': 5},
                                               {'id': 'n1', 'op': '乘', 'args': ['@商品产量', 'n0']}], 'output': 'n1'})['uid']
        u['城市经济'] = self.cog('concept_create', name='城市经济', kind='derived',
                               calc={'nodes': [{'id': 'n0', 'op': '常量', 'value': 1000},
                                               {'id': 'n1', 'op': '加', 'args': ['@人物收入', 'n0']}], 'output': 'n1'})['uid']
        seq = [1, 1, 1, 1, 0, 1]
        self.cog('counterexample_add', uid=u['工作效率'], name='效率样例', inputs={'@动作序列': seq}, expect=35)
        mid = self.cog('model_run', uid=u['工作效率'], inputs={'@动作序列': seq})
        self.assertEqual(mid['value'], 35)
        top = self.cog('model_run', uid=u['城市经济'], inputs={'@动作序列': seq})
        self.assertEqual(top['value'], 1000 + 35 * 2 * 5)
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': u['城市经济']})
        self.assertGreaterEqual(len(pkg.get('internals') or []), 5, '冻结必须保存全部内部依赖定义')
        self.assertEqual(set(pkg['params']), {'动作序列', '初始疲劳'})
        bookC = make_book(self.books, '城市经济复用', ['素材。'])
        self.client.call('checkout', {'book': bookC, 'number': 1, 'label': '母版'})
        cogC = lambda a, **d: self.client.call('cognition', {'book': bookC, 'action': a, 'data': d})['result']
        cogC('concept_create', name='动作序列', kind='input', type='list', definition='动作')
        cogC('concept_create', name='初始疲劳', kind='value', value=20, unit='疲劳点', definition='初始')
        used = self.client.call('mechanism', {'book': bookC, 'action': 'use', 'key': pkg['key'],
                                              'source_book': self.book, 'name': '复用城市经济',
                                              'bindings': {'动作序列': '@动作序列', '初始疲劳': '@初始疲劳'}})
        run = cogC('model_run', uid=used['uid'], inputs={'@动作序列': seq})
        self.assertEqual(run['value'], 1350)

    def test_D03_frozen_version_isolated_from_source_edit(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 1, 1]
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': u['疲劳机制']})
        bookB = make_book(self.books, '隔离工程', ['素材。'])
        self.client.call('checkout', {'book': bookB, 'number': 1, 'label': '母版'})
        cogB = lambda a, **d: self.client.call('cognition', {'book': bookB, 'action': a, 'data': d})['result']
        cogB('concept_create', name='动作序列', kind='input', type='list', definition='动作')
        cogB('concept_create', name='初始疲劳', kind='value', value=20, unit='疲劳点', definition='初始')
        used = self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': pkg['key'],
                                              'source_book': self.book, 'name': '冻结疲劳',
                                              'bindings': {'动作序列': '@动作序列', '初始疲劳': '@初始疲劳'}})
        before = cogB('model_run', uid=used['uid'], inputs={'@动作序列': seq})['value']
        cur = self.cog('concept_read', uid=u['疲劳机制'])
        bad = fatigue_calc()
        bad['nodes'][0]['steps'][5]['body'][0]['body'][0]['body'][0]['expr'] = 'min(100, f + 99)'
        self.cog('concept_update', uid=u['疲劳机制'], expect_rev=cur['rev'], patch={'calc': bad})
        after = cogB('model_run', uid=used['uid'], inputs={'@动作序列': seq})['value']
        self.assertEqual(before, after, '冻结版本不得随源工程修改而变化')
        self.assertEqual(after, ref_fatigue(seq))

    def test_D04_wrong_bindings_blocked_before_result(self):
        u = self.build_fatigue()
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': u['疲劳机制']})
        bookB = make_book(self.books, '错绑工程', ['素材。'])
        self.client.call('checkout', {'book': bookB, 'number': 1, 'label': '母版'})
        cogB = lambda a, **d: self.client.call('cognition', {'book': bookB, 'action': a, 'data': d})['result']
        cogB('concept_create', name='动作序列', kind='input', type='list', definition='动作')
        cogB('concept_create', name='初始疲劳', kind='value', value=20, unit='疲劳点', definition='初始')
        cogB('concept_create', name='价格', kind='value', value=5, unit='金币', definition='价格')
        cogB('concept_create', name='毫秒时长', kind='value', value=1000, unit='毫秒', definition='时长')
        bad_cases = [
            {'动作序列': '@价格', '初始疲劳': '@初始疲劳'},
            {'动作序列': '@动作序列', '初始疲劳': '@价格'},
            {'动作序列': '@动作序列'},
            {'动作序列': '@动作序列', '初始疲劳': '@不存在的概念'},
            {'动作序列': '@毫秒时长', '初始疲劳': '@初始疲劳'},
        ]
        for bindings in bad_cases:
            with self.assertRaises(ValueError, msg='错绑未被拦截：' + str(bindings)):
                self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': pkg['key'],
                                               'source_book': self.book, 'name': '错绑尝试', 'bindings': bindings})
        deleted = cogB('concept_create', name='将被删除', kind='value', value=20, unit='疲劳点', definition='x')
        cogB('concept_delete', uid=deleted['uid'], expect_rev=1)
        with self.assertRaises(ValueError):
            self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': pkg['key'],
                                           'source_book': self.book, 'name': '删后绑定',
                                           'bindings': {'动作序列': '@动作序列', '初始疲劳': '@将被删除'}})


# ---------------- 第六章 自动反例探索 ----------------

class TestE(Base):
    def simple(self, name, calc, inputs):
        u = {}
        for n, spec in inputs.items():
            u[n] = self.cog('concept_create', name=n, kind='input', type='number', definition=n)['uid']
        u[name] = self.cog('concept_create', name=name, kind='derived', calc=calc)['uid']
        return u

    def test_E01_known_counterexample_found_and_replayable(self):
        u = self.simple('双倍输出', {'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                                              {'id': 'n1', 'op': '乘', 'args': ['@X', 'n0']}], 'output': 'n1'}, {'X': None})
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['双倍输出'],
                                                       'domains': {'@X': {'lo': 0, 'hi': 100}},
                                                       'maximum': 100, 'limit': 64})
        self.assertIsNotNone(rep['counterexample'])
        wit = rep['counterexample']
        x = wit['inputs']['@X'] if '@X' in wit['inputs'] else wit['inputs'][u['X']]
        self.assertEqual(wit['outputs']['main']['value'], 2 * x)
        self.assertGreater(2 * x, 100)
        full = self.client.call('search_report', {'book': self.book, 'report': rep['report']})
        self.assertTrue(any(c.get('run_id') for c in full['cases']), '反例必须保存真实运行编号')
        tests = self.cog('test_run', uid=u['双倍输出'])
        self.assertGreaterEqual(tests['failed'], 1, '找到的反例必须成为永久验收材料')

    def test_E02_complete_enumeration_vs_partial_vs_proof(self):
        u = self.simple('限幅输出', {'nodes': [{'id': 'n0', 'op': '常量', 'value': 0},
                                              {'id': 'n1', 'op': '常量', 'value': 100},
                                              {'id': 'n2', 'op': '限幅', 'args': ['@X', 'n0', 'n1']}], 'output': 'n2'}, {'X': None})
        full = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['限幅输出'],
                                                        'domains': {'@X': list(range(64))}, 'maximum': 100, 'limit': 64})
        self.assertIsNone(full['counterexample'])
        self.assertTrue(full['complete'])
        self.assertEqual(full['planned'], 64)
        self.assertEqual(full['remaining'], 0)
        self.assertIn('不构成一般性证明', full['conclusion'])
        part = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['限幅输出'],
                                                        'domains': {'@X': list(range(64))}, 'maximum': 100, 'limit': 10})
        self.assertFalse(part['complete'])
        self.assertGreater(part['remaining'], 0)
        self.assertIn('部分', part['conclusion'])

    def test_E03_hidden_middle_value_must_be_found(self):
        steps = [{'id': 's1', 'kind': '取输入', 'desc': '取输入', 'in': 0, 'as': 'x'},
                 {'id': 's2', 'kind': '条件', 'desc': '只在37异常', 'cond': 'x == 37', 'body': [
                     {'id': 's3', 'kind': '返回', 'desc': '异常输出101', 'type': '数字', 'expr': '101'}]},
                 {'id': 's4', 'kind': '返回', 'desc': '正常输出50', 'type': '数字', 'expr': '50'}]
        u = self.simple('隐藏异常', {'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@X'], 'steps': steps,
                                              'desc': '特定值异常'}], 'output': 'm1'}, {'X': None})
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['隐藏异常'],
                                                       'domains': {'@X': {'lo': 0, 'hi': 63}}, 'maximum': 100, 'limit': 64})
        self.assertIsNotNone(rep['counterexample'], '完整枚举必须找到37')
        full = self.client.call('search_report', {'book': self.book, 'report': rep['report']})
        xs = [list(c['inputs'].values())[0] for c in full['cases'] if 'error' not in c]
        self.assertIn(37, xs)
        self.assertTrue(rep['complete'])

    def test_E04_joint_two_variables_full_coverage_no_duplicates(self):
        steps = [{'id': 's1', 'kind': '取输入', 'desc': '取A', 'in': 0, 'as': 'av'},
                 {'id': 's2', 'kind': '取输入', 'desc': '取B', 'in': 1, 'as': 'bv'},
                 {'id': 's3', 'kind': '条件', 'desc': 'A=3且B=5才异常', 'cond': '(av == 3) and (bv == 5)', 'body': [
                     {'id': 's4', 'kind': '返回', 'desc': '异常', 'type': '数字', 'expr': '1'}]},
                 {'id': 's5', 'kind': '返回', 'desc': '正常', 'type': '数字', 'expr': '0'}]
        u = self.simple('联合异常', {'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@A', '@B'], 'steps': steps,
                                              'desc': '双条件异常'}], 'output': 'm1'}, {'A': None, 'B': None})
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['联合异常'],
                                                       'domains': {'@A': list(range(8)), '@B': list(range(8))},
                                                       'maximum': 0, 'limit': 64})
        self.assertIsNotNone(rep['counterexample'])
        self.assertEqual(rep['planned'], 64)
        self.assertEqual(rep['checked'], 64)
        self.assertEqual(rep['remaining'], 0)
        full = self.client.call('search_report', {'book': self.book, 'report': rep['report']})
        combos = [tuple(c['inputs'][u[k]] for k in ('A', 'B')) for c in full['cases']]
        self.assertEqual(len(combos), len(set(combos)), '不得重复计算虚增覆盖率')

    def test_E05_rival_disagreement_is_not_refutation(self):
        calcA = {'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                           {'id': 'n1', 'op': '乘', 'args': ['@X', 'n0']}], 'output': 'n1'}
        u = self.simple('假说A', calcA, {'X': None})
        self.cog('experiment_fork', name='假说B')
        cur = self.cog('concept_read', uid=u['假说A'], branch='假说B')
        calcB = {'nodes': [{'id': 'n1', 'op': '加', 'args': ['@X', '@X']}], 'output': 'n1'}
        self.cog('concept_update', uid=u['假说A'], expect_rev=cur['rev'], patch={'calc': calcB}, branch='假说B')
        same = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['假说A'],
                                                        'domains': {'@X': list(range(11))}, 'rival': '假说B', 'limit': 64})
        self.assertIsNone(same['disagreement'])
        cur = self.cog('concept_read', uid=u['假说A'], branch='假说B')
        calcB2 = {'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                            {'id': 'n1', 'op': '乘', 'args': ['@X', 'n0']},
                            {'id': 'n2', 'op': '常量', 'value': 1},
                            {'id': 'n3', 'op': '加', 'args': ['n1', 'n2']}], 'output': 'n3'}
        self.cog('concept_update', uid=u['假说A'], expect_rev=cur['rev'], patch={'calc': calcB2}, branch='假说B')
        diff = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['假说A'],
                                                        'domains': {'@X': list(range(11))}, 'rival': '假说B', 'limit': 64})
        self.assertIsNotNone(diff['disagreement'])
        self.assertIn('分歧不等于', diff['conclusion'] + diff.get('note', ''))

    def test_E06_search_failure_never_reported_as_all_pass(self):
        u = self.simple('除零机制', {'nodes': [{'id': 'n0', 'op': '常量', 'value': 100},
                                              {'id': 'n1', 'op': '减', 'args': ['@A', '@B']},
                                              {'id': 'n2', 'op': '除', 'args': ['n0', 'n1']}], 'output': 'n2'},
                        {'A': None, 'B': None})
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['除零机制'],
                                                       'domains': {'@A': list(range(8)), '@B': list(range(8))},
                                                       'maximum': 1000, 'limit': 64})
        self.assertEqual(rep['planned'], 64)
        self.assertEqual(rep['errors'], 8)
        self.assertEqual(rep['checked'], 56)
        self.assertFalse(rep['complete'])
        self.assertIn('不足以', rep['conclusion'])
        self.assertNotIn('全部通过', rep['conclusion'])
        budget = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['除零机制'],
                                                          'domains': {'@A': list(range(8)), '@B': list(range(8))},
                                                          'maximum': 1000, 'limit': 10})
        self.assertGreater(budget['remaining'], 0)
        self.assertFalse(budget['complete'])

    def test_E07_counterexample_participates_in_later_acceptance(self):
        u = self.simple('双倍输出', {'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                                              {'id': 'n1', 'op': '乘', 'args': ['@X', 'n0']}], 'output': 'n1'}, {'X': None})
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': u['双倍输出'],
                                                       'domains': {'@X': {'lo': 0, 'hi': 100}}, 'maximum': 100, 'limit': 64})
        self.assertIsNotNone(rep['counterexample'])
        self.assertGreaterEqual(self.cog('test_run', uid=u['双倍输出'])['failed'], 1)
        cur = self.cog('concept_read', uid=u['双倍输出'])
        fixed = {'nodes': [{'id': 'n0', 'op': '常量', 'value': 2},
                           {'id': 'n1', 'op': '乘', 'args': ['@X', 'n0']},
                           {'id': 'n2', 'op': '常量', 'value': 0},
                           {'id': 'n3', 'op': '常量', 'value': 100},
                           {'id': 'n4', 'op': '限幅', 'args': ['n1', 'n2', 'n3']}], 'output': 'n4'}
        self.cog('concept_update', uid=u['双倍输出'], expect_rev=cur['rev'], patch={'calc': fixed})
        self.assertEqual(self.cog('test_run', uid=u['双倍输出'])['failed'], 0, '修复后反例应通过')
        self.cog('revision_restore', uid=u['双倍输出'], rev=cur['rev'])
        self.assertGreaterEqual(self.cog('test_run', uid=u['双倍输出'])['failed'], 1, '恢复错误规则反例必须重新触发')


# ---------------- 第七章 版本、并发与可信度 ----------------

class TestF(Base):
    def test_F01_ten_branches_unique_revisions(self):
        r = self.cog('concept_create', name='分叉探针', kind='value', value=0, definition='x')
        uid = r['uid']
        revs = []
        for i in range(10):
            name = '分支%d' % i
            self.cog('experiment_fork', name=name)
            out = self.cog('concept_update', uid=uid, expect_rev=1, patch={'value': i + 1}, branch=name)
            revs.append(out['rev'])
            self.assertEqual(out['parent'], 1)
        self.assertEqual(len(set(revs)), 10, '修订号不得冲突')
        for i in range(10):
            head = self.cog('concept_read', uid=uid, branch='分支%d' % i)
            self.assertEqual(head['value'], i + 1)
            self.assertEqual(head['rev'], revs[i])
        self.assertEqual(self.cog('concept_read', uid=uid)['value'], 0)

    def test_F02_stale_identification_precise(self):
        u = self.build_fatigue()
        seq = [1, 1, 0]
        run = self.run_fatigue(u, seq)
        self.cog('concept_create', name='完全无关', kind='note', definition='无关批注')
        self.assertFalse(self.cog('run_read', run_id=run['run_id'])['stale'])
        cur = self.cog('concept_read', uid=u['初始疲劳'])
        self.cog('concept_update', uid=u['初始疲劳'], expect_rev=cur['rev'], patch={'value': 25})
        old = self.cog('run_read', run_id=run['run_id'])
        self.assertTrue(old['stale'])
        self.assertEqual(old['value'], ref_fatigue(seq))
        self.assertIn(u['初始疲劳'], [c['uid'] for c in old['changed']])

    def test_F03_concurrent_writers_100_rounds(self):
        r = self.cog('concept_create', name='并发探针', kind='value', value=0, definition='x')
        uid = r['uid']
        c2 = Client(self.books)
        try:
            for i in range(100):
                cur = self.cog('concept_read', uid=uid)
                rev = cur['rev']
                outcomes = []
                for client, val in ((self.client, rev * 10 + 1), (c2, rev * 10 + 2)):
                    try:
                        res = client.call('cognition', {'book': self.book, 'action': 'concept_update',
                                                        'data': {'uid': uid, 'expect_rev': rev, 'patch': {'value': val}}})
                        outcomes.append(('ok', val, res['result']['rev']))
                    except ValueError as e:
                        self.assertIn('版本冲突', str(e))
                        outcomes.append(('conflict', val, None))
                oks = [o for o in outcomes if o[0] == 'ok']
                self.assertEqual(len(oks), 1, '第%d轮必须恰好一个成功：%s' % (i + 1, outcomes))
                head = self.cog('concept_read', uid=uid)
                self.assertEqual(head['value'], oks[0][1])
                self.assertEqual(head['rev'], oks[0][2])
        finally:
            c2.close()

    def test_F04_run_retention_protects_evidence(self):
        r = self.cog('concept_create', name='常量输出', kind='derived',
                     calc={'nodes': [{'id': 'n1', 'op': '常量', 'value': 42}], 'output': 'n1'})
        uid = r['uid']
        ids = []
        for i in range(250):
            rid = self.cog('model_run', uid=uid)['run_id']
            ids.append(rid)
            if i == 0:
                self.cog('evidence_attach', uid=uid, kind='实测', text='第1次运行是正式证据', run_id=rid)
            if i == 4:
                self.cog('counterexample_add', uid=uid, name='第5次运行样例', inputs={}, expect=42, run_id=rid)
        pol = self.cog('retention_policy')
        self.assertIn('temp_cap', pol)
        self.assertIn('protected', pol)
        for idx in (0, 4, 200, 249):
            rec = self.cog('run_read', run_id=ids[idx])
            self.assertEqual(rec['value'], 42, '第%d次运行丢失' % (idx + 1))
        self.assertEqual(pol['protected'], 2)

    def test_F05_crash_recovery(self):
        home = self.home()
        home.mkdir(parents=True, exist_ok=True)
        script = (
            "import sys, os, json\n"
            "sys.path.insert(0, %r)\n"
            "from cognition import kernel as k\n"
            "root = sys.argv[1]\n"
            "for i in range(5):\n"
            "    k.concept_create(root, name='崩溃前%%d' %% i, kind='value', value=i)\n"
            "st = k.load(root)\n"
            "p = k._store_path(root)\n"
            "p.with_suffix('.tmp').write_text(json.dumps(st, ensure_ascii=False)[:80], 'utf8')\n"
            "os._exit(9)\n" % str(ROOT))
        proc = subprocess.run([PY, '-I', '-X', 'utf8', '-c', script, str(home)],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 9)
        from cognition import kernel as k
        st = k.load(home)
        names = [st['concepts'][u]['revs'][0]['name'] for u in st['order']]
        self.assertEqual(names, ['崩溃前%d' % i for i in range(5)])
        self.cog('concept_list')


# ---------------- 第八章 十道陌生任务（可执行部分） ----------------

class TestG(Base):
    def restart(self):
        self.client.close()
        self.client = Client(self.books)

    def freeze_and_restart_run(self, uid, inputs, expect):
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': uid})
        self.restart()
        run = self.cog('model_run', uid=uid, inputs=inputs)
        self.assertEqual(run['value'], expect)
        return pkg

    def test_G01_fatigue_task(self):
        u = self.build_fatigue()
        seq = [1, 1, 1, 1, 0, 1]
        self.assertEqual(self.run_fatigue(u, seq)['value'], ref_fatigue(seq))
        self.freeze_and_restart_run(u['疲劳机制'], {'@动作序列': seq}, ref_fatigue(seq))

    def test_G02_tiered_pricing_cross_project_and_search(self):
        steps = [{'id': 'p1', 'kind': '取输入', 'desc': '取购买数量', 'in': 0, 'as': 'n'},
                 {'id': 'p2', 'kind': '条件', 'desc': '10件以内单价5', 'cond': 'n <= 10', 'body': [
                     {'id': 'p3', 'kind': '返回', 'desc': '总价', 'type': '数字', 'expr': '5 * n'}]},
                 {'id': 'p4', 'kind': '条件', 'desc': '11到50件超出部分单价4', 'cond': 'n <= 50', 'body': [
                     {'id': 'p5', 'kind': '返回', 'desc': '总价', 'type': '数字', 'expr': '50 + 4 * (n - 10)'}]},
                 {'id': 'p6', 'kind': '返回', 'desc': '超过50件部分单价3', 'type': '数字', 'expr': '210 + 3 * (n - 50)'}]
        self.cog('concept_create', name='购买数量', kind='input', type='number', definition='买几件')
        uid = self.cog('concept_create', name='阶梯定价', kind='mechanism', unit='金币',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@购买数量'], 'steps': steps,
                                        'desc': '分段计价'}], 'output': 'm1'})['uid']
        for n in (0, 5, 10, 11, 50, 51, 100):
            self.assertEqual(self.cog('model_run', uid=uid, inputs={'@购买数量': n})['value'], ref_price(n))
        cur = self.cog('concept_read', uid=uid)
        steps2 = json.loads(json.dumps(steps))
        steps2[1]['cond'] = 'n <= 20'
        steps2[1]['body'][0]['expr'] = '6 * n'
        steps2[2]['body'][0]['expr'] = '120 + 4 * (n - 20)'
        steps2[3]['expr'] = '280 + 3 * (n - 50)'
        self.cog('concept_update', uid=uid, expect_rev=cur['rev'], patch={'calc': {
            'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@购买数量'], 'steps': steps2, 'desc': '新分段'}],
            'output': 'm1'}}, note='机制替换：首段边界与单价改变')
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@购买数量': 15})['value'], 90)
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': uid,
                                                       'domains': {'@购买数量': {'lo': 0, 'hi': 100}},
                                                       'maximum': 300, 'limit': 64})
        self.assertIsNotNone(rep['counterexample'])
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': uid})
        bookB = make_book(self.books, '定价复用', ['素材。'])
        self.client.call('checkout', {'book': bookB, 'number': 1, 'label': '母版'})
        cogB = lambda a, **d: self.client.call('cognition', {'book': bookB, 'action': a, 'data': d})['result']
        cogB('concept_create', name='购买数量', kind='input', type='number', definition='数量')
        used = self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': pkg['key'],
                                              'source_book': self.book, 'name': '复用定价',
                                              'bindings': {'购买数量': '@购买数量'}})
        self.assertEqual(cogB('model_run', uid=used['uid'], inputs={'@购买数量': 15})['value'], 90)

    def test_G03_trust_between_characters(self):
        steps = [{'id': 't1', 'kind': '取输入', 'desc': '取事件序列：1兑现，0违约', 'in': 0, 'as': 'evs'},
                 {'id': 't2', 'kind': '声明', 'desc': '初始信任50', 'as': 't', 'type': '数字', 'expr': '50'},
                 {'id': 't3', 'kind': '声明', 'desc': '信任轨迹', 'as': 'tr', 'type': '列表', 'expr': '[]'},
                 {'id': 't4', 'kind': '遍历', 'desc': '逐事件推进', 'from': 'evs', 'as': 'e', 'idx': 'i', 'body': [
                     {'id': 't5', 'kind': '条件', 'desc': '兑现承诺加10', 'cond': 'e > 0', 'body': [
                         {'id': 't6', 'kind': '赋值', 'desc': '加10封顶100', 'to': 't', 'expr': 'min(100, t + 10)'}],
                      'else': [
                         {'id': 't7', 'kind': '赋值', 'desc': '违约扣15不低于0', 'to': 't', 'expr': 'max(0, t - 15)'}]},
                     {'id': 't8', 'kind': '追加', 'desc': '记录信任', 'to': 'tr', 'expr': 't'}]},
                 {'id': 't9', 'kind': '返回', 'desc': '返回信任轨迹', 'type': '列表', 'expr': 'tr'}]
        self.cog('concept_create', name='承诺事件', kind='input', type='list', definition='兑现或违约')
        uid = self.cog('concept_create', name='信任变化', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@承诺事件'], 'steps': steps,
                                        'desc': '信任随承诺兑现变化'}], 'output': 'm1'})['uid']
        seq = [1, 0, 1]
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@承诺事件': seq})['value'], [60, 45, 55])
        cur = self.cog('concept_read', uid=uid)
        steps2 = json.loads(json.dumps(steps))
        steps2[3]['body'][0]['else'][0]['expr'] = 'max(0, t - 25)'
        self.cog('concept_update', uid=uid, expect_rev=cur['rev'], patch={'calc': {
            'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@承诺事件'], 'steps': steps2, 'desc': '违约惩罚加重'}],
            'output': 'm1'}})
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@承诺事件': seq})['value'], [60, 35, 45])
        self.freeze_and_restart_run(uid, {'@承诺事件': seq}, [60, 35, 45])

    def test_G04_backpack_capacity(self):
        steps = [{'id': 'b1', 'kind': '取输入', 'desc': '取物品重量列表', 'in': 0, 'as': 'ws'},
                 {'id': 'b2', 'kind': '取输入', 'desc': '取背包容量', 'in': 1, 'as': 'cap'},
                 {'id': 'b3', 'kind': '声明', 'desc': '已用重量', 'as': 'total', 'type': '数字', 'expr': '0'},
                 {'id': 'b4', 'kind': '声明', 'desc': '装入件数', 'as': 'count', 'type': '数字', 'expr': '0'},
         {'id': 'b4b', 'kind': '声明', 'desc': '是否已经遇到装不下的物品', 'as': 'stopped', 'type': '数字', 'expr': '0'},
         {'id': 'b5', 'kind': '遍历', 'desc': '逐件尝试装入', 'from': 'ws', 'as': 'w', 'idx': 'i', 'body': [
             {'id': 'b6', 'kind': '条件', 'desc': '未停止且装得下才装',
              'cond': '(stopped == 0) and (total + w <= cap)', 'body': [
                 {'id': 'b7', 'kind': '赋值', 'desc': '累加重量', 'to': 'total', 'expr': 'total + w'},
                 {'id': 'b8', 'kind': '赋值', 'desc': '件数加1', 'to': 'count', 'expr': 'count + 1'}],
              'else': [
                 {'id': 'b6e', 'kind': '赋值', 'desc': '遇到装不下就停止继续装', 'to': 'stopped', 'expr': '1'}]}]},
                 {'id': 'b9', 'kind': '返回', 'desc': '返回装入件数', 'type': '数字', 'expr': 'count'}]
        self.cog('concept_create', name='物品重量', kind='input', type='list', definition='每件重量')
        self.cog('concept_create', name='背包容量', kind='value', value=6, definition='容量上限')
        uid = self.cog('concept_create', name='背包装载', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@物品重量', '@背包容量'],
                                        'steps': steps, 'desc': '顺序装载不超重'}], 'output': 'm1'})['uid']
        ws = [2, 3, 4, 1]
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@物品重量': ws})['value'], 2)
        cur = self.cog('concept_read', uid='@背包容量') if False else self.cog('concept_list')
        cap_uid = next(c['uid'] for c in cur if c['name'] == '背包容量')
        cap_rev = self.cog('concept_read', uid=cap_uid)['rev']
        self.cog('concept_update', uid=cap_uid, expect_rev=cap_rev, patch={'value': 10})
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@物品重量': ws})['value'], 4)
        rep = self.client.call('seek_counterexample', {'book': self.book, 'uid': uid,
                                                       'domains': {'@背包容量': list(range(0, 21))},
                                                       'maximum': 2, 'limit': 64,
                                                       'fixed': {'@物品重量': ws}})
        self.assertIsNotNone(rep['counterexample'])
        self.freeze_and_restart_run(uid, {'@物品重量': ws}, 4)

    def test_G05_resource_production_cross_project(self):
        steps = [{'id': 'r1', 'kind': '取输入', 'desc': '取推进天数序列', 'in': 0, 'as': 'days'},
                 {'id': 'r2', 'kind': '声明', 'desc': '初始库存10', 'as': 'stock', 'type': '数字', 'expr': '10'},
                 {'id': 'r3', 'kind': '声明', 'desc': '库存轨迹', 'as': 'tr', 'type': '列表', 'expr': '[]'},
                 {'id': 'r4', 'kind': '遍历', 'desc': '每天生产3消耗2', 'from': 'days', 'as': 'd', 'idx': 'i', 'body': [
                     {'id': 'r5', 'kind': '赋值', 'desc': '净增1并不低于0', 'to': 'stock', 'expr': 'max(0, stock + 3 - 2)'},
                     {'id': 'r6', 'kind': '追加', 'desc': '记录库存', 'to': 'tr', 'expr': 'stock'}]},
                 {'id': 'r7', 'kind': '返回', 'desc': '返回库存轨迹', 'type': '列表', 'expr': 'tr'}]
        self.cog('concept_create', name='天数序列', kind='input', type='list', definition='推进的天')
        uid = self.cog('concept_create', name='资源生产', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@天数序列'], 'steps': steps,
                                        'desc': '每天净生产'}], 'output': 'm1'})['uid']
        days = [1] * 5
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@天数序列': days})['value'], [11, 12, 13, 14, 15])
        pkg = self.client.call('mechanism', {'book': self.book, 'action': 'freeze', 'uid': uid})
        bookB = make_book(self.books, '生产复用', ['素材。'])
        self.client.call('checkout', {'book': bookB, 'number': 1, 'label': '母版'})
        cogB = lambda a, **d: self.client.call('cognition', {'book': bookB, 'action': a, 'data': d})['result']
        cogB('concept_create', name='天数序列', kind='input', type='list', definition='天')
        used = self.client.call('mechanism', {'book': bookB, 'action': 'use', 'key': pkg['key'],
                                              'source_book': self.book, 'name': '复用生产',
                                              'bindings': {'天数序列': '@天数序列'}})
        self.assertEqual(cogB('model_run', uid=used['uid'], inputs={'@天数序列': days})['value'], [11, 12, 13, 14, 15])
        self.restart()
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@天数序列': days})['value'], [11, 12, 13, 14, 15])

    def test_G06_exam_batch_analysis(self):
        steps = [{'id': 'e1', 'kind': '取输入', 'desc': '取成绩列表', 'in': 0, 'as': 'scores'},
                 {'id': 'e2', 'kind': '声明', 'desc': '总分', 'as': 's', 'type': '数字', 'expr': '0'},
                 {'id': 'e3', 'kind': '声明', 'desc': '及格人数', 'as': 'passed', 'type': '数字', 'expr': '0'},
                 {'id': 'e4', 'kind': '遍历', 'desc': '逐个统计', 'from': 'scores', 'as': 'v', 'idx': 'i', 'body': [
                     {'id': 'e5', 'kind': '赋值', 'desc': '累加总分', 'to': 's', 'expr': 's + v'},
                     {'id': 'e6', 'kind': '条件', 'desc': '60分及格', 'cond': 'v >= 60', 'body': [
                         {'id': 'e7', 'kind': '赋值', 'desc': '及格加1', 'to': 'passed', 'expr': 'passed + 1'}]}]},
                 {'id': 'e8', 'kind': '声明', 'desc': '结果表', 'as': 'out', 'type': '列表', 'expr': '[]'},
                 {'id': 'e9', 'kind': '追加', 'desc': '平均分', 'to': 'out', 'expr': 's / len(scores)'},
                 {'id': 'e10', 'kind': '追加', 'desc': '及格人数', 'to': 'out', 'expr': 'passed'},
                 {'id': 'e11', 'kind': '返回', 'desc': '返回分析结果', 'type': '列表', 'expr': 'out'}]
        self.cog('concept_create', name='成绩列表', kind='input', type='list', definition='一批成绩')
        uid = self.cog('concept_create', name='成绩分析', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@成绩列表'], 'steps': steps,
                                        'desc': '批量统计'}], 'output': 'm1'})['uid']
        scores = [80, 55, 90, 60]
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@成绩列表': scores})['value'], [71.25, 3])
        cur = self.cog('concept_read', uid=uid)
        steps2 = json.loads(json.dumps(steps))
        steps2[3]['body'][1]['cond'] = 'v >= 70'
        self.cog('concept_update', uid=uid, expect_rev=cur['rev'], patch={'calc': {
            'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@成绩列表'], 'steps': steps2, 'desc': '及格线提高'}],
            'output': 'm1'}})
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@成绩列表': scores})['value'], [71.25, 2])
        self.freeze_and_restart_run(uid, {'@成绩列表': scores}, [71.25, 2])

    def test_G07_study_plan_rule_replacement(self):
        def plan_steps(inc):
            return [{'id': 's1', 'kind': '取输入', 'desc': '取学习小时序列', 'in': 0, 'as': 'hs'},
                    {'id': 's2', 'kind': '声明', 'desc': '初始掌握0', 'as': 'm', 'type': '数字', 'expr': '0'},
                    {'id': 's3', 'kind': '声明', 'desc': '掌握轨迹', 'as': 'tr', 'type': '列表', 'expr': '[]'},
                    {'id': 's4', 'kind': '遍历', 'desc': '每小时推进', 'from': 'hs', 'as': 'h', 'idx': 'i', 'body': [
                        {'id': 's5', 'kind': '赋值', 'desc': '按规则增加掌握', 'to': 'm', 'expr': 'min(100, m + %d * h)' % inc},
                        {'id': 's6', 'kind': '追加', 'desc': '记录掌握', 'to': 'tr', 'expr': 'm'}]},
                    {'id': 's7', 'kind': '返回', 'desc': '返回掌握轨迹', 'type': '列表', 'expr': 'tr'}]
        self.cog('concept_create', name='学习小时', kind='input', type='list', definition='每小时投入')
        uid = self.cog('concept_create', name='学习计划', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@学习小时'], 'steps': plan_steps(5),
                                        'desc': '每小时加5'}], 'output': 'm1'})['uid']
        hs = [1, 1, 1]
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@学习小时': hs})['value'], [5, 10, 15])
        self.cog('experiment_fork', name='计划B')
        cur = self.cog('concept_read', uid=uid, branch='计划B')
        self.cog('concept_update', uid=uid, expect_rev=cur['rev'], branch='计划B', patch={'calc': {
            'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@学习小时'], 'steps': plan_steps(8), 'desc': '每小时加8'}],
            'output': 'm1'}})
        cmp = self.cog('experiment_compare', a='main', b='计划B', uid=uid, inputs={'@学习小时': hs})
        self.assertEqual(cmp['a'], [5, 10, 15])
        self.assertEqual(cmp['b'], [8, 16, 24])
        self.freeze_and_restart_run(uid, {'@学习小时': hs}, [5, 10, 15])

    def test_G08_multi_plan_profit_branches(self):
        self.cog('concept_create', name='收入', kind='value', value=1000, unit='金币', definition='收入')
        self.cog('concept_create', name='方案成本', kind='value', value=600, unit='金币', definition='成本')
        uid = self.cog('concept_create', name='利润', kind='derived', unit='金币',
                       calc={'nodes': [{'id': 'n1', 'op': '减', 'args': ['@收入', '@方案成本']}], 'output': 'n1'})['uid']
        self.assertEqual(self.cog('model_run', uid=uid)['value'], 400)
        self.cog('experiment_fork', name='方案B')
        cur = self.cog('concept_read', uid='@方案成本') if False else None
        cost = next(c['uid'] for c in self.cog('concept_list') if c['name'] == '方案成本')
        crev = self.cog('concept_read', uid=cost, branch='方案B')['rev']
        self.cog('concept_update', uid=cost, expect_rev=crev, patch={'value': 500}, branch='方案B')
        cmp = self.cog('experiment_compare', a='main', b='方案B', uid=uid)
        self.assertEqual(cmp['a'], 400)
        self.assertEqual(cmp['b'], 500)
        self.freeze_and_restart_run(uid, {}, 400)

    def test_G09_audio_pause_with_real_external_data(self):
        from cognition import fixtures as F
        u = {}
        def add(name, **kw):
            u[name] = self.cog('concept_create', name=name, **kw)['uid']
        add('单帧时长', kind='value', value=20, unit='毫秒', definition='每帧20毫秒')
        add('长停顿判定门槛', kind='value', value=800, unit='毫秒', definition='连续静音800毫秒')
        add('长停顿保留时长', kind='value', value=500, unit='毫秒', definition='保留500毫秒')
        add('每20毫秒峰值', kind='input', type='list', definition='录音峰值序列')
        add('长停顿保留帧数', kind='derived', unit='帧', calc={'nodes': [
            {'id': 'n1', 'op': '除', 'args': ['@长停顿保留时长', '@单帧时长']},
            {'id': 'n2', 'op': '向下取整', 'args': ['n1']}], 'output': 'n2'})
        add('长停顿门槛帧数', kind='derived', unit='帧', calc={'nodes': [
            {'id': 'n1', 'op': '除', 'args': ['@长停顿判定门槛', '@单帧时长']},
            {'id': 'n2', 'op': '向上取整', 'args': ['n1']}], 'output': 'n2'})
        add('口播剪辑规则', kind='mechanism', calc={'nodes': [
            {'id': 'm1', 'op': '自定义', 'args': ['@每20毫秒峰值', '@长停顿保留帧数', '@长停顿门槛帧数'],
             'steps': F.edit_steps(), 'desc': '静音段检测与剪辑'}], 'output': 'm1'})
        audio = self.cog('input_from_audio', path=str(F.AUDIO))
        run = self.cog('model_run', uid=u['口播剪辑规则'], inputs={'@每20毫秒峰值': audio})
        self.assertEqual(run['value'], F.EXPECT_500)
        cur = self.cog('concept_read', uid=u['长停顿保留时长'])
        self.cog('concept_update', uid=u['长停顿保留时长'], expect_rev=cur['rev'], patch={'value': 200})
        run2 = self.cog('model_run', uid=u['口播剪辑规则'], inputs={'@每20毫秒峰值': audio})
        self.assertEqual(run2['value'], F.EXPECT_200)
        self.freeze_and_restart_run(u['口播剪辑规则'], {'@每20毫秒峰值': audio}, F.EXPECT_200)

    def test_G10_novel_mechanism_flower_watering(self):
        steps = [{'id': 'w1', 'kind': '取输入', 'desc': '取照料动作：1浇水，0日晒', 'in': 0, 'as': 'acts'},
                 {'id': 'w2', 'kind': '声明', 'desc': '初始湿度40', 'as': 'h', 'type': '数字', 'expr': '40'},
                 {'id': 'w3', 'kind': '声明', 'desc': '湿度轨迹', 'as': 'tr', 'type': '列表', 'expr': '[]'},
                 {'id': 'w4', 'kind': '遍历', 'desc': '逐次照料', 'from': 'acts', 'as': 'act', 'idx': 'i', 'body': [
                     {'id': 'w5', 'kind': '条件', 'desc': '浇水加25', 'cond': 'act > 0', 'body': [
                         {'id': 'w6', 'kind': '赋值', 'desc': '湿度加25封顶100', 'to': 'h', 'expr': 'min(100, h + 25)'}],
                      'else': [
                         {'id': 'w7', 'kind': '赋值', 'desc': '日晒减10不低于0', 'to': 'h', 'expr': 'max(0, h - 10)'}]},
                     {'id': 'w8', 'kind': '追加', 'desc': '记录湿度', 'to': 'tr', 'expr': 'h'}]},
                 {'id': 'w9', 'kind': '返回', 'desc': '返回湿度轨迹', 'type': '列表', 'expr': 'tr'}]
        self.cog('concept_create', name='照料动作', kind='input', type='list', definition='浇水或日晒')
        uid = self.cog('concept_create', name='浇花湿度', kind='mechanism',
                       calc={'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@照料动作'], 'steps': steps,
                                        'desc': '湿度随照料变化'}], 'output': 'm1'})['uid']
        seq = [1, 0, 0, 0]
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@照料动作': seq})['value'], [65, 55, 45, 35])
        cur = self.cog('concept_read', uid=uid)
        steps2 = json.loads(json.dumps(steps))
        steps2[3]['body'][0]['else'][0]['expr'] = 'max(0, h - 20)'
        self.cog('concept_update', uid=uid, expect_rev=cur['rev'], patch={'calc': {
            'nodes': [{'id': 'm1', 'op': '自定义', 'args': ['@照料动作'], 'steps': steps2, 'desc': '日晒蒸发加倍'}],
            'output': 'm1'}})
        self.assertEqual(self.cog('model_run', uid=uid, inputs={'@照料动作': seq})['value'], [65, 45, 25, 5])
        self.freeze_and_restart_run(uid, {'@照料动作': seq}, [65, 45, 25, 5])

    def test_G03_no_handwritten_code_anywhere(self):
        for c in self.cog('concept_list'):
            if c['kind'] in ('derived', 'mechanism'):
                rev = self.cog('concept_read', uid=c['uid'])
                for n in rev['calc']['nodes']:
                    self.assertNotIn('code', n)


if __name__ == '__main__':
    unittest.main()
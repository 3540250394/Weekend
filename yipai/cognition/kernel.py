"""一拍·演法：可执行概念树内核（确定性、无 AI 依赖）。

- 稳定 UID 与不可变定义版本；显示序号、名称、树枝位置变化不改变身份。
- 概念与计算定义分离：展示/因果类关系不自动成为执行依赖。
- 执行后端复用 program_canvas.py 的中文步骤 → C11 → GCC 编译执行。
- 版本前提、影响分析、旧结果失效、分支对照、追溯、反例测试全部由本地程序负责。
"""
from __future__ import annotations
import array, builtins, contextlib, hashlib, json, math, os, re, sys, threading, time, uuid, wave
from copy import deepcopy
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
import program_canvas as pc

LOCK = threading.RLock()
_XDEPTH = {}
STATE = '认知状态.json'
RUN_TEMP_CAP = 200


@contextlib.contextmanager
def transaction(root):
    """进程内 RLock + 跨进程文件锁；同一进程内可重入。所有写路径共用。"""
    key = str(Path(root).resolve())
    with LOCK:
        depth = _XDEPTH.get(key, 0)
        if depth:
            _XDEPTH[key] = depth + 1
            try:
                yield
            finally:
                _XDEPTH[key] = depth
            return
        p = Path(root)
        p.mkdir(parents=True, exist_ok=True)
        lf = (p / '.lock').open('a+b')
        try:
            if os.name == 'nt':
                import msvcrt
                while True:
                    try:
                        msvcrt.locking(lf.fileno(), msvcrt.LK_LOCK, 1)
                        break
                    except OSError:
                        time.sleep(0.01)
            else:
                import fcntl
                fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        except BaseException:
            lf.close()
            raise
        _XDEPTH[key] = 1
        try:
            yield
        finally:
            _XDEPTH[key] = 0
            try:
                if os.name == 'nt':
                    lf.seek(0)
                    msvcrt.locking(lf.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
            finally:
                lf.close()
KINDS = ('input', 'value', 'derived', 'mechanism', 'note')
TYPES = ('number', 'text', 'list')
OPS = {'常量': 0, '列表': 0, '文本': 0, '引用': 1, '加': 2, '减': 2, '乘': 2, '除': 2,
       '最小': 2, '最大': 2, '限幅': 3, '选择': 3, '向下取整': 1, '向上取整': 1,
       '四舍五入': 1, '绝对值': 1, '开方': 1, '自定义': -1}
SEM_FIELDS = ('kind', 'type', 'unit', 'value', 'calc')
UID_RE = re.compile(r'^c_[0-9a-f]{8}$')
NODE_RE = re.compile(r'^[A-Za-z][A-Za-z0-9]{0,15}$')
RELATIONS = ('组成', '展示', '因果', '条件', '递进', '转折', '对比', '并列',
             '伏笔', '回收', '合节点', '见撞', '见变', '见植', '依赖', '证据', '来源')


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def _now():
    return time.time()


def _sha(text):
    return hashlib.sha256(text.encode('utf8')).hexdigest()


def _canon(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def _sem(rev):
    return _sha(_canon({k: rev.get(k) for k in SEM_FIELDS}))


def _clean(v):
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError('计算结果溢出或不是有限数字')
        return int(v) if v.is_integer() else v
    if isinstance(v, list):
        return [_clean(x) for x in v]
    if isinstance(v, dict):
        return {k: _clean(x) for k, x in v.items()}
    return v


def _norm_num(v, label):
    require(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v), label + ' 需要有限数字')
    return float(v)


def _check_value(v, typ, label):
    if typ == 'number':
        return _norm_num(v, label)
    if typ == 'text':
        require(isinstance(v, str), label + ' 需要文本')
        return v
    if typ == 'list':
        require(isinstance(v, list) and len(v) <= 20000, label + ' 需要列表')
        return [_norm_num(x, label + ' 元素') for x in v]
    raise ValueError(label + ' 类型尚未接入执行后端：' + str(typ))


def _store_path(root):
    p = Path(root) / STATE
    return p


def load(root):
    p = _store_path(root)
    if p.is_file():
        try:
            st = json.loads(p.read_text('utf8'))
            if st.get('format') == 1:
                return st
        except (ValueError, OSError):
            raise ValueError('认知状态文件损坏：' + str(p))
    return {'format': 1, 'order': [], 'concepts': {}, 'branches': {
        'main': {'name': 'main', 'parent': None, 'created': _now(), 'heads': {}, 'events': []}},
        'tests': {}, 'runs': {}, 'evidence': {}, 'relations': {}, 'seq': 0}


def save(root, st):
    p = _store_path(root)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix('.tmp')
    tmp.write_text(json.dumps(st, ensure_ascii=False), 'utf8')
    tmp.replace(p)


def _branch(st, name):
    require(type(name) is str and name in st['branches'], '分支不存在：' + str(name))
    return st['branches'][name]


def _head(st, branch, uid):
    require(UID_RE.match(str(uid)), '概念 UID 格式错误：' + str(uid))
    return _branch(st, branch)['heads'].get(uid)


def _rev(st, uid, rev):
    box = st['concepts'].get(uid)
    if not box:
        return None
    for r in box['revs']:
        if r['rev'] == rev:
            return r
    return None


def _cur(st, branch, uid):
    n = _head(st, branch, uid)
    return _rev(st, uid, n) if n is not None else None


def _find_by_name(st, branch, name):
    for uid in st['order']:
        r = _cur(st, branch, uid)
        if r and r['name'] == name:
            return uid
    return None


def _resolve(st, branch, ref):
    """'@名字' → 当前分支 UID；'c_xxxxxxxx' → 原样；其余视为节点内部引用。"""
    if type(ref) is str and ref.startswith('@'):
        name = ref[1:]
        uid = _find_by_name(st, branch, name)
        require(uid is not None, '找不到概念：' + name)
        return uid
    return ref


def _is_uid(ref):
    return type(ref) is str and bool(UID_RE.match(ref))


def _refs(rev):
    out = []
    for n in (rev.get('calc') or {}).get('nodes', []):
        for a in n.get('args', []) or []:
            if _is_uid(a) and a not in out:
                out.append(a)
    return out


def _validate_calc(st, branch, calc, label):
    require(type(calc) is dict, label + ' 需要计算定义')
    nodes = calc.get('nodes')
    output = calc.get('output')
    require(type(nodes) is list and 0 < len(nodes) <= 60, label + ' 节点数应为 1–60')
    seen = set()
    for i, n in enumerate(nodes):
        require(type(n) is dict, label + ' 节点格式错误')
        nid, op = n.get('id'), n.get('op')
        require(type(nid) is str and NODE_RE.match(nid) and nid not in seen, label + ' 节点 id 重复或非法：' + str(nid))
        require(op in OPS, label + ' 不支持的操作：' + str(op))
        args = n.get('args', [])
        require(type(args) is list, label + ' 参数格式错误')
        arity = OPS[op]
        if arity >= 0:
            require(len(args) == arity, label + ' 操作 ' + op + ' 需要 ' + str(arity) + ' 个输入')
        else:
            require(len(args) <= 8, label + ' 自定义最多 8 个输入')
        for a in args:
            if _is_uid(a):
                require(_cur(st, branch, a) is not None, label + ' 引用了不存在的概念：' + a)
            else:
                require(a in seen, label + ' 节点输入顺序错误：' + str(a))
        if op in ('常量', '列表', '文本'):
            val = n.get('value')
            if op == '常量':
                _norm_num(val, label + ' 常量')
            elif op == '文本':
                require(type(val) is str, label + ' 文本需要字符串')
            else:
                _check_value(json.loads(val) if isinstance(val, str) else val, 'list', label + ' 列表')
        if op == '自定义':
            steps = n.get('steps')
            require(type(steps) is list and steps, label + ' 自定义机制需要中文步骤')
            code, ret = pc.steps_to_c(steps, len(args), label, fnmap=None)
            require(ret, label + ' 步骤缺少「返回」')
        seen.add(nid)
    require(output in seen, label + ' 输出节点不存在')


def _closure(st, branch, uid, snapshot=None):
    """返回 (依赖顺序定义列表, 缺失 UID, 成环 UID)。"""
    order, missing, cycles, seen, visiting = [], [], [], set(), set()

    def visit(u):
        if u in seen or u in visiting:
            return
        if u in visiting:
            cycles.append(u)
            return
        visiting.add(u)
        rev = (_rev(st, u, snapshot[u]) if snapshot and u in snapshot else _cur(st, branch, u))
        if rev is None:
            missing.append(u)
            visiting.discard(u)
            seen.add(u)
            return
        for a in _refs(rev):
            visit(a)
        visiting.discard(u)
        seen.add(u)
        order.append(rev)

    visit(uid)
    return order, missing, cycles


def _last_name(st, u):
    box = st['concepts'].get(u)
    return (box['revs'][-1].get('name') if box and box.get('revs') else None) or u


def _missing_text(st, missing):
    return '、'.join(_last_name(st, u) + '(' + u + ')' for u in missing)


def _require_runnable(st, branch, uid, snapshot=None):
    require(UID_RE.match(str(uid)), '概念 UID 格式错误')
    order, missing, cycles = _closure(st, branch, uid, snapshot)
    if missing:
        raise ValueError('缺少必要定义：' + _missing_text(st, missing))
    if cycles:
        raise ValueError('计算依赖成环：' + '、'.join(cycles))
    return order


def _normalize_inputs(st, branch, inputs):
    """输入支持 '@概念名' 或 UID；值为裸数据或 {value, source, sha256}。"""
    out = {}
    for key, item in (inputs or {}).items():
        uid = _resolve(st, branch, key)
        require(UID_RE.match(str(uid)), '输入键须为概念名或 UID：' + str(key))
        rev = _cur(st, branch, uid)
        require(rev is not None and rev['kind'] in ('input', 'value'),
                '输入只能覆盖输入概念或取值概念：' + str(key))
        if type(item) is dict and 'value' in item:
            meta = dict(item)
            val = meta['value']
        else:
            val = item
            meta = {'value': val, 'source': ''
                    if not (isinstance(val, list) and len(val) > 30) else '调用方直接提供的数据', 'sha256': ''}
        val = _clean(_check_value(val, rev['type'], rev['name']))
        meta['value'] = val
        out[uid] = meta
    return out


def _build_rows(st, branch, uid, inputs):
    """把概念依赖图编译为 program_canvas 行；返回 (rows, cidx, order)。"""
    order = _require_runnable(st, branch, uid)
    rows, cidx = [], {}

    def leaf_row(rev, val):
        typ = rev['type']
        op = {'number': '常量', 'text': '文本', 'list': '列表'}[typ]
        raw = str(val) if typ == 'number' else (val if typ == 'text' else json.dumps(val, ensure_ascii=False))
        rows.append({'name': rev['name'][:50], 'op': op, 'args': [], 'value': raw, 'desc': ''})
        return len(rows) - 1

    def concept_row(u):
        if u in cidx:
            return cidx[u]
        rev = _cur(st, branch, u)
        require(rev is not None, '缺少必要定义：' + u)
        if rev['kind'] in ('input', 'value'):
            if u in inputs:
                val = inputs[u]['value']
            else:
                val = rev.get('value')
            require(val is not None, '缺少输入：' + rev['name'] + '(' + u + ') 未提供值，且定义里没有默认值')
            cidx[u] = leaf_row(rev, _check_value(val, rev['type'], rev['name']))
            return cidx[u]
        require(rev['kind'] in ('derived', 'mechanism'), '概念不可执行：' + rev['name'])
        calc = rev['calc']
        nidx = {}
        for n in calc['nodes']:
            op = n['op']
            args = []
            for a in n.get('args', []):
                args.append(concept_row(a) if _is_uid(a) else nidx[a])
            if op == '引用':
                nidx[n['id']] = args[0]
                continue
            row = {'name': (rev['name'] + '·' + n['id'])[:50], 'op': op, 'args': args,
                   'value': str(n.get('value', '')), 'desc': str(n.get('desc', ''))[:200]}
            if op == '自定义':
                row['steps'] = json.dumps(n['steps'], ensure_ascii=False)
            rows.append(row)
            nidx[n['id']] = len(rows) - 1
        cidx[u] = nidx[calc['output']]
        return cidx[u]

    for rev in order:
        concept_row(rev['uid'])
    return rows, cidx, order


# 同一份生成源码 + 同一份输入字面量 ⇒ 同一个确定性程序。
# 缓存复用的是此前真实 GCC 编译执行的结果，命中时必须标注复用来源，不得冒充重新编译。
_RUN_CACHE: dict[str, dict] = {}


def _compile_run(st, branch, uid, inputs):
    rows, cidx, order = _build_rows(st, branch, uid, inputs)
    try:
        key = _sha(pc.compile_graph(rows))
    except Exception:
        key = None
    hit = _RUN_CACHE.get(key) if key else None
    if hit is not None:
        res = deepcopy(hit['res'])
        execution, reuse_of = 'memoized_reuse', hit['run_id']
    else:
        try:
            res = pc.run(rows)
        except ValueError as e:
            raise ValueError('编译执行失败：' + str(e)[:900])
        execution, reuse_of = 'compiled_and_executed', None
    vals = {rev['uid']: _clean(res['values'][cidx[rev['uid']]]) for rev in order}
    return {'values': vals, 'source': res['source'], 'map': res['map'],
            'source_sha256': _sha(res['source']), 'order': order, 'rows': len(rows),
            'cache_key': key, 'execution': execution, 'reuse_of': reuse_of, 'raw': res}


# ---------------- 概念与版本 ----------------

def concept_create(root, *, name, kind, definition='', origin='', tags=None, unit='',
                   boundary='', sources=None, value=None, calc=None, type=None,
                   note='', branch='main'):
    with LOCK:
        st = load(root)
        _branch(st, branch)
        require(builtins.type(name) is str and 0 < len(name.strip()) <= 60, '请填写概念名称')
        require(kind in KINDS, '概念种类错误：' + str(kind))
        require(_find_by_name(st, branch, name.strip()) is None, '概念名称已存在：' + name)
        typ = type or ('number' if kind in ('value', 'input') else '')
        if typ:
            require(typ in TYPES, '类型尚未接入执行后端：' + str(typ))
        uid = 'c_' + uuid.uuid4().hex[:8]
        while uid in st['concepts']:
            uid = 'c_' + uuid.uuid4().hex[:8]
        rev = {'uid': uid, 'rev': 1, 'parent': 0, 'name': name.strip(), 'display_id': len(st['order']) + 1,
               'kind': kind, 'type': typ, 'unit': unit, 'value': value, 'calc': None,
               'definition': definition, 'origin': origin, 'boundary': boundary,
               'tags': list(tags or []), 'sources': list(sources or []), 'note': note, 'created': _now()}
        if kind in ('derived', 'mechanism'):
            calc = deepcopy(calc)
            require(calc is not None, '可执行概念需要计算定义')
            for n in calc['nodes']:
                n['args'] = [_resolve(st, branch, a) if builtins.type(a) is str and a.startswith('@') else a
                             for a in n.get('args', [])]
            rev['calc'] = calc
            _validate_calc(st, branch, calc, name)
        elif value is not None:
            rev['value'] = _clean(_check_value(value, typ, name))
        rev['sem'] = _sem(rev)
        st['concepts'][uid] = {'uid': uid, 'revs': [rev]}
        st['order'].append(uid)
        st['branches'][branch]['heads'][uid] = 1
        save(root, st)
        return {'uid': uid, 'rev': 1, 'sem': rev['sem'], 'display_id': rev['display_id'], 'branch': branch}


def concept_update(root, uid, *, expect_rev, patch=None, branch='main', note='', **fields):
    with LOCK:
        st = load(root)
        cur = _cur(st, branch, uid)
        require(cur is not None, '概念不存在或已删除：' + str(uid))
        require(type(expect_rev) is int and expect_rev == cur['rev'],
                '版本冲突：' + cur['name'] + '(' + uid + ') 当前为 r' + str(cur['rev']) +
                '，本次基于 r' + str(expect_rev) + '，请先读取最新版本')
        changes = dict(patch or {}, **fields)
        allow = {'name', 'definition', 'origin', 'unit', 'value', 'calc', 'boundary', 'tags', 'sources', 'note'}
        require(set(changes) <= allow, '不能修改字段：' + ','.join(sorted(set(changes) - allow)))
        require(changes, '没有要改的字段')
        new = deepcopy(cur)
        new.update(changes)
        # History is shared by branches; parent and next revision are independent.
        new['rev'] = max(r['rev'] for r in st['concepts'][uid]['revs']) + 1
        new['parent'] = cur['rev']
        require(type(new['name']) is str and 0 < len(new['name'].strip()) <= 60, '概念名称无效')
        new['name'] = new['name'].strip()
        if new['kind'] in ('derived', 'mechanism'):
            require(new['calc'] is not None, '可执行概念不能清空计算定义')
            calc = deepcopy(new['calc'])
            for n in calc['nodes']:
                n['args'] = [_resolve(st, branch, a) if type(a) is str and a.startswith('@') else a
                             for a in n.get('args', [])]
            new['calc'] = calc
            _validate_calc(st, branch, calc, new['name'])
        elif 'value' in changes and new['value'] is not None:
            new['value'] = _clean(_check_value(new['value'], new['type'], new['name']))
        new['sem'] = _sem(new)
        new['created'] = _now()
        st['concepts'][uid]['revs'].append(new)
        b = _branch(st, branch)
        b['heads'][uid] = new['rev']
        b['events'] = (b['events'] + [{'time': new['created'], 'uid': uid, 'rev': new['rev'],
                                       'fields': sorted(changes), 'note': note,
                                       'semantic_change': new['sem'] != cur['sem']}])[-100:]
        save(root, st)
        return {'uid': uid, 'rev': new['rev'], 'parent': new['parent'], 'sem': new['sem'],
                'semantic_change': new['sem'] != cur['sem'], 'branch': branch}


def concept_delete(root, uid, *, expect_rev, branch='main'):
    with LOCK:
        st = load(root)
        cur = _cur(st, branch, uid)
        require(cur is not None, '概念不存在或已删除：' + str(uid))
        require(expect_rev == cur['rev'], '版本冲突：' + cur['name'] + ' 当前为 r' + str(cur['rev']))
        _branch(st, branch)['heads'][uid] = None
        save(root, st)
        return {'uid': uid, 'deleted': True, 'name': cur['name'], 'branch': branch}


def concept_read(root, uid, *, branch='main', rev=None):
    with LOCK:
        st = load(root)
        r = _rev(st, uid, rev) if rev is not None else _cur(st, branch, uid)
        require(r is not None, '概念不存在或该版本不可用：' + str(uid))
        out = deepcopy(r)
        out['branch'] = branch
        out['deps'] = _refs(r)
        out['revisions'] = [x['rev'] for x in st['concepts'][uid]['revs']]
        return out


def concept_list(root, *, branch='main'):
    with LOCK:
        st = load(root)
        _branch(st, branch)
        out = []
        for uid in st['order']:
            r = _cur(st, branch, uid)
            if r is None:
                continue
            chk = concept_check(root, uid, branch=branch)
            out.append({'uid': uid, 'display_id': r['display_id'], 'name': r['name'], 'kind': r['kind'],
                        'rev': r['rev'], 'status': chk['status'], 'unit': r['unit'], 'deps': _refs(r)})
        return out


def concept_link(root, source, target, *, kind, basis='', branch='main'):
    with LOCK:
        st = load(root)
        a, b = _resolve(st, branch, source), _resolve(st, branch, target)
        require(_cur(st, branch, a) and _cur(st, branch, b), '关系端点不存在')
        require(kind in RELATIONS, '未知关系类型：' + str(kind))
        require(basis.strip(), '关系需要依据')
        tid = 'rel_' + uuid.uuid4().hex[:8]
        st['relations'][tid] = {'id': tid, 'source': a, 'target': b, 'kind': kind,
                                'basis': basis.strip(), 'branch': branch, 'created': _now()}
        save(root, st)
        return dict(st['relations'][tid])


def concept_check(root, uid, *, branch='main'):
    with LOCK:
        st = load(root)
        r = _cur(st, branch, uid)
        if r is None:
            return {'uid': uid, 'status': '已删除', 'ready': False, 'missing': [{'uid': uid, 'name': uid}],
                    'needs_input': [], 'reasons': ['概念已删除或不存在']}
        order, missing, cycles = _closure(st, branch, uid)
        miss = [{'uid': u, 'name': (st['concepts'].get(u, {}).get('revs') or [{}])[-1].get('name', u)} for u in missing]
        needs = [x['uid'] for x in order if x['kind'] == 'input' and x.get('value') is None]
        reasons = []
        if miss:
            reasons.append('缺少必要定义：' + _missing_text(st, missing))
        if cycles:
            reasons.append('计算依赖成环：' + '、'.join(cycles))
        if r['kind'] == 'note':
            reasons.append('只有原始认识，尚未形成可执行计算定义')
        ready = not miss and not cycles and r['kind'] in ('input', 'value', 'derived', 'mechanism')
        status = '可以执行' if ready else ('缺少定义' if miss else '依赖成环' if cycles else '草稿')
        rep = test_run(root, uid, branch=branch) if ready else {'passed': 0, 'failed': 0}
        if rep['failed']:
            status = '存在反例'
        elif rep['passed']:
            status = '通过指定测试'
        return {'uid': uid, 'name': r['name'], 'rev': r['rev'], 'status': status, 'ready': ready,
                'missing': miss, 'needs_input': sorted(set(needs)), 'reasons': reasons,
                'tests': {'passed': rep['passed'], 'failed': rep['failed']}}


def model_impact(root, uid, *, branch='main'):
    with LOCK:
        st = load(root)
        require(_cur(st, branch, uid) is not None, '概念不存在：' + str(uid))
        revs = {u: _cur(st, branch, u) for u in st['order'] if _cur(st, branch, u)}
        revs = {u: r for u, r in revs.items() if r is not None}
        back = {}
        for u, r in revs.items():
            for a in _refs(r):
                back.setdefault(a, []).append(u)
        seen, out = set(), []
        def walk(u, depth):
            for v in back.get(u, []):
                if v in seen or v == uid:
                    continue
                seen.add(v)
                out.append({'uid': v, 'name': revs[v]['name'], 'rev': revs[v]['rev'], 'depth': depth})
                walk(v, depth + 1)
        walk(uid, 1)
        tests = [{'id': t['id'], 'name': t['name'], 'kind': t['kind']}
                 for t in st['tests'].values() if t['target'] == uid or t['target'] in seen]
        stale = [rid for rid, run in st['runs'].items()
                 if run['branch'] == branch and uid in run.get('sem', {}) and run_read(root, rid)['stale']]
        return {'uid': uid, 'name': revs[uid]['name'], 'rev': revs[uid]['rev'],
                'dependents': out, 'tests': tests, 'stale_runs': stale}


# ---------------- 运行、追溯、失效 ----------------

def model_run(root, uid, *, branch='main', inputs=None, note=''):
    with LOCK:
        st = load(root)
        inp = _normalize_inputs(st, branch, inputs)
        res = _compile_run(st, branch, uid, inp)
        rid = 'r_' + uuid.uuid4().hex[:10]
        revs = {r['uid']: r['rev'] for r in res['order']}
        sem = {r['uid']: r['sem'] for r in res['order']}
        rec = {'run_id': rid, 'branch': branch, 'target': uid, 'value': res['values'][uid],
               'values': res['values'], 'source': res['source'], 'source_sha256': res['source_sha256'],
               'map': res['map'], 'backend': 'c', 'execution': res['execution'], 'reuse_of': res['reuse_of'],
               'rows': res['rows'], 'revs': revs, 'sem': sem,
               'inputs': inp, 'created': _now(), 'note': note}
        if res['execution'] == 'compiled_and_executed' and res['cache_key']:
            _RUN_CACHE[res['cache_key']] = {'res': deepcopy(res['raw']), 'run_id': rid}
        st['runs'][rid] = rec
        _trim_runs(st, root)
        save(root, st)
        return rec


def _protected_runs(st, root):
    prot = set()
    for t in st['tests'].values():
        if t.get('run_id'):
            prot.add(t['run_id'])
    for e in st['evidence'].values():
        if e.get('run_id'):
            prot.add(e['run_id'])
    sdir = Path(root) / 'searches'
    if sdir.is_dir():
        for p in sdir.glob('*.json'):
            try:
                d = json.loads(p.read_text('utf8'))
            except (ValueError, OSError):
                continue
            for c in d.get('cases', []):
                if c.get('run_id'):
                    prot.add(c['run_id'])
                for o in (c.get('outputs') or {}).values():
                    if isinstance(o, dict) and o.get('run_id'):
                        prot.add(o['run_id'])
    return prot


def _trim_runs(st, root):
    """临时运行最多保留 RUN_TEMP_CAP 条；被证据、反例、搜索报告引用的运行永久保留。"""
    if len(st['runs']) <= RUN_TEMP_CAP:
        return
    prot = _protected_runs(st, root)
    temp = sorted((r for r in st['runs'] if r not in prot), key=lambda k: st['runs'][k]['created'])
    excess = len(st['runs']) - RUN_TEMP_CAP
    for old in temp[:excess]:
        del st['runs'][old]


def retention_policy(root):
    with LOCK:
        st = load(root)
        prot = _protected_runs(st, root)
        return {'temp_cap': RUN_TEMP_CAP, 'protected': len(prot & set(st['runs'])),
                'total_runs': len(st['runs']),
                'policy': '被正式证据、反例测试或搜索报告引用的运行记录永久保留；其余临时运行最多保留 '
                          + str(RUN_TEMP_CAP) + ' 条，超出按创建时间淘汰；受保护记录不计入临时上限。'}


def run_read(root, run_id):
    with LOCK:
        st = load(root)
        rec = st['runs'].get(run_id)
        require(rec is not None, '运行记录不存在：' + str(run_id))
        changed = []
        for u, sem in rec.get('sem', {}).items():
            cur = _cur(st, rec['branch'], u)
            if cur is None:
                changed.append({'uid': u, 'name': (st['concepts'].get(u, {}).get('revs') or [{}])[-1].get('name', u),
                                'run_rev': rec['revs'][u], 'cur_rev': None, 'reason': '概念已删除'})
            elif cur['sem'] != sem:
                changed.append({'uid': u, 'name': cur['name'], 'run_rev': rec['revs'][u],
                                'cur_rev': cur['rev'], 'reason': '执行定义或取值已改变'})
        return dict(rec, stale=bool(changed), changed=changed)


def model_trace(root, run_id, *, uid=None):
    with LOCK:
        st = load(root)
        rec = st['runs'].get(run_id)
        require(rec is not None, '运行记录不存在：' + str(run_id))
        uid = uid or rec['target']
        require(uid in rec['values'], '该运行不含目标概念：' + str(uid))
        order, missing, cycles = _closure(st, rec['branch'], uid, rec['revs'])
        deps = []
        for r in order:
            cur = _cur(st, rec['branch'], r['uid'])
            deps.append({'uid': r['uid'], 'rev': r['rev'], 'name': r['name'], 'kind': r['kind'],
                         'unit': r['unit'], 'definition': r['definition'], 'origin': r['origin'],
                         'sources': r.get('sources') or [],
                         'value': rec['values'].get(r['uid']), 'stale': bool(cur and cur['sem'] != r['sem'])})
        steps = []
        for r in order:
            if not r['calc']:
                continue
            for n in r['calc']['nodes']:
                if n['op'] == '自定义':
                    for s in n['steps']:
                        steps.append({'concept': r['name'], 'uid': r['uid'], 'id': s.get('id'),
                                      'kind': s.get('kind'), 'desc': s.get('desc')})
        return {'run_id': run_id, 'branch': rec['branch'], 'target': uid,
                'result': rec['values'][uid], 'deps': deps,
                'inputs': {u: rec['inputs'][u] for u in rec['inputs'] if u in rec['values']},
                'steps': steps, 'source_sha256': rec['source_sha256']}


# ---------------- 分支、对照、恢复 ----------------

def experiment_fork(root, name, *, from_branch='main'):
    with LOCK:
        st = load(root)
        require(type(name) is str and 0 < len(name.strip()) <= 60, '请填写分支名')
        require(name not in st['branches'], '分支已存在：' + name)
        base = _branch(st, from_branch)
        st['branches'][name] = {'name': name, 'parent': from_branch, 'created': _now(),
                                'heads': deepcopy(base['heads']), 'events': [
                                    {'time': _now(), 'fork_from': from_branch, 'note': '从 ' + from_branch + ' 分叉'}]}
        save(root, st)
        return {'name': name, 'parent': from_branch, 'concepts': len(base['heads'])}


def revision_restore(root, uid, rev, *, branch='main', expect_rev=None):
    with LOCK:
        st = load(root)
        b = _branch(st, branch)
        cur = _head(st, branch, uid)
        if expect_rev is not None:
            require(expect_rev == cur, '版本冲突：当前为 r' + str(cur))
        require(_rev(st, uid, rev) is not None, '历史版本不存在：' + str(rev))
        b['heads'][uid] = rev
        b['events'].append({'time': _now(), 'uid': uid, 'rev': rev, 'note': '恢复历史版本'})
        save(root, st)
        return {'uid': uid, 'rev': rev, 'branch': branch, 'restored': True}


def experiment_compare(root, a, b, uid, *, inputs=None):
    with LOCK:
        st = load(root)
        _branch(st, a); _branch(st, b)
        inp = _normalize_inputs(st, a, inputs)
        ra = model_run(root, uid, branch=a, inputs=inp)
        rb = model_run(root, uid, branch=b, inputs=inp)
        ua = {r['uid']: r for r in _require_runnable(st, a, uid)}
        ub = {r['uid']: r for r in _require_runnable(st, b, uid)}
        diff = []
        for u in sorted(set(ua) | set(ub)):
            x, y = ua.get(u), ub.get(u)
            if x is None or y is None:
                diff.append({'uid': u, 'name': (x or y)['name'], 'field': '存在性',
                             'a': x['rev'] if x else None, 'b': y['rev'] if y else None})
                continue
            for field in SEM_FIELDS + ('name',):
                if x.get(field) != y.get(field):
                    diff.append({'uid': u, 'name': x['name'], 'field': field,
                                 'a': _short(x.get(field)), 'b': _short(y.get(field))})
        first_diff = None
        if isinstance(ra['value'], list) and isinstance(rb['value'], list):
            for i, (x, y) in enumerate(zip(ra['value'], rb['value'])):
                if not _same(x, y):
                    first_diff = {'index': i, 'step': i + 1, 'a': x, 'b': y}
                    break
        return {'a': ra['value'], 'b': rb['value'], 'branch_a': a, 'branch_b': b,
                'diff': diff, 'run_a': ra['run_id'], 'run_b': rb['run_id'], 'first_diff': first_diff,
                'same_inputs': {u: v.get('source') or v.get('sha256') for u, v in inp.items()}}


def _short(v):
    s = json.dumps(v, ensure_ascii=False) if not isinstance(v, (str, int, float, type(None))) else str(v)
    return s[:160] + ('…' if len(s) > 160 else '')


# ---------------- 样例、反例、证据 ----------------

def counterexample_add(root, uid, *, name, inputs, expect=None, kind='反例', note='', claim=None, run_id=''):
    with LOCK:
        st = load(root)
        require(_cur(st, 'main', uid) is not None, '目标概念不存在：' + str(uid))
        require(type(name) is str and name.strip(), '请填写样例名称')
        require(expect is not None or claim, '样例需要预期值或命题约束')
        if claim:
            require(type(claim) is dict and set(claim) <= {'min', 'max'} and claim, '命题约束只认 min/max')
        tid = 't_' + uuid.uuid4().hex[:8]
        st['tests'][tid] = {'id': tid, 'target': uid, 'name': name.strip(), 'kind': kind,
                            'inputs': inputs, 'expect': _clean(expect) if expect is not None else None,
                            'claim': dict(claim) if claim else None, 'run_id': run_id,
                            'note': note, 'created': _now()}
        save(root, st)
        return dict(st['tests'][tid])


def test_run(root, uid=None, *, branch='main'):
    with LOCK:
        st = load(root)
        _branch(st, branch)
        tests = [t for t in st['tests'].values() if uid is None or t['target'] == uid]
        results = []
        for t in tests:
            try:
                inp = _normalize_inputs(st, branch, t['inputs'])
                res = _compile_run(st, branch, t['target'], inp)
                actual = res['values'][t['target']]
                if t.get('claim'):
                    ok = type(actual) in (int, float)
                    if ok and t['claim'].get('max') is not None:
                        ok = actual <= t['claim']['max'] + 1e-9
                    if ok and t['claim'].get('min') is not None:
                        ok = actual >= t['claim']['min'] - 1e-9
                else:
                    ok = _same(actual, t['expect'])
                results.append({'id': t['id'], 'name': t['name'], 'kind': t['kind'], 'passed': ok,
                                'expected': t['expect'], 'actual': actual, 'source_sha256': res['source_sha256']})
            except ValueError as e:
                results.append({'id': t['id'], 'name': t['name'], 'kind': t['kind'], 'passed': False,
                                'expected': t['expect'], 'actual': None, 'error': str(e)[:300]})
        return {'branch': branch, 'total': len(results),
                'passed': sum(1 for x in results if x['passed']),
                'failed': sum(1 for x in results if not x['passed']), 'results': results}


def _same(a, b):
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b)) <= 1e-9 * max(1.0, abs(float(a)), abs(float(b)))
    if type(a) is list and type(b) is list:
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def evidence_attach(root, uid, *, kind, text, source='', run_id=''):
    with LOCK:
        st = load(root)
        require(_cur(st, 'main', uid) is not None, '概念不存在：' + str(uid))
        if run_id:
            require(run_id in st['runs'], '引用的运行记录不存在：' + run_id)
        eid = 'e_' + uuid.uuid4().hex[:8]
        st['evidence'][eid] = {'id': eid, 'uid': uid, 'kind': kind, 'text': text,
                               'source': source, 'run_id': run_id, 'created': _now()}
        save(root, st)
        return dict(st['evidence'][eid])


def tree_anchor_check(root, *, bound_quote, current_quote, display_id, current_display_id):
    """树图按显示编号重排后，按引文锚点校验旧绑定：引文一致则编号可安全迁移，引文不符即错位。"""
    if bound_quote == current_quote:
        return {'ok': True, 'migrated': display_id != current_display_id,
                'reason': '一致' if display_id == current_display_id
                else '编号已从 ' + str(display_id) + ' 迁移到 ' + str(current_display_id) + '，引文一致，绑定可安全迁移'}
    return {'ok': False, 'migrated': False,
            'reason': '编号错位：绑定时编号 ' + str(display_id) + ' 对应「' + bound_quote +
            '」，当前编号 ' + str(current_display_id) + ' 对应「' + current_quote + '」；须按稳定身份迁移'}


def input_from_audio(path, *, root=None):
    with wave.open(str(path)) as w:
        require(w.getsampwidth() == 2 and w.getnchannels() == 1, '仅支持 16 位单声道 WAV')
        rate, n = w.getframerate(), w.getnframes()
        x = array.array('h')
        x.frombytes(w.readframes(n))
    hop = round(rate * 20 / 1000)
    levels = []
    for i in range(0, len(x), hop):
        seg = x[i:i + hop]
        levels.append(max(max(seg), -min(seg)))
    p = Path(path)
    return {'value': levels, 'source': str(p), 'sha256': hashlib.sha256(p.read_bytes()).hexdigest(),
            'rate': rate, 'hop': hop, 'samples': n}


# ---------------- 歧义数据分类 ----------------

def classify_quantity(root, *, text):
    """把口述数量分类为 exact/range/approximate/needs_reference/unit_mixed/unknown；绝不猜测精确值。"""
    require(type(text) is str and text.strip(), '请提供数量文本')
    t = text.strip()
    nums = re.findall(r'[+-]?[0-9]+(?:\.[0-9]+)?', t)
    base = {'text': t, 'value': None, 'range': None}
    if re.search(r'大概|大约|左右|约|上下|估计|差不多', t):
        return dict(base, status='approximate', exact=False, reason='含约数词，只能保留为未知或待确认')
    if re.search(r'[%％]|[一二三四五六七八九十0-9]成|成(?:收入|利润|左右|以上|以下)|倍|分之|比昨天|比上月|比之前|同比|环比', t):
        return dict(base, status='needs_reference', exact=False, reason='比例或相对量，需要外部参照才能计算')
    units = set(re.findall(r'金币|银币|铜币|元|块|美元|小时|分钟|秒|毫秒|天|公斤|克|斤|米|厘米', t))
    if len(units) > 1:
        return dict(base, status='unit_mixed', exact=False, reason='混用多种单位：' + '、'.join(sorted(units)) + '，需要换算定义')
    bound = re.search(r'不到|不足|超过|至少|最多|高于|低于|大于|小于', t)
    if bound and len(nums) == 1:
        v = float(nums[0])
        w = bound.group(0)
        if w in ('不到', '不足', '低于', '小于'):
            rng = {'hi': v, 'hi_inclusive': False}
        elif w in ('超过', '高于', '大于'):
            rng = {'lo': v, 'lo_inclusive': False}
        elif w == '至少':
            rng = {'lo': v, 'lo_inclusive': True}
        else:
            rng = {'hi': v, 'hi_inclusive': True}
        return dict(base, status='range', exact=False, range=rng, reason='边界描述，只能保留为区间')
    if len(nums) >= 2:
        if re.search(r'到|至|~', t) or '-' in t:
            return dict(base, status='range', exact=False,
                        range={'lo': float(nums[0]), 'hi': float(nums[1]), 'lo_inclusive': True, 'hi_inclusive': True},
                        reason='区间描述，只能保留为区间')
        return dict(base, status='unknown', exact=False, reason='出现多个数字，含义待确认')
    if len(nums) == 1:
        if re.search(r'[万亿千百十]|(?<![0-9])[.][0-9]', t):
            return dict(base, status='unknown', exact=False, reason='中文倍率或省略写法，需要进一步解释')
        v = float(nums[0])
        if '负' in t and not nums[0].startswith('-'):
            v = -v
        return dict(base, status='exact', exact=True, value=int(v) if v.is_integer() else v, reason='唯一明确十进制数')
    return dict(base, status='unknown', exact=False, reason='没有可确认的十进制数字')


# ---------------- MCP 与人工界面共用的统一入口 ----------------

TOOLS = ('concept_create', 'concept_update', 'concept_delete', 'concept_read', 'concept_list',
         'concept_link', 'concept_check', 'model_impact', 'model_run', 'model_trace', 'run_read',
         'experiment_fork', 'experiment_compare', 'revision_restore', 'counterexample_add',
         'test_run', 'evidence_attach', 'tree_anchor_check', 'input_from_audio',
         'classify_quantity', 'retention_policy')


def dispatch(root, tool, args=None):
    """MCP 与本地界面都只调用这里，保证读到的是同一份领域状态。"""
    require(tool in TOOLS, '未知内核操作：' + str(tool))
    fn = globals()[tool]
    a = dict(args or {})
    a['root'] = root
    with transaction(root):
        return json.dumps(fn(**a), ensure_ascii=False, sort_keys=True)

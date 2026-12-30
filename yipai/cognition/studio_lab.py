"""Project-local MCP cognition: persistent IR, pinned templates and bounded search.

V1.0 验收要求：
- 所有计算走 kernel 真实编译执行；搜索逐例留下真实运行编号。
- 冻结保存完整依赖闭包；复用只从冻结快照重建，不读源工程当前版本。
- 搜索报告区分完整枚举 / 部分样本 / 搜索失败；分歧不等于否定。
- 原始 MCP 请求写入 请求日志.jsonl。
"""
from copy import deepcopy
from itertools import product, islice
from pathlib import Path
from typing import Literal
import json, math, uuid, re, inspect, time
from . import kernel as k


def install_lab(app, folder, get, lines):
    def home(book):
        return folder(book) / '演法'

    def log_req(root, tool, payload, ok=True, summary=''):
        root = Path(root)
        root.mkdir(parents=True, exist_ok=True)
        with (root / '请求日志.jsonl').open('a', encoding='utf8') as f:
            f.write(json.dumps(dict(time=time.time(), tool=tool, ok=ok, summary=str(summary)[:300],
                                    **payload), ensure_ascii=False) + '\n')

    @app.tool()
    def cognition(book: str, action: str = 'help', data: dict | None = None) -> dict:
        """持久概念树。help 返回操作参数。concept_create 按依赖顺序创建 input/value/note/derived/mechanism，calc={nodes:[{id,op,args:['@概念名']}],output:节点id}。model_run 真执行，run_read 查过期，test_run 回放，classify_quantity 分类歧义数量，retention_policy 查运行保留策略。"""
        root = home(book)
        tools = set(k.TOOLS) - {'tree_anchor_check'}
        if action == 'help':
            return {'actions': {t: str(inspect.signature(getattr(k, t))) for t in sorted(tools)},
                    'ops': k.OPS, 'kinds': k.KINDS, 'types': k.TYPES, 'relations': k.RELATIONS,
                    'hint': 'root 自动注入；tree_concept 从原句建概念，mechanism 固化及复用，seek_counterexample 寻找反例'}
        k.require(action in tools, '未知操作，请先用 help')
        log_req(root, 'cognition', {'action': action, 'data': data or {}})
        return {'result': json.loads(k.dispatch(root, action, data or {}))}

    @app.tool()
    def tree_concept(book: str, take: str, node: int, name: str, quote: str, definition: str = '',
                     unit: str = '', numeric: bool = False, branch: str = 'main') -> dict:
        """按不可变 take、节点和原句建持久概念。默认仅记录认识；numeric 只接受 classify_quantity 判定为 exact 的唯一明确十进制数，约数/区间/比例/混单位一律拒绝。"""
        root = home(book)
        log_req(root, 'tree_concept', {'book': book, 'take': take, 'node': node, 'name': name,
                                       'quote': quote, 'numeric': numeric})
        doc = get(book, take)['doc']
        tree = doc.get('tree') or {}
        k.require(tree.get('source') == lines(doc), '来源已变化')
        matches = [n for n in tree['nodes'] if n['id'] == node and n['quote'] == quote]
        k.require(len(matches) == 1 and quote.strip(), '节点与引文不对应')
        n = matches[0]
        b = n['beat']
        pos = n['start']
        k.require(0 <= b < len(tree['source']) and pos >= 0 and tree['source'][b].startswith(quote, pos), '锚点失效')
        src = dict(book=book, take=take, node=node, beat=b, start=pos, quote=quote)
        value = None
        if numeric:
            q = k.classify_quantity(root, text=quote)
            k.require(q['exact'] and q['value'] is not None,
                      '数量不是精确值（' + q['status'] + '）：' + q['reason'])
            value = q['value']
        return k.concept_create(root, name=name, kind='value' if numeric else 'note',
                                definition=definition or quote, unit=unit, value=value, branch=branch,
                                sources=[src], origin='树图原句')

    @app.tool()
    def tree_rebind(book: str, take: str, quote: str) -> dict:
        """检查旧来源引文能否迁移到新 take：唯一有效锚点=ok；重复=待确认；找不到或原文已变=失配。绝不自动绑定。"""
        root = home(book)
        log_req(root, 'tree_rebind', {'book': book, 'take': take, 'quote': quote})
        doc = get(book, take)['doc']
        tree = doc.get('tree') or {}
        src = lines(doc)
        if tree.get('source') != src:
            return {'status': '失配', 'candidates': [], 'reason': '原文已变化，旧树锚点失效，须重建或人工确认'}
        valid = []
        for n in tree.get('nodes', []):
            if n.get('quote') != quote:
                continue
            b, pos = n.get('beat'), n.get('start')
            if 0 <= b < len(src) and pos >= 0 and src[b].startswith(quote, pos):
                valid.append(n)
        if not valid:
            return {'status': '失配', 'candidates': [], 'reason': '新 take 中找不到该引文的有效锚点'}
        if len(valid) == 1:
            return {'status': 'ok', 'candidates': [valid[0]['id']], 'node': valid[0]['id'],
                    'reason': '唯一匹配，可人工确认后迁移'}
        return {'status': '待确认', 'candidates': [n['id'] for n in valid],
                'reason': '引文重复，无法确定旧来源对应哪个节点，禁止自动绑定'}

    def read_package(root, key):
        k.require(re.fullmatch('[a-f0-9]{32}', key), '无效机制编号')
        return json.loads((root / 'packages' / (key + '.json')).read_text('utf8'))

    @app.tool()
    def mechanism(book: str, action: Literal['freeze', 'list', 'read', 'use'], uid: str = '', name: str = '',
                  key: str = '', bindings: dict[str, str] | None = None, source_book: str = '',
                  branch: str = 'main') -> dict:
        """freeze 按 uid 固化完整依赖闭包：内部 derived/mechanism 定义随包保存，input/value 叶子暴露为参数。list/read 查版本。use 按 key 在目标工程从冻结快照重建内部定义，bindings={参数名:目标UID或@名}，逐项检查类型与单位；复用不读源工程当前版本。"""
        root = home(book)
        src = home(source_book or book)
        log_req(root, 'mechanism', {'action': action, 'uid': uid, 'name': name, 'key': key,
                                    'bindings': bindings, 'source_book': source_book, 'branch': branch})
        folder_ = src / 'packages'
        if action == 'list':
            return {'packages': [{x: d[x] for x in ('key', 'name', 'rev', 'params')}
                                 for d in (read_package(src, p.stem) for p in sorted(folder_.glob('*.json')))]}
        if action == 'freeze':
            with k.transaction(root):
                st = k.load(root)
                r = k._cur(st, branch, uid)
                k.require(r and r['calc'], '需要可计算的概念')
                order, missing, cycles = k._closure(st, branch, uid)
                k.require(not missing and not cycles, '依赖不完整或成环，不能冻结')
                internals = [deepcopy(x) for x in order if x['kind'] in ('derived', 'mechanism')]
                params = {}
                for x in order:
                    if x['kind'] in ('input', 'value'):
                        params[x['name']] = {y: x[y] for y in ('uid', 'type', 'unit', 'rev', 'kind', 'value')}
                key = uuid.uuid4().hex
                package = dict(key=key, book=book, branch=branch, params=params, internals=internals,
                               **{y: r[y] for y in ('name', 'uid', 'rev', 'calc', 'definition', 'unit',
                                                    'type', 'boundary', 'sem')})
                dest = root / 'packages'
                dest.mkdir(parents=True, exist_ok=True)
                with (dest / (key + '.json')).open('x', encoding='utf8') as f:
                    json.dump(package, f, ensure_ascii=False)
                return package
        d = read_package(src, key)
        if action == 'read':
            return d
        k.require(action == 'use' and set(bindings or {}) == set(d['params']),
                  '必须逐项绑定参数：' + str(list(d['params'])))
        with k.transaction(root):
            st = k.load(root)
            remap = {}
            for label, ref in d['params'].items():
                u = k._resolve(st, branch, bindings[label])
                target = k._cur(st, branch, u)
                k.require(target and target['kind'] in ('input', 'value')
                          and target['type'] == ref['type'] and target['unit'] == ref['unit'],
                          '参数缺失或类型/单位不符：' + label)
                remap[ref['uid']] = u
            created = {}
            internals = d.get('internals') or []
            if internals:
                for rev in internals:
                    calc = deepcopy(rev['calc'])
                    for n in calc['nodes']:
                        n['args'] = [remap.get(x, created.get(x, x)) for x in n.get('args', [])]
                    top = rev['uid'] == d['uid']
                    cname = (name or rev['name']) if top else rev['name']
                    existing = k._find_by_name(st, branch, cname)
                    if existing is not None:
                        cur = k._cur(st, branch, existing)
                        k.require(cur['sem'] == rev['sem'], '同名概念定义不同，请改名后复用：' + cname)
                        created[rev['uid']] = existing
                        continue
                    out = k.concept_create(root, name=cname, kind=rev['kind'], branch=branch, calc=calc,
                                           definition=rev.get('definition', ''), unit=rev.get('unit', ''),
                                           type=rev.get('type', ''), boundary=rev.get('boundary', ''),
                                           origin='机制 ' + key,
                                           sources=[{'book': d['book'], 'key': key,
                                                     'origin_uid': rev['uid'], 'origin_rev': rev['rev']}])
                    created[rev['uid']] = out['uid']
                top_uid = created.get(d['uid'])
                k.require(top_uid, '冻结包缺少目标定义')
                return {'uid': top_uid, 'key': key, 'rev': d['rev'], 'name': name or d['name'],
                        'internals': len(created)}
            calc = deepcopy(d['calc'])
            for n in calc['nodes']:
                n['args'] = [remap.get(x, x) for x in n.get('args', [])]
            out = k.concept_create(root, name=name, kind='mechanism', branch=branch, calc=calc,
                                   definition=d['definition'], unit=d['unit'], type=d['type'],
                                   boundary=d['boundary'], origin='机制 ' + key,
                                   sources=[{'book': d['book'], 'key': key, 'rev': d['rev']}])
            return dict(out, key=key)

    @app.tool()
    def seek_counterexample(book: str, uid: str, domains: dict, branch: str = 'main', rival: str = '',
                            minimum: float | None = None, maximum: float | None = None, limit: int = 64,
                            fixed: dict | None = None) -> dict:
        """同一快照枚举输入寻找反例。domains 为 {@名或UID:[候选值] 或 {lo:整数,hi:整数}}，区间按完整整数列展开。fixed 固定其它输入。minimum/maximum 是含端点的输出约束；rival 为竞争分支。逐例真实运行并留运行编号；找到边界反例自动登记为永久反例测试。报告区分完整枚举/部分样本/搜索失败；分歧不等于任何一方被否定。最多64组。"""
        root = home(book)
        log_req(root, 'seek_counterexample', {'uid': uid, 'domains': domains, 'branch': branch,
                                              'rival': rival, 'minimum': minimum, 'maximum': maximum,
                                              'limit': limit, 'fixed': fixed})
        with k.transaction(root):
            st = k.load(root)
            k.require(1 <= limit <= 64 and 1 <= len(domains) <= 8, '限1–64组、1–8个变量')
            bounded = minimum is not None or maximum is not None
            k.require(bounded or rival, '需指定输出边界或竞争分支')
            k.require(minimum is None or maximum is None or minimum <= maximum, '输出范围倒置')
            branches = [branch] + ([rival] if rival else [])
            deps = [{r['uid'] for r in k._require_runnable(st, b, uid)} for b in branches]
            base = k._normalize_inputs(st, branch, fixed)
            keys, pools = [], []
            for label, spec in domains.items():
                u = k._resolve(st, branch, label)
                k.require(u not in base and u not in keys and all(u in dep for dep in deps),
                          '重复或无关输入：' + label)
                if isinstance(spec, dict):
                    lo, hi = spec['lo'], spec['hi']
                    k.require(type(lo) == type(hi) == int and 0 <= hi - lo <= 1000000, '无效整数区间')
                    spec = list(range(lo, hi + 1))
                k.require(isinstance(spec, list) and 0 < len(spec) <= 1000001, '需要非空候选列表或 lo/hi')
                keys.append(u)
                pools.append(list(dict.fromkeys(spec)))
            planned = 1
            for p in pools:
                planned *= len(p)
            early_stop = planned > limit
            cases, witness, difference, seen = [], None, None, set()
            for point in islice(product(*pools), limit):
                if point in seen:
                    continue
                seen.add(point)
                raw = {**base, **dict(zip(keys, point))}
                row = {'inputs': raw, 'outputs': {}}
                cases.append(row)
                try:
                    for b in branches:
                        inp = k._normalize_inputs(st, b, raw)
                        run = k.model_run(root, uid, branch=b, inputs=inp)
                        row['outputs'][b] = {'value': run['value'], 'run_id': run['run_id'],
                                             'source_sha256': run['source_sha256'], 'revs': run['revs']}
                    row['run_id'] = row['outputs'][branch]['run_id']
                    v = row['outputs'][branch]['value']
                    if bounded:
                        k.require(type(v) in (int, float), '边界只适用于数值输出')
                        if (minimum is not None and v < minimum) or (maximum is not None and v > maximum):
                            witness = row
                    if rival and difference is None and not k._same(v, row['outputs'][rival]['value']):
                        difference = row
                    if (witness or (difference and not bounded)) and early_stop:
                        break
                except (ValueError, TimeoutError) as e:
                    row['error'] = str(e)[:300]
            attempted = len(cases)
            errors = sum('error' in c for c in cases)
            checked = attempted - errors
            remaining = planned - attempted
            complete = remaining == 0 and errors == 0
            test_id = ''
            if witness:
                claim = {x: y for x, y in (('min', minimum), ('max', maximum)) if y is not None}
                t = k.counterexample_add(root, uid, name='搜索反例·' + uuid.uuid4().hex[:6],
                                         inputs=witness['inputs'], kind='反例', claim=claim,
                                         run_id=witness.get('run_id', ''),
                                         note='seek_counterexample 在指定域内找到违反边界的真实运行')
                test_id = t['id']
                k.evidence_attach(root, uid, kind='反例',
                                  text='输入 ' + json.dumps(witness['inputs'], ensure_ascii=False)
                                       + ' 输出 ' + json.dumps(witness['outputs'][branch]['value'], ensure_ascii=False)
                                       + ' 违反约束 ' + json.dumps(claim, ensure_ascii=False),
                                  source='seek_counterexample', run_id=witness.get('run_id', ''))
                conclusion = '找到反例：存在输入违反指定边界，已登记为永久反例测试'
                status = '找到反例'
            elif difference:
                conclusion = '发现竞争机制分歧；分歧不等于任何一方被否定，需独立验收条件或观察证据'
                status = '发现分歧'
            elif complete:
                conclusion = '完整枚举范围内未发现反例；这不构成一般性证明'
                status = '完整枚举未发现'
            elif errors:
                conclusion = ('搜索不完整：成功%d组，错误%d组，未覆盖%d组，不足以判断完整范围'
                              % (checked, errors, remaining))
                status = '搜索不完整'
            else:
                conclusion = '部分样本未发现反例；未完整覆盖，不足以判断完整范围'
                status = '部分样本'
            rid = uuid.uuid4().hex
            result = dict(report=rid, uid=uid, branch=branch, rival=rival, minimum=minimum, maximum=maximum,
                          planned=planned, attempted=attempted, checked=checked, errors=errors,
                          remaining=remaining, complete=complete, counterexample=witness,
                          disagreement=difference, status=status, conclusion=conclusion, test_id=test_id,
                          note='分歧不等于任何一方被否定；模拟结果不等于现实规律已被证实')
            dest = root / 'searches'
            dest.mkdir(parents=True, exist_ok=True)
            with (dest / (rid + '.json')).open('x', encoding='utf8') as f:
                json.dump(dict(result, cases=cases), f, ensure_ascii=False)
            return result

    @app.tool()
    def search_report(book: str, report: str) -> dict:
        """回查搜索逐例输入、输出、真实运行编号、版本和错误。"""
        root = home(book)
        log_req(root, 'search_report', {'report': report})
        k.require(re.fullmatch('[a-f0-9]{32}', report), '无效报告编号')
        return json.loads((root / 'searches' / (report + '.json')).read_text('utf8'))
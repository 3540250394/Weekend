"""AI 工作画布：增量 patch（按 id 改节点，禁止整图替换）+ 人话回执。
MCP 与 8793 服务共用这一份内核，保证 AI 写的和用户看到的是同一张图。"""
import json, re, time
from copy import deepcopy
from pathlib import Path
from program_canvas import ARITY, require, PROJECT_DIR

GRAPH = 'AI画布'
STORE = PROJECT_DIR / 'AI画布.state.json'
FORMULA_OPS = ('递推', '表达式', '每一个', '筛选', '添字段', '改字段', '归并')
JSON_LEAF = ('列表', '表格', '结构', '实例')
FIELDS = {'name', 'value', 'formula', 'field', 'order', 'desc', 'code', 'headers', 'steps', 'fn'}
STEP_KINDS = ('取输入', '声明', '遍历', '条件', '赋值', '添字段', '追加', '调用', '返回')
ID_RE = re.compile(r'^[A-Za-z][A-Za-z0-9_-]{0,39}$')


def fresh(name=GRAPH):
    return {'id': 'ai-canvas', 'name': name, 'nodes': [], 'edges': [], 'x': 0, 'y': 0, 'z': 1}


def funcs_of(db):
    require(type(db.get('funcs')) is dict, '函数库格式错误')
    return db['funcs']


def load():
    if STORE.is_file():
        try:
            st = json.loads(STORE.read_text('utf8'))
            require(type(st.get('db')) is dict and st['db'].get('maps'), '状态文件损坏')
            st['db'].setdefault('funcs', {})
            return st
        except (ValueError, OSError):
            pass
    return {'version': 0, 'updated': 0, 'log': [], 'db': {'maps': [fresh()], 'index': 0, 'funcs': {}}}


def save(st):
    STORE.parent.mkdir(exist_ok=True)
    tmp = STORE.with_suffix('.tmp')
    tmp.write_text(json.dumps(st, ensure_ascii=False), 'utf8')
    tmp.replace(STORE)


def active(db):
    maps = db['maps']
    i = db.get('index', 0)
    require(type(i) is int and 0 <= i < len(maps), '画布索引无效')
    return maps[i]


def find(m, nid):
    for n in m['nodes']:
        if n.get('id') == nid:
            return n
    return None


def rows_of(db):
    """画布 -> 后端 rows。DFS 后序，依赖先算；所有计算节点都求值。"""
    m = active(db)
    nodes = [n for n in m['nodes'] if n.get('calc')]
    pos = {n['id']: i for i, n in enumerate(nodes)}
    edges = [e for e in m['edges'] if type(e.get('port')) is int and e['a'] in pos and e['b'] in pos]
    deps = {n['id']: [] for n in nodes}
    for e in sorted(edges, key=lambda e: e['port']):
        deps[e['b']].append(e['a'])
    rows, ids, visiting = [], [], set()

    def visit(nid):
        require(nid not in visiting, '计算回环：' + nid)
        if nid in ids:
            return ids.index(nid)
        visiting.add(nid)
        args = [visit(a) for a in deps[nid]]
        visiting.remove(nid)
        c = nodes[pos[nid]]['calc']
        rows.append({'name': nodes[pos[nid]].get('text', nid), 'op': c.get('op', ''), 'args': args,
                     'value': c.get('value', ''), 'formula': c.get('formula', ''), 'field': c.get('field', ''),
                     'order': c.get('order', '升'),                      'desc': c.get('desc', ''),
                     'code': c.get('code', ''), 'headers': c.get('headers', ''), 'steps': c.get('steps', ''),
                     'fn': c.get('fn', '')})
        ids.append(nid)
        return len(ids) - 1

    for n in nodes:
        visit(n['id'])
    return rows, ids


def describe(db):
    """人话清单：AI 靠它定位节点；用户靠它核对思路。"""
    m = active(db)
    rows, ids = rows_of(db)
    out = [f'画布「{m["name"]}」· {len(m["nodes"])} 节点 / {len(m["edges"])} 连线 / {len(rows)} 个计算节点']
    funcs = db.get('funcs') or {}
    if funcs:
        out.append('函数库（可复用操作，用 op=调用 或步骤 kind=调用 引用）：')
        for fid, f in funcs.items():
            ss = f.get('steps') or '[]'
            try: nstep = len(json.loads(ss))
            except (ValueError, TypeError): nstep = 0
            out.append(f'  [{fid}] {f.get("name", fid)} · 参数 {", ".join(f.get("params", [])) or "无"} · {nstep} 步骤 · {f.get("desc", "")}')
    for i, r in enumerate(rows):
        src = [ids[j] for j in r['args']]
        line = f'[{ids[i]}] {r["name"]} · {r["op"]}'
        if r['op'] in JSON_LEAF or r['op'] in ('输入', '常量', '文本'):
            line += ' = ' + (r['value'] or '待填')
        if r['formula']:
            line += ' ｜公式 ' + r['formula']
        if r['field']:
            line += ' ｜字段 ' + r['field']
        if r['op'] == '排序':
            line += ' ｜' + r['order'] + '序'
        if r['op'] == '调用':
            line += ' ｜调用函数 ' + str(r.get('fn') or '未指定')
        if r['op'] == '自定义':
            if r['steps']:
                try:
                    ss = json.loads(r['steps'])
                    line += f' ｜{len(ss)} 个步骤（展开见下）'
                except (ValueError, TypeError):
                    line += ' ｜步骤数据异常'
            elif r['code']:
                line += ' ｜裸 C 函数体 ' + str(len(r['code'])) + ' 字'
            else:
                line += ' ｜待填（步骤或 C）'
        if r['desc']:
            line += ' ｜说明 ' + r['desc']
        out.append(line + ('  ← ' + ', '.join(src) if src else ''))
        if r['op'] == '自定义' and r['steps']:
            try:
                def walk(items, ind):
                    for k, s in enumerate(items):
                        if not isinstance(s, dict): continue
                        sid = s.get('id', str(k + 1))
                        kind = s.get('kind', '?')
                        d = s.get('desc', '')
                        detail = ''
                        for f in ('expr', 'cond', 'as', 'to', 'field', 'from', 'in', 'type'):
                            if f in s and s[f] != '': detail += f' {f}={s[f]}'
                        out.append(f'      {ind}{sid}. [{kind}] {d}{detail}')
                        for f in ('body', 'else'):
                            if isinstance(s.get(f), list): walk(s[f], ind + '  ')
                walk(json.loads(r['steps']), '')
            except (ValueError, TypeError):
                pass
    if not rows:
        out.append('（空画布。用 node_add 加输入和计算，用 wire_connect 连起来。）')
    return '\n'.join(out)


def _ports(op, existing):
    if op in ('自定义', '调用'):
        return 8
    require(op in ARITY, '未知操作：' + str(op))
    return ARITY[op]


def _layout(m):
    k = len([n for n in m['nodes'] if n.get('calc')])
    return 90 + (k % 6) * 330, 90 + (k // 6) * 190


def apply(db, ops):
    """全部是增量操作。返回 (newdb, 人话改动列表)。不合法就整体拒绝，不留半截图。"""
    require(type(ops) is list and 0 < len(ops) <= 60, '一次最多 60 个操作')
    work = deepcopy(db)
    m = active(work)
    changes = []

    for k, op in enumerate(ops):
        require(type(op) is dict, f'第{k+1}项：操作格式错误')
        do = op.get('do')
        require(type(do) is str, f'第{k+1}项：缺少 do')

        if do == 'node_add':
            nid = op.get('id')
            require(type(nid) is str and ID_RE.match(nid), f'第{k+1}项：id 须字母开头、1–40 位字母数字下划线连字符')
            require(not find(m, nid), f'第{k+1}项：节点 {nid} 已存在')
            name = op.get('name')
            require(type(name) is str and 0 < len(name.strip()) <= 60, f'第{k+1}项：请写节点名称')
            o = op.get('op')
            require(o in ARITY, f'第{k+1}项：未知操作 {o}')
            desc = op.get('desc', '')
            require(type(desc) is str and len(desc) <= 300, f'第{k+1}项：说明过长')
            x, y = op.get('x'), op.get('y')
            if x is None:
                x, y = _layout(m)
            require(type(x) in (int, float) and type(y) in (int, float), f'第{k+1}项：坐标须数字')
            node = {'id': nid, 'x': x, 'y': y, 'text': name.strip(), 'color': '#ffffff',
                    'font': 'sans-serif', 'size': 17, 'bold': False, 'shape': 'round', 'jump': '',
                    'calc': {'op': o, 'value': '', 'formula': '', 'field': '', 'order': '升', 'desc': desc.strip(),
                             'code': '', 'headers': ''}}
            for f in FIELDS:
                if f in op and f != 'name':
                    v = op[f]
                    require(type(v) is str and len(v) <= (200000 if f == 'value' else 20000), f'第{k+1}项：{f} 格式错误')
                    node['calc'][f] = v
            node['calc']['desc'] = desc.strip()
            m['nodes'].append(node)
            changes.append(f'新增节点 [{nid}] {node["text"]} · {o}' + (f'（{desc.strip()}）' if desc.strip() else ''))

        elif do == 'node_patch':
            nid = op.get('id')
            n = find(m, nid)
            require(n and n.get('calc'), f'第{k+1}项：找不到计算节点 {nid}')
            keys = [f for f in FIELDS if f in op]
            require(keys, f'第{k+1}项：没有要改的字段')
            for f in keys:
                v = op[f]
                if f == 'name':
                    require(type(v) is str and 0 < len(v.strip()) <= 60, f'第{k+1}项：名称无效')
                    n['text'] = v.strip()
                else:
                    require(type(v) is str and len(v) <= (200000 if f == 'value' else 20000), f'第{k+1}项：{f} 过长')
                    n['calc'][f] = v
            changes.append(f'修改 [{nid}] {n["text"]}：' + '、'.join(
                ('名称' if f == 'name' else f) + '→' + str(op[f])[:40] for f in keys))

        elif do == 'node_remove':
            nid = op.get('id')
            n = find(m, nid)
            require(n, f'第{k+1}项：找不到节点 {nid}')
            m['nodes'] = [t for t in m['nodes'] if t['id'] != nid]
            m['edges'] = [e for e in m['edges'] if e['a'] != nid and e['b'] != nid]
            changes.append(f'删除节点 [{nid}] {n["text"]} 及其连线')

        elif do in ('step_add', 'step_patch', 'step_remove', 'step_move'):
            nid = op.get('node')
            n = find(m, nid)
            require(n and n.get('calc') and n['calc'].get('op') == '自定义',
                    f'第{k+1}项：找不到自定义节点 {nid}')
            try:
                ss = json.loads(n['calc'].get('steps') or '[]')
            except (ValueError, TypeError):
                ss = []
            require(type(ss) is list, f'第{k+1}项：步骤数据损坏')
            path = op.get('path')  # 可选：['父步骤id','body'] 定位嵌套步骤；省略即在顶层

            target = ss
            for seg in (path or []):
                parent = next((x for x in target if isinstance(x, dict) and x.get('id') == seg), None)
                require(parent and isinstance(parent.get('body'), list), f'第{k+1}项：找不到父步骤 {seg} 的 body')
                target = parent['body']
            sid = op.get('id')
            if do == 'step_add':
                require(type(sid) is str and 0 < len(sid) <= 40, f'第{k+1}项：步骤 id 无效')
                require(not any(isinstance(x, dict) and x.get('id') == sid for x in target),
                        f'第{k+1}项：步骤 {sid} 已存在')
                step = {k: v for k, v in op.items() if k not in ('do', 'node', 'path', 'id', '_at')}
                step['id'] = sid
                require(step.get('kind') in STEP_KINDS, f'第{k+1}项：步骤类型无效')
                require(type(step.get('desc')) is str and step['desc'].strip(), f'第{k+1}项：必须写中文说明')
                if step['kind'] in ('遍历', '条件') and not isinstance(step.get('body'), list):
                    step['body'] = []
                at = op.get('_at')
                if at is None: target.append(step)
                else:
                    require(type(at) is int and 0 <= at <= len(target), f'第{k+1}项：插入位置无效')
                    target.insert(at, step)
                changes.append(f'[{nid}] 新增步骤 {sid} · {step["kind"]}（{step["desc"].strip()}）')
            else:
                found = next((i for i, x in enumerate(target) if isinstance(x, dict) and x.get('id') == sid), None)
                require(found is not None, f'第{k+1}项：找不到步骤 {sid}')
                if do == 'step_remove':
                    target.pop(found)
                    changes.append(f'[{nid}] 删除步骤 {sid}')
                elif do == 'step_move':
                    delta = op.get('by')
                    require(type(delta) is int and delta in (-1, 1), f'第{k+1}项：by 须为 -1 或 1')
                    dst = found + delta
                    require(0 <= dst < len(target), f'第{k+1}项：步骤已在边界')
                    target[found], target[dst] = target[dst], target[found]
                    changes.append(f'[{nid}] 步骤 {sid} 移动 {"上" if delta < 0 else "下"}一格')
                else:
                    allow = set(STEP_KINDS) | {'id', 'desc', 'expr', 'cond', 'as', 'to', 'field', 'from', 'in', 'type', 'idx', 'body', 'else'}
                    edited = []
                    for f, v in op.items():
                        if f in ('do', 'node', 'path', 'id'): continue
                        require(f in allow, f'第{k+1}项：不能改字段 {f}')
                        if f == 'kind': require(v in STEP_KINDS, f'第{k+1}项：步骤类型无效')
                        if f == 'desc': require(type(v) is str and 0 < len(v.strip()) <= 120, f'第{k+1}项：说明无效')
                        target[found][f] = v
                        edited.append(f)
                    require(edited, f'第{k+1}项：没有要改的字段')
                    changes.append(f'[{nid}] 改步骤 {sid}：' + '、'.join(f + '→' + str(op[f])[:30] for f in edited))
            n['calc']['steps'] = json.dumps(ss, ensure_ascii=False)

        elif do == 'wire_connect':
            a, b = op.get('from'), op.get('to')
            require(find(m, a) and find(m, b), f'第{k+1}项：端点不存在')
            require(a != b, f'第{k+1}项：不能自己连自己')
            na, nb = find(m, a), find(m, b)
            require(na.get('calc') and nb.get('calc'), f'第{k+1}项：端点必须是计算节点')
            lim = _ports(nb['calc']['op'], m['edges'])
            used = {e['port'] for e in m['edges'] if e['b'] == b and type(e.get('port')) is int}
            port = op.get('port')
            if port is None:
                free = [i for i in range(lim) if i not in used]
                require(free, f'第{k+1}项：{nb["text"]} 的输入端口已满')
                port = free[0]
            require(type(port) is int and 0 <= port < lim, f'第{k+1}项：端口超出范围（0–{lim-1}）')
            m['edges'] = [e for e in m['edges'] if not (e['b'] == b and e.get('port') == port)]
            m['edges'].append({'id': 'ai-w-' + str(time.time_ns()), 'a': a, 'b': b, 'port': port,
                               'label': f'输入 {port+1}', 'tree': False})
            changes.append(f'连线 {na["text"]} → {nb["text"]} 的第 {port+1} 个输入')

        elif do == 'wire_disconnect':
            b = op.get('to')
            n = find(m, b)
            require(n, f'第{k+1}项：找不到节点 {b}')
            port = op.get('port')
            before = len(m['edges'])
            m['edges'] = [e for e in m['edges'] if not (e['b'] == b and (port is None or e.get('port') == port))]
            require(len(m['edges']) < before, f'第{k+1}项：没有可断的连线')
            changes.append(f'断开 {n["text"]} 的' + (f'第 {port+1} 个输入' if port is not None else '全部输入'))

        elif do in ('fn_add', 'fn_patch', 'fn_remove'):
            from program_canvas import fn_defs, fn_calls
            funcs = funcs_of(work)
            fid = op.get('id')
            require(type(fid) is str and re.match(r'^[A-Za-z][A-Za-z0-9_]{0,39}$', fid),
                    f'第{k+1}项：函数 id 须字母开头、1–40 位字母数字下划线')
            def norm_params(v):
                if isinstance(v, str):
                    try: v = json.loads(v)
                    except ValueError: raise ValueError('参数须为 JSON 数组字符串')
                return v
            if do == 'fn_add':
                require(fid not in funcs, f'第{k+1}项：函数 {fid} 已存在')
                f = {'name': op.get('name'), 'desc': op.get('desc', ''),
                     'params': norm_params(op.get('params', [])), 'steps': op.get('steps', '')}
                chk = fn_defs({fid: f})
                funcs[fid] = f
                changes.append(f'新增函数 [{fid}] {f["name"]}（{len(f["params"])} 参数 · {len(chk[fid]["steps"])} 步骤）')
            elif do == 'fn_patch':
                require(fid in funcs, f'第{k+1}项：找不到函数 {fid}')
                f = funcs[fid]
                keys = [x for x in ('name', 'desc', 'params', 'steps') if x in op]
                require(keys, f'第{k+1}项：没有要改的函数字段')
                trial = dict(f)
                for x in keys: trial[x] = norm_params(op[x]) if x == 'params' else op[x]
                fn_defs({fid: trial})
                for x in keys: f[x] = trial[x]
                changes.append(f'改函数 [{fid}]：' + '、'.join(keys))
            else:
                require(fid in funcs, f'第{k+1}项：找不到函数 {fid}')
                users = [n['id'] for n in m['nodes'] if n.get('calc') and n['calc'].get('op') == '调用' and n['calc'].get('fn') == fid]
                callers = [o for o, f in funcs.items() if o != fid and any(c == fid for c in fn_calls(fn_defs({o: f})[o]['steps']))]
                require(not users and not callers,
                        f'第{k+1}项：函数 {fid} 仍被使用（节点 {users} / 函数 {callers}），请先改掉调用')
                del funcs[fid]
                changes.append(f'删除函数 [{fid}]')

        elif do.startswith('fn_step_'):
            from program_canvas import fn_defs
            funcs = funcs_of(work)
            fid = op.get('func')
            require(type(fid) is str and fid in funcs, f'第{k+1}项：找不到函数 {fid}')
            f = funcs[fid]
            try:
                ss = json.loads(f.get('steps') or '[]')
            except (ValueError, TypeError):
                ss = []
            require(type(ss) is list, f'第{k+1}项：函数 {fid} 步骤数据损坏')
            path = op.get('path')
            target = ss
            for seg in (path or []):
                parent = next((x for x in target if isinstance(x, dict) and x.get('id') == seg), None)
                require(parent and isinstance(parent.get('body'), list), f'第{k+1}项：找不到父步骤 {seg} 的 body')
                target = parent['body']
            sid = op.get('id')
            if do == 'fn_step_add':
                require(type(sid) is str and 0 < len(sid) <= 40, f'第{k+1}项：步骤 id 无效')
                require(not any(isinstance(x, dict) and x.get('id') == sid for x in target),
                        f'第{k+1}项：步骤 {sid} 已存在')
                step = {x: v for x, v in op.items() if x not in ('do', 'func', 'path', 'id', '_at')}
                if isinstance(step.get('args'), str):
                    try: step['args'] = json.loads(step['args'])
                    except ValueError: raise ValueError('调用参数须为 JSON 数组字符串')
                step['id'] = sid
                require(step.get('kind') in STEP_KINDS, f'第{k+1}项：步骤类型无效')
                require(type(step.get('desc')) is str and step['desc'].strip(), f'第{k+1}项：必须写中文说明')
                if step['kind'] in ('遍历', '条件') and not isinstance(step.get('body'), list):
                    step['body'] = []
                at = op.get('_at')
                if at is None: target.append(step)
                else:
                    require(type(at) is int and 0 <= at <= len(target), f'第{k+1}项：插入位置无效')
                    target.insert(at, step)
                changes.append(f'[{fid}] 新增步骤 {sid} · {step["kind"]}（{step["desc"].strip()}）')
            else:
                found = next((i for i, x in enumerate(target) if isinstance(x, dict) and x.get('id') == sid), None)
                require(found is not None, f'第{k+1}项：找不到步骤 {sid}')
                if do == 'fn_step_remove':
                    target.pop(found)
                    changes.append(f'[{fid}] 删除步骤 {sid}')
                elif do == 'fn_step_move':
                    delta = op.get('by')
                    require(type(delta) is int and delta in (-1, 1), f'第{k+1}项：by 须为 -1 或 1')
                    dst = found + delta
                    require(0 <= dst < len(target), f'第{k+1}项：步骤已在边界')
                    target[found], target[dst] = target[dst], target[found]
                    changes.append(f'[{fid}] 步骤 {sid} 移动 {"上" if delta < 0 else "下"}一格')
                else:
                    allow = set(STEP_KINDS) | {'id', 'desc', 'expr', 'cond', 'as', 'to', 'field', 'from', 'in', 'type', 'idx', 'body', 'else', 'fn', 'args'}
                    edited = []
                    for x, v in op.items():
                        if x in ('do', 'func', 'path', 'id'): continue
                        require(x in allow, f'第{k+1}项：不能改字段 {x}')
                        if x == 'kind': require(v in STEP_KINDS, f'第{k+1}项：步骤类型无效')
                        if x == 'desc': require(type(v) is str and 0 < len(v.strip()) <= 120, f'第{k+1}项：说明无效')
                        if x == 'args' and isinstance(v, str):
                            try: v = json.loads(v)
                            except ValueError: raise ValueError('调用参数须为 JSON 数组字符串')
                        target[found][x] = v
                        edited.append(x)
                    require(edited, f'第{k+1}项：没有要改的字段')
                    changes.append(f'[{fid}] 改步骤 {sid}：' + '、'.join(x + '→' + str(op[x])[:30] for x in edited))
            f['steps'] = json.dumps(ss, ensure_ascii=False)
            from program_canvas import compile_funcs
            compile_funcs(funcs, allow_incomplete=True)   # 即时校验结构 + 环检测；坏改动整体拒绝

        elif do == 'canvas_clear':
            require(op.get('confirm') is True, '清空画布需要 confirm:true')
            m['nodes'] = []
            m['edges'] = []
            if op.get('funcs') is True:
                work['funcs'] = {}
                changes.append('同时清空函数库')
            changes.append('清空画布（保留撤销）')

        else:
            require(False, f'第{k+1}项：未知操作 {do}')

    # 最终结构校验：回环、端口越界、重复 id、非计算端点
    from program_canvas import fn_defs
    fn_defs(work.get('funcs'))   # 函数库结构坏改动整体拒绝；编译/环检测留给 graph_run
    for n in m['nodes']:
        c = n.get('calc')
        if c and c.get('op') == '调用':
            require(c.get('fn') in funcs_of(work), '调用节点 ' + n['id'] + ' 指向不存在的函数')
    rows, ids = rows_of(work)
    seen = set()
    for n in m['nodes']:
        require(n['id'] not in seen, '节点 id 重复：' + n['id'])
        seen.add(n['id'])
    for e in m['edges']:
        if type(e.get('port')) is int:
            b = find(m, e['b'])
            require(b and b.get('calc'), '计算连线指向非计算节点：' + str(e['b']))
            require(0 <= e['port'] < _ports(b['calc']['op'], m['edges']), '连线端口越界：' + str(e['b']))
    return work, changes


def commit(st, db, changes, note=''):
    st['db'] = db
    st['version'] = st.get('version', 0) + 1
    st['updated'] = time.time()
    st['log'] = (st.get('log', []) + [{'v': st['version'], 'time': st['updated'], 'note': note,
                                      'changes': changes}])[-30:]
    save(st)
    return st

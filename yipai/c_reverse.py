# -*- coding: utf-8 -*-
"""Deterministic C project scanner -> editable structure graph. Pure functions, no AI.
Extracts includes / macros / structs / globals / typedefs / functions and call edges.
Line numbers refer to the original text (1-based). Scope: function/struct granularity, not statement-level."""
import re
from bisect import bisect_right
from pathlib import Path

MAX_FILES = 60
MAX_FILE_BYTES = 2_000_000
MAX_NODES = 900
MAX_EDGES = 3000
MAX_BODY = 60000
MAX_TOTAL_TEXT = 6_000_000
KEYWORDS = {'if','for','while','switch','return','sizeof','else','do','case','default','break','continue','goto',
 'typedef','struct','union','enum','static','extern','const','volatile','inline','register','auto','signed','unsigned',
 'int','char','float','double','long','short','void','_Bool','restrict','_Alignas','_Atomic','_Noreturn','_Static_assert','_Generic'}
INC = re.compile(r'^\s*#\s*include\s*[<"]([^>"]+)[>"]')
DEF = re.compile(r'^\s*#\s*define\s+([A-Za-z_]\w*)(?!\()')
STRUCT_HEAD = re.compile(r'^(typedef\s+)?(struct|union|enum)\s*([A-Za-z_]\w*)?\s*$')
FUNC_HEAD = re.compile(r'^(.*?)([A-Za-z_]\w*)\s*\((.*)\)\s*$', re.S)

def require(ok, reason):
    if not ok: raise ValueError(reason)

def blank_literals(src):
    """Blank comments and string/char contents; keep newlines and quotes so structure scanning is safe."""
    out = []; i = 0; n = len(src)
    while i < n:
        c = src[i]
        if c == '/' and i + 1 < n and src[i+1] == '/':
            j = src.find('\n', i)
            if j < 0: j = n
            out.append(' ' * (j - i)); i = j
        elif c == '/' and i + 1 < n and src[i+1] == '*':
            j = src.find('*/', i + 2)
            j = n if j < 0 else j + 2
            out.append(''.join(ch if ch == '\n' else ' ' for ch in src[i:j])); i = j
        elif c in ('"', "'"):
            q = c; j = i + 1; closed = False
            while j < n:
                if src[j] == '\\': j += 2; continue
                if src[j] == q: j += 1; closed = True; break
                if src[j] == '\n': break
                j += 1
            j = min(j, n)
            content = src[i+1:j-1] if closed else src[i+1:j]
            out.append(q + ''.join(ch if ch == '\n' else ' ' for ch in content) + (q if closed else ''))
            i = j
        else:
            out.append(c); i += 1
    return ''.join(out)

def blank_pp(scan):
    """Blank preprocessor lines (and backslash continuations) in the scan text."""
    out = []; cont = False
    for l in scan.split('\n'):
        if cont or l.lstrip().startswith('#'):
            cont = l.rstrip().endswith('\\')
            out.append(' ' * len(l))
        else:
            cont = False; out.append(l)
    return '\n'.join(out)

def split_top(text):
    """Yield (kind, header, start, end) for top-level blocks {...} and statements ...; ."""
    res = []; i = 0; start = 0; n = len(text)
    while i < n:
        c = text[i]
        if c == '{':
            d = 1; j = i + 1
            while j < n and d:
                if text[j] == '{': d += 1
                elif text[j] == '}': d -= 1
                j += 1
            res.append(('block', text[start:i], start, j))
            i = j; start = i
        elif c == ';':
            res.append(('stmt', text[start:i], start, i + 1))
            i += 1; start = i
        else:
            i += 1
    return res

def split_depth(s, sep):
    parts = []; depth = 0; cur = ''
    for ch in s:
        if ch in '([{': depth += 1
        elif ch in ')]}': depth -= 1
        if ch == sep and depth == 0: parts.append(cur); cur = ''
        else: cur += ch
    if cur.strip(): parts.append(cur)
    return parts

def parse_fields(body, kind):
    fields = []
    if kind == 'enum':
        for p in split_depth(body, ','):
            p = p.strip()
            m = re.match(r'^([A-Za-z_]\w*)', p)
            if m: fields.append(dict(name=m.group(1), type='枚举值', raw=p[:120]))
        return fields
    for p in split_depth(body, ';'):
        p = p.strip()
        if not p or p.startswith(('static', 'typedef')): continue
        m = re.search(r'([A-Za-z_]\w*)\s*(\[[^\]]*\])?\s*$', p)
        if m: fields.append(dict(name=m.group(1), type=p[:m.start()].strip() or '?', raw=p[:120]))
    return fields

def param_count(params):
    p = params.strip()
    if p in ('', 'void'): return 0
    return len(split_depth(p, ','))

def global_name(h):
    if '(' in h or h.startswith(('typedef', 'return', 'extern "')): return None
    base = h.split('=', 1)[0]
    base = re.sub(r'\[[^\]]*\]', ' ', base)
    toks = re.findall(r'[A-Za-z_]\w*', base)
    if len(toks) < 2: return None
    name = toks[-1]
    if name in KEYWORDS: return None
    return name, ' '.join(toks[:-1])

def last_ident(h):
    toks = re.findall(r'[A-Za-z_]\w*', h)
    return toks[-1] if toks else None

def scan_project(files):
    nodes = []; edges = []; funcs = {}; structs = {}; declarations = []
    counters = {}
    def key(prefix):
        counters[prefix] = counters.get(prefix, 0) + 1
        return '%s%d' % (prefix, counters[prefix] - 1)
    def add(node):
        require(len(nodes) < MAX_NODES, '结构节点超过 %d 个，请缩小扫描范围' % MAX_NODES)
        nodes.append(node); return node
    def link(a, b, label, tree):
        if len(edges) < MAX_EDGES: edges.append(dict(a=a, b=b, label=label, tree=tree))
    for name, text in files:
        text = text.replace('\r\n', '\n').replace('\r', '\n')
        orig_lines = text.split('\n')
        scan = blank_pp(blank_literals(text))
        starts = [0] + [m.end() for m in re.finditer('\n', scan)]
        def line_of(idx): return bisect_right(starts, idx)
        fkey = key('F')
        add(dict(key=fkey, kind='file', name=Path(name).name, file=name, line=1, end=len(orig_lines),
                 definition='%s · %d 行' % (name, len(orig_lines)), signature='', body='', fields=[]))
        for ln, line in enumerate(orig_lines, 1):
            m = INC.match(line)
            if m:
                k = key('i')
                add(dict(key=k, kind='include', name=m.group(1), file=name, line=ln, end=ln,
                         definition='头文件引用', signature=line.strip()[:160], body='', fields=[]))
                link(fkey, k, '包含', True)
            m = DEF.match(line)
            if m:
                k = key('m'); parts = line.split(None, 2)
                val = parts[2] if len(parts) > 2 else ''
                add(dict(key=k, kind='macro', name=m.group(1), file=name, line=ln, end=ln,
                         definition='宏 · ' + val[:100], signature=line.strip()[:160], body='', fields=[]))
                link(fkey, k, '包含', True)
        pending = None
        for kind, header, s0, e in split_top(scan):
            h = header.strip()
            if not h: continue
            s = s0 + (len(header) - len(header.lstrip()))
            if kind == 'stmt' and pending is not None:
                m = re.fullmatch(r'([A-Za-z_]\w*)', h)
                if m:
                    pending['name'] = m.group(1)
                    pending['definition'] = '结构体 · %d 字段：%s' % (len(pending['fields']), '/'.join(f['name'] for f in pending['fields'])[:80])
                    structs[m.group(1)] = pending
                pending = None
                if m: continue
            if kind == 'block':
                brace = s0 + len(header)
                sm = STRUCT_HEAD.match(h)
                if sm and '=' not in h:
                    tag = sm.group(3) or ''
                    fields = parse_fields(scan[brace+1:e-1], sm.group(2))
                    k = key('s')
                    node = add(dict(key=k, kind='struct', name=tag or ('匿名' + k), file=name,
                                    line=line_of(s), end=line_of(e-1),
                                    definition='结构体 · %d 字段：%s' % (len(fields), '/'.join(f['name'] for f in fields)[:80]),
                                    signature=text[s:brace].strip()[:200], body=text[s:e][:MAX_BODY], fields=fields))
                    link(fkey, k, '包含', True)
                    if tag: structs[tag] = node
                    if sm.group(1): pending = node
                    continue
                if '=' in h:
                    gm = global_name(h.split('=', 1)[0])
                    if gm:
                        k = key('g')
                        add(dict(key=k, kind='global', name=gm[0], file=name, line=line_of(s), end=line_of(e-1),
                                 definition='全局变量 · ' + gm[1], signature=text[s:brace].strip()[:200], body=text[s:e][:MAX_BODY], fields=[]))
                        link(fkey, k, '包含', True)
                    continue
                fm = FUNC_HEAD.match(h)
                if fm and fm.group(2) not in KEYWORDS:
                    fname = fm.group(2); ret = fm.group(1).strip(); params = fm.group(3).strip()
                    k = key('f')
                    node = add(dict(key=k, kind='function', name=fname, file=name, line=line_of(s), end=line_of(e-1),
                                    definition='函数 · 返回 %s · %d 参数 · %d 行' % (ret or '?', param_count(params), line_of(e-1) - line_of(s) + 1),
                                    signature=re.sub(r'\s+', ' ', text[s:brace].strip())[:300], body=text[s:e][:MAX_BODY], fields=[]))
                    node['_scan'] = scan[brace+1:e-1]
                    link(fkey, k, '包含', True)
                    funcs.setdefault(fname, []).append(node)
                    continue
            else:
                if h.startswith('typedef'):
                    nm = last_ident(h)
                    if nm and nm not in KEYWORDS:
                        k = key('t')
                        add(dict(key=k, kind='typedef', name=nm, file=name, line=line_of(s), end=line_of(e-1),
                                 definition='类型别名', signature=h[:200], body='', fields=[]))
                        link(fkey, k, '包含', True)
                    continue
                fm = FUNC_HEAD.match(h)
                if fm and '=' not in h and fm.group(2) not in KEYWORDS:
                    declarations.append(dict(name=fm.group(2), file=name, line=line_of(s), sig=re.sub(r'\s+', ' ', h)[:200], fkey=fkey))
                    continue
                gm = global_name(h)
                if gm:
                    k = key('g')
                    add(dict(key=k, kind='global', name=gm[0], file=name, line=line_of(s), end=line_of(e-1),
                             definition='全局变量 · ' + gm[1], signature=h[:200], body='', fields=[]))
                    link(fkey, k, '包含', True)
    for decl in declarations:
        if decl['name'] in funcs:
            tgt = funcs[decl['name']][0]
            tgt['definition'] += ' · 声明于 %s:%d' % (Path(decl['file']).name, decl['line'])
        else:
            k = key('d')
            add(dict(key=k, kind='declare', name=decl['name'], file=decl['file'], line=decl['line'], end=decl['line'],
                     definition='函数声明（未找到定义）', signature=decl['sig'], body='', fields=[]))
            link(decl['fkey'], k, '包含', True)
    known = set(funcs)
    for flist in funcs.values():
        for node in flist:
            bs = node.pop('_scan', '')
            calls = (set(re.findall(r'\b([A-Za-z_]\w*)\s*\(', bs)) & known) - KEYWORDS - {node['name']}
            for callee in sorted(calls):
                for target in funcs[callee]:
                    link(node['key'], target['key'], '调用', False)
            for sname, snode in structs.items():
                if re.search(r'\b' + re.escape(sname) + r'\b', bs):
                    link(node['key'], snode['key'], '使用结构', False)
    return nodes, edges

def reverse(d):
    require(type(d) == dict, '请求格式错误')
    files = []
    if d.get('files'):
        require(type(d['files']) == list and 0 < len(d['files']) <= MAX_FILES, '一次最多 %d 个文件' % MAX_FILES)
        for f in d['files']:
            require(type(f) == dict, '文件格式错误')
            name = str(f.get('name') or '贴入的代码.c')[:160]
            text = f.get('text')
            require(type(text) == str and 0 < len(text) <= MAX_FILE_BYTES, '文件为空或超过 2MB')
            files.append((name, text))
        title = str(d.get('title') or Path(files[0][0]).name)[:60]
    elif d.get('path'):
        p = Path(str(d['path']))
        require(p.is_absolute(), '请填绝对路径，例如 D:/工程/main.c')
        require(p.exists(), '路径不存在：' + str(p)[:160])
        if p.is_file():
            require(p.suffix.lower() in ('.c', '.h'), '只支持 .c / .h 文件')
            paths = [p]
        else:
            paths = sorted(q for q in p.rglob('*') if q.is_file() and q.suffix.lower() in ('.c', '.h'))[:MAX_FILES]
        require(paths, '没有找到 .c / .h 文件')
        for q in paths:
            require(q.stat().st_size <= MAX_FILE_BYTES, '%s 超过 2MB' % q.name)
            files.append((str(q), q.read_text('utf8', errors='replace')))
        title = p.name[:60]
    else:
        raise ValueError('请提供本机路径或文件内容')
    nodes, edges = scan_project(files)
    texts = {}; total = 0
    for name, text in files:
        if total + len(text) <= MAX_TOTAL_TEXT:
            texts[name] = text; total += len(text)
    return dict(title=title, nodes=nodes, edges=edges, files=texts,
                stats=dict(files=len(files), nodes=len(nodes), edges=len(edges)))
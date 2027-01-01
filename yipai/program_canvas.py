"""Local graph compiler. Typed values (number/text/list/record/type) + batch ops + custom C -> C11 -> GCC.
Server templates and guarded user/AI C bodies reach GCC (no file/process calls, header whitelist, timeout).
Output protocol: one JSON array of all node values. Source map links nodes to line ranges.
Toolchain reference: C:/Program Files/RedPanda-Cpp (gcc, gdb, astyle)."""
from pathlib import Path
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import json, keyword, math, os, re, subprocess, tempfile, threading, time, webbrowser, sys
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
REDPANDA = Path('C:/Program Files/RedPanda-Cpp')
GCC = REDPANDA / 'mingw64/bin/gcc.exe'
GDB = REDPANDA / 'mingw64/bin/gdb.exe'
ASTYLE = REDPANDA / 'astyle.exe'
LOCK = threading.BoundedSemaphore(2)
PROJECT_DIR = ROOT.parent / '一拍工程'

# ---------------- operations ----------------
SCALAR = {
 '加':'a+b','减':'a-b','乘':'a*b','除':'a/b','余数':'fmod(a,b)','幂':'pow(a,b)','最小':'fmin(a,b)','最大':'fmax(a,b)',
 '大于':'a>b','小于':'a<b','相等':'a==b','不小于':'a>=b','不大于':'a<=b','同时':'a!=0 && b!=0','任一':'a!=0 || b!=0',
 '取反':'!a','绝对值':'fabs(a)','开方':'sqrt(a)','向下取整':'floor(a)','向上取整':'ceil(a)','四舍五入':'round(a)','取负':'-a',
 '限幅':'fmax(b,fmin(a,c))','求和':'sum','阶乘':'fact','最大公约数':'gcd','斐波那契':'fib','是否质数':'prime'}
ARITY = {k:(3 if k=='限幅' else 1 if k in '取反 绝对值 开方 向下取整 向上取整 四舍五入 取负 求和 阶乘 斐波那契 是否质数'.split() else 2) for k in SCALAR}
ARITY.update({'选择':3,'输入':0,'常量':0,'递推':4,'表达式':4,
 '文本':0,'列表':0,'表格':0,'结构':0,'实例':1,
 '区间':2,'等差':3,'收集':2,'组合':2,'每一个':1,'筛选':1,'添字段':1,'改字段':1,
 '取列':2,'字段':2,'第几项':2,'排序':1,'归并':2,'计数':1,'总和':1,'平均':1,'格式表':1,'拼接':2,'自定义':-1,'调用':-1})
LEAF_NUM = ('输入','常量')
CUSTOM_HEADERS = {'stdio','stdlib','string','math','ctype','time','stdint','stdbool','limits','float','assert','errno','setjmp','stddef','stdarg'}
BANNED_CALL = re.compile(r'\b(system|popen|_popen|execl|execlp|execle|execv|execvp|execve|fork|vfork|remove|rename|fopen|freopen|tmpfile|tmpnam|mkdir|_mkdir|rmdir|unlink|_unlink)\s*\(')
FORMULA_ITEM = ('每一个','筛选','添字段','改字段')
FORMULA_OPS = FORMULA_ITEM + ('归并','递推','表达式')
FIELD_OPS = ('添字段','改字段')
MAXLIST = 50000
MAXPRODUCT = 100000
HELPER = {'区间':'op_range(v0,v1)','等差':'op_arith(v0,v1,v2)','收集':'op_collect(v0,v1)','组合':'op_product(v0,v1)',
 '取列':'op_column(v0,v1)','字段':'op_field(v0,v1)','第几项':'op_index(v0,v1)','计数':'op_count(v0)',
 '总和':'op_sum(v0)','平均':'op_avg(v0)','格式表':'op_format(v0)','拼接':'op_concat(v0,v1)'}
ERR = {1:'需要数字',2:'需要文本',3:'需要集合',4:'需要记录',5:'记录缺少该字段',6:'字段已存在',7:'类型不匹配',
 8:'实例缺少字段',9:'实例多出字段',10:'序号越界或非整数',11:'步长必须为正',12:'区间过大或起止颠倒',13:'集合超过上限',
 14:'组合结果过大',15:'除数为零',16:'负数开方',17:'幂运算无效',18:'限幅下限大于上限',19:'递推轮数无效',20:'数值越界或无效',
 21:'内存超出 64MB',22:'排序字段缺失',23:'实例字段类型不符',24:'空集合无法求平均',25:'表达式无效',26:'结构定义无效',
 27:'列表元素须为数字',28:'表格须为记录集合',29:'索引须为整数',30:'归并初值须为数字',31:'集合元素是记录，请用 x.字段名',32:'排序元素类型不一致'}

def require(ok, reason):
    if not ok: raise ValueError(reason)

# ---------------- expression parser ----------------
import ast
SIGNS = {ast.Add:'+',ast.Sub:'-',ast.Mult:'*',ast.Div:'/',ast.Gt:'>',ast.GtE:'>=',ast.Lt:'<',ast.LtE:'<=',ast.Eq:'==',ast.NotEq:'!='}

def cstr(s):
    out = []
    for ch in s:
        if ch == '"': out.append('\\"')
        elif ch == '\\': out.append('\\\\')
        elif ch == '\n': out.append('\\n')
        elif ch == '\t': out.append('\\t')
        elif ch == '\r': out.append('\\r')
        elif ord(ch) < 32: out.append('\\x%02x' % ord(ch))
        else: out.append(ch)
    return '"' + ''.join(out) + '"'

def expression(text, ctx):
    require(type(text)==str and 0<len(text.strip())<=240, '缺少表达式或长度超过 240')
    try: root = ast.parse(text.strip(), mode='eval').body
    except (SyntaxError, ValueError): raise ValueError('表达式语法错误')
    names = {'scalar':('a','b','c','d'),'loop':('x','i','b','c'),'item':('x','i'),'reduce':('s','x')}[ctx]
    def emit(n):
        if isinstance(n, ast.Name) and n.id in names:
            if ctx == 'item' and n.id == 'x': return 'itemnum(x)'
            if ctx == 'item' and n.id == 'i': return '((double)(i+1))'
            if ctx == 'reduce' and n.id == 'x': return 'itemnum(x)'
            return n.id
        if isinstance(n, ast.Attribute) and ctx in ('item','reduce') and isinstance(n.value, ast.Name) and n.value.id == 'x':
            return 'neednum(field(x,' + cstr(n.attr) + '))'
        if isinstance(n, ast.Subscript) and ctx in ('item','reduce') and isinstance(n.value, ast.Name) and n.value.id == 'x' \
           and isinstance(n.slice, ast.Constant) and type(n.slice.value) is str:
            return 'neednum(field(x,' + cstr(n.slice.value) + '))'
        if isinstance(n, ast.Constant) and type(n.value) in (int,float) and abs(n.value)<=9007199254740991: return repr(float(n.value))
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub): return '(-'+emit(n.operand)+')'
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.Not): return '(!('+emit(n.operand)+'))'
        if isinstance(n, ast.BinOp) and type(n.op) in SIGNS: return '('+emit(n.left)+SIGNS[type(n.op)]+' '+emit(n.right)+')'
        if isinstance(n, ast.Compare) and len(n.ops)==1 and type(n.ops[0]) in SIGNS: return '('+emit(n.left)+SIGNS[type(n.ops[0])]+emit(n.comparators[0])+')'
        if isinstance(n, ast.BoolOp) and isinstance(n.op, (ast.And, ast.Or)):
            join = ' && ' if isinstance(n.op, ast.And) else ' || '
            return '(' + join.join('('+emit(v)+')' for v in n.values) + ')'
        if isinstance(n, ast.IfExp): return '('+emit(n.test)+'?'+emit(n.body)+':'+emit(n.orelse)+')'
        raise ValueError('表达式仅允许指定变量、x.字段、数值、四则、比较、and/or/not 与条件表达式')
    return emit(root)

# ---------------- value literals ----------------
def parse_leaf(op, value):
    if op in LEAF_NUM:
        require(type(value) in (str,int,float) and str(value).strip() and len(str(value))<=40, '请填数字')
        try: v = float(value)
        except ValueError: raise ValueError('不是数字')
        require(math.isfinite(v) and abs(v)<=9007199254740991, '数值超出范围')
        return v
    if op == '文本':
        require(type(value)==str and len(value)<=2000, '文本不超过 2000 字')
        return value
    require(type(value)==str and 0<len(value.strip())<=200000, '缺少 JSON 数据')
    try: data = json.loads(value)
    except json.JSONDecodeError:
        if op == '列表':
            parts = [p.strip() for p in re.split('[,，]', value) if p.strip()]
            require(0<len(parts)<=MAXLIST, '列表为空或超过 %d 项' % MAXLIST)
            try: data = [float(p) for p in parts]
            except ValueError: raise ValueError('列表请用 JSON 数组或逗号分隔的数字')
        else: raise ValueError('JSON 格式错误')
    if op == '列表':
        require(type(data)==list and len(data)<=MAXLIST, '列表须为数组且不超过 %d 项' % MAXLIST)
        require(all(type(x) in (int,float,str) for x in data), '列表元素须为数字或文本')
    elif op == '表格':
        require(type(data)==list and len(data)<=MAXLIST, '表格须为数组且不超过 %d 行' % MAXLIST)
        require(all(type(x)==dict and x for x in data), '表格每行须为非空对象')
        keys = list(data[0].keys()) if data else []
        require(all(list(x.keys())==keys for x in data), '表格各行字段须一致')
        require(all(type(k)==str and 0<len(k)<=60 for k in keys), '字段名须为不超过 60 字的文本')
    elif op == '结构':
        require(type(data)==dict and 0<len(data)<=40, '结构须为对象，1–40 个字段')
        require(all(type(k)==str and 0<len(k)<=60 for k in data), '字段名须为文本')
        require(all(v in ('数字','文本','num','text') for v in data.values()), '字段类型只支持 数字 或 文本')
    elif op == '实例':
        require(type(data)==dict and data, '实例须为非空 JSON 对象')
        require(all(type(k)==str and type(v) in (int,float,str) for k,v in data.items()), '实例字段值须为数字或文本')
    return data

def val_c(v):
    if type(v) in (int,float):
        require(math.isfinite(v) and abs(v)<=9007199254740991, '数值超出范围')
        return 'vnum(%s)' % repr(float(v))
    if type(v) is str: return 'vtext(%s)' % cstr(v)
    if type(v) is list:
        if not v: return 'vlist(0,0)'
        return 'vlist((Val[]){%s},%d)' % (','.join(val_c(x) for x in v), len(v))
    if type(v) is dict:
        if not v: return 'vrecord(0,0,0)'
        ks = ','.join(cstr(k) for k in v)
        fs = ','.join(val_c(x) for x in v.values())
        return 'vrecord((const char*[]){%s},(Val[]){%s},%d)' % (ks, fs, len(v))
    raise ValueError('不支持的数据')

def type_c(data):
    ks = ','.join(cstr(k) for k in data)
    ds = ','.join(cstr('数字' if v in ('数字','num') else '文本') for v in data.values())
    return 'vtype((const char*[]){%s},(const char*[]){%s},%d)' % (ks, ds, len(data))

# ---------------- structured steps (custom node) ----------------
# 自定义节点不再只是一坨 C 字符串：steps 是一串有 id、中文说明、语义类型的步骤，
# 后端确定性翻译成 C11；每步在生成的源码里留一行中文注释，打开源码就能读懂思路。
STEP_KINDS = ('取输入', '声明', '遍历', '条件', '赋值', '添字段', '追加', '调用', '返回')
STEP_TYPES = {'数字': 'double', '文本': 'const char *', '列表': 'Val', '记录': 'Val'}
STEP_FN = {'abs': 'fabs', 'sqrt': 'sqrt', 'floor': 'floor', 'ceil': 'ceil',
           'round': 'round', 'pow': 'pow', 'min': 'fmin', 'max': 'fmax', 'len': 'ylen'}
IDENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,39}$')
RESERVED = {'a', 'na', 'if', 'else', 'for', 'while', 'return', 'int', 'double', 'float',
            'char', 'void', 'const', 'struct', 'Val', 'Buf', 'break', 'continue', 'sizeof'} | set(keyword.kwlist) | {'True', 'False', 'None'}


def yname(v, tag):
    require(type(v) is str and IDENT.match(v) and v not in RESERVED, tag + '：变量名须字母开头、不用保留字')
    return v


def step_expr(text, env, tag='表达式', val_as_num=True):
    """步骤里的表达式。val_as_num=True 时 Val 变量按 itemnum(x) 取数；False 时原样返回 Val。"""
    require(type(text) is str and 0 < len(text.strip()) <= 240, tag + '：缺少表达式或超过 240 字')
    try:
        root = ast.parse(text.strip(), mode='eval').body
    except (SyntaxError, ValueError):
        raise ValueError(tag + '：表达式语法错误')

    def emit(n):
        if isinstance(n, ast.Name):
            require(n.id in env, tag + '：变量 ' + n.id + ' 尚未声明')
            t = env[n.id]
            if t != '数字' and val_as_num:
                return 'itemnum(%s)' % n.id
            return n.id
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id in env:
            return 'neednum(field(%s,%s))' % (n.value.id, cstr(n.attr))
        if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Name) and n.value.id in env \
           and isinstance(n.slice, ast.Constant) and type(n.slice.value) is str:
            return 'neednum(field(%s,%s))' % (n.value.id, cstr(n.slice.value))
        if isinstance(n, ast.Constant) and type(n.value) in (int, float) and abs(n.value) <= 9007199254740991:
            return repr(float(n.value))
        if isinstance(n, ast.Constant) and type(n.value) is str:
            return cstr(n.value)
        if isinstance(n, ast.List) and not n.elts:
            return 'vlist(0,0)'
        if isinstance(n, ast.Dict) and not n.keys:
            return 'vrecord(0,0,0)'
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub):
            return '(-' + emit(n.operand) + ')'
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.Not):
            return '(!(' + emit(n.operand) + '))'
        if isinstance(n, ast.BinOp) and type(n.op) in SIGNS:
            return '(' + emit(n.left) + SIGNS[type(n.op)] + ' ' + emit(n.right) + ')'
        if isinstance(n, ast.Compare) and len(n.ops) == 1 and type(n.ops[0]) in SIGNS:
            return '(' + emit(n.left) + SIGNS[type(n.ops[0])] + emit(n.comparators[0]) + ')'
        if isinstance(n, ast.BoolOp) and isinstance(n.op, (ast.And, ast.Or)):
            join = ' && ' if isinstance(n.op, ast.And) else ' || '
            return '(' + join.join('(' + emit(v) + ')' for v in n.values) + ')'
        if isinstance(n, ast.IfExp):
            return '(' + emit(n.test) + '?' + emit(n.body) + ':' + emit(n.orelse) + ')'
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in STEP_FN:
            require(n.args and not n.keywords, tag + '：函数参数错误')
            if n.func.id == 'len':
                return 'ylen(' + step_expr(ast.unparse(n.args[0]), env, tag, False) + ')' if len(n.args) == 1 \
                    else 'ylen(' + ','.join(step_expr(ast.unparse(x), env, tag, False) for x in n.args) + ')'
            return STEP_FN[n.func.id] + '(' + ','.join(emit(x) for x in n.args) + ')'
        raise ValueError(tag + '：只认变量、x.字段、数字/文本、空列表[]、空记录{}、四则、比较、and/or/not、条件式和 '
                         + '、'.join(STEP_FN) + ' 这些函数')
    return emit(root)


def steps_to_c(steps, nin, idx, env=None, depth=0, fnmap=None):
    """校验步骤并翻译成 C 语句块。env 为可见变量；fnmap 为可调用的用户函数 id→参数个数；返回 (c_code, has_return)。"""
    require(type(steps) is list and 0 < len(steps) <= 40, f'第{idx}项：步骤须为 1–40 条')
    require(depth <= 4, f'第{idx}项：步骤嵌套超过 4 层')
    env = {} if env is None else dict(env)
    pad = '    ' * (depth + 1)
    out = []
    has_return = False
    for j, s in enumerate(steps):
        tag = f'第{idx}项第{j+1}步'
        require(type(s) is dict, tag + '：格式错误')
        kind = s.get('kind')
        require(kind in STEP_KINDS, tag + '：未知步骤类型')
        desc = s.get('desc', '')
        require(type(desc) is str and 0 < len(desc.strip()) <= 120, tag + '：必须写一句中文说明（≤120 字）')
        sid = s.get('id', str(j + 1))
        require(type(sid) is str and 0 < len(sid) <= 40, tag + '：步骤 id 格式错误')
        out.append(pad + '/* %s %s */' % (sid, desc.strip()))
        if kind == '取输入':
            k = s.get('in')
            require(type(k) is int and 0 <= k < nin, tag + '：输入序号超出范围')
            as_ = yname(s.get('as'), tag)
            out.append(pad + 'Val %s = ARG(%d);' % (as_, k))
            env[as_] = 'Val'
        elif kind == '声明':
            as_ = yname(s.get('as'), tag)
            t = s.get('type')
            require(t in STEP_TYPES, tag + '：类型须为 数字/文本/列表/记录')
            out.append(pad + '%s %s = %s;' % (STEP_TYPES[t], as_, step_expr(s.get('expr'), env, tag)))
            env[as_] = t
        elif kind == '遍历':
            src = s.get('from')
            require(type(src) is str and src in env, tag + '：集合变量 ' + str(src) + ' 尚未声明')
            as_ = yname(s.get('as'), tag)
            iv = yname(s.get('idx') or 'i', tag)
            require(type(s.get('body')) is list and s['body'], tag + '：遍历需要至少一条步骤')
            inner, inner_ret = steps_to_c(s['body'], nin, idx, {**env, as_: 'Val', iv: '数字'}, depth + 1, fnmap)
            out.append(pad + 'for (int %s = 0; %s < %s.n; %s++) {' % (iv, iv, src, iv))
            out.append(pad + '    Val %s = %s.items[%s];' % (as_, src, iv))
            out.append(inner)
            out.append(pad + '}')
            has_return = has_return or inner_ret
        elif kind == '条件':
            cond = step_expr(s.get('cond'), env, tag + ' 条件')
            require(type(s.get('body')) is list and s['body'], tag + '：条件需要至少一条步骤')
            inner, inner_ret = steps_to_c(s['body'], nin, idx, env, depth + 1, fnmap)
            out.append(pad + 'if (' + cond + ') {')
            out.append(inner)
            alt = s.get('else')
            if alt:
                require(type(alt) is list and alt, tag + '：否则分支为空')
                other, other_ret = steps_to_c(alt, nin, idx, env, depth + 1, fnmap)
                out.append(pad + '} else {')
                out.append(other)
                has_return = has_return or other_ret
            out.append(pad + '}')
            has_return = has_return or inner_ret
        elif kind == '赋值':
            to = s.get('to')
            require(type(to) is str and to in env, tag + '：变量 ' + str(to) + ' 尚未声明')
            out.append(pad + '%s = %s;' % (to, step_expr(s.get('expr'), env, tag)))
        elif kind == '添字段':
            to = s.get('to')
            require(type(to) is str and to in env, tag + '：记录变量 ' + str(to) + ' 尚未声明')
            f = s.get('field')
            require(type(f) is str and 0 < len(f.strip()) <= 60, tag + '：请填写字段名')
            out.append(pad + '%s = setfield(%s, %s, %s);' % (to, to, cstr(f.strip()), step_expr(s.get('expr'), env, tag)))
        elif kind == '追加':
            to = s.get('to')
            require(type(to) is str and to in env, tag + '：列表变量 ' + str(to) + ' 尚未声明')
            raw = s.get('expr')
            require(type(raw) is str and 0 < len(raw.strip()) <= 240, tag + '：缺少要追加的内容')
            try: node = ast.parse(raw.strip(), mode='eval').body
            except (SyntaxError, ValueError): raise ValueError(tag + '：追加内容的表达式语法错误')
            if isinstance(node, ast.Name) and node.id in env and env[node.id] in ('Val', '列表', '记录'):
                val = node.id
            elif isinstance(node, ast.Name) and node.id in env and env[node.id] == '文本':
                val = 'vtext(%s)' % node.id
            elif isinstance(node, ast.Constant) and type(node.value) is str:
                val = 'vtext(%s)' % cstr(node.value)
            else:
                val = 'vnum(%s)' % step_expr(raw, env, tag)
            out.append(pad + '%s = appendval(%s, %s);' % (to, to, val))
        elif kind == '调用':
            fid = s.get('fn')
            require(type(fid) is str and (fnmap is None or fid in fnmap),
                    tag + '：函数 ' + str(fid) + ' 不存在或未登记')
            args = s.get('args')
            require(type(args) is list and len(args) <= 8, tag + '：调用参数须为 0–8 个变量名')
            if fnmap is not None:
                require(len(args) == fnmap[fid], tag + '：函数 ' + fid + ' 需要 ' + str(fnmap[fid]) + ' 个参数')
            vals = []
            for q in args:
                require(type(q) is str and q in env, tag + '：参数变量 ' + str(q) + ' 尚未声明')
                vals.append(q if env[q] in ('Val', '列表', '记录') else
                            ('vtext(%s)' % q if env[q] == '文本' else 'vnum(%s)' % q))
            as_ = yname(s.get('as'), tag)
            arr = ('(Val[]){%s}' % ','.join(vals)) if vals else '0'
            out.append(pad + 'Val %s = uf_%s(%s, %d);' % (as_, fid, arr, len(vals)))
            env[as_] = 'Val'
        elif kind == '返回':
            rt = s.get('type') or '数字'
            require(rt in STEP_TYPES, tag + '：返回类型须为 数字/文本/列表/记录')
            val = step_expr(s.get('expr'), env, tag, val_as_num=(rt == '数字'))
            wrap = {'数字': 'vnum(%s)', '文本': 'vtext(%s)', '列表': '(%s)', '记录': '(%s)'}[rt] % val
            out.append(pad + 'return ' + wrap + ';')
            has_return = True
    return '\n'.join(out), has_return


def parse_steps(r, nin, idx, fnmap=None):
    raw = r.get('steps')
    require(type(raw) is str and 0 < len(raw.strip()) <= 200000, f'第{idx}项：步骤数据格式错误')
    try:
        steps = json.loads(raw)
    except json.JSONDecodeError:
        raise ValueError(f'第{idx}项：步骤不是合法 JSON')
    code, has_return = steps_to_c(steps, nin, idx, fnmap=fnmap)
    return steps, code, has_return


# ---------------- validation ----------------
def check_custom(r, idx, nin=0, fnmap=None):
    steps = r.get('steps')
    if steps is not None and str(steps).strip():
        steps, code, has_return = parse_steps(r, nin, idx, fnmap)
        require(has_return, f'第{idx}项：步骤里需要一条「返回」步骤，或末尾补上')
        r['_steps_c'] = code
        return
    code = r.get('code')
    require(type(code)==str and 0<len(code.strip())<=20000, f'第{idx}项：自定义节点需要步骤或 C 函数体（不超过 20000 字）')
    require(re.search(r'\breturn\b', code), f'第{idx}项：自定义函数体必须 return 一个 Val')
    require(not re.search(r'^\s*#', code, re.M), f'第{idx}项：# 指令请放 headers 字段，不要写进函数体')
    m = BANNED_CALL.search(code)
    require(not m, '第%d项：自定义代码禁止文件与进程操作（%s），纯计算算法不受限' % (idx, m.group(1) if m else ''))
    h = r.get('headers') or ''
    require(type(h)==str and len(h)<=2000, f'第{idx}项：headers 过长')
    for line in h.splitlines():
        line = line.strip()
        if not line: continue
        mm = re.fullmatch(r'#include\s*<(\w+)\.h>', line)
        require(bool(mm) and mm.group(1) in CUSTOM_HEADERS, f'第{idx}项：headers 仅允许白名单标准头，如 #include <ctype.h>')

# ---------------- user functions (菜谱本) ----------------
# 函数库存的是「定义即调用」的自定义算法：有名字、有参数、有步骤，
# 编译成 uf_<id> 的 C 函数，可被任意节点用 op=调用 或任意步骤用 kind=调用 复用。
# 函数之间可以互相调用，但不允许成环（递归），编译期拓扑排序 + 环检测。
FN_ID = re.compile(r'^[A-Za-z][A-Za-z0-9_]{0,39}$')


def fn_defs(funcs):
    """校验函数库结构，返回 {id: {name, params, steps, desc}}。funcs 可为 None/空。"""
    require(funcs is None or type(funcs) is dict, '函数库格式错误')
    funcs = funcs or {}
    require(len(funcs) <= 40, '函数库最多 40 个函数')
    out = {}
    for fid, f in funcs.items():
        require(type(fid) is str and FN_ID.match(fid), '函数 id 须字母开头、1–40 位字母数字下划线')
        require(type(f) is dict, '函数 ' + fid + ' 格式错误')
        nm = f.get('name')
        require(type(nm) is str and 0 < len(nm.strip()) <= 60, '函数 ' + fid + ' 请写名称')
        params = f.get('params')
        require(type(params) is list and len(params) <= 8 and all(type(p) is str and p.strip() for p in params),
                '函数 ' + fid + ' 参数须为 0–8 个变量名')
        for p in params:
            yname(p, '函数 ' + fid + ' 参数')
        require(len(set(params)) == len(params), '函数 ' + fid + ' 参数名重复')
        raw = f.get('steps')
        require(type(raw) is str and 0 < len(raw.strip()) <= 200000, '函数 ' + fid + ' 步骤数据错误')
        try:
            steps = json.loads(raw)
        except json.JSONDecodeError:
            raise ValueError('函数 ' + fid + ' 步骤不是合法 JSON')
        require(type(steps) is list and 0 <= len(steps) <= 40, '函数 ' + fid + ' 步骤须 0–40 条（空壳用 fn_step_add 逐步搭）')
        out[fid] = {'name': nm.strip(), 'params': params, 'steps': steps,
                    'desc': str(f.get('desc') or '')[:200]}
    return out


def fn_calls(steps):
    """递归收集步骤里 kind=调用 的函数 id。"""
    got = []
    for s in steps:
        if type(s) is dict and s.get('kind') == '调用' and type(s.get('fn')) is str:
            got.append(s['fn'])
        for k in ('body', 'else'):
            if type(s) is dict and type(s.get(k)) is list:
                got.extend(fn_calls(s[k]))
    return got


def compile_funcs(funcs, allow_incomplete=False):
    """校验并编译整个函数库。返回 (c_code, fnmap)。fnmap = id→参数个数。
    allow_incomplete=True 时只做结构与环检测，允许函数还缺步骤/返回（搭步骤的中间态）。"""
    defs = fn_defs(funcs)
    fnmap = {fid: len(f['params']) for fid, f in defs.items()}
    # 引用存在性 + 参数个数在 steps_to_c 里校验；这里先做环检测（拓扑序）
    edges = {fid: [c for c in fn_calls(f['steps']) if c in defs] for fid, f in defs.items()}
    order, state = [], {}
    def visit(fid):
        st = state.get(fid, 0)
        require(st != 1, '函数互相调用成环：' + fid + '（递归暂不支持，请改用递推/遍历步骤）')
        if st == 2: return
        state[fid] = 1
        for c in edges[fid]: visit(c)
        state[fid] = 2
        order.append(fid)
    for fid in defs: visit(fid)
    if not defs: return '', fnmap
    lines = ['/* ========== 用户函数库（可复用自定义操作） ========== */']
    for fid in order:
        f = defs[fid]
        if allow_incomplete:
            continue
        env0 = {p: 'Val' for p in f['params']}
        require(f['steps'], '函数 ' + fid + ' 还没有步骤（用 fn_step_add 补上）')
        code, has_return = steps_to_c(f['steps'], len(f['params']), '函数 ' + f['name'], env0, fnmap=fnmap)
        require(has_return, '函数 ' + fid + ' 需要一条「返回」步骤')
        lines.append('/* 函数 %s : %s%s */' % (fid, f['name'], ' · ' + f['desc'] if f['desc'] else ''))
        lines.append('static Val uf_%s(Val *a, int na) { /*FB%s*/' % (fid, fid))
        for p in f['params']:
            lines.append('    Val %s = a[%d];' % (p, f['params'].index(p)))
        lines.append(code)
        lines.append('} /*FE%s*/' % fid)
    return '\n'.join(lines) + '\n', fnmap


def plan(rows, allow_blank=False, fnmap=None):
    require(type(rows)==list and 0<len(rows)<=160, '需要 1–160 个计算节点')
    for i, r in enumerate(rows):
        require(type(r)==dict and type(r.get('op'))==str and r['op'] in ARITY, f'第{i+1}项：未知操作')
        k = r['op']
        args = r.get('args')
        if k == '自定义':
            require(type(args)==list and len(args)<=8 and all(type(x)==int and 0<=x<i for x in args), f'第{i+1}项：自定义输入须为 0–8 个前序节点')
            check_custom(r, i+1, len(args), fnmap)
        elif k == '调用':
            fid = r.get('fn')
            require(type(fid) is str and fnmap is not None and fid in fnmap, f'第{i+1}项：调用的函数 {fid} 不存在')
            require(type(args)==list and len(args)==fnmap[fid] and all(type(x)==int and 0<=x<i for x in args),
                    f'第{i+1}项：函数 {fid} 需要 {fnmap[fid]} 个前序输入')
        else:
            require(type(args)==list and len(args)==ARITY[k] and all(type(x)==int and 0<=x<i for x in args), f'第{i+1}项：参数数量不对、依赖缺失或存在回环')
        require(type(r.get('name'))==str and 0<len(r['name'].strip())<=150, f'第{i+1}项：请写简短名称')
        if k in FORMULA_OPS:
            expression(r.get('formula'), 'loop' if k=='递推' else 'scalar' if k=='表达式' else 'reduce' if k=='归并' else 'item')
        if k in FIELD_OPS:
            require(type(r.get('field'))==str and 0<len(r['field'].strip())<=60, f'第{i+1}项：请填写字段名')
        if k == '排序' and r.get('field'):
            require(type(r['field'])==str and len(r['field'])<=60, f'第{i+1}项：字段名过长')
        if (not args and k != '自定义') or k == '实例':
            v = r.get('value')
            if allow_blank and v in (None,''): continue
            try: parse_leaf(k, v)
            except ValueError as e: raise ValueError(f'第{i+1}项：{e}')
    return rows

# ---------------- C runtime ----------------
RUNTIME = r'''#include <stdio.h>
#include <math.h>
#include <string.h>
#include <stdlib.h>
#include <setjmp.h>

typedef struct Val Val;
struct Val { int kind; double num; const char *text; Val *items; int n; const char **keys; Val *fields; int nf; };
/* kind: 0 number, 1 text, 2 list, 3 record, 4 type */

static unsigned char heap[64*1024*1024];
static size_t used = 0;
static jmp_buf jb;
static int err_step = 0, err_code = 0;

static void fail(int code) { err_code = code; longjmp(jb, 1); }
static void *alloc(size_t n) {
    n = (n + 15) & ~(size_t)15;
    if (used + n > sizeof heap) fail(21);
    void *p = heap + used; used += n; return p;
}
static char *dupstr(const char *s) { size_t n = strlen(s) + 1; char *p = alloc(n); memcpy(p, s, n); return p; }

static Val vnum(double x) { Val v; memset(&v,0,sizeof v); v.kind = 0; v.num = x; return v; }
static Val vtext(const char *s) { Val v; memset(&v,0,sizeof v); v.kind = 1; v.text = dupstr(s); return v; }
static Val vlist_own(Val *items, int n) { Val v; memset(&v,0,sizeof v); v.kind = 2; v.items = items; v.n = n; return v; }
static Val vlist(const Val *items, int n) {
    Val *p = alloc((size_t)n * sizeof(Val));
    if (n) memcpy(p, items, (size_t)n * sizeof(Val));
    return vlist_own(p, n);
}
static Val vrecord_own(const char **keys, Val *fields, int nf) { Val v; memset(&v,0,sizeof v); v.kind = 3; v.keys = keys; v.fields = fields; v.nf = nf; return v; }
static Val vrecord(const char **keys, const Val *fields, int nf) {
    const char **k = alloc((size_t)nf * sizeof(char*));
    Val *f = alloc((size_t)nf * sizeof(Val));
    for (int i = 0; i < nf; i++) { k[i] = dupstr(keys[i]); f[i] = fields[i]; }
    return vrecord_own(k, f, nf);
}
static Val vtype(const char **keys, const char **descs, int nf) {
    const char **k = alloc((size_t)nf * sizeof(char*));
    Val *f = alloc((size_t)nf * sizeof(Val));
    for (int i = 0; i < nf; i++) { k[i] = dupstr(keys[i]); f[i] = vtext(descs[i]); }
    Val v; memset(&v,0,sizeof v); v.kind = 4; v.keys = k; v.fields = f; v.nf = nf; return v;
}
static double neednum(Val v) { if (v.kind != 0) fail(1); if (!isfinite(v.num)) fail(20); return v.num; }
static const char *needtext(Val v) { if (v.kind != 1) fail(2); return v.text; }
static Val needlist(Val v) { if (v.kind != 2) fail(3); return v; }
static double itemnum(Val x) { if (x.kind == 0) return neednum(x); fail(31); return 0; }
static int haskey(Val r, const char *key) { for (int i = 0; i < r.nf; i++) if (strcmp(r.keys[i], key) == 0) return i; return -1; }
static Val field(Val r, const char *key) {
    if (r.kind != 3) fail(4);
    int i = haskey(r, key);
    if (i < 0) fail(5);
    return r.fields[i];
}

/* 结构化步骤使用的辅助函数：只产出新值，不改原对象（arena 语义）。 */
static Val setfield(Val r, const char *key, Val v) {
    if (r.kind != 3) fail(4);
    int at = haskey(r, key), nf = r.nf + (at < 0 ? 1 : 0);
    if (nf > 40) fail(21);
    const char **k = alloc((size_t)nf * sizeof(char*));
    Val *f = alloc((size_t)nf * sizeof(Val));
    for (int i = 0; i < r.nf; i++) { k[i] = r.keys[i]; f[i] = r.fields[i]; }
    if (at < 0) { k[r.nf] = dupstr(key); f[r.nf] = v; }
    else f[at] = v;
    return vrecord_own(k, f, nf);
}
static Val appendval(Val l, Val v) {
    if (l.kind != 2) fail(3);
    if (l.n >= 50000) fail(13);
    Val *p = alloc((size_t)(l.n + 1) * sizeof(Val));
    if (l.n) memcpy(p, l.items, (size_t)l.n * sizeof(Val));
    p[l.n] = v;
    return vlist_own(p, l.n + 1);
}
static double ylen(Val x) { if (x.kind == 2) return x.n; if (x.kind == 3) return x.nf; if (x.kind == 1) return (double)strlen(x.text); fail(3); return 0; }

/* 自定义节点函数体约定：参数为 Val *a, int na。以下宏取第 k 个输入（从 0 起）。 */
#define ARG(k) (a[(k)])
#define NUM(k) neednum(a[(k)])
#define TEXT(k) needtext(a[(k)])
#define LIST(k) needlist(a[(k)])

typedef struct { char *p; size_t n, cap; } Buf;
static void bput(Buf *b, const char *s, size_t n) {
    if (b->n + n + 1 > b->cap) {
        size_t cap = (b->n + n + 1) * 2;
        char *p = realloc(b->p, cap);
        if (!p) fail(21);
        b->p = p; b->cap = cap;
    }
    memcpy(b->p + b->n, s, n); b->n += n; b->p[b->n] = 0;
}
static void bstr(Buf *b, const char *s) { bput(b, s, strlen(s)); }
static void jstr(Buf *b, const char *s) {
    bstr(b, "\"");
    for (const unsigned char *p = (const unsigned char*)s; *p; p++) {
        if (*p == '"' || *p == '\\') { char e[3] = {'\\', (char)*p, 0}; bstr(b, e); }
        else if (*p < 32) { char e[8]; snprintf(e, sizeof e, "\\u%04x", *p); bstr(b, e); }
        else { char c[2] = {(char)*p, 0}; bstr(b, c); }
    }
    bstr(b, "\"");
}
static void jnum(Buf *b, double x) { char t[64]; snprintf(t, sizeof t, "%.17g", x); bstr(b, t); }
static void jval(Buf *b, Val v) {
    if (v.kind == 0) { if (!isfinite(v.num)) fail(20); jnum(b, v.num); }
    else if (v.kind == 1) jstr(b, v.text);
    else if (v.kind == 2) {
        bstr(b, "[");
        for (int i = 0; i < v.n; i++) { if (i) bstr(b, ","); jval(b, v.items[i]); }
        bstr(b, "]");
    } else {
        bstr(b, "{");
        for (int i = 0; i < v.nf; i++) { if (i) bstr(b, ","); jstr(b, v.keys[i]); bstr(b, ":"); jval(b, v.fields[i]); }
        bstr(b, "}");
    }
}
static void show(Buf *b, Val v) {
    if (v.kind == 0) { char t[64]; snprintf(t, sizeof t, "%.15g", v.num); bstr(b, t); }
    else if (v.kind == 1) bstr(b, v.text);
    else jval(b, v);
}

static const char *sort_key = 0;
static int sort_desc = 0;
static int cmp_val(const void *pa, const void *pb) {
    Val a = *(const Val*)pa, b = *(const Val*)pb;
    if (sort_key) { a = field(a, sort_key); b = field(b, sort_key); }
    int c;
    if (a.kind == 0 && b.kind == 0) c = (a.num > b.num) - (a.num < b.num);
    else if (a.kind == 1 && b.kind == 1) c = strcmp(a.text, b.text);
    else { fail(32); c = 0; }
    return sort_desc ? -c : c;
}
static void msort(Val *a, Val *tmp, int n) {
    if (n < 2) return;
    int m = n / 2;
    msort(a, tmp, m); msort(a + m, tmp, n - m);
    int i = 0, j = m, k = 0;
    while (i < m && j < n) tmp[k++] = (cmp_val(&a[j], &a[i]) < 0) ? a[j++] : a[i++];
    while (i < m) tmp[k++] = a[i++];
    while (j < n) tmp[k++] = a[j++];
    memcpy(a, tmp, (size_t)n * sizeof(Val));
}
static Val op_sort(Val l, const char *key, int desc) {
    Val L = needlist(l);
    Val *out = alloc((size_t)L.n * sizeof(Val));
    if (L.n) memcpy(out, L.items, (size_t)L.n * sizeof(Val));
    sort_key = key; sort_desc = desc;
    Val *tmp = alloc((size_t)L.n * sizeof(Val));
    msort(out, tmp, L.n);
    return vlist_own(out, L.n);
}
static Val op_collect(Val a, Val b) {
    int na = a.kind == 2 ? a.n : 1, nb = b.kind == 2 ? b.n : 1;
    if (na + nb > 50000) fail(13);
    Val *out = alloc((size_t)(na + nb) * sizeof(Val));
    int k = 0;
    if (a.kind == 2) for (int i = 0; i < a.n; i++) out[k++] = a.items[i]; else out[k++] = a;
    if (b.kind == 2) for (int i = 0; i < b.n; i++) out[k++] = b.items[i]; else out[k++] = b;
    return vlist_own(out, k);
}
static Val op_product(Val a, Val b) {
    Val A = needlist(a), B = needlist(b);
    long total = (long)A.n * B.n;
    if (total > 100000) fail(14);
    Val *out = alloc((size_t)total * sizeof(Val));
    int k = 0;
    for (int i = 0; i < A.n; i++) for (int j = 0; j < B.n; j++) {
        const char **keys = alloc(2 * sizeof(char*)); keys[0] = "甲"; keys[1] = "乙";
        Val *fs = alloc(2 * sizeof(Val)); fs[0] = A.items[i]; fs[1] = B.items[j];
        out[k++] = vrecord_own(keys, fs, 2);
    }
    return vlist_own(out, k);
}
static Val op_field(Val r, Val k) { return field(r, needtext(k)); }
static Val op_column(Val l, Val k) {
    Val L = needlist(l); const char *key = needtext(k);
    Val *out = alloc((size_t)L.n * sizeof(Val));
    for (int i = 0; i < L.n; i++) out[i] = field(L.items[i], key);
    return vlist_own(out, L.n);
}
static Val op_index(Val l, Val k) {
    Val L = needlist(l); double idx = neednum(k);
    if (idx < 1 || idx > L.n || idx != trunc(idx)) fail(10);
    return L.items[(int)idx - 1];
}
static Val op_count(Val l) { return vnum(needlist(l).n); }
static Val op_sum(Val l) { Val L = needlist(l); double s = 0; for (int i = 0; i < L.n; i++) { s += neednum(L.items[i]); if (!isfinite(s)) fail(20); } return vnum(s); }
static Val op_avg(Val l) { Val L = needlist(l); if (!L.n) fail(24); double s = 0; for (int i = 0; i < L.n; i++) { s += neednum(L.items[i]); if (!isfinite(s)) fail(20); } return vnum(s / L.n); }
static Val op_range(Val a, Val b) {
    double lo = neednum(a), hi = neednum(b);
    if (lo != trunc(lo) || hi != trunc(hi) || hi < lo || hi - lo + 1 > 50000) fail(12);
    int n = (int)(hi - lo + 1);
    Val *out = alloc((size_t)n * sizeof(Val));
    for (int i = 0; i < n; i++) out[i] = vnum(lo + i);
    return vlist_own(out, n);
}
static Val op_arith(Val a, Val b, Val s) {
    double lo = neednum(a), hi = neednum(b), step = neednum(s);
    if (step <= 0) fail(11);
    if (hi < lo) fail(12);
    long n = (long)floor((hi - lo) / step) + 1;
    if (n > 50000) fail(12);
    Val *out = alloc((size_t)n * sizeof(Val));
    for (long i = 0; i < n; i++) out[i] = vnum(lo + (double)i * step);
    return vlist_own(out, (int)n);
}
static Val op_concat(Val a, Val b) { Buf buf = {0}; show(&buf, a); show(&buf, b); Val v = vtext(buf.p ? buf.p : ""); free(buf.p); return v; }
static Val op_format(Val l) {
    Val L = needlist(l);
    Buf buf = {0};
    if (L.n == 0) bstr(&buf, "(空集合)");
    else if (L.items[0].kind == 3) {
        Val first = L.items[0];
        for (int j = 0; j < first.nf; j++) { if (j) bstr(&buf, "\t"); bstr(&buf, first.keys[j]); }
        bstr(&buf, "\n");
        for (int i = 0; i < L.n; i++) {
            Val row = L.items[i];
            if (row.kind != 3) fail(28);
            for (int j = 0; j < first.nf; j++) { if (j) bstr(&buf, "\t"); show(&buf, field(row, first.keys[j])); }
            bstr(&buf, "\n");
        }
    } else {
        for (int i = 0; i < L.n; i++) { show(&buf, L.items[i]); bstr(&buf, "\n"); }
    }
    Val v = vtext(buf.p ? buf.p : ""); free(buf.p); return v;
}
static Val op_instance(Val t, Val data) {
    if (t.kind != 4) fail(26);
    if (data.kind != 3) fail(26);
    for (int i = 0; i < t.nf; i++) {
        int j = haskey(data, t.keys[i]);
        if (j < 0) fail(8);
        Val fv = data.fields[j];
        if (strcmp(t.fields[i].text, "数字") == 0) { if (fv.kind != 0) fail(23); }
        else { if (fv.kind != 1) fail(23); }
    }
    for (int i = 0; i < data.nf; i++) if (haskey(t, data.keys[i]) < 0) fail(9);
    return data;
}
'''

# ---------------- step codegen ----------------
def body(k, formula):
    if k == '递推':
        rhs = expression(formula, 'loop')
        return ('if(d<0 || d>100000 || d!=trunc(d)) fail(19);\n'
                '    double x=a; for(int i=1;i<=(int)d;i++){x='+rhs+'; if(!isfinite(x)) fail(20);} return vnum(x);')
    if k == '表达式':
        return 'return vnum('+expression(formula,'scalar')+');'
    if k in ('求和','阶乘','斐波那契','是否质数','最大公约数'):
        limit = {'阶乘':18,'斐波那契':78,'求和':10000000,'是否质数':1000000000,'最大公约数':1000000000}[k]
        start = f'if(a<0 || a>{limit} || trunc(a)!=a) fail(20);\n    '
        bodies = {
          '求和':'return vnum(a*(a+1)/2);',
          '阶乘':'double f=1; for(int i=2;i<=(int)a;i++) f*=i; return vnum(f);',
          '斐波那契':'double x=0,y=1; for(int i=0;i<(int)a;i++){double t=x+y;x=y;y=t;} return vnum(x);',
          '是否质数':'if(a<2) return vnum(0); for(int i=2;(double)i*i<=a;i++) if(fmod(a,i)==0) return vnum(0); return vnum(1);',
          '最大公约数':'if(b<0 || b>1000000000 || trunc(b)!=b || (a==0 && b==0)) fail(20); while(b!=0){double t=fmod(a,b);a=b;b=t;} return vnum(a);'}
        return start + bodies[k]
    guards = {'除':('b==0',15),'余数':('b==0',15),'限幅':('b>c',18),'开方':('a<0',16),'幂':('(a==0 && b<0) || (a<0 && trunc(b)!=b)',17)}
    g = 'if('+guards[k][0]+') fail('+str(guards[k][1])+');\n    ' if k in guards else ''
    return g + 'return vnum('+SCALAR[k]+');'

def formula_body(k, r):
    if k == '每一个':
        f = expression(r['formula'], 'item')
        return ('    Val L = needlist(v0);\n'
                '    Val *out = alloc((size_t)L.n * sizeof(Val));\n'
                '    for (int i = 0; i < L.n; i++) { Val x = L.items[i]; double rr = '+f+'; if (!isfinite(rr)) fail(20); out[i] = vnum(rr); }\n'
                '    return vlist_own(out, L.n);')
    if k == '筛选':
        f = expression(r['formula'], 'item')
        return ('    Val L = needlist(v0);\n'
                '    Val *out = alloc((size_t)L.n * sizeof(Val));\n'
                '    int m = 0;\n'
                '    for (int i = 0; i < L.n; i++) { Val x = L.items[i]; if ('+f+') out[m++] = x; }\n'
                '    return vlist_own(out, m);')
    if k in FIELD_OPS:
        f = expression(r['formula'], 'item'); F = cstr(r['field']); add = (k == '添字段')
        check = 'if (at >= 0) fail(6);' if add else 'if (at < 0) fail(5);'
        nf = 'x.nf + 1' if add else 'x.nf'
        assign = 'keys[x.nf] = '+F+'; fs[x.nf] = vnum(rr);' if add else 'fs[at] = vnum(rr);'
        return ('    Val L = needlist(v0);\n'
                '    Val *out = alloc((size_t)L.n * sizeof(Val));\n'
                '    for (int i = 0; i < L.n; i++) {\n'
                '        Val x = L.items[i]; if (x.kind != 3) fail(4);\n'
                '        int at = haskey(x, '+F+'); '+check+'\n'
                '        int nf = '+nf+';\n'
                '        const char **keys = alloc((size_t)nf * sizeof(char*));\n'
                '        Val *fs = alloc((size_t)nf * sizeof(Val));\n'
                '        for (int j = 0; j < x.nf; j++) { keys[j] = x.keys[j]; fs[j] = x.fields[j]; }\n'
                '        double rr = '+f+'; if (!isfinite(rr)) fail(20);\n'
                '        '+assign+'\n'
                '        out[i] = vrecord_own(keys, fs, nf);\n'
                '    }\n'
                '    return vlist_own(out, L.n);')
    if k == '归并':
        f = expression(r['formula'], 'reduce')
        return ('    Val L = needlist(v0);\n'
                '    double s = neednum(v1);\n'
                '    for (int i = 0; i < L.n; i++) { Val x = L.items[i]; s = '+f+'; if (!isfinite(s)) fail(20); }\n'
                '    return vnum(s);')
    raise ValueError('未知公式操作')

def step_code(i, r, fnmap=None):
    k = r['op']; n = len(r['args'])
    if k == '调用':
        fid = r['fn']
        return (f'/* 调用 : {r["name"]} → {fid} */\nstatic Val step_{i}(Val *a, int na) {{ /*YB{i}*/\n'
                + '    return uf_%s(a, na);\n' % fid + f'}} /*YE{i}*/')
    if k == '自定义':
        # 有步骤就用步骤生成的 C（每步带中文注释）；否则退回原始裸 C 函数体。
        inner = r.get('_steps_c') if r.get('steps') else r['code'].strip('\n')
        return (f'/* {k} : {r["name"]} */\nstatic Val step_{i}(Val *a, int na) {{ /*YB{i}*/\n'
                + inner + f'\n}} /*YE{i}*/')
    params = ', '.join('Val v%d' % j for j in range(n))
    head = f'/* {k} : {r["name"]} */\nstatic Val step_{i}({params}) {{ /*YB{i}*/\n'
    if k == '选择':
        inner = '    double a = neednum(v0);\n    return (a != 0) ? v1 : v2;'
    elif k in SCALAR or k in ('递推','表达式'):
        lets = ', '.join('%s = neednum(v%d)' % (chr(97+j), j) for j in range(n))
        inner = '    double ' + lets + ';\n    ' + body(k, r.get('formula'))
    elif k in FORMULA_ITEM or k == '归并':
        inner = formula_body(k, r)
    elif k == '实例':
        inner = '    return op_instance(v0, ' + val_c(parse_leaf('实例', r['value'])) + ');'
    elif k == '排序':
        key = cstr(r['field']) if r.get('field') else '0'
        desc = '1' if r.get('order') == '降' else '0'
        inner = f'    return op_sort(v0, {key}, {desc});'
    else:
        inner = '    return ' + HELPER[k] + ';'
    return head + inner + f'\n}} /*YE{i}*/'

def compile_graph(rows, funcs=None):
    fcode, fnmap = compile_funcs(funcs)
    plan(rows, fnmap=fnmap)
    fns = []; calc = []; extra = []
    for i, r in enumerate(rows):
        k = r['op']; args = r['args']
        if k == '自定义':
            for line in (r.get('headers') or '').splitlines():
                line = line.strip()
                if line and line not in extra: extra.append(line)
        if not args and k not in ('实例','自定义','调用'):
            data = parse_leaf(k, r['value'])
            expr = type_c(data) if k == '结构' else val_c(data)
        else:
            fns.append(step_code(i, r, fnmap))
            if k in ('自定义', '调用'):
                expr = 'step_%d(%s, %d)' % (i, ('(Val[]){%s}' % ', '.join('out[%d]' % j for j in args)) if args else '0', len(args))
            else:
                expr = 'step_%d(%s)' % (i, ', '.join('out[%d]' % j for j in args))
        calc.append('    err_step = %d;' % (i+1))
        line = '    out[%d] = %s;' % (i, expr)
        if not args and k not in ('实例','自定义','调用'):
            line += ' /*YB%d*/ /*YE%d*/' % (i, i)
        else:
            line += ' /*YC%d*/' % i
        calc.append(line)
        calc.append('    if (out[%d].kind == 0 && (!isfinite(out[%d].num) || fabs(out[%d].num) > 9007199254740991.0)) fail(20);' % (i, i, i))
    n = len(rows)
    lines = [RUNTIME, *extra, '', *([fcode] if fcode else []), *fns, '',
        'int calculate(Val *out) {',
        '    if (setjmp(jb)) return err_step ? err_step : 1;',
        *calc,
        '    return 0;',
        '}', '',
        '#ifndef YIPAI_NO_MAIN',
        'int main(void) {',
        '    Val out[%d];' % n,
        '    int err = calculate(out);',
        '    if (err) { fprintf(stderr, "invalid step %d code %d\\n", err, err_code); return 1; }',
        '    Buf b = {0}; bstr(&b, "[");',
        '    for (int i = 0; i < %d; i++) { if (i) bstr(&b, ","); jval(&b, out[i]); }' % n,
        '    bstr(&b, "]\\n");',
        '    fwrite(b.p, 1, b.n, stdout); free(b.p);',
        '    return 0;',
        '}',
        '#endif', '']
    return '\n'.join(lines)

# ---------------- toolchain ----------------
def source_map(code):
    """Parse node markers after astyle, return (line ranges, cleaned source). Line numbers are 1-based.
    astyle may wrap long statements; call/leaf markers land on the tail line, so walk up to 'out[i] ='."""
    lines = code.split('\n')
    opens = {}; entries = []
    for ln, line in enumerate(lines, 1):
        for kind, i in re.findall(r'/\*Y([BEC])(\d+)\*/', line):
            i = int(i)
            if kind == 'B': opens[i] = ln
            elif kind == 'E':
                if i in opens: entries.append(dict(i=i, start=opens.pop(i), end=ln, kind='def'))
            else: entries.append(dict(i=i, start=ln, end=ln, kind='call'))
    cleaned_lines = [re.sub(r' */\*Y[BEC]\d+\*/', '', l) for l in lines]
    for e in entries:
        if e['kind'] == 'call' or (e['kind'] == 'def' and e['start'] == e['end'] and 'static Val step_' not in cleaned_lines[e['start']-1]):
            needle = 'out[%d] =' % e['i']
            for ln in range(e['start'], max(0, e['start'] - 60), -1):
                if needle in cleaned_lines[ln-1]:
                    e['start'] = ln; break
    cleaned = '\n'.join(cleaned_lines)
    entries.sort(key=lambda e: (e['start'], e['i']))
    return entries, cleaned

def astyle_format(code):
    if not ASTYLE.is_file(): return code
    try:
        r = subprocess.run([str(ASTYLE), '--style=java', '--indent=spaces=4', '--quiet'],
                           input=code, capture_output=True, text=True, encoding='utf8', timeout=20)
        return r.stdout if r.returncode == 0 and r.stdout.strip() else code
    except Exception:
        return code

def gdb_backtrace(td, exe, env):
    if not GDB.is_file(): return ''
    try:
        r = subprocess.run([str(GDB), '-batch', '-ex', 'run', '-ex', 'bt', '-ex', 'quit', str(exe)],
                           cwd=td, env=env, capture_output=True, text=True, errors='replace', timeout=25)
        lines = [l for l in r.stdout.splitlines() if l.startswith('#') or 'Program received' in l or 'SIGSEGV' in l or 'SIGABRT' in l]
        return '\nGDB 回溯：\n' + '\n'.join(lines[:8]) if lines else ''
    except Exception:
        return ''

def run(rows, funcs=None):
    code = compile_graph(rows, funcs)
    require(GCC.is_file(), '未找到小熊猫 GCC')
    env = {k: os.environ[k] for k in ('SystemRoot','WINDIR','TEMP','TMP') if k in os.environ}
    env['PATH'] = str(GCC.parent) + ';' + os.path.join(os.environ.get('SystemRoot','C:/Windows'), 'System32')
    with LOCK, tempfile.TemporaryDirectory(prefix='yipai-c-') as td:
        folder = Path(td); (folder/'main.c').write_text(code, encoding='utf8'); exe = folder/'program.exe'
        def call(cmd): return subprocess.run(cmd, cwd=td, env=env, capture_output=True, text=True, errors='replace', timeout=30)
        build = call([str(GCC), '-std=c11', '-Wall', '-Wextra', '-Werror', '-Wno-unused-function', '-Wno-unused-variable', '-Wno-unused-but-set-variable', '-Wno-unused-parameter', 'main.c', '-lm', '-o', str(exe)])
        require(build.returncode == 0, '编译失败：' + build.stderr[:1500])
        res = call([str(exe)])
        if res.returncode:
            m = re.search(r'invalid step (\d+) code (\d+)', res.stderr)
            if m:
                step, code_no = m.group(1), int(m.group(2))
                raise ValueError(f'已编译，第 {step} 步运行未通过：{ERR.get(code_no, "未知错误")}（代码 {code_no}）。')
            crash = gdb_backtrace(td, exe, env) if (res.returncode < 0 or res.returncode > 1000) else ''
            raise ValueError('已编译，运行崩溃（退出码 %s）。%s%s' % (res.returncode, res.stderr.strip()[:300], crash))
        try: vals = json.loads(res.stdout)
        except json.JSONDecodeError: raise ValueError('程序输出不是合法 JSON，请检查计算图。')
        require(type(vals)==list and len(vals)==len(rows), '输出数量与图不匹配')
        mp, cleaned = source_map(astyle_format(code))
        return dict(values=vals, source=cleaned, map=mp, compiler=GCC.name, time=time.time())

# ---------------- AI proposal ----------------
def propose(text, context=None):
    require(type(text)==str and 0<len(text.strip())<=8000, '请提供不超过 8000 字的选区文字')
    from agents import invoke, obj, S, arr, I
    schema = obj(summary=S, missing=S, steps=arr(obj(name=S, op=S, args=arr(I), value=S, formula=S, field=S, desc=S, code=S, headers=S, steps=S)))
    task = (
        '把材料拆成计算步骤，只输出结构化图。步骤按依赖排列，args 引用前面步骤下标(从0开始)，参数个数见 arity（自定义为 -1，表示 0–8 个输入）。'
        '所有节点都求值。优先用给定操作；超出操作范围的算法用「自定义」节点；仍无法表达才 steps 为空并在 missing 说明缺口。summary 用人话解释。绝不猜数，未知数据 value 填空串。'
        '【数据节点 value】输入/常量=数字；文本=字符串；列表=JSON数组或逗号分隔数字；表格=JSON对象数组(各行字段一致，用于"很多人物/商品"这类批量数据)；'
        '结构=JSON对象{"字段名":"数字"或"文本"}定义自定义结构体；实例=args指向结构节点，value=符合该结构的JSON对象。'
        '【批量操作】区间(起,止)生成整数闭区间；等差(起,止,步)；收集(a,b)合并集合；组合(A,B)两两配对生成记录{甲,乙}；'
        '每一个(集合)按公式逐项计算得新集合；筛选(集合)按公式保留为真项；添字段(集合,field,公式)给每条记录加新字段；改字段(集合,field,公式)修改已有字段；'
        '取列(表格,字段名文本)提取一列；字段(记录,字段名文本)取单个字段；第几项(集合,序号)从1起；排序(集合)按 field 排序(order填升或降，field空则按值)；'
        '归并(集合,初值)用公式累积；计数/总和/平均(集合)；格式表(集合)转可读文本；拼接(a,b)连接文本。'
        '【公式语法】每一个/筛选/添字段/改字段：x 为当前项(数字项直接用 x，记录项用 x.字段名)，i 为从1起的序号；归并：s 为累积值、x 为当前项；'
        '递推(初值a,参数b,参数c,轮数d)：x 上轮结果、i 从1到d；表达式：a,b,c,d。'
        '公式仅允许四则、比较、and/or/not、括号和 X if 条件 else Y，不允许函数调用。例：筛选未成年且钱不足写 "x.年龄<18 and x.铜钱<50"。'
        '【其他】选择=条件,真值,假值；限幅=值,下限,上限；求和=1到n。field 仅添字段/改字段必填(排序可选)，其余空串；order 仅排序填升/降；desc 可写一句用途注释。'
        '数学固定值用常量，用户要改的量用输入。未用参数可重复引用已有输入。'
        '典型范式：九九乘法表=区间1~9→组合(自身,自身)→筛选 x.甲<=x.乙→添字段"积"公式 x.甲*x.乙→格式表。'
        '人物筛选=表格→筛选→排序→格式表。优先用批量操作表达"每一个/找出/排列/合计"，不要退化成单个数字。'
        '【自定义节点（任意算法）】超出上述操作的需求用 op=自定义，args 为 0–8 个上游输入。'
        '首选 steps（结构化步骤，用户能看懂并逐条改）：steps 是 JSON 数组字符串，每条含 id、kind、desc(必写中文说明)、及该 kind 的字段，按序执行：'
        '取输入{in:第几个输入从0起,as:变量名}；声明{as:变量名,type:数字/文本/列表/记录,expr:表达式}；'
        '遍历{from:集合变量名,as:元素变量名,idx:索引变量名可省略默认i,body:[子步骤]}；条件{cond:表达式,body:[子步骤],else:[可选子步骤]}；'
        '赋值{to:变量名,expr:表达式}；添字段{to:记录变量名,field:字段名,expr:表达式}；追加{to:列表变量名,expr:表达式}；返回{expr:表达式}。'
        '步骤表达式：已声明的变量、x.字段、数字/文本常量、四则、比较、and/or/not、条件式 A if 条 else B，以及 abs/sqrt/floor/ceil/round/pow/min/max/len(x) 函数。'
        '例：求集合最小值 steps=[{"id":"s1","kind":"取输入","desc":"取输入的集合","in":0,"as":"L"},'
        '{"id":"s2","kind":"声明","desc":"最小值先设为无穷","as":"best","type":"数字","expr":"1e18"},'
        '{"id":"s3","kind":"遍历","desc":"逐个比较","from":"L","as":"x","body":[{"id":"s4","kind":"条件","desc":"更小就记下","cond":"x<best","body":[{"id":"s5","kind":"赋值","desc":"更新最小值","to":"best","expr":"x"}]}]},'
        '{"id":"s6","kind":"返回","desc":"返回最小值","expr":"best"}]，用 JSON.dumps 压成字符串放进 steps 字段。'
        '每条步骤都必须写人话 desc，会变成源码里的中文注释，让人一眼看懂算法。'
        '只有步骤确实表达不了（如指针级位运算、特殊库）才退回裸 C：code 填函数体（不含外层大括号），签名 Val f(Val *a,int na)，必须 return Val；'
        '可用 ARG(k)/NUM(k)/TEXT(k)/LIST(k)、neednum/needtext/needlist/field/haskey/itemnum、vnum/vtext/vlist/vlist_own/vrecord/vrecord_own、alloc(size)、fail(代码)。'
        'headers 每行一个白名单标准头（stdio stdlib string math ctype 等）；code 内禁止 # 指令与文件进程操作。其余 ops 的 steps/code/headers 填空串。'
        '自定义节点的输出可继续接批量操作或另一个自定义节点。')
    data = dict(要求=task, arity=ARITY, 材料=text)
    if context: data['工程上下文'] = context
    r = invoke('c_rules', data, schema)
    if r['steps']: plan(r['steps'], True)
    return r

# ---------------- project persistence ----------------
def safe_name(name):
    require(type(name)==str and 0<len(name.strip())<=60, '名称过长')
    n = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', name.strip())
    require(n and n not in ('.','..'), '名称无效')
    return n

def project_save(name, db):
    n = safe_name(name)
    require(type(db)==dict and 'maps' in db, '工程格式错误')
    raw = json.dumps(db, ensure_ascii=False)
    require(len(raw)<=20_000_000, '工程超过 20MB')
    PROJECT_DIR.mkdir(exist_ok=True)
    target = PROJECT_DIR / (n + '.json')
    bak = PROJECT_DIR / '备份'; bak.mkdir(exist_ok=True)
    if target.exists():
        stamp = time.strftime('%Y%m%d-%H%M%S')
        (bak / f'{n}.{stamp}.json').write_text(target.read_text('utf8'), 'utf8')
        for old in sorted(bak.glob(n + '.*.json'))[:-5]: old.unlink()
    target.write_text(raw, 'utf8')
    return dict(path=str(target), time=time.time(), name=n)

def project_load(name):
    target = PROJECT_DIR / (safe_name(name) + '.json')
    require(target.is_file(), '未找到该工程')
    return json.loads(target.read_text('utf8'))

def project_list():
    if not PROJECT_DIR.is_dir(): return dict(names=[])
    return dict(names=sorted(p.stem for p in PROJECT_DIR.glob('*.json')))

# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    def reply(self, obj, status=200, mime='application/json'):
        raw = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status); self.send_header('Content-Type', mime+'; charset=utf-8')
        self.send_header('Content-Length', str(len(raw))); self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Frame-Options', 'DENY'); self.end_headers(); self.wfile.write(raw)
    def do_GET(self):
        from urllib.parse import urlsplit, parse_qs
        u = urlsplit(self.path)
        if u.path == '/graph/state':
            if self.headers.get('Host')!='127.0.0.1:'+str(self.server.server_port): return self.send_error(403)
            from graph_state import load
            st = load()
            want = parse_qs(u.query).get('version', [''])[0]
            if want.isdigit() and int(want)==st['version']: return self.reply({'changed':False,'version':st['version']})
            return self.reply({'changed':True,'version':st['version'],'db':st['db'],'updated':st['updated'],
                               'log':st.get('log',[])[-8:]})
        name = {'/':'yipai/program-canvas.html','/yipai.css':'yipai/styles.css','/yipai/program_canvas.js':'yipai/program_canvas.js'}.get(u.path)
        if not name: return self.send_error(404)
        self.reply((ROOT.parent/name).read_bytes(), mime='text/css' if name.endswith('css') else 'text/javascript' if name.endswith('.js') else 'text/html')
    def do_POST(self):
        host = '127.0.0.1:'+str(self.server.server_port)
        if self.headers.get('Host')!=host or self.headers.get('Origin')!='http://'+host or self.headers.get_content_type()!='application/json': return self.send_error(403)
        try:
            n = int(self.headers.get('Content-Length','0')); require(0<n<=20_000_000, '内容过长')
            d = json.loads(self.rfile.read(n))
            if self.path=='/run': out=run(d['rows'], d.get('funcs'))
            elif self.path=='/source':
                mp, cl = source_map(astyle_format(compile_graph(d['rows'], d.get('funcs')))); out={'source':cl,'map':mp}
            elif self.path=='/reverse':
                from c_reverse import reverse
                out=reverse(d)
            elif self.path=='/plan': out=propose(d['text'], d.get('context'))
            elif self.path=='/project/save': out=project_save(d['name'], d['db'])
            elif self.path=='/project/load': out=project_load(d['name'])
            elif self.path=='/project/list': out=project_list()
            elif self.path in ('/graph/patch','/graph/run','/graph/source','/graph/read'):
                from graph_state import load, apply, commit, describe, rows_of
                st = load()
                if self.path=='/graph/patch':
                    db, changes = apply(st['db'], d['ops'])
                    st = commit(st, db, changes, str(d.get('note',''))[:200])
                    out = {'version':st['version'],'changes':changes,'text':describe(db)}
                elif self.path=='/graph/read':
                    out = {'version':st['version'],'text':describe(st['db']),'db':st['db']}
                else:
                    rows, ids = rows_of(st['db'])
                    funcs = st['db'].get('funcs')
                    if self.path=='/graph/run': out=run(rows, funcs)
                    else:
                        mp, cl = source_map(astyle_format(compile_graph(rows, funcs)))
                        out={'source':cl,'map':mp}
                    out['ids'] = ids
            elif self.path=='/api/cstudio/concept':
                from concept import build
                out=build(**d)
            else: return self.send_error(404)
            self.reply(out)
        except (ValueError, subprocess.TimeoutExpired) as e: self.reply({'error':str(e)[:1500]}, 400)
        except Exception as e: self.reply({'error':'未完成：'+type(e).__name__+'，请检查配置与输入。'}, 400)

if __name__=='__main__':
    with ThreadingHTTPServer(('127.0.0.1',8793), Handler) as server:
        if '--silent' not in sys.argv: webbrowser.open('http://127.0.0.1:8793/')
        server.serve_forever()
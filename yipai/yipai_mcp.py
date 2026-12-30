"""一拍 · 编程画布 MCP（stdio，零依赖）。
AI 只能增量改节点，不能整图重写；每次改动都有人话回执，用户看得懂、改得准。
依赖：双击「启动编程画布.cmd」后本服务通过本机 8793 与画布通信。
"""
import json, sys
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

sys.stdin.reconfigure(encoding='utf-8')
sys.stdout.reconfigure(encoding='utf-8')
sys.stderr.reconfigure(encoding='utf-8')
BASE = 'http://127.0.0.1:8793'
HEAD = {'Content-Type': 'application/json', 'Host': '127.0.0.1:8793', 'Origin': BASE}
SERVER = {'name': 'yipai-canvas', 'version': '1.0.0'}

RULE = (
    '硬规则：只能按节点 id 增量修改，禁止整图重写。先 canvas_read 看现有节点，再决定 add/patch/connect。'
    '每个节点必须写 name（中文名）和 desc（一句话说明这一步干什么），让人看得懂。'
    '不确定的数据一律留空，绝不猜数字。优先用批量操作（区间/组合/每一个/筛选/添字段/归并/排序）表达思路，'
    '不要退化成逐项手写。已有操作不够时，优先 fn_add 定义自己的可复用函数（菜谱），再用 op=调用 引用；'
    '函数内部可用 kind=调用 调别的函数，但不成环。每一步都写中文 desc。裸 C 函数体仅作最后逃生舱。'
)


def S(desc='', **kw):
    return {'type': 'string', 'description': desc, **kw}


def obj(req, **kw):
    return {'type': 'object', 'properties': kw, 'required': list(req)}


def num(desc):
    return {'type': 'number', 'description': desc}


def node_fields():
    return dict(name=S('节点显示名，中文短句'), op=S('操作名，见 canvas_read 里的提示'),
                value=S('叶子数据：输入的数字、文本、列表/表格/结构/实例的 JSON 字符串'),
                formula=S('公式。筛选/每一个/添字段用 x.字段；归并用 s 和 x；递推用 x,i,b,c；表达式用 a,b,c,d'),
                field=S('添字段/改字段的字段名，排序的排序字段'), order=S('排序方向：升 或 降'),
                desc=S('一句话说明这一步在思路里干什么，会写进 C 源码注释'),
                code=S('仅 op=自定义（裸 C 兜底）：C 函数体，签名 Val f(Val *a,int na)，必须 return Val。优先用 steps'),
                headers=S('仅 op=自定义：#include <ctype.h> 之类的头文件，每行一个'),
                steps=S('仅 op=自定义（推荐）：结构化步骤 JSON 数组字符串，每步含 id/kind/desc 及该 kind 字段。用 step_add 逐步搭建更省事'),
                fn=S('仅 op=调用：要调用的函数 id，先 fn_add 定义好'),
                x=num('可选横坐标，不填自动排布'), y=num('可选纵坐标，不填自动排布'))


TOOLS = [
    ('canvas_read', '【画布】先看后改：列出当前画布所有节点的 id、名称、操作、公式、输入来源和说明，附可用操作清单。任何修改前先调用它。',
     obj([])),
    ('canvas_clear', '【画布】清空画布，仅当确实要重来时用；需 confirm=true。funcs=true 时连同函数库一起清空。',
     obj(['confirm'], confirm={'type': 'boolean', 'description': '必须为 true'}, funcs={'type': 'boolean', 'description': '可选：是否连同函数库清空'})),
    ('canvas_save', '【画布】把 AI 画布另存到本机「一拍工程」文件夹，自动留历史备份。',
     obj(['name'], name=S('工程名'))),
    ('node_add', '【节点】加一个节点。id 由你指定并保持稳定，后续 patch/连线都靠它。一次只加一个，多个节点分多次调用。',
     obj(['id', 'name', 'op'], id=S('稳定 id，字母开头，1–40 位字母数字下划线或连字符，如 start / f1'), **node_fields())),
    ('node_patch', '【节点】精准修改：按 id 改某个节点的名称、数值、公式、字段、排序方向、说明或 C 函数体。只传要改的字段。',
     obj(['id'], id=S('要改的节点 id'), **{k: v for k, v in node_fields().items() if k not in ('x', 'y')})),
    ('node_remove', '【节点】删掉一个节点及其所有连线。',
     obj(['id'], id=S('节点 id'))),
    ('wire_connect', '【连线】把一个节点的输出接到另一个节点的输入端口。同一个输入端口只保留最后一条线。',
     obj(['from', 'to'], **{'from': S('上游节点 id'), 'to': S('下游节点 id'), 'port': num('可选，从 0 起；不填自动找空端口')})),
    ('wire_disconnect', '【连线】断开某节点的输入；不传 port 则断开全部输入。',
     obj(['to'], to=S('下游节点 id'), port=num('可选，从 0 起'))),
    ('step_add', '【步骤】给自定义节点加一步，用户能看懂并逐条改。加完用 graph_run 验证。嵌套步骤用 path 指到父步骤的 body。',
     obj(['node', 'id', 'kind', 'desc'], **{
         'node': S('自定义节点 id'), 'id': S('步骤 id，如 s1、cmp，节点内唯一'),
         'kind': S('取输入{in,as}/声明{as,type,expr}/遍历{from,as,body}/条件{cond,body}/赋值{to,expr}/添字段{to,field,expr}/追加{to,expr}/返回{expr,type}'),
         'desc': S('必写：一句话中文说明这一步干什么，会变成源码注释'),
         'in': num('取输入：第几个输入，从 0 起'), 'as': S('变量名'),
         'type': S('声明/返回的类型：数字/文本/列表/记录'), 'expr': S('表达式：变量、x.字段、四则、比较、and/or/not、abs/sqrt/len 等'),
         'cond': S('条件：表达式'), 'to': S('赋值/添字段/追加的目标变量名'), 'field': S('添字段的字段名'),
         'path': S('可选：父步骤 id 数组，嵌套到它的 body'), '_at': num('可选：插入位置，从 0 起')})),
    ('step_patch', '【步骤】按步骤 id 精准改某一步的说明、表达式或参数。只传要改的字段，其它步骤纹丝不动。',
     obj(['node', 'id'], **{
         'node': S('自定义节点 id'), 'id': S('步骤 id'), 'path': S('可选：父步骤 id 数组'),
         'desc': S('新的中文说明'), 'kind': S('步骤类型'), 'expr': S('表达式'), 'cond': S('条件'),
         'to': S('目标变量'), 'field': S('字段名'), 'in': num('输入序号'), 'type': S('类型'), 'as': S('变量名')})),
    ('step_remove', '【步骤】删掉自定义节点的一步。',
     obj(['node', 'id'], node=S('自定义节点 id'), id=S('步骤 id'), path=S('可选：父步骤 id 数组'))),
    ('step_move', '【步骤】把某一步上移或下移一格，调整执行顺序。',
     obj(['node', 'id', 'by'], node=S('自定义节点 id'), id=S('步骤 id'), by=num('上移 -1 或下移 1'), path=S('可选：父步骤 id 数组'))),
    ('graph_run', '【验证】生成 C11 → 小熊猫 GCC 编译执行 → 返回每个节点的真实结果和源码。修改后用它核对。',
     obj([])),
    ('graph_source', '【验证】只生成 C11 源码和节点↔源码行号映射，不执行。用于解释这一步对应什么 C 结构。',
     obj([])),
    ('c_reverse', '【逆向】把已有 C 代码或工程目录拆成结构节点和调用关系，返回可照着重建画布的清单。',
     obj([], text=S('C 源码文本，与 path 二选一'), path=S('本机 C 工程目录绝对路径，与 text 二选一'))),
    ('fn_add', '【函数库】定义一个可复用新操作（菜谱）。定义一次，任何节点 op=调用 或步骤 kind=调用 都能反复用；函数之间也能互调。定义后用 graph_run 验证。',
     obj(['id', 'name'], id=S('稳定 id，字母开头，1–40 位字母数字下划线，如 attention_decay'),
         name=S('中文函数名，如 注意力衰减'), desc=S('一句话说明这个操作干什么'),
         params=S('参数名 JSON 数组字符串，如 ["cur","t","interest"]，0–8 个；步骤里直接用这些名字取参数'),
         steps=S('步骤 JSON 数组字符串；用 fn_step_add 逐步搭更省事。最后一步用 返回'))),
    ('fn_patch', '【函数库】按 id 精准改函数名、说明、参数或步骤。只传要改的字段。',
     obj(['id'], id=S('函数 id'), name=S('新函数名'), desc=S('新说明'),
         params=S('新参数 JSON 数组字符串'), steps=S('新步骤 JSON 数组字符串'))),
    ('fn_remove', '【函数库】删掉一个函数。仍被调用时会被拒绝，先改掉调用再删。',
     obj(['id'], id=S('函数 id'))),
    ('fn_step_add', '【函数库】给函数加一步（和 step_add 一样，但目标是函数而不是节点）。嵌套用 path。',
     obj(['func', 'id', 'kind', 'desc'], func=S('函数 id'), **{
         'id': S('步骤 id，函数内唯一'), 'kind': S('取输入{in,as}/声明{as,type,expr}/遍历{from,as,body}/条件{cond,body}/赋值{to,expr}/添字段{to,field,expr}/追加{to,expr}/调用{fn,args,as}/返回{expr,type}'),
         'desc': S('必写：一句话中文说明'), 'in': num('取输入序号'), 'as': S('变量名'),
         'type': S('类型：数字/文本/列表/记录'), 'expr': S('表达式'), 'cond': S('条件'),
         'to': S('目标变量'), 'field': S('字段名'), 'from': S('集合变量'),
         'fn': S('调用的目标函数 id（kind=调用 时）'), 'args': S('调用参数变量名 JSON 数组字符串'),
         'path': S('可选：父步骤 id 数组'), '_at': num('可选插入位置')})),
    ('fn_step_patch', '【函数库】按 id 精准改函数里某一步。只传要改的字段。',
     obj(['func', 'id'], func=S('函数 id'), id=S('步骤 id'), path=S('可选父步骤 id 数组'),
         desc=S('新说明'), kind=S('新类型'), expr=S('新表达式'), cond=S('新条件'),
         to=S('目标变量'), field=S('字段名'), type=S('类型'), **{'as': S('变量名'),
         'fn': S('调用的目标函数 id（改 kind=调用 的步骤时）'), 'args': S('调用参数变量名 JSON 数组字符串')})),
    ('fn_step_remove', '【函数库】删掉函数里的一步。',
     obj(['func', 'id'], func=S('函数 id'), id=S('步骤 id'), path=S('可选父步骤 id 数组'))),
    ('fn_step_move', '【函数库】把函数里某一步上移或下移。',
     obj(['func', 'id', 'by'], func=S('函数 id'), id=S('步骤 id'), by=num('上移 -1 或下移 1'), path=S('可选父步骤 id 数组'))),
]


def call(path, data):
    req = Request(BASE + path, json.dumps(data, ensure_ascii=False).encode('utf8'), HEAD, method='POST')
    try:
        with urlopen(req, timeout=180) as r:
            return json.loads(r.read().decode('utf8'))
    except HTTPError as e:
        try:
            a = json.loads(e.read().decode('utf8'))
            raise RuntimeError(a.get('error', 'HTTP ' + str(e.code)))
        except (ValueError, UnicodeDecodeError):
            raise RuntimeError('HTTP ' + str(e.code))
    except URLError:
        raise RuntimeError('连不上画布服务：请先双击「启动编程画布.cmd」，再重试。')


def route(name, a):
    if name == 'canvas_read':
        r = call('/graph/read', {})
        help_text = ('可用操作：输入,常量,文本,列表,表格,结构,实例,加,减,乘,除,余数,幂,最小,最大,大于,小于,相等,'
                     '不小于,不大于,同时,任一,取反,绝对值,开方,向下取整,向上取整,四舍五入,取负,选择,限幅,求和,阶乘,'
                     '最大公约数,斐波那契,是否质数,表达式,递推,区间,等差,收集,组合,每一个,筛选,添字段,改字段,取列,字段,'
                     '第几项,排序,归并,计数,总和,平均,格式表,拼接,自定义,调用（fn=函数id，先 fn_add 定义）')
        return f'{r["text"]}\n\n版本 v{r["version"]}\n{help_text}\n\n{RULE}'
    if name == 'canvas_clear':
        r = call('/graph/patch', {'ops': [{'do': 'canvas_clear', 'confirm': a.get('confirm'), 'funcs': a.get('funcs', False)}], 'note': 'MCP 清空'})
        return '已清空。\n' + r['text']
    if name == 'canvas_save':
        r = call('/project/save', {'name': a['name'], 'db': call('/graph/read', {})['db']})
        return '已保存到 ' + r['path']
    if name in ('node_add', 'node_patch', 'node_remove', 'wire_connect', 'wire_disconnect'):
        op = {'do': {'node_add': 'node_add', 'node_patch': 'node_patch', 'node_remove': 'node_remove',
                     'wire_connect': 'wire_connect', 'wire_disconnect': 'wire_disconnect'}[name]}
        if name == 'node_add':
            op.update({k: a[k] for k in ('id', 'op', 'name', 'value', 'formula', 'field', 'order', 'desc', 'code', 'headers', 'steps', 'fn', 'x', 'y') if k in a})
        elif name == 'node_patch':
            op.update({k: a[k] for k in ('id', 'name', 'value', 'formula', 'field', 'order', 'desc', 'code', 'headers', 'steps', 'fn') if k in a})
        elif name == 'node_remove':
            op['id'] = a['id']
        elif name == 'wire_connect':
            op.update({'from': a['from'], 'to': a['to']})
            if 'port' in a: op['port'] = a['port']
        else:
            op['to'] = a['to']
            if 'port' in a: op['port'] = a['port']
        r = call('/graph/patch', {'ops': [op], 'note': name})
        return f'v{r["version"]} 改动：\n' + '\n'.join('· ' + c for c in r['changes']) + '\n\n当前画布：\n' + r['text']
    if name in ('step_add', 'step_patch', 'step_remove', 'step_move'):
        op = {'do': name}
        keys = ('node', 'id', 'kind', 'desc', 'in', 'as', 'from', 'type', 'expr', 'cond', 'to', 'field', 'path', '_at', 'by', 'idx') \
            if name == 'step_add' else \
            (('node', 'id', 'by', 'path') if name in ('step_remove', 'step_move') else
             ('node', 'id', 'path', 'desc', 'kind', 'expr', 'cond', 'to', 'field', 'in', 'from', 'type', 'as', 'idx'))
        op.update({k: a[k] for k in keys if k in a})
        r = call('/graph/patch', {'ops': [op], 'note': name})
        return f'v{r["version"]} 改动：\n' + '\n'.join('· ' + c for c in r['changes']) + '\n\n当前画布：\n' + r['text']
    if name in ('fn_add', 'fn_patch', 'fn_remove'):
        op = {'do': name}
        keys = ('id', 'name', 'desc', 'params', 'steps') if name == 'fn_add' else \
               (('id',) if name == 'fn_remove' else ('id', 'name', 'desc', 'params', 'steps'))
        op.update({k: a[k] for k in keys if k in a})
        r = call('/graph/patch', {'ops': [op], 'note': name})
        return f'v{r["version"]} 改动：\n' + '\n'.join('· ' + c for c in r['changes']) + '\n\n当前画布与函数库：\n' + r['text']
    if name in ('fn_step_add', 'fn_step_patch', 'fn_step_remove', 'fn_step_move'):
        op = {'do': name}
        keys = ('func', 'id', 'kind', 'desc', 'in', 'as', 'from', 'type', 'expr', 'cond', 'to', 'field', 'path', '_at', 'by', 'fn', 'args') \
            if name == 'fn_step_add' else \
            (('func', 'id', 'by', 'path') if name in ('fn_step_remove', 'fn_step_move') else
             ('func', 'id', 'path', 'desc', 'kind', 'expr', 'cond', 'to', 'field', 'in', 'from', 'type', 'as', 'fn', 'args'))
        op.update({k: a[k] for k in keys if k in a})
        r = call('/graph/patch', {'ops': [op], 'note': name})
        return f'v{r["version"]} 改动：\n' + '\n'.join('· ' + c for c in r['changes']) + '\n\n当前画布与函数库：\n' + r['text']
    if name == 'graph_run':
        r = call('/graph/run', {})
        vals = r.get('values', [])
        ids = r.get('ids', [])
        lines = [f'{ids[i] if i < len(ids) else i} = {json.dumps(v, ensure_ascii=False)}' for i, v in enumerate(vals)]
        return 'GCC 执行成功。各节点结果（按 id）：\n' + '\n'.join(lines) + '\n\n源码：\n' + r.get('source', '')
    if name == 'graph_source':
        r = call('/graph/source', {})
        return r.get('source', '') + '\n\n节点↔源码行号：\n' + json.dumps(r.get('map', []), ensure_ascii=False)
    if name == 'c_reverse':
        r = call('/reverse', {'text': a['text']} if a.get('text') else {'path': a['path']})
        nodes = '\n'.join(f'- {n["kind"]} {n["name"]} @ {n.get("file","")}:{n.get("line","")}' for n in r.get('nodes', []))
        edges = '\n'.join(f'- {e["a"]} --{e["label"]}--> {e["b"]}' for e in r.get('edges', []))
        return f'拆出 {r.get("stats")}\n节点：\n{nodes}\n关系：\n{edges}'
    raise RuntimeError('未知工具 ' + name)


def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    for raw in sys.stdin.buffer:
        try:
            msg = json.loads(raw.decode('utf8'))
        except (ValueError, UnicodeDecodeError):
            continue
        if 'id' not in msg:
            continue
        mid, method = msg['id'], msg.get('method', '')
        try:
            if method == 'initialize':
                ver = (msg.get('params') or {}).get('protocolVersion') or '2024-11-05'
                result = {'protocolVersion': ver, 'capabilities': {'tools': {'listChanged': False}}, 'serverInfo': SERVER}
            elif method == 'ping':
                result = {}
            elif method == 'tools/list':
                result = {'tools': [{'name': n, 'description': d, 'inputSchema': s} for n, d, s in TOOLS]}
            elif method == 'tools/call':
                p = msg.get('params') or {}
                try:
                    text = route(p.get('name', ''), p.get('arguments') or {})
                    result = {'content': [{'type': 'text', 'text': text}]}
                except Exception as e:
                    result = {'content': [{'type': 'text', 'text': '操作失败：' + str(e)[:1500]}], 'isError': True}
            else:
                send({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': '未知方法 ' + method}})
                continue
            send({'jsonrpc': '2.0', 'id': mid, 'result': result})
        except Exception as e:
            send({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32603, 'message': str(e)[:500]}})


if __name__ == '__main__':
    main()

"""MCP 协议全链路回归：真实 stdio 子进程 + 真实 8793 服务 + 真实 GCC。
用法：先启动编程画布服务，再 python -X utf8 test_mcp.py
"""
import json, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
P = subprocess.Popen([sys.executable, '-X', 'utf8', str(ROOT / 'yipai_mcp.py')],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
seq = 0
PASS = FAIL = 0


def rpc(method, params=None):
    global seq
    seq += 1
    P.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': seq, 'method': method, 'params': params or {}},
                             ensure_ascii=False).encode('utf8') + b'\n')
    P.stdin.flush()
    while True:
        line = P.stdout.readline()
        if not line:
            raise RuntimeError('MCP 进程退出：' + P.stderr.read().decode('utf8', 'replace'))
        m = json.loads(line.decode('utf8'))
        if m.get('id') == seq:
            return m


def tool(tool_name, **args):
    r = rpc('tools/call', {'name': tool_name, 'arguments': args})
    res = r.get('result', {})
    return res, res.get('content', [{}])[0].get('text', '')


def check(label, ok, detail=''):
    global PASS, FAIL
    if ok:
        PASS += 1
        print('PASS', label)
    else:
        FAIL += 1
        print('FAIL', label, detail[:400])


try:
    r = rpc('initialize', {'protocolVersion': '2024-11-05'})
    check('initialize', r.get('result', {}).get('serverInfo', {}).get('name') == 'yipai-canvas', str(r))
    r = rpc('tools/list')
    tools = r.get('result', {}).get('tools', [])
    names = [t['name'] for t in tools]
    check('tools/list 22 个分类工具', len(tools) == 22 and 'node_patch' in names and 'wire_connect' in names and 'step_add' in names and 'step_move' in names and 'fn_add' in names and 'fn_step_call' not in names, str(names))
    check('工具均有 schema 与说明', all(t.get('inputSchema', {}).get('type') == 'object' and t.get('description') for t in tools))

    res, text = tool('canvas_read')
    check('canvas_read 空画布', not res.get('isError') and '计算节点' in text, text[:200])

    res, text = tool('canvas_clear', confirm=True)
    check('清空画布', not res.get('isError') and '已清空' in text, text[:200])

    nodes = [
        dict(id='start', name='起点', op='输入', value='1', desc='乘法表的第一个因数'),
        dict(id='end', name='终点', op='常量', value='9', desc='乘法表的最后一个因数'),
        dict(id='seq', name='1 到 9', op='区间', desc='生成两个因数共用的数列'),
        dict(id='pair', name='两两组合', op='组合', desc='横轴与纵轴两两配对'),
        dict(id='flt', name='只要下三角', op='筛选', formula='x.甲<=x.乙', desc='去掉重复对称项'),
        dict(id='prod', name='乘积', op='添字段', field='积', formula='x.甲*x.乙', desc='给每一对算出乘积'),
        dict(id='tbl', name='乘法表', op='格式表', desc='排成可读的表格'),
    ]
    for n in nodes:
        res, text = tool('node_add', **n)
        check('加节点 ' + n['id'], not res.get('isError') and ('新增节点 [' + n['id'] + ']') in text, text[:200])

    wires = [('start', 'seq', 0), ('end', 'seq', 1), ('seq', 'pair', 0), ('seq', 'pair', 1),
             ('pair', 'flt', 0), ('flt', 'prod', 0), ('prod', 'tbl', 0)]
    for a, b, port in wires:
        res, text = tool('wire_connect', **{'from': a, 'to': b, 'port': port})
        check(f'连线 {a}→{b}#{port}', not res.get('isError') and '连线' in text, text[:200])

    res, text = tool('canvas_read')
    check('读回 7 节点与依赖', not res.get('isError') and '[tbl]' in text and '← prod' in text, text[:600])

    res, text = tool('graph_run')
    check('GCC 跑通九九乘法表', not res.get('isError') and '9\\t9\\t81' in text, text[:500])

    res, text = tool('node_patch', id='end', value='3')
    check('精准改一个值', not res.get('isError') and '修改 [end]' in text, text[:200])

    res, text = tool('graph_run')
    check('改后结果随之改变', not res.get('isError') and '3\\t3\\t9' in text and '9\\t9\\t81' not in text, text[:400])

    res, text = tool('node_patch', id='不存在', value='1')
    check('错误 id 被拒绝', res.get('isError') is True, text[:200])

    res, text = tool('wire_connect', **{'from': 'tbl', 'to': 'start', 'port': 0})
    check('连线端口越界被拒绝', res.get('isError') is True, text[:200])

    res, text = tool('graph_source')
    check('源码与行号映射', not res.get('isError') and 'step_' in text and '行号' in text, text[:200])

    # --- 步骤级工具：AI 只给思路，逐步搭自定义节点 ---
    tool('canvas_clear', confirm=True)
    tool('node_add', id='nums', name='乱序', op='列表', value='[1,2,3,4]', desc='测试数据')
    tool('node_add', id='acc', name='累加', op='自定义', desc='把一列数加起来')
    tool('wire_connect', **{'from': 'nums', 'to': 'acc', 'port': 0})
    res, text = tool('step_add', node='acc', id='a1', kind='取输入', desc='取输入的集合', **{'in': 0, 'as': 'L'})
    check('step_add 取输入', not res.get('isError') and 'a1' in text, text[:200])
    tool('step_add', node='acc', id='a2', kind='声明', desc='累加器清零', **{'as': 's', 'type': '数字', 'expr': '0'})
    tool('step_add', node='acc', id='a3', kind='遍历', desc='逐项处理', **{'from': 'L', 'as': 'x'})
    tool('step_add', node='acc', id='a4', kind='赋值', desc='加上当前项', to='s', expr='s+x', path=['a3'])
    tool('step_add', node='acc', id='a5', kind='返回', desc='返回总和', expr='s')
    res, text = tool('canvas_read')
    check('canvas_read 展开步骤树', 'a1.' in text and '逐项处理' in text and '累加器清零' in text, text[:400])
    res, text = tool('graph_run')
    check('步骤化自定义 GCC 运行', not res.get('isError') and 'acc = 10' in text and 'nums = [1, 2, 3, 4]' in text, text[:300])
    res, text = tool('step_patch', node='acc', id='a2', expr='100', desc='改大初值')
    check('step_patch 精准改', not res.get('isError') and 'a2' in text and '改大初值' in text, text[:200])
    res, text = tool('graph_run')
    check('步骤改后结果变化', not res.get('isError') and '110' in text, text[:300])
    res, text = tool('step_move', node='acc', id='a5', by=-1)
    check('step_move 调整顺序', not res.get('isError') and '移动' in text, text[:200])
    res, text = tool('step_remove', node='acc', id='a5', path=[])
    check('step_remove 删除步骤', not res.get('isError') and '删除' in text, text[:200])

    tool('canvas_clear', confirm=True)
    print('\n==== PASS %d / FAIL %d ====' % (PASS, FAIL))
finally:
    P.stdin.close()
    try:
        P.wait(timeout=5)
    except subprocess.TimeoutExpired:
        P.kill()

sys.exit(1 if FAIL else 0)

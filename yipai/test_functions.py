# -*- coding: utf-8 -*-
"""函数库（菜谱本）端到端测试：MCP stdio → 8793 → graph_state → GCC。
用法：先启动编程画布服务，再 python -X utf8 test_functions.py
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
            raise RuntimeError('MCP 退出：' + P.stderr.read().decode('utf8', 'replace'))
        m = json.loads(line.decode('utf8'))
        if m.get('id') == seq:
            return m


def tool(_tool, **args):
    r = rpc('tools/call', {'name': _tool, 'arguments': args})
    res = r.get('result', {})
    return res, res.get('content', [{}])[0].get('text', '')


def check(label, ok, detail=''):
    global PASS, FAIL
    if ok:
        PASS += 1; print('PASS', label)
    else:
        FAIL += 1; print('FAIL', label, str(detail)[:300])


try:
    r = rpc('initialize', {'protocolVersion': '2024-11-05'})
    check('initialize', r.get('result', {}).get('serverInfo', {}).get('name') == 'yipai-canvas')
    r = rpc('tools/list')
    names = [t['name'] for t in r.get('result', {}).get('tools', [])]
    check('22 个工具含函数库', len(names) == 22 and all(x in names for x in
          ('fn_add', 'fn_patch', 'fn_remove', 'fn_step_add', 'fn_step_patch', 'fn_step_remove', 'fn_step_move')), str(names))

    tool('canvas_clear', confirm=True, funcs=True)

    # 造第一个函数：自然衰减（声明 + 返回）
    res, txt = tool('fn_add', id='decay', name='自然衰减', desc='注意力随时间下降',
                    params=json.dumps(['cur', 't']), steps='[]')
    check('fn_add 定义空壳', not res.get('isError'), txt)
    tool('fn_step_add', func='decay', id='s1', kind='声明', desc='当前值',
         **{'as': 'c', 'type': '数字', 'expr': 'cur'})
    tool('fn_step_add', func='decay', id='s2', kind='返回', desc='指数衰减',
         **{'type': '数字', 'expr': 'c*pow(0.3679,t/2)'})

    # 造第二个函数：内部调用第一个（函数互调）
    res, txt = tool('fn_add', id='attn', name='注意力衰减', desc='衰减加兴趣补偿',
                    params=json.dumps(['cur', 't', 'interest']), steps='[]')
    check('fn_add 第二个函数', not res.get('isError'), txt)
    tool('fn_step_add', func='attn', id='s1', kind='调用', desc='先算自然衰减',
         fn='decay', args=json.dumps(['cur', 't']), **{'as': 'base'})
    tool('fn_step_add', func='attn', id='s2', kind='声明', desc='兴趣补偿',
         **{'as': 'comp', 'type': '数字', 'expr': 'interest*0.1'})
    tool('fn_step_add', func='attn', id='s3', kind='返回', desc='相加',
         **{'type': '数字', 'expr': 'base+comp'})

    res, txt = tool('canvas_read')
    check('canvas_read 展示函数库', not res.get('isError') and '函数库' in txt and '注意力衰减' in txt, txt[:300])

    # 画布上多次调用同一个函数 + 调用互调函数
    for n in (dict(id='cur', name='当前', op='输入', value='100'),
              dict(id='t', name='时间', op='输入', value='4'),
              dict(id='it', name='兴趣', op='输入', value='8')):
        tool('node_add', **n)
    tool('node_add', id='a1', name='衰减A', op='调用', fn='decay')
    tool('wire_connect', **{'from': 'cur', 'to': 'a1', 'port': 0})
    tool('wire_connect', **{'from': 't', 'to': 'a1', 'port': 1})
    tool('node_add', id='a2', name='注意力', op='调用', fn='attn')
    tool('wire_connect', **{'from': 'cur', 'to': 'a2', 'port': 0})
    tool('wire_connect', **{'from': 't', 'to': 'a2', 'port': 1})
    tool('wire_connect', **{'from': 'it', 'to': 'a2', 'port': 2})

    res, txt = tool('graph_run')
    check('GCC 跑通复用+互调', not res.get('isError') and '13.5' in txt and '14.3' in txt, txt[:300])

    # 精准改函数内部一步，所有调用点结果随之变化
    res, txt = tool('fn_step_patch', func='attn', id='s2', expr='interest*0.5', desc='补偿加大')
    check('fn_step_patch 改内部步骤', not res.get('isError'), txt)
    res, txt = tool('graph_run')
    check('改后调用结果随之变化', not res.get('isError') and '17.5' in txt, txt[:300])

    # 非法改动整体拒绝
    res, txt = tool('fn_remove', id='decay')
    check('删除仍被使用的函数被拒', res.get('isError') is True, txt)
    res, txt = tool('fn_step_add', func='decay', id='s3', kind='调用', desc='反向调用',
                    fn='attn', args=json.dumps(['c', 't']), **{'as': 'x'})
    check('函数调用成环被拒', res.get('isError') is True, txt)

    tool('canvas_clear', confirm=True, funcs=True)
    print('\n==== PASS %d / FAIL %d ====' % (PASS, FAIL))
finally:
    P.stdin.close()
    try:
        P.wait(timeout=5)
    except subprocess.TimeoutExpired:
        P.kill()

sys.exit(1 if FAIL else 0)

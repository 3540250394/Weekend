"""一拍·演法 MCP（stdio，零依赖）：所有工具落到 cognition.kernel.dispatch。

用法：python -I -X utf8 yipai/cognition/mcp.py --root <隔离工程目录>
不调用任何模型；只暴露确定性内核能力。
"""
from __future__ import annotations
import json, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cognition import kernel

SERVER = {'name': 'yipai-cognition', 'version': '1.0.0'}
DESC = {
    'concept_create': '新建概念（稳定 UID、不可变首版）',
    'concept_update': '按 expect_rev 精准修改概念；版本冲突直接拒绝',
    'concept_delete': '删除概念（保留历史版本，可恢复）',
    'concept_read': '读取概念定义、版本、依赖',
    'concept_list': '列出当前分支概念及完整性状态',
    'concept_link': '记录展示/因果/证据等关系，不自动成为执行依赖',
    'concept_check': '检查可执行性、缺失前提与反例',
    'model_impact': '列出受某概念影响的调用与下游',
    'model_run': '实际编译执行目标概念，返回真实结果与源码 SHA-256',
    'model_trace': '从运行记录追溯定义版本、步骤与输入来源',
    'run_read': '读取历史运行结果，并标记是否因定义变化而失效',
    'experiment_fork': '从当前分支建立独立世界分支',
    'experiment_compare': '相同输入下比较两个分支的定义与结果差异',
    'revision_restore': '恢复概念的历史版本',
    'counterexample_add': '保存例证/边界/反例测试',
    'test_run': '用真实执行后端跑样例与反例',
    'evidence_attach': '附加证据及来源',
    'tree_anchor_check': '校验树图重编号后旧绑定是否错位',
    'input_from_audio': '读取单声道 16 位 WAV 并计算每 20 毫秒峰值',
}


def tools():
    return [{'name': n, 'description': DESC.get(n, n),
             'inputSchema': {'type': 'object', 'properties': {}, 'additionalProperties': True}}
            for n in kernel.TOOLS]


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    root = None
    if '--root' in argv:
        root = argv[argv.index('--root') + 1]
    root = Path(root or kernel.ROOT / '认知工程').resolve()
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')

    def send(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
        sys.stdout.flush()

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
                result = {'protocolVersion': (msg.get('params') or {}).get('protocolVersion') or '2024-11-05',
                          'capabilities': {'tools': {'listChanged': False}}, 'serverInfo': SERVER}
            elif method == 'ping':
                result = {}
            elif method == 'tools/list':
                result = {'tools': tools()}
            elif method == 'tools/call':
                p = msg.get('params') or {}
                name, args = p.get('name', ''), p.get('arguments') or {}
                try:
                    text = kernel.dispatch(root, name, args)
                    result = {'content': [{'type': 'text', 'text': text}]}
                except Exception as e:
                    result = {'content': [{'type': 'text', 'text': '操作失败：' + str(e)[:1200]}], 'isError': True}
            else:
                send({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': '未知方法 ' + method}})
                continue
            send({'jsonrpc': '2.0', 'id': mid, 'result': result})
        except Exception as e:
            send({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32603, 'message': str(e)[:500]}})


if __name__ == '__main__':
    main()

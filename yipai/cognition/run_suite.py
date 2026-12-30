"""单步验收运行器：每个测试独立子进程，硬超时杀进程树，卡住不拖垮整场。

用法（在 yipai 目录下）：
    "C:/Python314/python.exe" -I -X utf8 cognition/run_suite.py            # 全部逐个跑
    "C:/Python314/python.exe" -I -X utf8 cognition/run_suite.py --only test_B01   # 只跑名字含 test_B01 的
    "C:/Python314/python.exe" -I -X utf8 cognition/run_suite.py --file test_acceptance.py
    "C:/Python314/python.exe" -I -X utf8 cognition/run_suite.py --timeout 300

结果写入 cognition/验收运行报告.json 与 .md；每项状态 PASS/FAIL/TIMEOUT/ERROR。
"""
from __future__ import annotations
import argparse, json, subprocess, sys, time, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PY = sys.executable
HEAVY = ('test_B01', 'test_F03', 'test_F04', 'test_G09')


def collect(file):
    sys.path.insert(0, str(ROOT))
    sys.path.insert(0, str(HERE))
    mod = __import__(file[:-3])
    suite = unittest.TestLoader().loadTestsFromModule(mod)
    out = []

    def walk(s):
        for t in s:
            if isinstance(t, unittest.TestSuite):
                walk(t)
            else:
                out.append(t)
    walk(suite)
    return [(t.__class__.__name__, t._testMethodName) for t in out]


def kill_tree(pid):
    subprocess.run(['taskkill', '/F', '/T', '/PID', str(pid)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run_one(file, cls, name, timeout):
    cmd = [PY, '-I', '-X', 'utf8', '-W', 'ignore::ResourceWarning',
           '-m', 'unittest', 'discover', '-s', str(HERE), '-p', file, '-v', '-k', name]
    t0 = time.time()
    p = subprocess.Popen(cmd, cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        out, _ = p.communicate(timeout=timeout)
        status = 'PASS' if p.returncode == 0 else 'FAIL'
    except subprocess.TimeoutExpired:
        kill_tree(p.pid)
        try:
            out, _ = p.communicate(timeout=15)
        except Exception:
            out = b''
        status = 'TIMEOUT'
    text = out.decode('utf8', 'replace')
    return {'file': file, 'class': cls, 'test': name, 'status': status,
            'seconds': round(time.time() - t0, 1), 'tail': text[-3000:]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--file', default='test_v1.py')
    ap.add_argument('--only', default='')
    ap.add_argument('--timeout', type=int, default=240)
    ap.add_argument('--append', action='store_true', help='把结果累积进验收运行报告.json，中断不丢进度')
    a = ap.parse_args()
    tests = collect(a.file)
    if a.only:
        tests = [t for t in tests if a.only in t[1] or a.only in t[0]]
    report = HERE / '验收运行报告.json'
    merged = {}
    if a.append and report.exists():
        try:
            for r in json.loads(report.read_text('utf8')):
                merged[(r['file'], r['class'], r['test'])] = r
        except (ValueError, OSError):
            pass
    results = []
    for i, (cls, name) in enumerate(tests, 1):
        limit = max(a.timeout, 600) if any(h in name for h in HEAVY) else a.timeout
        print('[%d/%d] %s.%s (限%ds)' % (i, len(tests), cls, name, limit), flush=True)
        r = run_one(a.file, cls, name, limit)
        results.append(r)
        merged[(a.file, cls, name)] = dict(r)
        print('    -> %s %.1fs' % (r['status'], r['seconds']), flush=True)
        if r['status'] != 'PASS':
            print('    ' + r['tail'][-600:].replace('\n', '\n    '), flush=True)
        results = list(merged.values())
        report.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding='utf8')
    n = {s: sum(1 for r in results if r['status'] == s) for s in ('PASS', 'FAIL', 'TIMEOUT', 'ERROR')}
    lines = ['# 单步验收运行报告', '', '文件：%s' % a.file, '']
    lines += ['| 测试 | 状态 | 秒 |', '|---|---|---|']
    lines += ['| %s.%s | %s | %s |' % (r['class'], r['test'], r['status'], r['seconds']) for r in results]
    lines += ['', '合计：%s' % json.dumps(n, ensure_ascii=False)]
    (HERE / '验收运行报告.md').write_text('\n'.join(lines), encoding='utf8')
    print('DONE', json.dumps(n, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
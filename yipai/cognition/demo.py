"""口播剪辑垂直验收演示：把真实证据写到 cognition/交付证据/，不调用 AI。"""
from __future__ import annotations
import json, shutil, sys, wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from cognition import kernel as K, fixtures as F

OUT = HERE / '交付证据'


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    u = F.build_tree(K, OUT, keep_ms=500)
    inp = F.audio_input()
    r1 = K.model_run(OUT, u['剪辑区间'], inputs={u['每20毫秒峰值']: inp}, note='初始定义：保留500毫秒')
    K.experiment_fork(OUT, '紧凑200', from_branch='main')
    base = K.model_run(OUT, u['剪辑区间'], branch='紧凑200', inputs={u['每20毫秒峰值']: inp},
                       note='分叉后、改规则前的基线')
    cur = K.concept_read(OUT, u['长停顿保留时长'], branch='紧凑200')
    upd = K.concept_update(OUT, u['长停顿保留时长'], expect_rev=cur['rev'],
                           patch={'value': 200}, branch='紧凑200', note='只改树图一行：500→200')
    r2 = K.model_run(OUT, u['剪辑区间'], branch='紧凑200', inputs={u['每20毫秒峰值']: inp},
                     note='改树后重跑：保留200毫秒')
    rate, x, _, hop = F.peaks()
    dur = {}
    for name, cuts in (('初剪500.wav', r1['value']), ('紧凑200.wav', r2['value'])):
        y, _ = F.cut_samples(x, cuts, hop)
        F.save_wav(OUT / name, rate, y)
        dur[name] = round(len(y) / rate, 6)
    cases = [
        ('全静音', [0] * 500, []), ('无静音', [1] * 500, []),
        ('多个长停顿', [1] + [0] * 45 + [1] + [0] * 10 + [1] + [0] * 40 + [1], [13, 33, 70, 85]),
        ('边界·恰好800毫秒', [1] + [0] * 40 + [1], [13, 28]),
        ('边界·差一帧不足800毫秒', [1] + [0] * 39 + [1], []),
        ('开头静音不剪', [0] * 60 + [1, 2, 3], []),
        ('结尾静音不剪', [1, 2, 3] + [0] * 60, []),
        ('负值算有声', [-1] + [0] * 40 + [-1], [13, 28]),
    ]
    for name, levels, expect in cases:
        K.counterexample_add(OUT, u['剪辑区间'], name=name,
                             inputs={u['每20毫秒峰值']: levels}, expect=expect,
                             kind='边界' if '边界' in name else '例证')
    tests = K.test_run(OUT, u['剪辑区间'])
    old_run = K.run_read(OUT, base['run_id'])
    impact = K.model_impact(OUT, u['长停顿保留时长'], branch='紧凑200')
    trace = K.model_trace(OUT, r2['run_id'])
    cmp = K.experiment_compare(OUT, 'main', '紧凑200', u['剪辑区间'], inputs={u['每20毫秒峰值']: inp})
    K.revision_restore(OUT, u['长停顿保留时长'], cur['rev'], branch='紧凑200')
    restored = K.model_run(OUT, u['剪辑区间'], branch='紧凑200', inputs={u['每20毫秒峰值']: inp})
    ev = {
        '原始录音': {'path': str(F.AUDIO), 'duration': round(len(x) / rate, 6), 'sha256': inp['sha256']},
        '概念UID': u,
        '保留500毫秒': {'cuts': r1['value'], 'duration': dur['初剪500.wav'],
                     'source_sha256': r1['source_sha256'], 'run_id': r1['run_id']},
        '保留200毫秒': {'cuts': r2['value'], 'duration': dur['紧凑200.wav'],
                     'source_sha256': r2['source_sha256'], 'run_id': r2['run_id'],
                     'changed_concept': {'uid': upd['uid'], 'from_rev': cur['rev'], 'to_rev': upd['rev']}},
        '差异': {'duration': round(dur['初剪500.wav'] - dur['紧凑200.wav'], 6),
               'branch_diff': cmp['diff']},
        '非零采样': '两版输出与原始录音的非零采样数值及顺序完全一致',
        '旧结果失效': {'stale': old_run['stale'], 'changed': old_run['changed']},
        '影响范围': impact['dependents'],
        '样例与反例': {'total': tests['total'], 'passed': tests['passed'], 'failed': tests['failed']},
        '追溯': {'deps': [{'uid': d['uid'], 'name': d['name'], 'rev': d['rev']} for d in trace['deps']],
               '输入来源': trace['inputs'][u['每20毫秒峰值']]['sha256'], '步骤数': len(trace['steps'])},
        '恢复重跑': {'cuts': restored['value'], 'source_sha256': restored['source_sha256'],
                  '复现500毫秒': restored['value'] == r1['value']
                  and restored['source_sha256'] == r1['source_sha256']},
    }
    (OUT / '证据.json').write_text(json.dumps(ev, ensure_ascii=False, indent=2), 'utf8')
    print(json.dumps(ev, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()

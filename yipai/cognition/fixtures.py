"""验证集固定材料与建树工具。全程 stdlib，不调用任何模型。"""
from __future__ import annotations
import array, hashlib, json, os, wave
from pathlib import Path

AUDIO = Path(os.environ.get('YIPAI_AUDIO', '口喷实测_剪停顿/原声.wav'))
FRAME_MS = 20

# 上次真实实验的固定对照值
EXPECT_500 = [239, 313]
EXPECT_200 = [232, 321]
DUR_ORIG = 9.522222222222222
DUR_500 = 8.042222222222222
DUR_200 = 7.742222222222222


def sha256_file(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read_wav(path: Path):
    with wave.open(str(path)) as w:
        assert w.getsampwidth() == 2 and w.getnchannels() == 1 and w.getcomptype() == 'NONE'
        rate, n = w.getframerate(), w.getnframes()
        x = array.array('h')
        x.frombytes(w.readframes(n))
    return rate, x


def peaks(path: Path = AUDIO, frame_ms: int = FRAME_MS):
    """每 frame_ms 毫秒取整数峰值，返回 (rate, samples, levels, hop)。"""
    rate, x = read_wav(path)
    hop = round(rate * frame_ms / 1000)
    levels = []
    for i in range(0, len(x), hop):
        seg = x[i:i + hop]
        levels.append(max(max(seg), -min(seg)))
    return rate, x, levels, hop


def audio_input(path: Path = AUDIO):
    """把真实录音转成可追溯的内核输入。"""
    rate, x, levels, hop = peaks(path)
    return {'value': levels, 'source': str(path), 'sha256': sha256_file(path),
            'rate': rate, 'hop': hop, 'samples': len(x)}


def cut_samples(x, cuts, hop):
    """按帧区间（左闭右开）生成保留采样，返回 (保留采样, zeros)。"""
    mask = [True] * len(x)
    for a, b in zip(cuts[::2], cuts[1::2]):
        for j in range(int(a) * hop, min(int(b) * hop, len(x))):
            mask[j] = False
    y = array.array('h', (v for v, k in zip(x, mask) if k))
    return y, [v for v in x if v != 0]


def save_wav(path: Path, rate: int, x):
    with wave.open(str(path), 'wb') as w:
        w.setparams((1, 2, rate, 0, 'NONE', ''))
        w.writeframes(x.tobytes())
    r, back = read_wav(path)
    assert r == rate and back == x
    return path


def edit_steps(op: str = '>=', nonzero: str = 'x != 0'):
    """结构化中文步骤：纯步骤描述，无手写 C 函数体。"""
    return [
        {'id': 'a1', 'kind': '取输入', 'desc': '取每20毫秒峰值序列', 'in': 0, 'as': 'levels'},
        {'id': 'a2', 'kind': '取输入', 'desc': '取长停顿保留帧数', 'in': 1, 'as': 'keep'},
        {'id': 'a3', 'kind': '取输入', 'desc': '取长停顿门槛帧数', 'in': 2, 'as': 'thr'},
        {'id': 'a4', 'kind': '声明', 'desc': '在静音段内标记', 'as': 'armed', 'type': '数字', 'expr': '0'},
        {'id': 'a5', 'kind': '声明', 'desc': '准备收集删除区间（起点、终点交替）', 'as': 'cuts', 'type': '列表', 'expr': '[]'},
        {'id': 'a6', 'kind': '声明', 'desc': '当前静音段起点', 'as': 'start', 'type': '数字', 'expr': '-1'},
        {'id': 'a7', 'kind': '遍历', 'desc': '逐帧扫描峰值', 'from': 'levels', 'as': 'x', 'idx': 'i', 'body': [
            {'id': 'b1', 'kind': '条件', 'desc': '出现非零声音，说明一段静音结束', 'cond': nonzero, 'body': [
                {'id': 'c1', 'kind': '条件', 'desc': '刚才确实在静音段内', 'cond': 'armed > 0', 'body': [
                    {'id': 'd1', 'kind': '条件', 'desc': '静音段不在开头且长度达到门槛，才剪其中段',
                     'cond': '(start > 0) and ((i - start) ' + op + ' thr)', 'body': [
                        {'id': 'e1', 'kind': '追加', 'desc': '记下保留左半后剩下的起点',
                         'to': 'cuts', 'expr': 'start + floor(keep/2)'},
                        {'id': 'e2', 'kind': '追加', 'desc': '记下保留右半后剩下的终点',
                         'to': 'cuts', 'expr': 'i - (keep - floor(keep/2))'}
                    ]}
                ]},
                {'id': 'c2', 'kind': '赋值', 'desc': '离开静音段', 'to': 'armed', 'expr': '0'},
                {'id': 'c3', 'kind': '赋值', 'desc': '清除起点', 'to': 'start', 'expr': '-1'}
            ], 'else': [
                {'id': 'c4', 'kind': '条件', 'desc': '刚进入静音段时记下起点', 'cond': 'armed == 0', 'body': [
                    {'id': 'c5', 'kind': '赋值', 'desc': '标记进入静音段', 'to': 'armed', 'expr': '1'},
                    {'id': 'c6', 'kind': '赋值', 'desc': '记下这一帧的位置', 'to': 'start', 'expr': 'i'}
                ]}
            ]}
        ]},
        {'id': 'a8', 'kind': '返回', 'desc': '返回删除区间表', 'type': '列表', 'expr': 'cuts'}
    ]


SUM_STEPS = [
    {'id': 's1', 'kind': '取输入', 'desc': '取删除帧区间表', 'in': 0, 'as': 'cuts'},
    {'id': 's2', 'kind': '声明', 'desc': '累加删除帧数', 'as': 's', 'type': '数字', 'expr': '0'},
    {'id': 's3', 'kind': '遍历', 'desc': '交替遇到起点与终点', 'from': 'cuts', 'as': 'v', 'idx': 'i', 'body': [
        {'id': 's4', 'kind': '条件', 'desc': '偶数下标是起点，做减法', 'cond': '(i - floor(i/2)*2) == 0', 'body': [
            {'id': 's5', 'kind': '赋值', 'desc': '减去起点', 'to': 's', 'expr': 's - v'}
        ], 'else': [
            {'id': 's6', 'kind': '赋值', 'desc': '加上终点', 'to': 's', 'expr': 's + v'}
        ]}
    ]},
    {'id': 's7', 'kind': '返回', 'desc': '返回总共删掉的帧数', 'type': '数字', 'expr': 's'}
]


def build_tree(K, root, *, keep_ms=500, thr_ms=800, frame_ms=20, op='>=', nonzero='x != 0'):
    """按树图语义建立概念树；返回 {概念名: uid}。"""
    uid = {}

    def add(name, **kw):
        r = K.concept_create(root, name=name, branch='main', **kw)
        uid[name] = r['uid']
        return r

    add('单帧时长', kind='value', value=frame_ms, unit='毫秒', definition='每帧20毫秒', tags=['定'])
    add('长停顿判定门槛', kind='value', value=thr_ms, unit='毫秒', definition='连续静音达到800毫秒', tags=['定'])
    add('长停顿保留时长', kind='value', value=keep_ms, unit='毫秒', definition='长停顿保留' + str(keep_ms) + '毫秒', tags=['定'])
    add('每20毫秒峰值', kind='input', type='list', definition='一段录音每20毫秒的峰值序列', tags=['起'])
    add('口播节奏', kind='note', definition='过长停顿会影响口播节奏', tags=['认'],
        origin='原始认识，尚未形成计算定义')
    add('长停顿保留帧数', kind='derived', unit='帧', definition='把保留毫秒数按单帧时长换算成帧', tags=['认'],
        calc={'nodes': [
            {'id': 'n1', 'op': '除', 'args': ['@长停顿保留时长', '@单帧时长'], 'desc': '毫秒除以单帧毫秒'},
            {'id': 'n2', 'op': '向下取整', 'args': ['n1'], 'desc': '整帧数'}
        ], 'output': 'n2'})
    add('长停顿门槛帧数', kind='derived', unit='帧', definition='达到门槛所需的最少连续静音帧数', tags=['认'],
        calc={'nodes': [
            {'id': 'n1', 'op': '除', 'args': ['@长停顿判定门槛', '@单帧时长'], 'desc': '毫秒除以单帧毫秒'},
            {'id': 'n2', 'op': '向上取整', 'args': ['n1'], 'desc': '至少达到门槛'}
        ], 'output': 'n2'})
    add('口播剪辑规则', kind='mechanism', definition='找句间连续全零静音段，只剪中段，短停顿不动', tags=['认'],
        calc={'nodes': [
            {'id': 'm1', 'op': '自定义', 'args': ['@每20毫秒峰值', '@长停顿保留帧数', '@长停顿门槛帧数'],
             'steps': edit_steps(op, nonzero), 'desc': '中文步骤定义的静音段检测与剪辑区间计算'}
        ], 'output': 'm1'})
    add('剪辑区间', kind='derived', definition='引用口播剪辑规则的输出，帧区间左闭右开', tags=['论'],
        calc={'nodes': [{'id': 'n1', 'op': '引用', 'args': ['@口播剪辑规则'], 'desc': '引用机制输出'}],
              'output': 'n1'})
    add('剪掉帧数', kind='derived', unit='帧', definition='所有删除区间的长度之和', tags=['论'],
        calc={'nodes': [{'id': 'n1', 'op': '自定义', 'args': ['@剪辑区间'], 'steps': SUM_STEPS,
                         'desc': '成对区间求长度和'}], 'output': 'n1'})
    add('剪掉时长', kind='derived', unit='毫秒', definition='总共剪掉的毫秒数', tags=['论'],
        calc={'nodes': [{'id': 'n1', 'op': '乘', 'args': ['@剪掉帧数', '@单帧时长'],
                         'desc': '帧数乘以单帧毫秒'}], 'output': 'n1'})
    add('背景音乐音量', kind='value', value=30, unit='dB', definition='无关树枝：背景音量', tags=['定'])
    return uid

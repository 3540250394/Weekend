"""审计：账本从正文长出来，到期主动喊你。只读，不改稿、不写账、不碰正文。

五个入口：
- voice(book, number)        视角审计：谁在说话，哪一拍偷换了人称
- ai(book, number)           AI 味体检：句长均匀度、套话密度、段长节奏
- leak(book, number)         穿帮：账本里"不该知道的人"在正文里提了这件事
- foreshadow(book)           伏笔到期：埋了多久没动静，该收了没有
- asof(book, number)         按章回看：只看截至第 N 章成立的账

所有函数只返回候选与证据，不落盘。要写账请走 ledger，要改稿请走 cut/publish。
"""
import re
import statistics

import library_store as lib

CJK = re.compile(r'[\u4e00-\u9fa5]')
QUOTED = re.compile(r'“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|‘[^’]*’', re.S)
ONE = re.compile(r'(?<![\u4e00-\u9fa5])(?:我|我们|咱|咱们)(?!们)')
THREE = re.compile(r'(?:他|她|他们|她们)')
CLICHE = re.compile(r'不禁|竟然|顿时|缓缓|轻轻|微微|刹那|瞬间|莫名|一丝|一抹|一股|涌上心头|难以言喻|五味杂陈|不由自主|心中一凛|空气仿佛|眼神一暗|嘴角勾起')
METAPHOR = re.compile(r'像|如同|宛如|好似|仿佛|恍若')
DASH = re.compile(r'——|…')
ADV = re.compile(r'很|非常|十分|极其|格外|异常|无比|无比地')
NEG_BOUND = re.compile(r'未|不|没|尚未|暂|未知|隐瞒|保密|不该|不应')
CLOSED = re.compile(r'已收|回收|完成|解决|兑现|收口|已揭')
NOT_CLOSED = re.compile(r'未|没|待|尚|不该')


def _is_closed(status):
    """状态里写"未回收"不能算收了——先认否定词，再认收尾词。"""
    s = str(status or '')
    if NOT_CLOSED.search(s):
        return False
    return bool(CLOSED.search(s))
TABLE_INFO = 3
TABLE_CLUE = 5


def _clip(text, limit=80):
    text = ' '.join(str(text or '').split())
    return text if len(text) <= limit else text[:limit] + '…'


def beats(book, number):
    """一章里所有非空拍的 (零基拍号, 读者可见正文)。"""
    data = lib.load(number, book)
    if not data:
        raise ValueError('第 %s 章不存在' % number)
    chapter = data.get('chapter') or {}
    out = []
    for i, beat in enumerate(chapter.get('beats') or []):
        try:
            text = lib.visible(beat)
        except Exception:
            text = beat.get('text') or ''
        if str(text).strip():
            out.append((i, text))
    return chapter, out


def body(book, number):
    chapter, rows = beats(book, number)
    return chapter, rows, '\n\n'.join(t for _, t in rows)


def _narrate(text):
    """剔掉引号里的对白，剩下的才是叙述视角。"""
    return QUOTED.sub('', text)


OPEN_Q = set('“「『"')
CLOSE_Q = set('”」』')


def _strip_dialogue(texts):
    """按整章顺序剔对白：引号常常跨拍才闭合，一拍一拍剔会把后半章当叙述误报。"""
    out = []
    inside = False
    for text in texts:
        buf = []
        for ch in text:
            if not inside and ch in OPEN_Q:
                inside = True
                continue
            if inside and (ch in CLOSE_Q or ch == '"'):
                inside = False
                continue
            if not inside:
                buf.append(ch)
        out.append(''.join(buf))
    return out


def _chapter_numbers(book, number=None):
    if number is not None:
        lib.number(number)
        return [int(number)]
    return [c['n'] for c in lib.chapters(book) if c.get('written')] or [c['n'] for c in lib.chapters(book)]


def voice(book, number=None, start=0, stop=None, limit=20):
    """视角审计：主视角是谁，哪些拍偷换人称。对白里的人称不算。"""
    lib.active(lib.base(book))
    ones = threes = paras = 0
    rows = []
    for n in _chapter_numbers(book, number):
        _, items = beats(book, n)
        picked = items[start:(stop if stop is not None else len(items))]
        plains = _strip_dialogue([t for _, t in picked])
        for (i, text), plain in zip(picked, plains):
            one, three = len(ONE.findall(plain)), len(THREE.findall(plain))
            ones += one
            threes += three
            paras += 1
            if one or three:
                rows.append({'chapter': n, 'beat': i, 'one': one, 'three': three, 'text': _clip(text)})
    dominant = 'one' if ones > threes else 'three'
    if dominant == 'three':
        stray = [r for r in rows if r['one'] and not r['three']]
        mixed = [r for r in rows if r['one'] and r['three']]
    else:
        stray = [r for r in rows if r['three'] and not r['one']]
        mixed = [r for r in rows if r['one'] and r['three']]
    if stray:
        verdict = '视角有偷换：主%s人称的叙述里冒出了%s人称，重看下面这些拍' % (
            '三' if dominant == 'three' else '一', '一' if dominant == 'three' else '三')
    elif mixed:
        verdict = '同拍里一人称与三人称并出，视角在跳动，多半是该拆成两拍'
    else:
        verdict = '视角一致，没有偷换'
    return {
        'scope': '第 %s 章' % number if number is not None else '全书',
        'paragraphs': paras,
        'dominant': dominant,
        'count': {'one': ones, 'three': threes},
        'stray': stray[:limit],
        'mixed': mixed[:limit],
        'strayTotal': len(stray),
        'mixedTotal': len(mixed),
        'verdict': verdict,
    }


def _sentences(text):
    parts = re.split(r'(?<=[。！？!?…])', text)
    return [s for s in parts if len(s.strip()) > 1]


def _density(pattern, text, chars):
    return len(pattern.findall(text)) / max(chars, 1) * 1000


def _squash(x):
    return max(0.0, min(1.0, x))


def ai(book, number=None, limit=6):
    """AI 味体检：句长越整齐、套话越密，分数越高。0 像人，100 像机器。"""
    lib.active(lib.base(book))
    chapters = _chapter_numbers(book, number)
    texts = []
    paras = []
    for n in chapters:
        _, items, text = body(book, n)
        texts.append(text)
        paras.extend(items)
    text = '\n\n'.join(texts)
    chars = len(CJK.findall(text))
    if not chars:
        raise ValueError('这一章还没有正文，先写再体检')
    sentences = _sentences(text)
    lens = [len(s) for s in sentences]
    mean = statistics.mean(lens) if lens else 0
    cv = (statistics.pstdev(lens) / mean) if mean else 0.0
    plens = [len(t) for _, t in paras]
    pmean = statistics.mean(plens) if plens else 0
    pcv = (statistics.pstdev(plens) / pmean) if pmean else 0.0
    cliches = len(CLICHE.findall(text))
    metaphor = len(METAPHOR.findall(text))
    dash = len(DASH.findall(text))
    adv = len(ADV.findall(text))
    d_cliche = cliches / chars * 1000
    d_metaphor = metaphor / chars * 1000
    d_dash = dash / chars * 1000
    d_adv = adv / chars * 1000
    parts = {
        'sentUniform': _squash((0.62 - cv) / 0.32) * 40,
        'cliche': _squash(d_cliche / 3.0) * 20,
        'metaphor': _squash(d_metaphor / 4.0) * 10,
        'dash': _squash(d_dash / 5.0) * 10,
        'adv': _squash(d_adv / 6.0) * 10,
        'paraUniform': _squash((0.55 - pcv) / 0.30) * 10,
    }
    score = round(sum(parts.values()))
    worst = []
    for n, (i, t) in enumerate(paras):
        hits = len(CLICHE.findall(t)) + len(ADV.findall(t))
        if hits:
            worst.append({'chapter': chapters[min(n, len(chapters) - 1)], 'beat': i, 'hits': hits, 'text': _clip(t, 60)})
    worst.sort(key=lambda x: -x['hits'])
    if score >= 60:
        verdict = '像机器写的，长句齐整、套话扎堆，挑几段拆长句、删副词'
    elif score >= 40:
        verdict = '有点机器味，不至于废，把最省事的那几段换成人自己会说的一句话'
    else:
        verdict = '人味够，句子长短是乱的，别改'
    return {
        'scope': '第 %s 章' % number if number is not None else '全书 %d 章' % len(chapters),
        'chars': chars,
        'sentences': len(sentences),
        'paragraphs': len(paras),
        'metrics': {
            'avgSentence': round(mean, 1),
            'sentCv': round(cv, 3),
            'paraCv': round(pcv, 3),
            'clichePerK': round(d_cliche, 2),
            'metaphorPerK': round(d_metaphor, 2),
            'dashPerK': round(d_dash, 2),
            'advPerK': round(d_adv, 2),
        },
        'score': score,
        'parts': {k: round(v, 1) for k, v in parts.items()},
        'worst': worst[:limit],
        'verdict': verdict,
    }


def _ledger_rows(book, table):
    """纯读账本主本，不调 ledger.run——那个会 ensure 建目录建文件，审计不能顺手改书。"""
    import json

    import ledger
    import profiles

    try:
        root = ledger.location(book)
        names = list(profiles.fields(book, ledger.FIELDS))
    except ValueError:
        return []
    if not 1 <= table <= len(names):
        return []
    path = root / (names[table - 1] + '.json')
    if not path.is_file():
        return []
    try:
        data = json.loads(lib.read(path))
    except (ValueError, json.JSONDecodeError):
        return []
    rows = []
    for row in data.get('记录') or []:
        item = dict(row)
        item.pop('_version', None)
        rows.append(item)
    return rows


def _terms(text, least=2):
    """整词 + 长词的前后两字兜底："玉牌来历" 也要能被正文里的"玉牌"命中。"""
    out = []
    for token in re.split(r'[^\u4e00-\u9fa5A-Za-z0-9]+', str(text or '')):
        if len(token) >= least and token not in out:
            out.append(token)
    for token in list(out):
        if len(token) >= 3:
            for frag in (token[:2], token[-2:]):
                if frag not in out:
                    out.append(frag)
    return out


def leak(book, number=None, window=2, limit=20):
    """穿帮：账本 03 记了"某人不知情"，正文里他却提了这件事，就揪出来。"""
    lib.active(lib.base(book))
    rows = _ledger_rows(book, TABLE_INFO)
    if not rows:
        return {'records': 0, 'hits': [], 'scanned': 0,
                'note': '账本 03 人物信息权限还是空的，先记下谁不知道什么，才有得审'}
    watched = [r for r in rows if NEG_BOUND.search(str(r.get('知情边界') or '')) and str(r.get('人物') or '').strip()]
    if not watched:
        return {'records': len(rows), 'hits': [], 'scanned': 0,
                'note': '账本 03 里的知情边界都写了"知道"，没有该保密的人，暂时没有穿帮可审'}
    hits = []
    scanned = 0
    for n in _chapter_numbers(book, number):
        _, items, _ = body(book, n)
        scanned += 1
        plains = _strip_dialogue([t for _, t in items])
        plain = [(i, p) for (i, _), p in zip(items, plains)]
        for i, text in plain:
            near = ' '.join(t for j, t in plain if abs(j - i) <= window)
            for r in watched:
                who = str(r['人物']).strip()
                if who not in near:
                    continue
                terms = [t for t in _terms(r.get('信息')) if t not in who]
                said = [t for t in terms if t in text]
                if not said:
                    continue
                hits.append({
                    'chapter': n,
                    'beat': i,
                    'who': who,
                    'info': _clip(r.get('信息'), 60),
                    'bound': _clip(r.get('知情边界'), 40),
                    'said': said[:4],
                    'text': _clip(text, 90),
                })
    if hits:
        verdict = '有 %d 处穿帮候选：%s 的知情边界写着不知道，正文却提了这件事，回看原文再决定是改边界还是改写' % (len(hits), '、'.join(sorted({h['who'] for h in hits})))
    else:
        verdict = '扫了 %d 章，没有发现不该说的说了' % scanned
    return {'records': len(rows), 'watched': len(watched), 'scanned': scanned,
            'hits': hits[:limit], 'hitTotal': len(hits), 'verdict': verdict}


def _chapter_of(value):
    s = str(value or '')
    s = re.sub(r'\b[0-9a-f]{32}\b', ' ', s)
    s = re.sub(r'第\s*(\d+)\s*章', r' \1 ', s)
    found = re.search(r'\d+', s)
    return int(found.group(0)) if found else None


def foreshadow(book, due_after=20, limit=20):
    """伏笔到期：埋了以后一直没动静的，按沉寂章数排队喊你该收了。"""
    lib.active(lib.base(book))
    rows = _ledger_rows(book, TABLE_CLUE)
    if not rows:
        return {'records': 0, 'due': [], 'sound': [],
                'note': '账本 05 伏笔生命周期还是空的，先记下线索和回收条件'}
    chapters = [c['n'] for c in lib.chapters(book)]
    latest = max(chapters) if chapters else 0
    texts = {}
    for n in chapters:
        try:
            _, _, text = body(book, n)
        except ValueError:
            text = ''
        texts[n] = text
    due, sound, quiet_list = [], [], []
    for r in rows:
        clue = str(r.get('线索') or '').strip()
        status = str(r.get('状态') or '')
        planted = _chapter_of(r.get('章版本')) or 0
        terms = [t for t in _terms(clue) if len(t) >= 2]
        if _is_closed(status):
            sound.append({'id': r.get('编号'), 'clue': _clip(clue, 50), 'status': _clip(status, 30)})
            continue
        last = planted
        for n in chapters:
            if n <= planted:
                continue
            text = texts.get(n) or ''
            if clue and clue in text:
                last = max(last, n)
            elif any(t in text for t in terms[:6]):
                last = max(last, n)
        quiet = max(0, latest - last)
        item = {'id': r.get('编号'), 'clue': _clip(clue, 50), 'status': _clip(status, 30),
                'planted': planted, 'lastSeen': last, 'quiet': quiet, 'due': quiet >= due_after}
        quiet_list.append(item)
        if item['due']:
            due.append(item)
    due.sort(key=lambda x: -x['quiet'])
    quiet_list.sort(key=lambda x: -x['quiet'])
    if due:
        verdict = '有 %d 条该收了：%s 已经 %d 章没动静（阈值 %d 章），这一章要么呼应一句，要么把回收条件往后挪' % (
            len(due), due[0]['clue'], due[0]['quiet'], due_after)
    elif quiet_list:
        verdict = '都在阈值内，最久的是「%s」，静了 %d 章' % (quiet_list[0]['clue'], quiet_list[0]['quiet'])
    else:
        verdict = '该收的都收了'
    return {'records': len(rows), 'latest': latest, 'dueAfter': due_after,
            'due': due[:limit], 'open': quiet_list[:limit], 'sound': sound,
            'dueTotal': len(due), 'verdict': verdict}


TABLES = ['01-读者期待', '02-人物认知时间线', '03-人物信息权限', '04-作者审美保护', '05-伏笔生命周期',
          '06-多章节节奏', '07-盲读反馈', '08-全书资源', '09-创作经验', '10-连载生产']


def asof(book, number):
    """按章回看：只看截至第 N 章已经成立的账，未来的设定不许提前知道。"""
    lib.active(lib.base(book))
    lib.number(number)
    keep, dropped = {}, 0
    for i, name in enumerate(TABLES, 1):
        try:
            rows = _ledger_rows(book, i)
        except ValueError:
            continue
        kept = []
        for r in rows:
            stamp = _chapter_of(r.get('章版本'))
            if stamp is None or stamp <= int(number):
                kept.append(r)
            else:
                dropped += 1
        if kept:
            keep[name] = kept
    return {'asof': int(number), 'tables': keep, 'dropped': dropped,
            'note': '这是截至第 %d 章的账；第 %d 章之后才成立的设定已经藏起来了，别拿未来的事当现在的前提' % (number, number)}

import json
from pathlib import Path

BASE=Path(__file__).with_name('skills')
ROUTES=[('嘴硬|露馅|在乎',52),('动机|突然|选择',55),('反差|好笑|幽默|喜剧',57),('伏笔|回味',58),('太直|潜台词',59),('对话|接话',60),('口吻|人设',61),('节奏|拖沓',62),('说破|留白',63),('没味|情绪',64),('结尾|收尾',65)]

def focus(role,data):
    defaults={'voice':54,'write':44,'length':62,'review':68}
    if role not in defaults:return ''
    cues=str(data.get('repair') or data.get('idea') or '')
    key=next((k for words,k in ROUTES if any(w in cues for w in words.split('|'))),defaults[role])
    bank=json.loads((BASE/'think.json').read_text('utf8'))
    return '\n'+(BASE/'think.txt').read_text('utf8')+'\n本次只用：'+bank[str(key)]

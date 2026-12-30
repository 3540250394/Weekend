import json,re,hashlib
from agents import invoke,obj,arr,S,I,enum

NODE=obj(beat=I,quote=S,actor=S,behavior=S,target=S,lens=S,experience=S,unspoken=S,cause=S,action=S,consequence=S,reader_gap=S,mechanism=S)
CARD=obj(id=S,trigger=S,lens=S,behavior=S,consequence=S,reader_gap=S,humor=S,boundary=S,forbidden=arr(S),evidence=arr(S),status=enum('明示','推断','未决'))

def run(text):
 if not isinstance(text,str) or not text.strip():raise ValueError('没有可逆向的正文')
 if len(text)>80000:raise ValueError('单次文风逆向最多8万字')
 rows=[x.strip() for x in text.splitlines() if x.strip()]
 if not rows:raise ValueError('没有可逆向的正文')
 ctx={'beats':list(enumerate(rows)),'source_hash':hashlib.sha256(text.encode()).hexdigest()}
 actions=invoke('style_actions',ctx,obj(nodes=arr(NODE)))['nodes']
 if len(actions)<1:raise ValueError('没有拆出行为机制')
 for n in actions:
  i=n['beat'];q=n['quote']
  if not 0<=i<len(rows) or not q.strip():raise ValueError('风格行为没有原文锚点')
  def norm(x):return re.sub(r'\s+','',x).replace('“','').replace('”','').replace('「','').replace('」','')
  if norm(q) not in norm(rows[i]):
   # 模型可将一个连续行为跨段概括，必须仍命中同一行或相邻原文行，不允许凭空引句。
   adjacent=''.join(rows[max(0,i-1):min(len(rows),i+2)])
   if norm(q) not in norm(adjacent):
    n['status']='未锚定';n['quote']='';continue
 ctx['nodes']=[n for n in actions if n.get('quote') and n.get('status')!='未锚定']
 if not ctx['nodes']:raise ValueError('模型返回的行为均未能锚定原文')
 cards=invoke('style_mechanisms',ctx,obj(cards=arr(CARD)))['cards']
 if not cards:raise ValueError('没有提取出可复用机制')
 for c in cards:
  if not c['evidence'] or c['status']=='明示' and not c['trigger'].strip():raise ValueError('风格卡缺证据')
 return dict(source_hash=ctx['source_hash'],source_lines=rows,nodes=actions,mechanisms=cards,reading_rule='机制是从本样本归纳的候选，不等于作者意图；迁移前必须用新场景验证。')

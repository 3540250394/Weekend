import json,uuid
import library_store as lib
import profiles

FIELDS={
  "01-读者期待": [
    "编号",
    "触发",
    "读者可能想看",
    "兑现条件",
    "状态",
    "来源",
    "原句",
    "章版本"
  ],
  "02-人物认知时间线": [
    "编号",
    "人物",
    "此前",
    "本次变化",
    "下次检查",
    "来源",
    "原句",
    "章版本"
  ],
  "03-人物信息权限": [
    "编号",
    "人物",
    "信息",
    "渠道",
    "知情边界",
    "来源",
    "原句",
    "章版本"
  ],
  "04-作者审美保护": [
    "编号",
    "偏好",
    "保护对象",
    "修改禁区",
    "适用范围",
    "来源",
    "原句",
    "章版本"
  ],
  "05-伏笔生命周期": [
    "编号",
    "线索",
    "当前解释",
    "回收条件",
    "状态",
    "来源",
    "原句",
    "章版本"
  ],
  "06-多章节节奏": [
    "编号",
    "范围",
    "节奏变化",
    "重复风险",
    "下章检查",
    "来源",
    "原句",
    "章版本"
  ],
  "07-盲读反馈": [
    "编号",
    "类型",
    "读至哪里",
    "停顿或疑问",
    "验证状态",
    "来源",
    "原句",
    "章版本"
  ],
  "08-全书资源": [
    "编号",
    "对象",
    "起始",
    "变化",
    "余量及依据",
    "来源",
    "原句",
    "章版本"
  ],
  "09-创作经验": [
    "编号",
    "触发场景",
    "采用或否决",
    "理由",
    "适用边界",
    "来源",
    "原句",
    "章版本"
  ],
  "10-连载生产": [
    "编号",
    "章节",
    "成文状态",
    "发布状态",
    "排期",
    "来源",
    "原句",
    "章版本"
  ]
}
NAMES=list(FIELDS)

def location(book):
    b=lib.base(book)
    if not (b/'章节').is_dir():raise ValueError('书籍不存在')
    lib.active(b)
    return b/'记忆'/'创作账本'

def markdown(data):
    cols=data['字段']
    def line(row):return '| '+' | '.join(str(x).replace('|','&#124;').replace('\n','<br>') for x in row)+' |'
    return '\n'.join(['# '+data['主题'],'',line(cols),line(['---']*len(cols))]+[line(r.get(k,'') for k in cols) for r in data['记录']])+'\n'

def ensure(book):
    fields_def=profiles.fields(book,FIELDS);names=list(fields_def)
    with lib.LOCK:
        root=location(book);root.mkdir(exist_ok=True,parents=True)
        index=root/'00-入口.md';missing={}
        if not index.exists():missing[index]='# 创作账本\n\nJSON 为主本，MCP ledger 批量同步阅读稿。候选不是事实，模拟不是反馈。\n\n'+'\n'.join(f'- [{k}]({k}.md)' for k in names)
        for name,cols in fields_def.items():
            j=root/(name+'.json');m=j.with_suffix('.md')
            if not j.exists():
                if m.exists():raise ValueError('缺少 JSON 主本，先核对：'+name)
                data={'书号':book or '', '主题':name[3:], '字段':cols,'记录':[]}
                missing[j]=lib.dump(data)
            elif not m.exists():data=json.loads(lib.read(j))
            if not m.exists():missing[m]=markdown(data)
        if missing:
            with lib.transaction(missing):
                for p,text in missing.items():lib.atomic(p,text)
        return root

def run(book,tables,query,changes,offset,limit):
    fields_def=profiles.fields(book,FIELDS);names=list(fields_def)
    def name_of(i):
        if type(i)!=int or not 1<=i<=len(names):raise ValueError('账本编号越界')
        return names[i-1]
    with lib.LOCK:
        root=ensure(book)
        if not 1<=limit<=100 or offset<0:raise ValueError('分页范围错误')
        if not tables and not changes and not query:
            return {'tables':{k:v for k,v in fields_def.items()},'profile':profiles.load(book)}
        loaded={};dirty=set();ids=[]
        def fetch(i):
            name=name_of(i)
            if i not in loaded:
                data=json.loads(lib.read(root/(name+'.json')))
                if data['字段']!=fields_def[name] or data['书号']!=(book or ''):raise ValueError('账本结构或书号不符：'+name)
                loaded[i]=data
            return loaded[i]
        for op in changes:
            i=op['table'];data=fetch(i);rows=data['记录'];fields=op['values'];key=op.get('id')
            if not fields or not set(fields)<=set(data['字段'][1:]) or not all(isinstance(v,str) for v in fields.values()):raise ValueError('未知字段或非文本值')
            if key:
                row=next((x for x in rows if x['编号']==key),None)
                if not row:raise ValueError('记录不存在')
                if op.get('version')!=row.get('_version','0'):raise ValueError('版本冲突，请重新查询')
                data.setdefault('历史',[]).append(row.copy())
            else:
                key=f'{i:02d}-{1+max((int(r["编号"].split("-")[-1]) for r in rows),default=0):03d}'
                row=dict.fromkeys(data['字段'],'');row['编号']=key;rows.append(row)
            row.update(fields);row['_version']=uuid.uuid4().hex
            if not row['来源'].strip():raise ValueError('必须填写来源')
            dirty.add(i);ids.append(dict(id=key,version=row['_version']))
        hits=[]
        for i in dict.fromkeys(tables or ([] if changes else range(1,len(names)+1))):
            for row in fetch(i)['记录']:
                if query.casefold() in ' '.join(row.values()).casefold():hits.append(dict(table=i,version=row.get('_version','0'),row={k:v for k,v in row.items() if k!='_version'}))
        if dirty:
            paths=[root/(name_of(i)+ext) for i in dirty for ext in ('.json','.md')]
            with lib.transaction(paths):
                for i in dirty:
                    name=name_of(i);lib.atomic(root/(name+'.json'),lib.dump(loaded[i]));lib.atomic(root/(name+'.md'),markdown(loaded[i]))
        return dict(changed=ids,total=len(hits),rows=hits[offset:offset+limit])

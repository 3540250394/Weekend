import asyncio,tempfile,json
from pathlib import Path
from mcp import ClientSession,StdioServerParameters
from mcp.client.stdio import stdio_client
async def test():
 cfg=json.loads((Path(__file__).resolve().parents[1]/'.mcp.json').read_text('utf8'))['mcpServers']['yipai']
 with tempfile.TemporaryDirectory() as tmp:
  (Path(tmp)/'章节').mkdir()
  async with stdio_client(StdioServerParameters(**cfg,env={'YIPAI_LIBRARY':tmp})) as (r,w),ClientSession(r,w) as c:
   await c.initialize()
   async def call(name,/,error=False,**kw):
    o=await c.call_tool(name,{'book':'',**kw});assert o.isError==error,(name,o.content)
    if not error:
     assert o.structuredContent is not None,(name,o.content)
     return o.structuredContent
   a=await call('checkout',number=1,new_title='测试');b=await call('cut',take=a['take'],label='写作',ops=[dict(op='spine',text='问'),dict(op='insert',index=0,text='人呢？')]);assert (await call('preview',take=b['take']))['words']==3
   await call('publish',take=b['take'],error=True);await call('publish',take=b['take'],approved=True)
   assert (await call('inspect_cut',number=1,view='prose'))['content']=='人呢？'
   assert (await call('search',phrase='人'))['hits'];await call('brief',number=1);await call('catalog')
   a=await call('checkout',number=1);b=await call('cut',take=a['take'],label='改',ops=[dict(op='replace',index=0,text='山呢？')]);out=await call('publish',take=b['take'],approved=True)
   await call('publish',take=a['take'],approved=True,error=True);back=await call('restore_preview',take=out['backup']);await call('publish',take=back['take'],approved=True);assert (await call('inspect_cut',number=1,view='prose'))['content']=='人呢？';print('stdio OK')
   base=(await call('checkout',number=1))['take']
   g=await call('graph_edit',take=base,ops=[dict(op='add',actor='甲',behavior='问',beat=0,quote='人呢？')])
   hidden=await call('mask',take=g['take'],mode='substitute',start=0,stop=1,reader=['他问了一句。'])
   paced=await call('rhythm',take=hidden['take'],mode='pause',start=0,stop=1)
   card=await call('character',key='甲',profile='寡言');batch=dict(takes=[paced['take']],character_ids=[card['character_id']])
   assert (await call('publish_many',**batch))['previews'][0]['diff']
   await call('publish_many',approved=True,**batch)
   assert (await call('inspect_cut',number=1,view='prose'))['content']=='他问了一句。\n\n……'
   profiles=(await c.call_tool('profile',{'action':'list'})).structuredContent['profiles'];assert {'novel','lyrics','music','song'}<=set(profiles)
   song=(await c.call_tool('new_book',{'title':'黑白副歌','profile':'lyrics'})).structuredContent;sp=song['id']
   got=(await c.call_tool('profile',{'book':sp,'action':'get'})).structuredContent;assert got['id']=='lyrics' and 'rhyme' in got['layers']
   rec=(await c.call_tool('ledger',{'book':sp})).structuredContent;assert 'profile' in rec
   created=await c.call_tool('new_book',{'title':'账本测试'})
   book=created.structuredContent['id'];folder=Path(tmp)/book/'记忆'/'创作账本'
   assert len(list(folder.iterdir()))==21
   changes=[dict(table=5,values={'线索':'旧伞','来源':'第1章'}),dict(table=1,values={'触发':'归还旧伞','来源':'第1章'})]
   out=await call('ledger',book=book,changes=changes,query='旧伞',tables=[1,5]);assert out['total']==2
   change=dict(table=5,**out['changed'][0],values={'状态':'已兑现'})
   await call('ledger',book=book,changes=[change]);await call('ledger',book=book,changes=[changes[1],change],error=True)
   assert (await call('ledger',book=book,query='旧伞'))['total']==2
   assert '已兑现' in (folder/'05-伏笔生命周期.md').read_text('utf8')
   assert (await call('ledger',query='旧伞'))['total']==0
   tp=(await c.call_tool('new_book',{'title':'万能钥匙测试','profile':'thinking'})).structuredContent['id']
   assert '01-问题定义' in (await call('ledger',book=tp))['tables']
   a=await call('discover',book=tp,action='start',data={'goal':'判断文件是否空白'})
   b=await call('discover',book=tp,action='predict',take=a['take'],data=dict(concept='空白',rule='去空格后为空',alternative='长度为零',case='单个空格',prediction='空白',rival='非空白',boundary='纯文本'))
   await call('discover',book=tp,action='observe',take=a['take'],data={},error=True)
   z=await call('discover',book=tp,action='observe',take=b['take'],data=dict(actual='空白',kind='模拟',source='构造例'))
   assert z['status']=='未验'
   actual='空白' if ' '.isspace() else '非空白'
   z=await call('discover',book=tp,action='observe',take=b['take'],data=dict(actual=actual,kind='实测',source='Python str.isspace 单空格'))
   assert z['status']=='本例符合主预测';print('discovery OK')
   text='乖？\n所以不动就是乖么。'
   await call('style_lab',action='save',name='样本',text=text)
   assert (await call('style_lab',action='read',name='样本'))['patterns']['短问接念']['count']==1
   assert not any((await call('style_lab',action='compare',reference='样本',text=text))['delta'].values())
   print('style OK')
   schema=await call('synopsis',book=book,action='schema');assert schema['默认模块']==30 and len(schema['模块']['29']['字段'])==9
   one=await call('synopsis',book=book,action='append',module=17,values={'反转引擎':'A','下一轮问题':'怎么还钱？'})
   two=await call('synopsis',book=book,action='append',module=17,version=one['version'],values={'反转引擎':'A'})
   assert two['modules']['17'][1]['本轮问题']=='怎么还钱？'
   await call('synopsis',book=book,action='append',module=17,version=two['version'],values={'反转引擎':'A'},error=True)
   await call('synopsis',book=book,action='patch',module=17,version=two['version'],values={'新解释':'改口'},error=True)
   back=await call('synopsis',book=book,action='restore',target=one['version'],version=two['version']);assert len(back['modules']['17'])==1
   assert '叶飞' in (await call('brief',book=book,number=1))['style']
   voice=await call('synopsis',book=book,action='append',module=30,version=back['version'],values={'原话':'  未定口述  '})
   assert voice['modules']['30'][0]['原话']=='  未定口述  '
   page=await call('synopsis',book=book,action='patch',module=29,version=voice['version'],values={'衡':'问题甲','旁支':'暂存乙'})
   assert (await call('synopsis',book=book,action='page'))['九藏']['人']=='待定'
   ctx=str((await call('brief',book=book,number=1))['synopsis'])
   assert '问题甲' in ctx and '暂存乙' not in ctx and '未定口述' not in ctx
   await call('synopsis',book=book,action='patch',module=29,version=voice['version'],values={'衡':'过期'},error=True)
   old=await call('synopsis',book=book,action='restore',version=page['version'],target=back['version'])
   assert old['modules']==back['modules']
   print('synopsis OK')
asyncio.run(test())

import asyncio,json,runpy,subprocess,sys,tempfile,threading
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT))
import concept

def check():
    fake={'items':[{'text':'候选概念','relation':'产生','definition':'这是单测生成的候选释义。','example':'单测例子。'}]}
    with tempfile.TemporaryDirectory() as td:
        with patch.object(concept,'invoke',return_value=fake):
            assert len(concept.build('方向',[{'id':'a','text':'种子','definition':''}],[],'explain')['items'])==1
            assert len(concept.build('',[{'id':'a','text':'种子'},{'id':'b','text':'条件'}],[],'combine')['items'])==1
        try:concept.build('',[{'id':'a','text':'种子'}],[],'combine')
        except ValueError:pass
        else:raise AssertionError('组合没有拦截错误选取数量')
        try:
            with patch.object(concept,'invoke',return_value={'items':[]}):concept.build('',[{'id':'a','text':'种子'}],[],'expand')
        except ValueError:pass
        else:raise AssertionError('空候选没有拒绝')
    srv=concept.ThreadingHTTPServer(('127.0.0.1',0),concept.Canvas);threading.Thread(target=srv.serve_forever,daemon=True).start()
    def ui():
        from playwright.sync_api import sync_playwright
        with patch.object(concept,'invoke',return_value=fake),sync_playwright() as w:
            b=w.chromium.launch(channel='msedge');t=b.new_page();t.set_default_timeout(2500);t.goto(f'http://127.0.0.1:{srv.server_port}/');t.on('pageerror',lambda e: (_ for _ in ()).throw(AssertionError(str(e))))
            t.mouse.dblclick(260,240);t.fill('#edit','种子概念');t.press('#edit','Enter');t.get_by_text('解释',exact=True).click();t.get_by_text('生成候选',exact=True).click();t.get_by_text('采用这条',exact=True).click();assert t.locator('#panel').inner_text().count('单测')>=1
            t.locator('#panel').get_by_text('×',exact=True).click();t.get_by_text('展开',exact=True).click();t.get_by_text('生成候选',exact=True).click();t.get_by_text('采用这条',exact=True).click();assert t.evaluate('M().nodes.length')==2
            t.locator('#undo').click();assert t.evaluate('M().nodes.length')==1
            b.close()
    try:ui()
    finally:srv.shutdown();srv.server_close()
    print('PASS local model mock; explain; expand; combine validation; accept; undo; HTTP JSON route')
if __name__=='__main__':check()

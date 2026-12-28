"""CI smoke test for Rooms layout with locally fulfilled HTTP requests."""
import mimetypes
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

ROOT=Path(__file__).resolve().parents[1]/'pwa'
with sync_playwright() as p:
    for engine in (p.chromium,p.webkit):
        browser=engine.launch()
        for lang,width in [('ko-KR',375),('en-US',1280)]:
            context=browser.new_context(viewport={'width':width,'height':812},locale=lang,service_workers='block')
            state={'name':'sora','rooms':[],'friends':[]}
            account={'signed':False}
            def handler(route):
                req=route.request
                u=urlsplit(req.url)
                if u.hostname!='rooms.test':return route.abort()
                if u.path in ['/api/register','/api/logout']:
                    account['signed']=u.path=='/api/register'
                    return route.fulfill(json={'ok':True})
                if u.path=='/api/rooms':
                    if not account['signed']:return route.fulfill(status=401,json={'error':'Sign in required'})
                    data=req.post_data_json
                    if data['op']=='create':
                        state['rooms'].append(dict(id='123',owner='sora',accepted=True,label=data['label'],
                            progress=None,members=[dict(name='sora',active=True)]))
                    if data['op']=='ticket':return route.fulfill(json={'invite':'test-only'})
                    return route.fulfill(json=state)
                name=u.path[1:] or 'index.html'
                if name not in ['app.js','index.html','style.css','manifest.webmanifest','icon.png','logo.svg']:
                    return route.abort()
                route.fulfill(path=str(ROOT/name),content_type=mimetypes.guess_type(name)[0] or 'application/octet-stream')
            context.route('**/*',handler)
            page=context.new_page()
            errors=[]
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.goto('https://rooms.test/',wait_until='networkidle')
            page.locator('#name').fill('sora')
            page.locator('#password').fill('temporary sample password')
            page.locator('#register').click()
            page.locator('#roomLabel').fill('Friends')
            page.locator('#newRoom button').click()
            page.locator('#cards .primary').click()
            page.locator('#ticketBox').wait_for(state='visible')
            assert page.locator('#ticket').input_value()=='test-only'
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            page.locator('#logout').click()
            page.locator('#desk').wait_for(state='hidden')
            assert not errors,errors
            context.close()
            print('PASS',engine.name,lang,width)
        browser.close()

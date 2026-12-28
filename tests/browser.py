"""Local Chromium smoke test with a simulated MQTT 3.1.1 WebSocket relay."""
import subprocess,tempfile,os
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
def packet(h,b):
    n=len(b);out=bytearray([h])
    while True:
        d=n%128;n//=128;out.append(d|(128 if n else 0))
        if not n:return bytes(out)+b
class Broker:
    def __init__(self):self.clients={}
    def connect(self,ws):
        self.clients[ws]=set()
        def receive(data):
            while data:
                h=data[0];pos=1;size=0;mul=1
                while True:
                    d=data[pos];pos+=1;size+=(d&127)*mul;mul*=128
                    if not d&128:break
                b=data[pos:pos+size];data=data[pos+size:];typ=h>>4
                if typ==1:ws.send(b'\x20\x02\x00\x00')
                elif typ==8:
                    i=2;count=0
                    while i<len(b):
                        n=int.from_bytes(b[i:i+2],'big');i+=2;self.clients[ws].add(b[i:i+n]);i+=n+1;count+=1
                    ws.send(packet(0x90,b[:2]+bytes([0])*count))
                elif typ==3:
                    n=int.from_bytes(b[:2],'big');topic=b[2:2+n]
                    for c,topics in list(self.clients.items()):
                        if topic in topics:c.send(packet(0x30,b))
                elif typ==12:ws.send(b'\xd0\x00')
                elif typ==14:self.clients.pop(ws,None)
        ws.on_message(receive);ws.on_close(lambda *_:self.clients.pop(ws,None))
with tempfile.TemporaryDirectory() as tmp:
    t=Path(tmp);(t/'index.html').write_text('<html><video src="clip.webm" controls muted playsinline width="320"></video></html>')
    subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','color=c=blue:s=160x90:r=5','-t','60','-c:v','libvpx','-pix_fmt','yuv420p','-g','5',str(t/'clip.webm')],check=True)
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium') or None,args=['--no-sandbox','--autoplay-policy=no-user-gesture-required']);ctx=browser.new_context();broker=Broker();ctx.route_web_socket('wss://broker.emqx.io:8084/mqtt',broker.connect)
        ctx.route('https://2gather.test/**',lambda route:route.fulfill(status=200,content_type='video/webm',body=(t/'clip.webm').read_bytes()) if route.request.url.endswith('clip.webm') else route.fulfill(status=200,content_type='text/html',body=(t/'index.html').read_text()));script=(ROOT/'dist/2gather.user.js').read_text();errors=[]
        def make():
            page=ctx.new_page();page.on('pageerror',lambda e:errors.append(str(e)));page.goto('https://2gather.test/index.html');page.wait_for_function('document.querySelector("video").readyState >= 2');page.evaluate('''() => {const orig=Element.prototype.attachShadow;Element.prototype.attachShadow=function(opts){return orig.call(this,{...opts,mode:'open'})};}''');page.evaluate(script);page.get_by_role('button',name='2gather',exact=True).click();page.locator('#lang').select_option('en');return page
        a=make();a.locator('#name').fill('Alice');a.locator('#new').click();code=a.locator('#code').input_value();a.locator('#join').click();a.wait_for_timeout(3500);assert 'Host' in a.locator('#status').inner_text(),a.locator('#status').inner_text()
        b=make();b.locator('#name').fill('Bob');b.locator('#code').fill(code);b.locator('#join').click();b.wait_for_timeout(3500);assert 'Host' in a.locator('#status').inner_text();assert 'Member' in b.locator('#status').inner_text();assert 'Alice' in b.locator('#members').inner_text();print('PASS: cross-tab join and stable host',flush=True)
        a.evaluate('document.querySelector("video").currentTime=20');a.wait_for_timeout(2000);assert abs(b.evaluate('document.querySelector("video").currentTime')-20)<.5;print('PASS: seek synchronization',flush=True)
        a.evaluate('document.querySelector("video").play()');a.wait_for_timeout(1500);assert not b.evaluate('document.querySelector("video").paused');a.evaluate('document.querySelector("video").pause()');a.wait_for_timeout(1500);assert b.evaluate('document.querySelector("video").paused');print('PASS: play/pause synchronization',flush=True)
        b.locator('#request').click();a.locator('#yes').click(timeout=5000);a.wait_for_timeout(2500);assert 'Host' in b.locator('#status').inner_text();assert 'Member' in a.locator('#status').inner_text();print('PASS: approved host transfer',flush=True)
        b.locator('#leave').click();a.wait_for_timeout(13500);assert 'Host' in a.locator('#status').inner_text();print('PASS: host departure and re-election',flush=True);assert not errors,errors
        browser.close()

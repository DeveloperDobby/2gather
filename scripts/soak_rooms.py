"""Loopback transport soak. Uses only temporary accounts, databases and TLS keys."""
import argparse
import asyncio
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs,urlsplit
import websockets

ROOT=Path(__file__).resolve().parents[1]


def ports():
    with socket.socket() as x,socket.socket() as y:
        x.bind(('127.0.0.1',0))
        y.bind(('127.0.0.1',0))
        return x.getsockname()[1],y.getsockname()[1]


async def exercise(seconds,clients):
    with tempfile.TemporaryDirectory() as tmp:
        path=Path(tmp)
        cert,key=path/'cert',path/'key'
        subprocess.run(['openssl','req','-newkey','rsa:2048','-nodes','-x509','-days','1',
          '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost',
          '-keyout',str(key),'-out',str(cert)],check=True,capture_output=True)
        context=ssl.create_default_context(cafile=str(cert))
        web,ws=ports()
        origin='https://127.0.0.1:'+str(web)
        wss='wss://127.0.0.1:'+str(ws)+'/rooms'
        cookies={}
        passes={}
        ids=[secrets.token_urlsafe(32) for _ in range(clients)]
        sockets={}
        def call(i,op,**fields):
            c=http.client.HTTPSConnection('127.0.0.1',web,context=context,timeout=5)
            h={'Content-Type':'application/json','Origin':origin}
            if i in cookies:h['Cookie']=cookies[i]
            if op=='register':
                endpoint='/api/register'
                fields=dict(name='client'+str(i),password=secrets.token_urlsafe(22))
            else:
                endpoint='/api/rooms'
                fields['op']=op
            c.request('POST',endpoint,json.dumps(fields),h)
            r=c.getresponse()
            data=json.loads(r.read())
            if r.getheader('Set-Cookie'):cookies[i]=r.getheader('Set-Cookie').split(';')[0]
            c.close()
            assert r.status==200,(op,r.status)
            return data
        async def start():
            proc=await asyncio.create_subprocess_exec(sys.executable,'-B',str(ROOT/'pwa/server.py'),'--db',str(path/'data'),
              '--cert',str(cert),'--key',str(key),'--origin',origin,'--port',str(web),'--rooms-port',str(ws),
              stdout=asyncio.subprocess.PIPE)
            try:
                assert b'Rooms ready' in await asyncio.wait_for(proc.stdout.readline(),7)
                return proc
            except BaseException:
                if proc.returncode is None:proc.terminate()
                await proc.wait()
                raise
        async def receive(i,op):
            while True:
                m=json.loads(await asyncio.wait_for(sockets[i].recv(),5))
                if m['op']==op:return m
        async def join(i):
            sockets[i]=await websockets.connect(wss,ssl=context,proxy=None,close_timeout=2)
            await sockets[i].send(json.dumps({'ticket':passes[i]}))
            hello=await receive(i,'welcome')
            passes[i]=hello['renewal']
            await sockets[i].send(json.dumps({'op':'bind','id':ids[i]}))
            return (await receive(i,'roster'))['host'],hello['bookmark']
        proc=await start()
        try:
            for i in range(clients):call(i,'register')
            rid=call(0,'create',label='Private fixture')['rooms'][0]['id']
            for i in range(clients):
                if i:
                    call(0,'request',who='client'+str(i))
                    call(i,'accept',who='client0')
                    call(0,'invite',id=rid,who='client'+str(i))
                    call(i,'join',id=rid)
                query=parse_qs(urlsplit(call(i,'ticket',id=rid)['invite']).query)
                assert query['endpoint'][0]==wss
                passes[i]=query['ticket'][0]
                assert (await join(i))[0]==ids[0]
            n,delivered,skips=0,0,0
            started=time.monotonic()
            restarted=False
            while time.monotonic()-started<seconds or not restarted:
                if not restarted and time.monotonic()-started>=seconds/2:
                    mark=dict(title='nf:102',time=42,playing=False,duration=100)
                    await sockets[0].send(json.dumps(dict(op='save',mark=mark)))
                    await sockets[0].send(json.dumps(dict(op='ping')))
                    await receive(0,'pong')
                    restart=time.monotonic()
                    proc.kill()
                    await proc.wait()
                    await asyncio.gather(*(s.wait_closed() for s in sockets.values()))
                    proc=await start()
                    for i in range(1,clients):
                        leader,bookmark=await join(i)
                        assert leader is None and bookmark==mark
                    leader,bookmark=await join(0)
                    assert leader==ids[0] and bookmark==mark
                    restart_ms=round(1000*(time.monotonic()-restart))
                    restarted=True
                n+=1
                if n%23==0:
                    skips+=1
                else:
                    # The server treats this stub frame as opaque. No claim of playing video.
                    body=str(n)+'x'*540
                    await sockets[0].send(json.dumps(dict(op='packet',body=body)))
                    received=await asyncio.gather(*(receive(i,'packet') for i in range(1,clients)))
                    assert all(m['body']==body and m['sender']==ids[0] for m in received)
                    delivered+=len(received)
                await asyncio.sleep(.11 if n%9 else .35)
            return dict(scenario='loopback WSS, synthetic messages, one forced server restart',clients=clients,
               seconds=round(time.monotonic()-started,2),rounds=n,skipped_at_sender=skips,
               expected=(n-skips)*(clients-1),delivered=delivered,controller_restored=True,
               bookmark_restored=True,restart_to_rebind_ms=restart_ms)
        finally:
            await asyncio.gather(*(s.close() for s in sockets.values()),return_exceptions=True)
            if proc.returncode is None:proc.terminate()
            await proc.wait()


if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('--clients',type=int,choices=range(2,13),default=4)
    ap.add_argument('--seconds',type=int,default=120)
    a=ap.parse_args()
    if not 4<=a.seconds<=21600:ap.error('Choose 4–21600 seconds')
    print(json.dumps(asyncio.run(exercise(a.seconds,a.clients)),indent=2))

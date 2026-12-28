"""Run a real authenticated local WSS room with temporary certificates and isolated accounts."""
import asyncio
import contextlib
import http.client
import json
import os
from pathlib import Path
import secrets
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.parse import parse_qs,urlsplit
import websockets
from websockets.exceptions import ConnectionClosed

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'pwa'))
from server import Server
from live import Hub
from managed import save_mark,Rejected


class Rooms(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory()
        cls.root=Path(cls.temp.name)
        cls.cert,cls.key=cls.root/'cert.pem',cls.root/'server.key'
        subprocess.run(['openssl','req','-newkey','rsa:2048','-nodes','-x509','-days','1',
            '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost',
            '-keyout',str(cls.key),'-out',str(cls.cert)],check=True,capture_output=True)
        cls.context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.context.load_cert_chain(cls.cert,cls.key)
        cls.client=ssl.create_default_context(cafile=str(cls.cert))
    @classmethod
    def tearDownClass(cls):cls.temp.cleanup()
    def req(self,person,action,*,path='/api/rooms',status=200):
        c=http.client.HTTPConnection('127.0.0.1',self.http.server_port,timeout=4)
        headers={'Origin':self.http.origin,'Content-Type':'application/json'}
        if person in self.cookies:headers['Cookie']=self.cookies[person]
        c.request('POST',path,json.dumps(action),headers)
        r=c.getresponse()
        data=json.loads(r.read())
        if r.getheader('Set-Cookie'):self.cookies[person]=r.getheader('Set-Cookie').split(';')[0]
        c.close()
        self.assertEqual(r.status,status,(data,r.status))
        return data
    def call(self,user,op,status=200,**kw):
        return self.req(user,dict(op=op,**kw),status=status)
    def ticket(self,user='alice'):
        result=self.call(user,'ticket',id=self.rid)
        params=parse_qs(urlsplit(result['invite']).query)
        self.assertEqual(params['endpoint'][0],self.http.endpoint)
        return result['invite'],params['ticket'][0]
    def invite(self):
        self.call('alice','request',who='bobby')
        self.call('bobby','accept',who='alice')
        self.call('alice','invite',id=self.rid,who='bobby')
        self.call('bobby','join',id=self.rid)
    async def asyncSetUp(self):
        asyncio.get_running_loop().slow_callback_duration=2
        self.db=str(self.root/secrets.token_hex(8))
        self.http=Server(('127.0.0.1',0),self.db)
        self.thread=threading.Thread(target=self.http.serve_forever,args=(.01,),daemon=True)
        self.thread.start()
        self.hub=Hub(self.db)
        self.live=await websockets.serve(self.hub.handle,'127.0.0.1',0,ssl=self.context,compression=None)
        self.poll=asyncio.create_task(self.hub.prune())
        self.http.endpoint='wss://127.0.0.1:%s/rooms'%self.live.sockets[0].getsockname()[1]
        self.cookies={}
        def init():
            for name in ['alice','bobby','carol']:
                self.req(name,dict(name=name,password='private mock password'),path='/api/register')
            self.rid=self.call('alice','create',label='함께 보는 방')['rooms'][0]['id']
        await asyncio.to_thread(init)
    async def asyncTearDown(self):
        self.live.close()
        await self.live.wait_closed()
        self.poll.cancel()
        with contextlib.suppress(asyncio.CancelledError):await self.poll
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
    async def connect(self,ticket,denied=False):
        ws=await websockets.connect(self.http.endpoint,ssl=self.client,proxy=None)
        await ws.send(json.dumps({'ticket':ticket}))
        if denied:
            with self.assertRaises(ConnectionClosed):await asyncio.wait_for(ws.recv(),3)
            self.assertEqual(ws.close_code,4003)
            return
        hello=json.loads(await asyncio.wait_for(ws.recv(),3))
        self.assertEqual(hello['op'],'welcome')
        ident=secrets.token_urlsafe(32)
        await ws.send(json.dumps({'id':ident}))
        roster=json.loads(await asyncio.wait_for(ws.recv(),3))
        self.assertEqual(roster['op'],'roster')
        return ws,hello,ident,roster['host']

    async def test_mutual_friendship_membership_and_owner_only(self):
        self.call('carol','ticket',403,id=self.rid)
        self.call('alice','invite',403,id=self.rid,who='bobby')
        self.call('alice','request',who='bobby')
        self.call('alice','accept',403,who='bobby')
        self.call('bobby','accept',who='alice')
        self.call('alice','invite',id=self.rid,who='bobby')
        self.call('bobby','ticket',409,id=self.rid)
        self.call('bobby','join',id=self.rid)
        for op in ('rotate','reset','delete'):
            self.call('bobby',op,403,id=self.rid)
        self.call('alice','delete',id=self.rid)
        self.assertEqual(self.call('bobby','list')['rooms'],[])

    async def test_pass_redemption_expiration_replay_logout(self):
        ticket=self.ticket()[1]
        with sqlite3.connect(self.db) as c:
            self.assertNotIn(ticket,str(c.execute('select * from passes').fetchall()))
        ws,hello,_,_=await self.connect(ticket)
        await self.connect(ticket,True)
        self.call('alice','logout-all')
        await asyncio.wait_for(ws.wait_closed(),3)
        self.assertEqual(ws.close_code,4003)
        await self.connect(hello['renewal'],True)
        self.call('alice','list',401)

    async def test_rekey_disconnects_removed_member(self):
        self.invite()
        member,old,_,_=await self.connect(self.ticket('bobby')[1])
        pending=self.ticket()[1]
        self.call('alice','remove',id=self.rid,who='bobby')
        await asyncio.wait_for(member.wait_closed(),3)
        self.assertEqual(member.close_code,4003)
        self.call('bobby','ticket',403,id=self.rid)
        await self.connect(pending,True)
        _,new,_,_=await self.connect(self.ticket()[1])
        self.assertNotEqual(old['code'],new['code'])

    async def test_persistent_bookmark_owner_binding_device_move(self):
        self.invite()
        a,first,aid,_=await self.connect(self.ticket()[1])
        b,_,bid,host=await self.connect(self.ticket('bobby')[1])
        self.assertEqual(host,aid)
        mark=dict(title='nf:1234',time=32.2,playing=False,duration=84)
        await b.send(json.dumps(dict(op='save',mark={**mark,'time':4})))
        await a.send(json.dumps(dict(op='save',mark=mark)))
        await a.send(json.dumps(dict(op='ping')))
        while json.loads(await asyncio.wait_for(a.recv(),3))['op']!='pong':pass
        next_ws,hello,next_id,host=await self.connect(self.ticket()[1])
        self.assertEqual(hello['bookmark'],mark)
        self.assertEqual(next_id,host)
        await a.wait_closed()
        self.assertEqual(a.close_code,4004)
        await self.connect(first['renewal'],True)
        await next_ws.send(json.dumps({'op':'transfer','to':bid}))
        self.assertEqual(json.loads(await next_ws.recv())['host'],bid)
        await next_ws.close()
        await b.close()
        saved=self.call('alice','list')['rooms'][0]
        self.assertEqual(saved['progress'],mark)
        self.assertNotIn('secret',saved)
        self.call('alice','reset',id=self.rid)
        self.assertIsNone(self.call('alice','list')['rooms'][0]['progress'])

    async def test_untrusted_progress_and_expired_ticket(self):
        _,ticket=self.ticket()
        with sqlite3.connect(self.db) as c:
            c.execute('update passes set expires=0')
            for bad in [float('nan'),-1,True,50000,'3']:
                with self.assertRaises(Rejected):
                    save_mark(c,{},dict(title='nf:123',time=bad,playing=True,duration=20))
        await self.connect(ticket,True)

    async def test_latest_position_and_host_return_after_navigation(self):
        self.invite()
        a,first,aid,_=await self.connect(self.ticket()[1])
        b,_,bid,_=await self.connect(self.ticket('bobby')[1])
        mark=dict(title='nf:1234',time=1,playing=True,duration=84)
        await a.send(json.dumps(dict(op='save',mark=mark)))
        mark.update(time=72,playing=False)
        await a.send(json.dumps(dict(op='save',mark=mark)))
        await a.send(json.dumps(dict(op='navigate')))
        await asyncio.wait_for(a.wait_closed(),3)
        self.assertIsNone(json.loads(await asyncio.wait_for(b.recv(),3))['host'])
        await b.send(json.dumps(dict(op='save',mark={**mark,'time':4})))
        await b.send(json.dumps(dict(op='ping')))
        self.assertEqual(json.loads(await b.recv())['op'],'pong')
        c,hello,cid,host=await self.connect(first['renewal'])
        self.assertEqual(hello['bookmark'],mark)
        self.assertEqual(cid,host)
        await b.close()
        await c.close()
        d,hello,did,host=await self.connect(self.ticket()[1])
        self.assertEqual(hello['bookmark'],mark)
        self.assertEqual(did,host)
        await d.close()

    async def test_abandoned_navigation_and_stale_account_tab(self):
        self.invite()
        self.call('alice','ticket',401,id=self.rid,account='bobby')
        a,_,_,_=await self.connect(self.ticket()[1])
        b,_,bid,_=await self.connect(self.ticket('bobby')[1])
        await a.send(json.dumps(dict(op='navigate')))
        await asyncio.wait_for(a.wait_closed(),3)
        self.assertIsNone(json.loads(await asyncio.wait_for(b.recv(),3))['host'])
        self.hub.holds[self.rid]['until']=0
        self.assertEqual(json.loads(await asyncio.wait_for(b.recv(),3))['host'],bid)
        await b.close()

    async def test_delete_account_reauth_keys_and_registration_control(self):
        self.invite()
        self.http.closed_registration=True
        self.req('david',dict(name='david',password='new test password'),path='/api/register',status=403)
        self.call('bobby','delete-self',403)
        self.req('bobby',dict(name='bobby',password='wrong test password'),path='/api/delete-account',status=401)
        before=self.call('alice','list')['rooms'][0]['generation']
        b,_,_,_=await self.connect(self.ticket('bobby')[1])
        self.req('bobby',dict(name='bobby',password='private mock password'),path='/api/delete-account')
        await asyncio.wait_for(b.wait_closed(),3)
        self.assertEqual(b.close_code,4003)
        self.call('bobby','list',401)
        state=self.call('alice','list')
        self.assertFalse(state['friends'])
        self.assertEqual(state['rooms'][0]['generation'],before+1)
        self.req('alice',dict(name='alice',password='private mock password'),path='/api/delete-account')
        with sqlite3.connect(self.db) as c:
            for t in ['rooms','members','friends','passes']:
                self.assertEqual(c.execute('select count(*) from '+t).fetchone()[0],0)
            self.assertEqual(c.execute('select name from users').fetchall(),[('carol',)])

    async def test_backup_keeps_rooms_but_removes_device_sessions(self):
        from backup import snapshot
        self.invite()
        self.ticket('bobby')
        dest=self.root/(secrets.token_hex(6)+'.sqlite3')
        snapshot(self.db,dest)
        with self.assertRaises(FileExistsError):snapshot(self.db,dest)
        with sqlite3.connect(dest) as c:
            self.assertEqual(c.execute('select id from rooms').fetchone()[0],self.rid)
            self.assertEqual(c.execute('select count(*) from members').fetchone()[0],2)
            self.assertEqual(c.execute('select count(*) from sessions').fetchone()[0],0)
            self.assertEqual(c.execute('select count(*) from passes').fetchone()[0],0)
        self.assertTrue(self.call('alice','list')['rooms'])
        restored=dest.with_suffix('.restored')
        snapshot(dest,restored)
        self.assertTrue(restored.is_file())

    async def test_https_and_wss_cli_in_one_process(self):
        import socket
        with socket.socket() as first,socket.socket() as second:
            first.bind(('127.0.0.1',0))
            second.bind(('127.0.0.1',0))
            port,wss=first.getsockname()[1],second.getsockname()[1]
        origin='https://127.0.0.1:'+str(port)
        cmd=[sys.executable,'-B',str(ROOT/'pwa/server.py'),'--cert',str(self.cert),'--key',str(self.key),
             '--db',self.db+'.fresh','--port',str(port),'--rooms-port',str(wss),'--origin',origin]
        proc=await asyncio.create_subprocess_exec(*cmd,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE)
        try:
            self.assertIn(b'2gather Rooms ready',await asyncio.wait_for(proc.stdout.readline(),6))
            cookie={}
            def request(path,data=None):
                h=dict(Origin=origin,**cookie)
                if data:h['Content-Type']='application/json'
                client=http.client.HTTPSConnection('127.0.0.1',port,timeout=5,context=self.client)
                client.request('POST' if data else 'GET',path,json.dumps(data) if data else None,h)
                response=client.getresponse()
                result=response.read()
                self.assertEqual(response.status,200)
                if response.getheader('Set-Cookie'):
                    self.assertIn('Secure',response.getheader('Set-Cookie'))
                    cookie['Cookie']=response.getheader('Set-Cookie').split(';')[0]
                client.close()
                return json.loads(result) if data else result
            for path in ['/','/app.js','/style.css','/sw.js','/manifest.webmanifest','/logo.svg','/icon.png']:
                self.assertTrue(await asyncio.to_thread(request,path))
            await asyncio.to_thread(request,'/api/register',dict(name='user1',password='local testing only'))
            state=await asyncio.to_thread(request,'/api/rooms',dict(op='create',label='Test'))
            issued=await asyncio.to_thread(request,'/api/rooms',dict(op='ticket',id=state['rooms'][0]['id']))
            query=parse_qs(urlsplit(issued['invite']).query)
            self.assertEqual(query['endpoint'][0],'wss://127.0.0.1:'+str(wss)+'/rooms')
            async with websockets.connect(query['endpoint'][0],ssl=self.client,proxy=None) as ws:
                await ws.send(json.dumps(dict(ticket=query['ticket'][0])))
                self.assertEqual(json.loads(await asyncio.wait_for(ws.recv(),3))['op'],'welcome')
                ident=secrets.token_urlsafe(32)
                await ws.send(json.dumps(dict(op='bind',id=ident)))
                self.assertEqual(json.loads(await asyncio.wait_for(ws.recv(),3))['host'],ident)
        finally:
            if proc.returncode is None:proc.terminate()
            await asyncio.wait_for(proc.wait(),4)

    async def test_single_use_recovery_replaces_password_and_disconnects_every_session(self):
        account='alice'
        password='private mock password'
        payload=dict(name=account,password=password)
        self.req(account,dict(payload,password='incorrect password'),path='/api/recovery-code',status=401)
        _,pass1=self.ticket()
        old=self.req(account,payload,path='/api/recovery-code')['code']
        code=self.req(account,payload,path='/api/recovery-code')['code']
        self.assertNotEqual(old,code)
        with sqlite3.connect(self.db) as c:
            self.assertNotIn(code,repr(c.execute('SELECT * FROM recovery').fetchall()))
        self.req('wrong',dict(name=account,code=old,password='changed test password'),path='/api/recover',status=401)
        live,_,_,_=await self.connect(self.ticket()[1])
        reset=dict(name=account,code=code,password='changed test password')
        self.req('reset',reset,path='/api/recover')
        await asyncio.wait_for(live.wait_closed(),3)
        self.assertEqual(live.close_code,4003)
        self.call(account,'list',401)
        await self.connect(pass1,True)
        self.req('reset',reset,path='/api/recover',status=401)
        self.req(account,payload,path='/api/login',status=401)
        self.req(account,reset,path='/api/login')
        result=self.call(account,'list')
        self.assertFalse(result['recoveryReady'])
        self.assertEqual(result['rooms'][0]['id'],self.rid)

    async def test_individual_device_revocation_including_live_room(self):
        self.req('new',dict(name='alice',password='private mock password',device='TV'),path='/api/login')
        devices=self.call('alice','list')['devices']
        self.assertEqual(len(devices),2)
        target=next(d for d in devices if not d['current'])
        self.assertEqual(target['label'],'TV')
        self.assertNotIn('token',str(devices))
        self.call('carol','revoke-device',403,device=target['id'])
        self.call('new','revoke-device',403,device=target['id'])
        spare=self.ticket('new')[1]
        live,_,_,_=await self.connect(self.ticket('new')[1])
        self.call('alice','revoke-device',device=target['id'])
        self.call('new','list',401)
        await asyncio.wait_for(live.wait_closed(),3)
        await self.connect(spare,True)
        self.assertEqual(len(self.call('alice','list')['devices']),1)

    async def test_inbox_and_block_cancel_requests_and_invites_in_both_directions(self):
        self.call('alice','request',who='bobby')
        self.assertEqual(self.call('bobby','inbox')['requests'],1)
        self.call('bobby','accept',who='alice')
        self.call('alice','invite',id=self.rid,who='bobby')
        self.assertEqual(self.call('bobby','inbox')['invites'],1)
        result=self.call('bobby','block',who='alice')
        self.assertEqual(result['blocked'],['alice'])
        self.assertEqual((result['rooms'],result['friends']),([],[]))
        self.assertEqual(self.call('bobby','inbox')['invites'],0)
        self.call('bobby','join',403,id=self.rid)
        for a,b in [('alice','bobby'),('bobby','alice')]:
            self.call(a,'request',409,who=b)
        self.call('alice','invite',409,id=self.rid,who='bobby')
        self.call('bobby','unblock',who='alice')
        self.invite()
        previous=self.ticket('bobby')[1]
        self.call('alice','block',who='bobby')
        await self.connect(previous,True)
        self.assertFalse(self.call('bobby','list')['rooms'])

    async def test_legacy_schema_migration_and_backup_removes_recovery(self):
        from accounts import upgrade
        from backup import snapshot
        with sqlite3.connect(':memory:') as c:
            c.execute('CREATE TABLE sessions(token TEXT PRIMARY KEY,name TEXT NOT NULL,expires INTEGER NOT NULL)')
            c.execute('INSERT INTO sessions VALUES(?,?,?)',('mock','alice',2000000000))
            upgrade(c)
            ident=c.execute('SELECT device FROM sessions').fetchone()[0]
            self.assertEqual(len(ident),32)
            upgrade(c)
            self.assertEqual(ident,c.execute('SELECT device FROM sessions').fetchone()[0])
        self.req('alice',dict(name='alice',password='private mock password'),path='/api/recovery-code')
        dest=self.root/(secrets.token_hex(6)+'.sqlite3')
        snapshot(self.db,dest)
        with sqlite3.connect(dest) as db:self.assertFalse(db.execute('SELECT * FROM recovery').fetchall())

    async def test_auth_limits_expire_and_isolate_other_accounts(self):
        from accounts import Attempts
        from unittest.mock import patch
        limiter=Attempts()
        with patch('accounts.time.monotonic',return_value=50):
            for _ in range(6):
                event=limiter.start('local','alice')
                limiter.finish(event,False)
            with self.assertRaises(Rejected) as err:limiter.start('local','alice')
            self.assertEqual(err.exception.status,429)
            limiter.finish(limiter.start('local','carol'),True)
        with patch('accounts.time.monotonic',return_value=351):
            limiter.finish(limiter.start('local','alice'),True)

    async def test_real_js_engine_cross_device(self):
        self.invite()
        args=[self.ticket()[0],self.ticket('bobby')[0],self.ticket()[0]]
        proc=await asyncio.create_subprocess_exec('node',str(ROOT/'tests/fixtures/live-client.mjs'),
             env={**os.environ,'NODE_EXTRA_CA_CERTS':str(self.cert)},
             stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE)
        output,err=await asyncio.wait_for(proc.communicate(json.dumps(args).encode()),18)
        self.assertEqual(proc.returncode,0,err.decode()[-1400:])
        self.assertIn(b'handed off',output)


if __name__=='__main__':unittest.main(verbosity=2)

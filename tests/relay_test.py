"""Local TLS tests. The upstream connector is injected and can only reach the test fixture."""
import asyncio
import base64
import contextlib
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from relay import server as srv


class Policy(unittest.TestCase):
    def test_public_only(self):
        for addr in ('127.0.0.1', '10.0.0.2', '172.16.1.1', '192.168.0.1','169.254.169.254',
                     '100.64.0.1', '192.0.2.2', '224.0.0.3', '::1','::ffff:10.0.0.1','fc00::1',
                     '2002:7f00:1::1','ff02::1','64:ff9b::7f00:1','fe80::1%eth0'):
            self.assertFalse(srv.public_addr(addr),addr)
        self.assertTrue(srv.public_addr('8.8.8.8'))

    def test_strict_authorities(self):
        for invalid in ('badnetflix.com:443','netflix.com.test:443','netflix.com:80','netflix.com.:443',
                        'user@netflix.com:443','192.0.2.1:443','a..netflix.com:443','netflix.com:443/'):
            self.assertIsNone(srv.allowed(invalid), invalid)
        for d in srv.DOMAINS:
            self.assertEqual(srv.allowed(d + ':443'), d)
            self.assertEqual(srv.allowed('a.' + d + ':443'), 'a.' + d)

    def test_key_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp)/'tokens'
            a,b = srv.issue(f),srv.issue(f)
            self.assertNotIn(a,f.read_text())
            gateway = srv.Gateway(srv.load_keys(f))
            self.assertTrue(gateway.valid(a))
            self.assertTrue(gateway.valid(b))
            self.assertFalse(gateway.valid('Q'*43))
            f.write_text('')
            with self.assertRaises(ValueError):
                srv.load_keys(f)


    def test_legacy_and_expiring_device_registry(self):
        with tempfile.TemporaryDirectory() as tmp:
            f=Path(tmp)/'tokens'
            first=srv.issue(f)
            second=srv.issue(f,days=1,label='기기 2')
            device=srv.inventory(f)[1]
            self.assertEqual(device['label'],'기기 2')
            self.assertNotIn(second,f.read_text())
            with patch.object(srv.time,'time',return_value=device['expires']+10):
                self.assertEqual(srv.load_keys(f),(srv.fingerprint(first),))
            with self.assertRaises(ValueError):srv.revoke(f,'invalid')
            with self.assertRaises(ValueError):srv.issue(f,-1)
            self.assertEqual(len(srv.load_keys(f)),2)
            srv.revoke(f,device['id'])
            self.assertEqual(srv.load_keys(f),(srv.fingerprint(first),))


class LocalTLS(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        path = Path(cls.tmp.name)
        cert, key = path/'cert.pem', path/'key.pem'
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN=localhost',
            '-addext','subjectAltName=DNS:localhost','-days','1','-keyout',str(key),'-out',str(cert)],
            check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        cls.ctx = srv.tls_context(cert,key)
        cls.client = ssl.create_default_context(cafile=str(cert))
        cls.token = srv.issue(path/'tokens')
        cls.credential = base64.b64encode(('2gather:'+cls.token).encode()).decode()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    async def asyncSetUp(self):
        self.destinations = []
        self.received = []
        async def echo(reader,writer):
            data = await reader.read(2048)
            self.received.append(data)
            writer.write(data)
            await writer.drain()
            writer.close()
        self.origin = await asyncio.start_server(echo,'127.0.0.1',0)
        async def dial(host):
            self.destinations.append(host)
            return await asyncio.open_connection('127.0.0.1',self.origin.sockets[0].getsockname()[1])
        self.gateway = srv.Gateway([srv.fingerprint(self.token)],connector=dial)
        self.s = await asyncio.start_server(self.gateway.accept,'127.0.0.1',0,ssl=self.ctx,limit=16384)
        self.clients=[]

    async def asyncTearDown(self):
        for w in self.clients:
            w.close()
            with contextlib.suppress(OSError):
                await w.wait_closed()
        for s in [self.s,self.origin]:
            s.close()
            await s.wait_closed()

    async def send(self,text):
        r,w = await asyncio.open_connection('127.0.0.1',self.s.sockets[0].getsockname()[1],
            ssl=self.client,server_hostname='localhost')
        self.clients.append(w)
        w.write((text+'\r\n\r\n').encode('ascii'))
        await w.drain()
        status = await asyncio.wait_for(r.readuntil(b'\r\n\r\n'),3)
        return status,r,w

    def connect(self,dest,auth=None):
        h = f'CONNECT {dest} HTTP/1.1\r\nHost: {dest}'
        return h + ('\r\nProxy-Authorization: Basic ' + auth if auth else '')

    async def test_hot_revoke_removes_active_tunnel_and_redacts_stats(self):
        registry=Path(self.tmp.name)/'revocable'
        token=srv.issue(registry,days=2,label='QA')
        self.gateway.refresh(registry)
        basic=base64.b64encode(('2gather:'+token).encode()).decode()
        status,r,w=await self.send(self.connect('www.netflix.com:443',basic))
        self.assertIn(b'200',status)
        self.assertEqual(self.gateway.stats()['active'],1)
        self.assertNotIn(token,str(self.gateway.stats()))
        srv.revoke(registry,srv.fingerprint(token)[:12])
        self.assertEqual(srv.inventory(registry),[])
        self.gateway.refresh(registry)
        self.assertEqual(await asyncio.wait_for(r.read(1),3),b'')
        self.assertFalse(self.gateway.valid(token))

    async def test_health_requires_bearer(self):
        msg='POST /v1/check HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0'
        self.assertIn(b'401',(await self.send(msg))[0])
        status=(await self.send(msg+'\r\nAuthorization: Bearer '+self.token))[0]
        self.assertIn(b'204',status)
        self.assertIn(b'X-2gather-Relay: 1',status)
        self.assertFalse(self.destinations)

    async def test_connect_round_trip(self):
        status,r,w = await self.send(self.connect('www.netflix.com:443', self.credential))
        self.assertIn(b'200 Connection Established', status)
        data=b'\x00\xffTwoGather test payload'
        w.write(data)
        await w.drain()
        self.assertEqual(await asyncio.wait_for(r.readexactly(len(data)),2),data)
        self.assertEqual(self.received,[data])
        self.assertEqual(self.destinations,['www.netflix.com'])

    async def test_inner_tls_is_end_to_end(self):
        async def endpoint(reader,writer):
            data = await reader.readexactly(5)
            writer.write(data.upper())
            await writer.drain()
            writer.close()
        target = await asyncio.start_server(endpoint,'127.0.0.1',0,ssl=self.ctx)
        async with target:
            async def dial(_):
                return await asyncio.open_connection('127.0.0.1',target.sockets[0].getsockname()[1])
            self.gateway.connector=dial
            status,r,w=await self.send(self.connect('www.netflix.com:443',self.credential))
            self.assertIn(b'200',status)
            await w.start_tls(self.client, server_hostname='localhost', ssl_handshake_timeout=4)
            w.write(b'hello')
            await w.drain()
            self.assertEqual(await asyncio.wait_for(r.readexactly(5),3),b'HELLO')

    async def test_unauthorized_and_other_hosts(self):
        for auth in [None,'junk','%%%']:
            status=(await self.send(self.connect('www.netflix.com:443',auth)))[0]
            self.assertIn(b'407',status)
            self.assertIn(b'Basic realm="2gather"',status)
        for dest in ['netflix.com.example.org:443','example.org:443','127.0.0.1:443','www.netflix.com:8080']:
            self.assertIn(b'403',(await self.send(self.connect(dest,self.credential)))[0])
        self.assertFalse(self.destinations)

    async def test_invalid_and_overload(self):
        h = self.connect('netflix.com:443',self.credential)
        for extra in ['Host: example.org','Transfer-Encoding: chunked','Content-Length: 42']:
            self.assertIn(b'400',(await self.send(h+'\r\n'+extra))[0])
        self.gateway.limit=0
        self.assertIn(b'503',(await self.send(h))[0])
        self.assertFalse(self.destinations)

    async def test_reject_private_dns(self):
        with patch.object(asyncio.get_running_loop(), 'getaddrinfo', return_value=[
            (srv.socket.AF_INET,srv.socket.SOCK_STREAM,0,'',('127.0.0.1',443))]), \
            patch.object(asyncio,'open_connection') as conn:
            with self.assertRaises(OSError):
                await srv.dial('www.netflix.com')
            conn.assert_not_called()

if __name__=='__main__':
    unittest.main(verbosity=2)

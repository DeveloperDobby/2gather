"""Exercise real loopback TLS with a local payload. Never contacts a public service."""
import argparse
import asyncio
import base64
import json
import math
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
from time import perf_counter

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from relay import server as proxy


async def benchmark(count,size):
    with tempfile.TemporaryDirectory() as tmp:
        p=Path(tmp)
        cert=p/'cert.pem'
        key=p/'key.pem'
        subprocess.run(['openssl','req','-x509','-nodes','-newkey','rsa:2048','-subj','/CN=localhost',
                        '-addext','subjectAltName=DNS:localhost','-days','1','-keyout',str(key),'-out',str(cert)],
                       capture_output=True,check=True)
        token=proxy.issue(p/'tokens',1,'local-test')
        device=base64.b64encode(('2gather:'+token).encode()).decode()
        client=ssl.create_default_context(cafile=str(cert))
        block=bytes(range(256))*256
        async def source(r,w):
            await r.readexactly(1)
            for _ in range(size*16):
                w.write(block)
                await w.drain()
            w.close()
        origin=await asyncio.start_server(source,'127.0.0.1',0)
        async def dial(_):
            return await asyncio.open_connection('127.0.0.1',origin.sockets[0].getsockname()[1])
        hub=proxy.Gateway(proxy.load_keys(p/'tokens'),max(128,count),connector=dial)
        server=await asyncio.start_server(hub.accept,'127.0.0.1',0,ssl=proxy.tls_context(cert,key))
        barrier=asyncio.Barrier(count)
        async def download():
            start=perf_counter()
            r,w=await asyncio.open_connection('127.0.0.1',server.sockets[0].getsockname()[1],
                                               ssl=client,server_hostname='localhost')
            try:
                w.write(('CONNECT www.netflix.com:443 HTTP/1.1\r\nHost: www.netflix.com:443\r\n'
                         'Proxy-Authorization: Basic '+device+'\r\n\r\n').encode())
                status=await r.readuntil(b'\r\n\r\n')
                if not status.startswith(b'HTTP/1.1 200'):raise ValueError('CONNECT failed')
                elapsed=(perf_counter()-start)*1000
                await barrier.wait()
                w.write(b'X')
                for _ in range(size*16):
                    if await r.readexactly(len(block))!=block:raise ValueError('Payload mismatch')
                return elapsed
            finally:
                w.close()
                await w.wait_closed()
        async with origin,server:
            start=perf_counter()
            times=sorted(await asyncio.wait_for(asyncio.gather(*(download() for _ in range(count))),45))
            elapsed=perf_counter()-start
        assert hub.accepted==count and hub.peak==count and hub.traffic[1]==count*size*1048576
        return {'scenario':'TLS loopback, local upstream fixture','clients':count,'peak':hub.peak,
                'verified_MiB':count*size,'elapsed_ms':round(elapsed*1000,1),
                'aggregate_MiB_s':round(size*count/elapsed,2),'setup_p95_ms':round(times[math.ceil(count*.95)-1],2)}


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--clients',type=int,default=8,choices=range(1,33))
    cli.add_argument('--mib',type=int,default=2,choices=range(1,17))
    args=cli.parse_args()
    print(json.dumps(asyncio.run(benchmark(args.clients,args.mib)),indent=2))

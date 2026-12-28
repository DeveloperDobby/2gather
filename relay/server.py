"""2gather Connect. TLS-only authenticated CONNECT gateway for approved video hosts."""
import argparse
import asyncio
import base64
import contextlib
import hashlib
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import stat
import time
import tempfile
import sys

DOMAINS = tuple(json.loads(Path(__file__).with_name('domains.json').read_text()))
TOKEN = re.compile(r'[A-Za-z0-9_-]{43}')
LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
# Require ordinary public unicast addresses even on Python releases with older IANA lists.
NON_PUBLIC = tuple(map(ipaddress.ip_network, (
    '0.0.0.0/8','100.64.0.0/10','169.254.0.0/16','192.0.0.0/24','192.88.99.0/24',
    '198.18.0.0/15','224.0.0.0/3','::/96','64:ff9b::/96','64:ff9b:1::/48',
    '100::/64','2001::/23','2002::/16','3fff::/20','fec0::/10','ff00::/8'
)))
CODES = {204:'No Content', 400:'Bad Request', 401:'Unauthorized', 403:'Forbidden',
         407:'Proxy Authentication Required', 502:'Bad Gateway', 503:'Service Unavailable'}


def fingerprint(token):
    return hashlib.sha256(token.encode('ascii')).hexdigest()


def private_file(path):
    if path.is_symlink():raise ValueError('Symlinks not supported')
    if path.exists():
        st=path.stat()
        if not stat.S_ISREG(st.st_mode) or (os.name=='posix' and st.st_mode&0o077):
            raise ValueError('Use a private regular file (0600)')


def read_registry(filename):
    path=Path(filename)
    private_file(path)
    if path.stat().st_size>200000:raise ValueError('Registry too large')
    rows=[]
    for line in path.read_text(encoding='utf-8').splitlines():
        fields=line.split(' ',2)
        if len(fields)==1:fields.extend(['0',''])
        if len(fields)!=3 or not re.fullmatch('[0-9a-f]{64}',fields[0]) or not re.fullmatch('[0-9]{1,12}',fields[1]):
            raise ValueError('Invalid device file')
        if len(fields[2])>50 or any(not c.isprintable() for c in fields[2]):raise ValueError('Invalid device name')
        rows.append((fields[0],int(fields[1]),fields[2]))
    if not rows or len(rows)>512 or len({d[:12] for d,_,_ in rows})!=len(rows):
        raise ValueError('Expected 1–512 unique device records')
    return rows


def replace_text(path,content):
    private_file(path)
    fd,tmp=tempfile.mkstemp(dir=path.parent,prefix='.'+path.name+'-')
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp,path)
    finally:
        with contextlib.suppress(FileNotFoundError):os.unlink(tmp)


@contextlib.contextmanager
def update_registry(filename):
    path=Path(filename)
    lock=path.with_name(path.name+'.lock')
    fd=os.open(lock,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    try:
        private_file(path)
        rows=read_registry(path) if path.exists() and path.stat().st_size else []
        yield rows
        text=''.join((d if not exp and not name else f'{d} {exp} {name}')+'\n' for d,exp,name in rows)
        replace_text(path,text)
    finally:
        os.close(fd)
        lock.unlink()


def issue(filename,days=0,label=''):
    if type(days) is not int or not 0<=days<=3650:raise ValueError('Use 0–3650 days')
    if len(label)>50 or any(not c.isprintable() for c in label):raise ValueError('Invalid device name')
    token=secrets.token_urlsafe(32)
    with update_registry(filename) as rows:
        if len(rows)>=512:raise ValueError('Device limit reached')
        rows.append((fingerprint(token),int(time.time())+days*86400 if days else 0,label.strip()))
    return token


def revoke(filename,identifier):
    if not re.fullmatch('[0-9a-f]{12}',identifier):raise ValueError('Expected 12-character device identifier')
    with update_registry(filename) as rows:
        keep=[row for row in rows if row[0][:12]!=identifier]
        if len(keep)!=len(rows)-1:raise ValueError('Device not found')
        rows[:]=keep


def inventory(filename):
    private_file(Path(filename))
    if not Path(filename).stat().st_size:return []
    return [dict(id=d[:12],label=name,expires=exp or None,active=not exp or time.time()<exp)
            for d,exp,name in read_registry(filename)]


def load_keys(filename):
    return tuple(d for d,exp,_ in read_registry(filename) if not exp or time.time()<exp)


def allowed(authority):
    if not authority.endswith(':443') or len(authority) > 257:
        return None
    host = authority[:-4].lower()
    if not all(LABEL.fullmatch(label) for label in host.split('.')):
        return None
    return host if any(host == d or host.endswith('.' + d) for d in DOMAINS) else None


def public_addr(value):
    if '%' in value:
        return False
    ip = ipaddress.ip_address(value)
    if ip.version == 6 and (ip.ipv4_mapped or ip not in ipaddress.ip_network('2000::/3')):
        return False
    return ip.is_global and not ip.is_multicast and not ip.is_reserved and not any(ip in net for net in NON_PUBLIC)


async def dial(host):
    # Resolve once, check the address and dial the same numeric address.
    results = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    for family, _, _, _, address in results[:10]:
        if family not in (socket.AF_INET, socket.AF_INET6) or not public_addr(address[0]):
            continue
        try:
            return await asyncio.wait_for(asyncio.open_connection(
                address[0], 443, family=family, flags=socket.AI_NUMERICHOST), 4)
        except OSError:
            continue
    raise OSError('Upstream unavailable')


def parse(raw):
    first, *lines = raw[:-4].decode('ascii').split('\r\n')
    method, target, version = first.split(' ')
    if version != 'HTTP/1.1' or not target:
        raise ValueError()
    fields = {}
    for line in lines:
        key, sep, val = line.partition(':')
        key = key.lower()
        if not sep or not re.fullmatch(r'[a-z0-9-]+', key) or key in fields or any(ord(c) < 32 or ord(c) > 126 for c in val):
            raise ValueError()
        fields[key] = val.strip()
    if 'transfer-encoding' in fields or fields.get('content-length', '0') != '0' or not fields.get('host'):
        raise ValueError()
    return method, target, fields


async def reject_or_check(writer, code):
    extra = ''
    if code == 407:
        extra = 'Proxy-Authenticate: Basic realm="2gather"\r\n'
    if code == 204:
        extra = 'X-2gather-Relay: 1\r\n'
    size = '' if code == 204 else 'Content-Length: 0\r\n'
    writer.write((f'HTTP/1.1 {code} {CODES[code]}\r\n{extra}{size}Cache-Control: no-store\r\nConnection: close\r\n\r\n').encode('ascii'))
    await writer.drain()


async def forward(reader, writer, counts, index):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        counts[index] += len(chunk)
        await asyncio.wait_for(writer.drain(), 60)


async def bridge(left, right, counts):
    # Bound idle time across both directions without cutting off a long download.
    touched = asyncio.get_running_loop().time()
    class Activity:
        def __init__(self, reader):
            self.reader = reader
        async def read(self, n):
            nonlocal touched
            data = await self.reader.read(n)
            touched = asyncio.get_running_loop().time()
            return data
    async def watchdog():
        while True:
            await asyncio.sleep(30)
            if asyncio.get_running_loop().time() - touched > 180:
                return
    jobs = [asyncio.create_task(forward(Activity(left[0]), right[1], counts, 0)),
            asyncio.create_task(forward(Activity(right[0]), left[1], counts, 1)),
            asyncio.create_task(watchdog())]
    try:
        await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


class Gateway:
    def __init__(self, keys, limit=128, connector=dial):
        self.keys, self.limit, self.connector = keys, limit, connector
        self.count = 0
        self.accepted = self.refused = self.peak = 0
        self.traffic = [0,0]
        self.tunnels = {}

    def refresh(self,filename):
        try:
            self.keys=load_keys(filename)
        except (OSError,ValueError):
            self.keys=()
        for writer,digest in list(self.tunnels.items()):
            if digest not in self.keys:
                writer.close()

    def stats(self):
        return dict(at=int(time.time()),devices=len(self.keys),active=len(self.tunnels),peak=self.peak,
                    accepted=self.accepted,refused=self.refused,up=self.traffic[0],down=self.traffic[1])

    async def monitor(self,filename,stats):
        while True:
            await asyncio.sleep(2)
            self.refresh(filename)
            if stats:
                with contextlib.suppress(OSError,ValueError):
                    replace_text(Path(stats),json.dumps(self.stats(),sort_keys=True)+'\n')

    def valid(self, token):
        if not TOKEN.fullmatch(token):
            return False
        digest = fingerprint(token)
        return any(hmac.compare_digest(digest, k) for k in self.keys)

    async def accept(self, reader, writer):
        self.count += 1
        upstream = None
        try:
            if not writer.get_extra_info('ssl_object'):
                return
            if self.count > self.limit:
                return await reject_or_check(writer, 503)
            try:
                raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
                method, target, headers = parse(raw)
            except (ValueError, asyncio.LimitOverrunError):
                return await reject_or_check(writer, 400)
            if method == 'POST' and target == '/v1/check':
                auth = headers.get('authorization', '')
                ok = auth.startswith('Bearer ') and self.valid(auth[7:])
                return await reject_or_check(writer, 204 if ok else 401)
            if method != 'CONNECT':
                return await reject_or_check(writer, 403)
            auth = headers.get('proxy-authorization', '')
            credentials = b''
            if auth.startswith('Basic '):
                with contextlib.suppress(ValueError):
                    credentials = base64.b64decode(auth[6:], validate=True)
            if not re.fullmatch(rb'2gather:[A-Za-z0-9_-]{43}', credentials) or not self.valid(credentials[8:].decode('ascii')):
                self.refused += 1
                return await reject_or_check(writer, 407)
            host = allowed(target)
            if not host or headers['host'].lower() not in (target.lower(), host):
                return await reject_or_check(writer, 403)
            try:
                upstream = await asyncio.wait_for(self.connector(host), 12)
            except OSError:
                return await reject_or_check(writer, 502)
            digest = fingerprint(credentials[8:].decode('ascii'))
            if digest not in self.keys:
                return await reject_or_check(writer,407)
            self.tunnels[writer]=digest
            self.accepted+=1
            self.peak=max(self.peak,len(self.tunnels))
            writer.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            await writer.drain()
            await asyncio.wait_for(bridge((reader, writer), upstream, self.traffic), 6 * 3600)
        except (asyncio.IncompleteReadError, OSError):
            pass
        finally:
            if upstream:
                upstream[1].close()
            self.tunnels.pop(writer,None)
            writer.close()
            self.count -= 1


def tls_context(cert, key):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.set_alpn_protocols(['http/1.1'])
    ctx.load_cert_chain(cert, key)
    return ctx


async def serve(args):
    if args.stats and Path(args.stats).resolve() in {Path(f).resolve() for f in [args.tokens,args.cert,args.key]}:
        raise ValueError('Stats require a separate file')
    if not 1<=args.limit<=8192:raise ValueError('Invalid connection limit')
    gateway = Gateway(load_keys(args.tokens), args.limit)
    server = await asyncio.start_server(gateway.accept, args.listen, args.port,
        ssl=tls_context(args.cert, args.key), ssl_handshake_timeout=10, ssl_shutdown_timeout=4, limit=16384)
    print('2gather Connect relay ready', flush=True)
    async with server:
        await asyncio.gather(server.serve_forever(),gateway.monitor(args.tokens,args.stats))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='2gather Connect HTTPS gateway, Python 3.11+')
    commands = parser.add_subparsers(dest='mode', required=True)
    for name in ('issue','list','revoke','serve'):
        sub = commands.add_parser(name)
        sub.add_argument('--tokens', required=True)
        if name == 'issue':
            sub.add_argument('--days',type=int,default=0)
            sub.add_argument('--label',default='')
        if name == 'revoke':sub.add_argument('--id',required=True)
        if name == 'serve':
            sub.add_argument('--stats')
            sub.add_argument('--cert', required=True)
            sub.add_argument('--key', required=True)
            sub.add_argument('--listen', default='127.0.0.1')
            sub.add_argument('--port', type=int, default=8443)
            sub.add_argument('--limit', type=int, default=128)
    args = parser.parse_args()
    try:
        if args.mode == 'issue':
            token = issue(args.tokens,args.days,args.label)
            print('Device fingerprint:', fingerprint(token)[:12], file=sys.stderr)
            print(token)
        elif args.mode=='list':
            print(json.dumps(inventory(args.tokens),ensure_ascii=False,indent=2))
        elif args.mode=='revoke':
            revoke(args.tokens,args.id)
            print('Device revoked')
        else:
            asyncio.run(serve(args))
    except KeyboardInterrupt:
        pass
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))

"""2gather Rooms for trusted private deployments with an optional TLS WebSocket service."""
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path
from http.cookies import SimpleCookie,CookieError
import os,argparse,json,sqlite3,time,ssl
from accounts import upgrade, Attempts, authenticate, AUTH_PATHS, require_session
from managed import token_hash as tokenhash
from urllib.parse import urlsplit
from managed import SCHEMA as ROOM_SCHEMA, manage, Rejected
ROOT=Path(__file__).parent
SCHEMA='''CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY,salt TEXT NOT NULL,digest TEXT NOT NULL,vault TEXT NOT NULL DEFAULT '',rev INTEGER NOT NULL DEFAULT 0);CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,name TEXT NOT NULL,expires INTEGER NOT NULL);'''
class Server(ThreadingHTTPServer):
    def __init__(self,address,db,origin=None):
        self.closed_registration=False;self.endpoint=None;self.db=db;self.attempts=Attempts();super().__init__(address,Handler)
        self.origin=origin or f"http://127.0.0.1:{self.server_port}";self.host=urlsplit(self.origin).netloc;self.secure=self.origin.startswith("https://")
        with sqlite3.connect(db) as c:
            c.executescript(SCHEMA+ROOM_SCHEMA)
            upgrade(c)
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def db(self):return sqlite3.connect(self.server.db)
    def reply(self,code,data,ctype='application/json',cookie=None):
        body=json.dumps(data).encode() if ctype=='application/json' else data
        self.send_response(code);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(body)));self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Referrer-Policy','no-referrer');self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        if cookie:self.send_header('Set-Cookie',cookie)
        self.end_headers();self.wfile.write(body)
    def origin(self):return self.headers.get('Host')==self.server.host and self.headers.get('Origin')==self.server.origin
    def session(self):
        try:
            c=SimpleCookie(self.headers.get('Cookie',''));t=c['session'].value
            with self.db() as db:r=db.execute('SELECT name FROM sessions WHERE token=? AND expires>?',(tokenhash(t),int(time.time()))).fetchone()
            return (r[0],t) if r else (None,None)
        except (KeyError,ValueError,UnicodeError,CookieError):return None,None
    def do_GET(self):
        if self.headers.get('Host')!=self.server.host:return self.reply(403,{'error':'Host rejected'})
        if self.path=='/api/vault':
            user,t=self.session()
            if not user:return self.reply(401,{'error':'Sign in required'})
            with self.db() as db:
                row=db.execute('''SELECT u.vault,u.rev FROM users u JOIN sessions s ON u.name=s.name
                     WHERE u.name=? AND s.token=? AND s.expires>?''',(user,tokenhash(t),int(time.time()))).fetchone()
                if not row:return self.reply(401,{'error':'Sign in required'})
                v,r=row
            return self.reply(200,{'name':user,'vault':v,'rev':r})
        files={'/logo.svg':('logo.svg','image/svg+xml'),'/':('index.html','text/html; charset=utf-8'),'/app.js':('app.js','text/javascript; charset=utf-8'),'/style.css':('style.css','text/css; charset=utf-8'),'/sw.js':('sw.js','text/javascript; charset=utf-8'),'/manifest.webmanifest':('manifest.webmanifest','application/manifest+json'),'/icon.png':('icon.png','image/png')}
        if self.path not in files:return self.reply(404,{'error':'Not found'})
        n,t=files[self.path];return self.reply(200,(ROOT/n).read_bytes(),t)
    def do_POST(self):
        try:self.post()
        except Rejected as e:self.reply(e.status,{'error':str(e)})
        except sqlite3.OperationalError:self.reply(503,{'error':'Please retry'})
        except UnicodeError:self.reply(400,{'error':'Invalid text'})
    def post(self):
        if not self.origin():return self.reply(403,{'error':'Origin rejected'})
        try:
            n=int(self.headers.get('Content-Length','0'))
            if not 0<n<=100000 or self.headers.get('Content-Type','').split(';')[0]!='application/json':raise ValueError()
            d=json.loads(self.rfile.read(n))
            if not isinstance(d,dict):raise ValueError()
        except (ValueError,AssertionError,RecursionError):return self.reply(400,{'error':'Invalid request'})
        if self.path=='/api/register' and self.server.closed_registration:
            return self.reply(403,{'error':'Registration closed'})
        if self.path in AUTH_PATHS:
            with self.db() as db:
                result,token=authenticate(db,self.path,d,self.session(),self.server.attempts,self.client_address[0])
            cookie=None
            if token is not None:
                cookie=f'session={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={86400 if token else 0}'+('; Secure' if self.server.secure else '')
            return self.reply(200,result,cookie=cookie)
        user,t=self.session()
        if not user:return self.reply(401,{'error':'Sign in required'})
        if self.path=='/api/rooms':
            try:
                with self.db() as db:
                    if d.get('account',user)!=user: raise Rejected('Sign in required',401)
                    result=manage(db,user,tokenhash(t),d,self.server.endpoint)
                return self.reply(200,result)
            except Rejected as e:
                return self.reply(e.status,{'error':str(e)})
            except sqlite3.OperationalError:
                return self.reply(503,{'error':'Please retry'})
        if self.path=='/api/logout':
            with self.db() as db:
                db.execute('DELETE FROM passes WHERE session=?',(tokenhash(t),))
                db.execute('DELETE FROM sessions WHERE token=?',(tokenhash(t),))
            return self.reply(200,{'ok':True},cookie='session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'+('; Secure' if self.server.secure else ''))
        if self.path=='/api/vault':
            if d.get('name',user)!=user:return self.reply(409,{'error':'Sign in required'})
            v,r=d.get('vault'),d.get('rev')
            if not isinstance(v,str) or len(v)>80000 or not isinstance(r,int) or isinstance(r,bool):return self.reply(400,{'error':'Invalid vault'})
            with self.db() as db:
                db.execute('BEGIN IMMEDIATE')
                require_session(db,user,tokenhash(t))
                result=db.execute('UPDATE users SET vault=?,rev=rev+1 WHERE name=? AND rev=?',(v,user,r))
            if not result.rowcount:return self.reply(409,{'error':'Vault changed elsewhere; reload before saving'})
            return self.reply(200,{'rev':r+1})
        return self.reply(404,{'error':'Not found'})
if __name__=='__main__':
    if os.name=='posix':os.umask(0o077)
    p=argparse.ArgumentParser();p.add_argument('--closed-registration',action='store_true');p.add_argument('--port',type=int,default=8765);p.add_argument('--db',default='2gather-vault.sqlite3');p.add_argument('--listen',default='127.0.0.1');p.add_argument('--origin');p.add_argument('--cert');p.add_argument('--key');p.add_argument('--rooms-port',type=int,default=0);a=p.parse_args()
    if any([a.origin,a.cert,a.key,a.rooms_port]) or a.listen!='127.0.0.1':
        if not (a.origin and a.cert and a.key):p.error('Non-local access requires exact HTTPS origin and certificate/key')
        u=urlsplit(a.origin)
        if u.scheme!='https' or not u.hostname or u.username or u.password or u.path or u.query or u.fragment or (u.port or 443)!=a.port:p.error('Origin must be https://hostname:port without path')
    s=Server((a.listen,a.port),a.db,a.origin)
    s.closed_registration=a.closed_registration
    ctx=None
    if a.cert:
        ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);ctx.minimum_version=ssl.TLSVersion.TLSv1_2;ctx.load_cert_chain(a.cert,a.key);s.socket=ctx.wrap_socket(s.socket,server_side=True)
    if a.rooms_port:
        if not (1<=a.rooms_port<=65535 and a.rooms_port!=a.port):p.error('Invalid room port')
        import asyncio, live
        host=urlsplit(s.origin).hostname
        if ':' in host:host='['+host+']'
        s.endpoint='wss://'+host+':'+str(a.rooms_port)+'/rooms'
        try: asyncio.run(live.run(s,a.listen,a.rooms_port,ctx))
        except KeyboardInterrupt:pass
        finally:s.server_close()
        raise SystemExit()
    print(s.origin+' — trusted private network development only',flush=True);s.serve_forever()

"""Private account and device management for the Rooms service."""
import hashlib
import hmac
import re
import secrets
import sqlite3
import threading
import time
from managed import Rejected, require, token_hash, manage

TTL = 86400
ACCOUNT = re.compile(r'[A-Za-z0-9_-]{3,32}')
SECRET = re.compile(r'[A-Za-z0-9_-]{43}')
AUTH_PATHS = {'/api/register','/api/login','/api/delete-account','/api/recovery-code','/api/recover'}


def upgrade(db):
    # Existing alpha accounts and session cookies stay valid across an upgrade.
    db.executescript('''
        CREATE TABLE IF NOT EXISTS recovery(name TEXT PRIMARY KEY,digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blocks(owner TEXT NOT NULL,other TEXT NOT NULL,PRIMARY KEY(owner,other));
        CREATE INDEX IF NOT EXISTS account_sessions ON sessions(name,expires);
    ''')
    fields={row[1] for row in db.execute('PRAGMA table_info(sessions)')}
    for key,typ in [('device','TEXT'),('label',"TEXT NOT NULL DEFAULT ''"),('created','INTEGER NOT NULL DEFAULT 0')]:
        if key not in fields:
            db.execute(f'ALTER TABLE sessions ADD COLUMN {key} {typ}')
    db.execute('UPDATE sessions SET device=lower(hex(randomblob(16))),created=expires-? WHERE device IS NULL',(TTL,))
    db.execute('CREATE UNIQUE INDEX IF NOT EXISTS device_ids ON sessions(device)')


class Attempts:
    """Bound both concurrent hashing and failed attempts. No user-supplied key is logged."""
    def __init__(self):
        self.lock=threading.Lock()
        self.events=[]
        self.recent=[]
        self.slots=threading.BoundedSemaphore(4)

    def start(self,address,name):
        with self.lock:
            now=time.monotonic()
            self.events=[x for x in self.events if x[0]>now-300]
            self.recent=[x for x in self.recent if x[0]>now-60]
            allowed=(len(self.events)<1024 and len(self.recent)<2048 and
                     sum(a==address for _,a in self.recent)<20 and
                     sum(n==name for t,a,n,_ in self.events)<6)
            require(allowed and self.slots.acquire(blocking=False),'Please retry later',429)
            event=(now,address,name,secrets.token_hex(8))
            self.events.append(event)
            self.recent.append((now,address))
            return event

    def finish(self,event,ok):
        with self.lock:
            if ok:
                self.events=[x for x in self.events if x!=event]
            self.slots.release()


def password_hash(password,salt):
    return hashlib.scrypt(password.encode(),salt=bytes.fromhex(salt),n=16384,r=8,p=1,dklen=32).hex()


def require_session(db,user,sid):
    require(db.execute('SELECT 1 FROM sessions WHERE name=? AND token=? AND expires>?',
                       (user,sid,int(time.time()))).fetchone(),'Sign in required',401)


def invalidate(db,user):
    db.execute('DELETE FROM passes WHERE name=?',(user,))
    db.execute('DELETE FROM sessions WHERE name=?',(user,))


def authenticate(db,path,data,session,limiter,address):
    name,password=data.get('name'),data.get('password')
    require(isinstance(name,str) and ACCOUNT.fullmatch(name) and
            isinstance(password,str) and 12<=len(password)<=128,'Invalid name or password length',400)
    label=data.get('device','')
    require(isinstance(label,str) and len(label)<=40 and all(c.isprintable() for c in label),'Invalid device name',400)
    event=limiter.start(address,name)
    ok=False
    try:
        answer=_authenticate(db,path,name,password,label.strip(),data.get('code'),session)
        ok=True
        return answer
    finally:
        limiter.finish(event,ok)


def _authenticate(db,path,name,password,label,code,session):
    if path=='/api/recover':
        require(isinstance(code,str) and SECRET.fullmatch(code),'Invalid credentials',401)
        # Consume the single-use code in the same transaction as the password reset.
        salt=secrets.token_hex(16)
        digest=password_hash(password,salt)
        db.execute('BEGIN IMMEDIATE')
        row=db.execute('SELECT digest FROM recovery WHERE name=?',(name,)).fetchone()
        require(hmac.compare_digest(token_hash(code),row[0] if row else '0'*64) and row,'Invalid credentials',401)
        db.execute('DELETE FROM recovery WHERE name=?',(name,))
        require(db.execute('UPDATE users SET salt=?,digest=? WHERE name=?',(salt,digest,name)).rowcount)
        invalidate(db,name)
        return {'ok':True},'' if session[0]==name else None

    if path=='/api/register':
        salt=secrets.token_hex(16)
        digest=password_hash(password,salt)
        db.execute('BEGIN IMMEDIATE')
        try:db.execute('INSERT INTO users(name,salt,digest) VALUES(?,?,?)',(name,salt,digest))
        except sqlite3.IntegrityError:raise Rejected('Account unavailable',409)
    else:
        row=db.execute('SELECT salt,digest FROM users WHERE name=?',(name,)).fetchone()
        actual=password_hash(password,row[0] if row else '00'*16)
        require(hmac.compare_digest(actual,row[1] if row else '0'*64) and row,'Invalid credentials',401)
        # Do not admit a session based on an old password after a concurrent reset.
        db.execute('BEGIN IMMEDIATE')
        require(db.execute('SELECT salt,digest FROM users WHERE name=?',(name,)).fetchone()==row,'Invalid credentials',401)
        if path in ('/api/recovery-code','/api/delete-account'):
            require(session[0]==name,'Sign in required',401)
            sid=token_hash(session[1])
            require_session(db,name,sid)
            if path=='/api/delete-account':
                manage(db,name,sid,{'op':'delete-self'},None,reauth=True)
                return {'ok':True},''
            code=secrets.token_urlsafe(32)
            db.execute('INSERT OR REPLACE INTO recovery VALUES(?,?)',(name,token_hash(code)))
            return {'code':code},None

    now=int(time.time())
    db.execute('DELETE FROM sessions WHERE expires<=?',(now,))
    if session[1]:
        db.execute('DELETE FROM sessions WHERE token=?',(token_hash(session[1]),))
    db.execute('DELETE FROM passes WHERE expires<=? OR session NOT IN (SELECT token FROM sessions)',(now,))
    # Cap the number of active devices, evicting only the oldest on a new sign-in.
    for (old,) in db.execute('SELECT token FROM sessions WHERE name=? ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 15',(name,)).fetchall():
        db.execute('DELETE FROM passes WHERE session=?',(old,))
        db.execute('DELETE FROM sessions WHERE token=?',(old,))
    token=secrets.token_urlsafe(32)
    db.execute('INSERT INTO sessions(token,name,expires,created,device,label) VALUES(?,?,?,?,?,?)',
               (token_hash(token),name,now+TTL,now,secrets.token_hex(16),label))
    return {'ok':True},token


def devices(db,user,sid):
    rows=db.execute('SELECT device,label,created,expires,token FROM sessions WHERE name=? AND expires>? ORDER BY created DESC,rowid DESC',
                    (user,int(time.time())))
    return [{'id':ident,'label':label,'created':created,'expires':expires,'current':token==sid}
            for ident,label,created,expires,token in rows]

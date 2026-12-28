"""Account-scoped rooms and expiring one-use device credentials for 2gather Rooms."""
import hashlib
import json
import math
import re
import secrets
import sqlite3
import time
from urllib.parse import urlencode

SCHEMA = '''
CREATE TABLE IF NOT EXISTS friends(
 a TEXT NOT NULL,b TEXT NOT NULL,requested TEXT NOT NULL,ok INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(a,b));
CREATE TABLE IF NOT EXISTS rooms(
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, label TEXT NOT NULL, secret TEXT NOT NULL,
 generation INTEGER NOT NULL DEFAULT 1, bookmark TEXT, updated INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(
 rid TEXT NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(rid,name));
CREATE TABLE IF NOT EXISTS passes(
 digest TEXT PRIMARY KEY, rid TEXT NOT NULL, name TEXT NOT NULL, generation INTEGER NOT NULL,
 expires INTEGER NOT NULL, session TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS controller_lease(
 rid TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS member_lookup ON members(name,ok);
CREATE INDEX IF NOT EXISTS pass_lookup ON passes(rid,expires);
'''


class Rejected(Exception):
    def __init__(self, msg='Access denied', status=403):
        self.status = status
        super().__init__(msg)


def require(cond, msg='Access denied', status=403):
    if not cond:
        raise Rejected(msg,status)


def token_hash(v):
    return hashlib.sha256(v.encode()).hexdigest()


def rotate(db, rid):
    db.execute('DELETE FROM controller_lease WHERE rid=?',(rid,))
    db.execute('DELETE FROM passes WHERE rid=?',(rid,))
    db.execute('UPDATE rooms SET generation=generation+1,secret=? WHERE id=?',(secrets.token_urlsafe(32),rid))


def remove(db,rid,who):
    changed = db.execute('DELETE FROM members WHERE rid=? AND name=?',(rid,who))
    require(changed.rowcount)
    rotate(db,rid)


def room_list(db,user,sid):
    from accounts import devices
    friends=[]
    for a,b,requested,ok in db.execute('SELECT * FROM friends WHERE a=? OR b=? ORDER BY a,b',(user,user)):
        friends.append(dict(name=b if a==user else a,status='friend' if ok else 'out' if requested==user else 'in'))
    rooms=[]
    query='''SELECT r.id,r.label,r.owner,r.bookmark,r.updated,m.ok,r.generation
        FROM rooms r JOIN members m ON m.rid=r.id WHERE m.name=? ORDER BY r.updated DESC,r.label'''
    for rid,label,owner,progress,updated,ok,generation in db.execute(query,(user,)):
        entry=dict(id=rid,label=label,owner=owner,accepted=bool(ok))
        if ok:
            entry.update(progress=json.loads(progress) if progress else None,updated=updated,
                         generation=generation,members=[{'name':n,'active':bool(a)} for n,a in
                            db.execute('SELECT name,ok FROM members WHERE rid=? ORDER BY name',(rid,))])
        rooms.append(entry)
    blocked=[x[0] for x in db.execute('SELECT other FROM blocks WHERE owner=? ORDER BY other',(user,))]
    return dict(name=user,friends=friends,rooms=rooms,blocked=blocked,devices=devices(db,user,sid),
        recoveryReady=bool(db.execute('SELECT 1 FROM recovery WHERE name=?',(user,)).fetchone()))


def manage(db,user,session_hash,d,endpoint,*,reauth=False):
    op,who,rid=d.get('op'),d.get('who'),d.get('id')
    now=int(time.time())
    if not db.in_transaction: db.execute('BEGIN' if op in ('list','inbox') else 'BEGIN IMMEDIATE')
    require(db.execute('SELECT 1 FROM sessions WHERE token=? AND name=? AND expires>?',
                       (session_hash,user,now)).fetchone(),'Sign in required',401)
    if op == 'list':
        return room_list(db,user,session_hash)
    if op=='inbox':
        incoming=db.execute('SELECT COUNT(*) FROM friends WHERE (a=? OR b=?) AND ok=0 AND requested!=?',(user,user,user)).fetchone()[0]
        invited=db.execute('SELECT COUNT(*) FROM members WHERE name=? AND ok=0',(user,)).fetchone()[0]
        return dict(name=user,requests=incoming,invites=invited)
    if op in ('request','accept','unfriend','invite','remove','block','unblock'):
        require(isinstance(who,str) and re.fullmatch('[A-Za-z0-9_-]{3,32}',who) and who!=user,'Invalid account',400)
        pair=tuple(sorted((user,who)))
        rel=db.execute('SELECT requested,ok FROM friends WHERE a=? AND b=?',pair).fetchone()
        if op in ('request','accept','invite'):
            require(not db.execute('SELECT 1 FROM blocks WHERE (owner=? AND other=?) OR (owner=? AND other=?)',(user,who,who,user)).fetchone(),'Cannot add this account',409)
    if op=='revoke-device':
        device=d.get('device')
        require(isinstance(device,str) and re.fullmatch('[0-9a-f]{32}',device),'Invalid device',400)
        row=db.execute('SELECT token FROM sessions WHERE name=? AND device=?',(user,device)).fetchone()
        require(row and row[0]!=session_hash)
        db.execute('DELETE FROM passes WHERE session=?',(row[0],))
        db.execute('DELETE FROM sessions WHERE token=?',(row[0],))
    elif op=='block':
        require(db.execute('SELECT 1 FROM users WHERE name=?',(who,)).fetchone(),'Cannot add this account',409)
        require(db.execute('SELECT COUNT(*) FROM blocks WHERE owner=?',(user,)).fetchone()[0]<250,'Block limit',409)
        db.execute('INSERT OR IGNORE INTO blocks VALUES(?,?)',(user,who))
        db.execute('DELETE FROM friends WHERE a=? AND b=?',pair)
        for owner,guest in ((user,who),(who,user)):
            rows=db.execute('SELECT m.rid,m.ok FROM members m JOIN rooms r ON m.rid=r.id WHERE r.owner=? AND m.name=?',(owner,guest)).fetchall()
            for room_id,active in rows:
                db.execute('DELETE FROM members WHERE rid=? AND name=?',(room_id,guest))
                if active: rotate(db,room_id)
    elif op=='unblock':
        require(db.execute('DELETE FROM blocks WHERE owner=? AND other=?',(user,who)).rowcount)
    elif op=='request':
        require(not rel and db.execute('SELECT 1 FROM users WHERE name=?',(who,)).fetchone(),'Cannot add this account',409)
        for n in pair:
            require(db.execute('SELECT COUNT(*) FROM friends WHERE a=? OR b=?',(n,n)).fetchone()[0]<100,'Friend limit',409)
        db.execute('INSERT INTO friends(a,b,requested) VALUES(?,?,?)',(*pair,user))
    elif op=='accept':
        require(rel and not rel[1] and rel[0]==who)
        db.execute('UPDATE friends SET ok=1 WHERE a=? AND b=?',pair)
    elif op=='unfriend':
        require(rel)
        db.execute('DELETE FROM friends WHERE a=? AND b=?',pair)
        for owner,guest in ((user,who),(who,user)):
            db.execute('DELETE FROM members WHERE name=? AND ok=0 AND rid IN (SELECT id FROM rooms WHERE owner=?)',(guest,owner))
    elif op=='create':
        label=d.get('label')
        require(isinstance(label,str) and 1<=len(label.strip())<=60,'Invalid room name',400)
        require(db.execute('SELECT count(*) FROM rooms WHERE owner=?',(user,)).fetchone()[0]<50,'Room limit',409)
        rid=secrets.token_urlsafe(16)
        db.execute('INSERT INTO rooms(id,owner,label,secret,updated) VALUES(?,?,?,?,?)',
                   (rid,user,label.strip(),secrets.token_urlsafe(32),now))
        db.execute('INSERT INTO members VALUES(?,?,1)',(rid,user))
    elif op=='delete-self':
        require(reauth)
        for (rid,) in db.execute('SELECT id FROM rooms WHERE owner=?',(user,)).fetchall():
            db.execute('DELETE FROM controller_lease WHERE rid=?',(rid,))
            db.execute('DELETE FROM passes WHERE rid=?',(rid,))
            db.execute('DELETE FROM members WHERE rid=?',(rid,))
        db.execute('DELETE FROM rooms WHERE owner=?',(user,))
        for (rid,) in db.execute('SELECT rid FROM members WHERE name=? AND ok=1',(user,)).fetchall():
            rotate(db,rid)
        db.execute('DELETE FROM members WHERE name=?',(user,))
        db.execute('DELETE FROM friends WHERE a=? OR b=?',(user,user))
        db.execute('DELETE FROM passes WHERE name=?',(user,))
        db.execute('DELETE FROM sessions WHERE name=?',(user,))
        db.execute('DELETE FROM blocks WHERE owner=? OR other=?',(user,user))
        db.execute('DELETE FROM recovery WHERE name=?',(user,))
        db.execute('DELETE FROM users WHERE name=?',(user,))
        return {'ok':True}
    elif op=='logout-all':
        db.execute('DELETE FROM passes WHERE name=?',(user,))
        db.execute('DELETE FROM sessions WHERE name=?',(user,))
        return {'ok':True}
    else:
        require(isinstance(rid,str) and len(rid)==22,'Invalid room',400)
        membership=db.execute('''SELECT r.owner,r.generation,m.ok FROM members m JOIN rooms r ON r.id=m.rid
                             WHERE m.rid=? AND m.name=?''',(rid,user)).fetchone()
        require(membership)
        owner,generation,ok=membership
        if op=='join':
            require(not ok)
            db.execute('UPDATE members SET ok=1 WHERE rid=? AND name=?',(rid,user))
        elif op=='leave':
            require(user!=owner)
            if ok: remove(db,rid,user)
            else: db.execute('DELETE FROM members WHERE rid=? AND name=?',(rid,user))
        elif op=='ticket':
            require(ok and endpoint,'Realtime service unavailable',409)
            db.execute('DELETE FROM passes WHERE expires<=?',(now,))
            require(db.execute('SELECT count(*) FROM passes WHERE rid=? AND name=?',(rid,user)).fetchone()[0]<32,'Device limit',429)
            secret=secrets.token_urlsafe(32)
            db.execute('INSERT INTO passes VALUES(?,?,?,?,?,?)',(token_hash(secret),rid,user,generation,now+300,session_hash))
            return {'invite':'twogather://session?'+urlencode(dict(endpoint=endpoint,ticket=secret)), 'expires':now+300}
        else:
            require(user==owner and ok)
            if op=='invite':
                require(rel and rel[1] and db.execute('SELECT count(*) FROM members WHERE rid=?',(rid,)).fetchone()[0]<32)
                require(db.execute('INSERT OR IGNORE INTO members VALUES(?,?,0)',(rid,who)).rowcount,'Already invited',409)
            elif op=='remove':
                remove(db,rid,who)
            elif op=='rotate':
                rotate(db,rid)
            elif op=='reset':
                db.execute('UPDATE rooms SET bookmark=NULL,updated=? WHERE id=?',(now,rid))
                rotate(db,rid)
            elif op=='delete':
                for table in ('members','passes','controller_lease'):
                    db.execute('DELETE FROM '+table+' WHERE rid=?',(rid,))
                db.execute('DELETE FROM rooms WHERE id=?',(rid,))
            else:
                raise Rejected('Unknown action',400)
    return room_list(db,user,session_hash)


def redeem(db, ticket):
    require(isinstance(ticket,str) and re.fullmatch('[a-zA-Z0-9_-]{43}',ticket))
    db.execute('BEGIN IMMEDIATE')
    now=int(time.time())
    row=db.execute('''SELECT p.rid,p.name,p.generation,p.session,r.owner,r.secret,r.bookmark
      FROM passes p JOIN rooms r ON r.id=p.rid AND r.generation=p.generation
      JOIN members m ON m.rid=r.id AND m.name=p.name AND m.ok=1
      JOIN sessions s ON s.token=p.session AND s.name=p.name
      WHERE p.digest=? AND p.expires>? AND s.expires>?''',(token_hash(ticket),now,now)).fetchone()
    require(row)
    rid,name,gen,sid,owner,code,mark=row
    db.execute('DELETE FROM passes WHERE digest=?',(token_hash(ticket),))
    renewal=secrets.token_urlsafe(32)
    db.execute('INSERT INTO passes VALUES(?,?,?,?,?,?)',(token_hash(renewal),rid,name,gen,now+21600,sid))
    return dict(rid=rid,name=name,gen=gen,sid=sid,owner=owner,code=code,
                bookmark=json.loads(mark) if mark else None,renewal=renewal,deadline=now+21600)


def current(db,client):
    now=int(time.time())
    return client['deadline']>now and bool(db.execute('''SELECT 1 FROM rooms r
      JOIN members m ON m.rid=r.id JOIN sessions s ON s.name=m.name
      WHERE r.id=? AND r.generation=? AND m.name=? AND m.ok=1 AND s.token=? AND s.expires>?''',
      (client['rid'],client['gen'],client['name'],client['sid'],now)).fetchone())


def save_mark(db,client,mark):
    require(isinstance(mark,dict) and isinstance(mark.get('title'),str) and
            re.fullmatch(r'nf:[1-9][0-9]{0,15}',mark['title']),'Invalid title',400)
    pos,duration=mark.get('time'),mark.get('duration')
    require(all(type(x) in (float,int) and 0<=x<=86400 and math.isfinite(x)
                for x in (pos,duration)) and pos<=duration and duration>0,'Invalid position',400)
    require(type(mark.get('playing')) is bool,'Invalid state',400)
    data=dict(title=mark['title'],time=round(pos,2),duration=round(duration,2),playing=mark['playing'])
    require(db.execute('UPDATE rooms SET bookmark=?,updated=? WHERE id=? AND generation=?',
         (json.dumps(data),int(time.time()),client['rid'],client['gen'])).rowcount)
    return data

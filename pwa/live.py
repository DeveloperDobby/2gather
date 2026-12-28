"""Authenticated WSS hub for managed rooms. Regular guest rooms still use MQTT."""
import asyncio
import contextlib
import json
import re
import sqlite3
import time
import threading
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from managed import Rejected, current, redeem, require, save_mark, token_hash


class Hub:
    def __init__(self,db):
        self.db=db
        self.rooms={}
        self.holds={}

    def held(self,rid):
        hold=self.holds.get(rid)
        if hold and hold['until']>time.monotonic(): return hold
        return None

    @contextlib.contextmanager
    def connection(self):
        with contextlib.closing(sqlite3.connect(self.db,timeout=2)) as db,db:
            yield db

    def recover_controller(self,db,rid):
        # A short lease protects playback from a follower reconnecting first after a restart.
        now=int(time.time())
        lease=db.execute("""SELECT l.digest,l.expires,p.name,p.session,p.generation,p.expires
            FROM controller_lease l JOIN passes p ON p.digest=l.digest AND p.rid=l.rid
            WHERE l.rid=? AND l.expires>?""",(rid,now)).fetchone()
        if not lease:return
        digest,expires,name,sid,gen,deadline=lease
        previous=dict(rid=rid,name=name,sid=sid,gen=gen,deadline=deadline)
        if current(db,previous):
            self.holds[rid]=dict(digest=digest,until=time.monotonic()+min(20,expires-now),client=previous)

    def remember_controller(self,db,rid):
        group=self.rooms.get(rid,{})
        hold=self.held(rid)
        if hold:
            digest=hold['digest']
            ttl=max(1,int(hold['until']-time.monotonic()))
        elif group:
            digest=token_hash(next(iter(group.values()))['renewal'])
            ttl=20
        else:
            db.execute('DELETE FROM controller_lease WHERE rid=?',(rid,))
            return
        db.execute('INSERT OR REPLACE INTO controller_lease VALUES(?,?,?)',(rid,digest,int(time.time())+ttl))

    async def send(self,ws,**data):
        try:
            await asyncio.wait_for(ws.send(json.dumps(data,separators=(',',':'))),3)
        except (TimeoutError,ConnectionClosed):
            await ws.close(1013,'Slow connection')

    async def publish(self,rid,skip=None,**data):
        with self.connection() as db:
            targets=[ws for ws,c in self.rooms.get(rid,{}).items() if ws!=skip and current(db,c)]
        await asyncio.gather(*(self.send(ws,**data) for ws in targets))

    async def roster(self,rid):
        active=self.rooms.get(rid,{})
        with self.connection() as db:self.remember_controller(db,rid)
        if not active: return
        await self.publish(rid,op='roster',host=None if self.held(rid) else next(iter(active.values()))['id'],
            members=[{'id':c['id'],'name':c['name']} for c in active.values()])

    async def prune(self):
        next_refresh=0
        while True:
            await asyncio.sleep(1)
            with self.connection() as db:
                if time.monotonic()>=next_refresh:
                    for rid in self.rooms:self.remember_controller(db,rid)
                    db.execute('DELETE FROM controller_lease WHERE expires<=?',(int(time.time()),))
                    next_refresh=time.monotonic()+5
                inactive=[ws for room in self.rooms.values() for ws,c in room.items() if not current(db,c)]
                expired=[rid for rid,h in self.holds.items() if not self.held(rid) or not current(db,h['client'])]
            for rid in expired:self.holds.pop(rid,None)
            await asyncio.gather(*(self.roster(rid) for rid in expired))
            await asyncio.gather(*(ws.close(4003,'Access changed') for ws in inactive))

    async def read(self,ws):
        data=json.loads(await asyncio.wait_for(ws.recv(),12))
        require(isinstance(data,dict))
        return data

    async def handle(self, ws):
        rid=None
        try:
            require(ws.request.path=='/rooms')
            hello=await self.read(ws)
            with self.connection() as db:
                client=redeem(db,hello.get('ticket'))
            rid=client['rid']
            await self.send(ws,op='welcome',code=client['code'],renewal=client['renewal'],
                owner=client['owner'],name=client['name'],bookmark=client['bookmark'])
            bind=await self.read(ws)
            ident=bind.get('id')
            require(isinstance(ident,str) and re.fullmatch('[A-Za-z0-9_-]{43}',ident))
            client['id']=ident
            with self.connection() as db: require(current(db,client))
            if rid not in self.rooms and rid not in self.holds:
                with self.connection() as db:self.recover_controller(db,rid)
            group=self.rooms.setdefault(rid,{})
            require(not any(o['id']==ident and o['name']!=client['name'] for o in group.values()))
            old=next((s for s,c in group.items() if c['name']==client['name']),None)
            hold=self.held(rid)
            reclaim=hold and hold['digest']==token_hash(hello['ticket'])
            if hold and (reclaim or hold['client']['gen']!=client['gen'] or hold['client']['name']==client['name']):
                self.holds.pop(rid,None)
            if old:
                # Invalidate the previous device's reconnect credential, too.
                with self.connection() as db:
                    db.execute('DELETE FROM passes WHERE digest=?',(token_hash(group[old]['renewal']),))
                # Preserve the controller slot on an explicit device handoff.
                pairs=[(ws,client) if s==old else (s,c) for s,c in group.items()]
                group.clear()
                group.update(pairs)
                await old.close(4004,'Device moved')
            elif reclaim:
                pairs=[(ws,client),*group.items()]
                group.clear()
                group.update(pairs)
            else:
                group[ws]=client
            await self.roster(rid)
            start,count,saves=time.monotonic(),0,0
            async for frame in ws:
                now=time.monotonic()
                if now-start>=5: start,count,saves=now,0,0
                count+=1
                require(count<=200 and ws in group)
                msg=json.loads(frame)
                require(isinstance(msg,dict))
                op=msg.get('op')
                host=next(iter(group))==ws and not self.held(rid)
                with self.connection() as db:
                    require(current(db,client))
                    if op=='save':
                        if host and saves<30:
                            save_mark(db,client,msg.get('mark'))
                            saves+=1
                        continue
                    if op=='navigate':
                        # Keep the controller slot briefly across a same-tab page load.
                        if host:
                            self.holds[rid]=dict(digest=token_hash(client['renewal']),
                                until=now+20,client=client)
                        break
                    if op=='close':
                        db.execute('DELETE FROM passes WHERE digest=?',(token_hash(client['renewal']),))
                        break
                if op=='packet':
                    body=msg.get('body')
                    require(isinstance(body,str) and len(body)<=16000)
                    await self.publish(rid,ws,op='packet',sender=ident,body=body)
                elif op=='transfer':
                    target=next((s for s,c in group.items() if c['id']==msg.get('to')),None)
                    if host and target:
                        ordered=[(target,group[target])]+[(s,c) for s,c in group.items() if s!=target]
                        group.clear()
                        group.update(ordered)
                        await self.roster(rid)
                elif op=='ping':
                    await self.send(ws,op='pong')
                else: raise Rejected()
        except (Rejected,ValueError,TypeError,KeyError,TimeoutError,UnicodeError,RecursionError):
            await ws.close(4003,'Access denied or expired')
        except ConnectionClosed:
            pass
        finally:
            group=self.rooms.get(rid)
            if group and ws in group:
                if next(iter(group))==ws and not self.held(rid) and ws.close_code in (1001,1006,1012,1013,4000):
                    self.holds[rid]=dict(digest=token_hash(client['renewal']),until=time.monotonic()+20,client=client)
                group.pop(ws)
                if not group:self.rooms.pop(rid,None)
                await self.roster(rid)


async def run(http, host, port, context):
    hub=Hub(http.db)
    async with serve(hub.handle,host,port,ssl=context,compression=None,max_size=22000,
                     open_timeout=8,close_timeout=2,ping_timeout=25,server_header=None):
        print(http.origin+' | 2gather Rooms ready',flush=True)
        worker=threading.Thread(target=http.serve_forever,daemon=True)
        worker.start()
        try: await hub.prune()
        finally: http.shutdown()

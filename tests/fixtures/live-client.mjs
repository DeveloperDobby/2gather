import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
const path=n=>new URL('../../src/'+n+'.js',import.meta.url);
const sources=['protocol','watch','features','managed','sync','player','room'].map(n=>readFileSync(path(n),'utf8')).join('\n');
const {Room,WatchOpener,parseTicket,gmTransfer}=new Function('globalThis',sources+'\nreturn {Room,WatchOpener,parseTicket,gmTransfer}')({isSecureContext:true});
const tickets=JSON.parse(readFileSync(0,'utf8'));
const url='https://www.netflix.com/watch/814205';
const devices=[];
function device(time,location=url,store=null){
  const video={time,playing:time>0,duration:120,rate:1,ad:false,platform:'Netflix',contentId:'nf:814205',ranges:[[0,120]],live:false,buffering:false,
    pause(){this.playing=false;}};
  let dest=null;
  const player={video,restore(){},snapshot:()=>location===url?{...video}:null,async apply(p){
    if(p.seek!=null)video.time=p.seek;
    video.playing=p.playing;
  }};
  const room=new Room(player,()=>{},new WatchOpener(store,()=>location,href=>{dest=href;}));
  devices.push(room);
  return {room,video,get dest(){return dest;}};
}
async function until(check,msg){
  for(let i=0;i<140;i++){
    if(check())return;
    await wait(25);
  }
  throw Error(msg+' '+devices.map(d=>d.status+' '+d.notice).join(';'));
}
try{
  const a=device(53);
  await a.room.join(parseTicket(tickets[0]),{autoOpen:true});
  await until(()=>a.room.isHost,'no elected host');
  a.room.tick();
  await wait(100);
  const b=device(0);
  await b.room.join(parseTicket(tickets[1]),{autoOpen:true});
  await until(()=>b.room.status==='online','no join');
  a.room.tick();
  await until(()=>b.video.playing && b.video.time>=53,'not in sync');
  const former=a.room.client.ws;
  former.close(4000,'offline test');
  await until(()=>a.room.status==='connecting','expected a reconnect');
  await until(()=>a.room.status==='online' && a.room.client.ws!==former && a.room.isHost,'controller lost on reconnect');
  assert.equal(a.room.metrics.reconnections,1);
  a.room.tick();
  await until(()=>b.room.leader===a.room.identity.id,'follower did not see host');
  b.room.post('chat','good');
  b.room.tick();
  await wait(100);
  b.room.post('reaction','👍');
  const tab={};
  const store=gmTransfer(async()=>({...tab}),async x=>{for(const k in tab)delete tab[k];Object.assign(tab,x);});
  const c=device(0,'https://www.netflix.com/browse',store);
  await c.room.join(parseTicket(tickets[2]),{autoOpen:true});
  await until(()=>c.dest,'stored title did not open');
  assert.equal(c.dest,url);
  await until(()=>a.room.status==='offline','old device did not disconnect');
  assert.equal(a.video.playing,false);
  c.room.leave({navigating:true});
  const data=await store.take(url);
  assert(data.cfg.managed);
  const d=device(0,url,store);
  await d.room.join(data.cfg,{resume:data});
  await until(()=>d.video.time>=53 && d.video.playing,'new device failed to follow');
  assert.equal(d.dest,null);
  assert.equal(d.room.isHost,true);
  process.stdout.write('handed off');
} finally {for(const d of devices)d.leave();}

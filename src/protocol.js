// Shared protocol v2. All payloads are encrypted and signed; the broker sees topic/timing.
const enc = new TextEncoder(), dec = new TextDecoder();
const bytes = n => crypto.getRandomValues(new Uint8Array(n));
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const un64 = s => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
const hash = async b => b64(await crypto.subtle.digest('SHA-256', b));
const finite = Number.isFinite;
const invite = () => b64(bytes(32));
const validInvite = s => typeof s==='string' && /^[A-Za-z0-9_-]{43}$/.test(s) && b64(un64(s))===s;
const validId = s => typeof s==='string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const validBroker = s => { try { const u=new URL(s); return u.protocol==='wss:' && !u.username && !u.password && !u.hash; } catch {return false;} };
async function identity(secret) {
  if (!validInvite(secret)) throw Error('Invalid invite code');
  const raw=un64(secret), key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt']);
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const pub=b64(await crypto.subtle.exportKey('raw',pair.publicKey));
  const id=await hash(un64(pub)), topic='2gather/v2/'+await hash(enc.encode('2gather-topic:'+secret));
  let seq=0;
  const seen=new Map(), keys=new Map();
  return {id,topic,async pack(type,data){
    const msg={v:2,id,pub,seq:++seq,ts:Date.now(),type,data};
    const body=JSON.stringify(msg);
    const sig=b64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},pair.privateKey,enc.encode(body)));
    const iv=bytes(12), cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(topic)},key,enc.encode(JSON.stringify({body,sig})));
    return JSON.stringify({iv:b64(iv),ct:b64(cipher)});
  },async unpack(raw){
    try {
      if(typeof raw!=='string'||raw.length>16000) return null;
      const outer=JSON.parse(raw), iv=un64(outer.iv); if(iv.length!==12)return null;
      const plain=JSON.parse(dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:enc.encode(topic)},key,un64(outer.ct))));
      const m=JSON.parse(plain.body);
      if(m.v!==2||!validId(m.id)||m.id===id||!Number.isSafeInteger(m.seq)||m.seq<1||!finite(m.ts)||Math.abs(Date.now()-m.ts)>120000||typeof m.pub!=='string'||m.pub.length!==87||typeof m.type!=='string'||!m.data||typeof m.data!=='object')return null;
      if(m.seq<=(seen.get(m.id)||0))return null;
      let k=keys.get(m.id);
      if(!k){if(keys.size>=512||await hash(un64(m.pub))!==m.id)return null; k=await crypto.subtle.importKey('raw',un64(m.pub),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);}
      if(!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},k,un64(plain.sig),enc.encode(plain.body)))return null;
      keys.set(m.id,k); seen.set(m.id,m.seq); return m;
    }catch{return null;}
  }};
}

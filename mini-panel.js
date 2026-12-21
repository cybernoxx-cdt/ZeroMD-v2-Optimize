import express from 'express';
import mongoose from 'mongoose';
import makeWASocket, { useMultiFileAuthState, Browsers } from '@dnuzi/baileys';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MENU_IMAGE_BASE64 } from './lib/menu-image-data.js';
import { encryptSessionData, decryptSessionData } from './session.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8000);
const URI = process.env.MONGODB_URI || '';
const PASSWORD = process.env.PANEL_PASSWORD || '';
const workers = new Map(), states = new Map(), pending = new Map(), timers = new Map(), removed = new Set(), loginAttempts = new Map();
const collectionName = 'zero_md_mini_sessions';
const pairRoot = path.join(root, 'runtime/pairing');
const workerRoot = path.join(root, 'runtime/mini-workers');
let stopping = false;
const logger = { level:'silent', trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return this;} };

if (!URI) {
  console.error('ZERO MD MINI requires MONGODB_URI.');
  process.exit(1);
}
if (!PASSWORD || PASSWORD.length < 12) console.warn('Set PANEL_PASSWORD (minimum 12 characters) to unlock pairing APIs.');

const digits = v => String(v || '').replace(/\D/g,'');
const equal = (a,b) => { const x=Buffer.from(String(a||'')), y=Buffer.from(String(b||'')); return x.length===y.length && x.length>0 && crypto.timingSafeEqual(x,y); };
const token = () => crypto.createHmac('sha256',PASSWORD).update('ZERO_MD_MINI_PANEL').digest('hex');
const allowed = req => !!PASSWORD && String(req.headers.authorization||'').startsWith('Bearer ') && equal(String(req.headers.authorization).slice(7),token());
const db = () => mongoose.connection.db.collection(collectionName);
const settings = () => mongoose.connection.db.collection('zero_md_mini_settings');

// Generate the session key once. It is wrapped with a key derived from the
// private MongoDB URI, so the raw session key is never stored beside sessions.
async function ensureSessionEncryptionKey() {
  if (process.env.SESSION_ENCRYPTION_KEY) {
    const supplied = Buffer.from(process.env.SESSION_ENCRYPTION_KEY, 'base64');
    if (supplied.length !== 32) throw new Error('SESSION_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    return;
  }
  const wrapKey = crypto.scryptSync(URI, 'ZERO_MD_MINI_SESSION_KEY_WRAP_V1', 32);
  let record = await settings().findOne({ _id: 'session-encryption-key-v1' });
  if (!record) {
    const rawKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
    const encrypted = Buffer.concat([cipher.update(rawKey), cipher.final()]);
    const candidate = { _id: 'session-encryption-key-v1', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64'), createdAt: new Date() };
    try { await settings().insertOne(candidate); } catch (e) { if (e.code !== 11000) throw e; }
    record = await settings().findOne({ _id: 'session-encryption-key-v1' });
  }
  if (!record?.iv || !record?.tag || !record?.data) throw new Error('Stored ZERO MD MINI encryption key record is invalid.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(record.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const rawKey = Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]);
  if (rawKey.length !== 32) throw new Error('Stored ZERO MD MINI encryption key has an invalid length.');
  process.env.SESSION_ENCRYPTION_KEY = rawKey.toString('base64');
  console.log('ZERO MD MINI session encryption key initialized automatically.');
}
function readFiles(dir) { const o={}; for(const f of fs.readdirSync(dir)){if(f.endsWith('.json'))o[f]=fs.readFileSync(path.join(dir,f),'utf8');} return o; }
async function persist(number,dir,extra={}) {
  const files=readFiles(dir); if(!files['creds.json']) throw new Error('Auth credentials are not ready');
  await db().updateOne({number},{$set:{number,auth:encryptSessionData(files),updatedAt:new Date(),...extra}},{upsert:true});
  return files;
}
const encodeFiles = files => Buffer.from(JSON.stringify(files),'utf8').toString('base64');
function startWorker(number,files,restored=false) {
  const old=workers.get(number); if(old && old.exitCode===null && old.signalCode===null)return;
  const dir=path.join(workerRoot,number);fs.mkdirSync(dir,{recursive:true});
  const child=spawn(process.execPath,['index.js'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{
    ...process.env,SESSION_ID:encodeFiles(files),SESSION_DIR:dir,SESSION_KEY:'zero-mini-'+number,
    BOT_NUMBER:number,OWNER_NUMBERS:[process.env.OWNER_NUMBER||'',process.env.OWNER_NUMBERS||''].join(','),
    SESSION_INDEX:'MINI-'+number,DISABLE_SERVER:'true',GITHUB_ACTIONS:''
  }});
  workers.set(number,child);states.set(number,restored?'restoring':'starting');
  let outBuffer='',errBuffer='';
  const consume=(chunk,isError)=>{
    const key=isError?'err':'out';
    let data=(key==='err'?errBuffer:outBuffer)+chunk.toString();
    const lines=data.split(/\r?\n/);data=lines.pop()||'';
    if(key==='err')errBuffer=data;else outBuffer=data;
    for(const line of lines){
      if(line.includes('BOT_STATE=whatsapp_connected')||/\bConnected:/i.test(line))states.set(number,'connected');
      if(line.includes('BOT_STATE=online')||/VoIP listening/i.test(line))states.set(number,'online');
      if(line.includes('BOT_STATE=reconnecting'))states.set(number,'reconnecting');
      (isError?process.stderr:process.stdout).write('[MINI +' + number + '] ' + line + '\n');
    }
  };
  child.stdout.on('data',chunk=>consume(chunk,false));
  child.stderr.on('data',chunk=>consume(chunk,true));
  child.once('exit',async(code,signal)=>{
    if(workers.get(number)===child)workers.delete(number);
    if(removed.has(number)){removed.delete(number);states.set(number,'removed');return;}
    if(stopping)return;
    if(code===78){states.set(number,'logged_out');console.error('[MINI] +' + number + ' needs manual relinking.');return;}
    states.set(number,'restarting');
    const t=setTimeout(async()=>{timers.delete(number);try{const d=await db().findOne({number});if(d)startWorker(number,decryptSessionData(d.auth),true);}catch(e){console.error('Restore error: '+e.message);}},6000);
    timers.set(number,t);
    console.warn('[MINI] Worker +' + number + ' exited; restart scheduled.');
  });
}
async function restoreAll(){
  const docs=await db().find({}).toArray();
  for(const d of docs){try{const files=decryptSessionData(d.auth);if(files && files['creds.json'])startWorker(d.number,files,true);}catch(e){console.error('Session restore failed: '+e.message);}}
  console.log('[MINI] MongoDB restore complete: '+docs.length+' saved session(s).');
}
async function pair(number,method){
  const id=crypto.randomUUID(),dir=path.join(pairRoot,id);fs.mkdirSync(dir,{recursive:true});
  const auth=await useMultiFileAuthState(dir),state=auth.state,originalSet=state.keys.set.bind(state.keys);
  let persistTimer=null,queue=Promise.resolve();
  const scheduleSave=()=>{clearTimeout(persistTimer);persistTimer=setTimeout(()=>{queue=queue.then(()=>persist(number,dir)).catch(e=>console.error('Auth persist: '+e.message));},250);};
  state.keys.set=async data=>{await originalSet(data);scheduleSave();};
  const sock=makeWASocket({auth:state,logger,browser:Browsers.ubuntu('Chrome'),printQRInTerminal:false,syncFullHistory:false,markOnlineOnConnect:false});
  const p={id,number,method,status:'waiting',qr:'',code:'',error:'',sock,dir,handed:false};pending.set(id,p);
  const expirePair=()=>{const t=setTimeout(()=>pending.delete(id),60000);t.unref?.();};
  sock.ev.on('creds.update',async()=>{try{await auth.saveCreds();await persist(number,dir);}catch(e){p.error='MongoDB save failed: '+e.message;}});
  sock.ev.on('connection.update',async u=>{
    if(p.handed)return;
    if(u.qr && method==='qr'){p.qr=u.qr;p.status='scan_qr';}
    if(u.connection==='open'){
      p.status='saving';
      try{
        const linkedNumber=String(sock.user?.id||sock.user?.jid||'').split(':')[0].replace(/[^0-9]/g,'');
        if(!linkedNumber)throw new Error('WhatsApp did not provide the linked account number.');
        if(method==='code'&&linkedNumber!==number)throw new Error('The linked account does not match the requested phone number.');
        number=linkedNumber;p.number=linkedNumber;
        await auth.saveCreds();await queue;
        const files=await persist(number,dir,{linkedAt:new Date()});
        p.status='connected';p.handed=true;clearTimeout(persistTimer);
        try{sock.end(new Error('Pairing handoff'));}catch{}
        setTimeout(()=>{startWorker(number,files);fs.rmSync(dir,{recursive:true,force:true});},1800);
        const cleanup=setTimeout(()=>pending.delete(id),60000);cleanup.unref?.();
      }catch(e){p.status='error';p.error='Could not save session: '+e.message;expirePair();}
    }
    if(u.connection==='close'&&!p.handed&&p.status!=='connected'){p.status='closed';p.error=p.error||'WhatsApp connection closed. Try pairing again.';expirePair();}
  });
  if(method==='code')setTimeout(async()=>{if(p.handed||p.status==='closed')return;try{p.code=await sock.requestPairingCode(number);p.status='show_code';}catch(e){p.status='error';p.error=e.message;expirePair();}},1800);
  return id;
}
app.disable('x-powered-by');app.set('trust proxy',1);app.use(express.json({limit:'64kb'}));
app.get('/health',(q,s)=>s.json({ok:true,app:'ZERO MD MINI',workers:workers.size}));
app.get('/menu-image.jpg',(q,s)=>s.type('jpg').set('Cache-Control','public,max-age=86400').send(Buffer.from(MENU_IMAGE_BASE64,'base64')));
app.post('/api/login',(q,s)=>{if(!PASSWORD)return s.status(503).json({error:'Set PANEL_PASSWORD in Heroku Config Vars.'});const ip=q.ip||'unknown',now=Date.now(),entry=loginAttempts.get(ip)||{count:0,until:now+600000};if(now>entry.until){entry.count=0;entry.until=now+600000;}if(entry.count>=5)return s.status(429).json({error:'Too many login attempts. Try again in 10 minutes.'});if(!equal(q.body?.password,PASSWORD)){entry.count++;loginAttempts.set(ip,entry);return s.status(401).json({error:'Incorrect password'});}loginAttempts.delete(ip);s.json({token:token()});});
app.use('/api',(q,s,n)=>allowed(q)?n():s.status(401).json({error:'Panel authentication required'}));
app.get('/api/sessions',async(q,s)=>{try{const docs=await db().find({},{projection:{number:1,linkedAt:1,updatedAt:1}}).toArray();s.json({sessions:docs.map(d=>({number:d.number,status:states.get(d.number)||'saved',linkedAt:d.linkedAt||null,updatedAt:d.updatedAt||null}))});}catch(e){s.status(500).json({error:e.message});}});
app.post('/api/pair',async(q,s)=>{
  const number=digits(q.body?.number),method=q.body?.method;
  if(number.length<8||number.length>15)return s.status(400).json({error:'Enter a valid WhatsApp number with country code.'});
  if(Array.from(pending.values()).some(p=>p.number===number))return s.status(409).json({error:'A pairing request for this number is already pending.'});
  if(!['code','qr'].includes(method))return s.status(400).json({error:'Select Pairing Code or QR.'});
  if(Array.from(pending.values()).filter(p=>!['connected','closed','error'].includes(p.status)).length>=5)return s.status(429).json({error:'Pending pairing limit reached.'});
  if(workers.has(number))return s.status(409).json({error:'This number is already running.'});
  try{s.json({id:await pair(number,method)});}catch(e){s.status(500).json({error:e.message});}
});
app.get('/api/pair/:id',(q,s)=>{const p=pending.get(q.params.id);if(!p)return s.status(404).json({error:'Pairing request not found.'});s.json({id:p.id,number:p.number,method:p.method,status:p.status,qr:p.qr,code:p.code,error:p.error});});
app.delete('/api/pair/:id',(q,s)=>{const p=pending.get(q.params.id);if(p){p.handed=true;try{p.sock.end(new Error('Cancelled'));}catch{}fs.rmSync(p.dir,{recursive:true,force:true});pending.delete(p.id);}s.json({ok:true});});
app.delete('/api/sessions/:number',async(q,s)=>{const number=digits(q.params.number);try{const c=workers.get(number);if(c){removed.add(number);c.kill('SIGTERM');}workers.delete(number);const t=timers.get(number);if(t)clearTimeout(t);timers.delete(number);await db().deleteOne({number});states.set(number,'removed');s.json({ok:true});}catch(e){s.status(500).json({error:e.message});}});
const html=String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#07111f"><title>ZERO MD MINI</title><script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script><style>
:root{color-scheme:dark;--bg:#07111f;--panel:#0d1b2b;--line:#20364b;--cyan:#38e3d1;--muted:#91a5b9;--white:#edf7ff}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 75% -10%,#12405a,transparent 42%),var(--bg);font:15px system-ui;color:var(--white);min-height:100vh}.wrap{max-width:1020px;margin:auto;padding:26px 18px 55px}.top{display:flex;justify-content:space-between;align-items:center}.brand{display:flex;gap:12px;align-items:center}.logo{width:44px;height:44px;border-radius:14px;background:linear-gradient(135deg,var(--cyan),#2477ff);display:grid;place-items:center;color:#041321;font-weight:900;font-size:22px}.brand h1{font-size:20px;margin:0;letter-spacing:2px}.brand small{display:block;color:var(--muted);margin-top:4px}.pill,.tag{border:1px solid #2b5364;border-radius:30px;padding:7px 11px;color:var(--cyan);font-size:11px}.hero{margin:32px 0 22px;display:grid;grid-template-columns:1.1fr .9fr;gap:22px;align-items:center}.hero h2{font-size:clamp(30px,5vw,48px);line-height:1.05;margin:0}.hero h2 span{color:var(--cyan)}.hero p{color:var(--muted);line-height:1.7}.menu{width:100%;border:1px solid #31556b;border-radius:18px;box-shadow:0 18px 60px #0008}.panel{background:linear-gradient(145deg,#102237,#0a1727);border:1px solid var(--line);border-radius:18px;padding:21px;box-shadow:0 18px 60px #0003}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.head{display:flex;justify-content:space-between;align-items:center}.field{width:100%;border:1px solid #29445a;background:#071523;color:white;border-radius:11px;padding:13px;margin:10px 0 14px;font:inherit}.btn{border:0;border-radius:11px;padding:13px 16px;font-weight:800;cursor:pointer;background:linear-gradient(100deg,var(--cyan),#4aa6ff);color:#031522;width:100%}.btn.alt{background:#142b40;border:1px solid #31516a;color:white}.status{margin-top:13px;padding:12px;border-radius:10px;background:#071523;color:var(--muted);min-height:42px;word-break:break-word}.code{font-size:25px;font-weight:900;letter-spacing:4px;color:var(--cyan);text-align:center;padding:12px}.qr{background:#fff;border-radius:12px;padding:12px;display:grid;place-items:center;margin-top:12px;min-height:210px}.sessions{margin-top:18px}.session{display:flex;justify-content:space-between;align-items:center;padding:14px 0;border-bottom:1px solid #20364b;gap:12px}.session small{display:block;color:var(--muted)}.remove{background:transparent;color:#ff9aaa;border:1px solid #633849;border-radius:8px;padding:7px}.muted{color:var(--muted)}.hidden{display:none!important}.login{max-width:430px;margin:40px auto}footer{text-align:center;color:#657e94;font-size:12px;margin-top:28px}@media(max-width:720px){.hero,.grid{grid-template-columns:1fr}.wrap{padding-top:18px}.menu{max-height:240px;object-fit:cover;object-position:top}}
</style></head><body><main class="wrap"><header class="top"><div class="brand"><div class="logo">Z</div><div><h1>ZERO MD MINI</h1><small>WHATSAPP MULTI-SESSION</small></div></div><span class="pill">V2 ENGINE · HEROKU</span></header><section class="hero"><div><h2>One panel.<br><span>Multiple bots.</span></h2><p>Connect WhatsApp with a secure pairing code or QR scan. Sessions are encrypted in MongoDB and restored automatically after Heroku restarts.</p><span class="pill">PAIR CODE + QR PAIRING</span></div><img class="menu" src="/menu-image.jpg" alt="ZERO MD menu"></section>
<section id="login" class="panel login"><h3>Panel Authentication</h3><p class="muted">Enter your dashboard password.</p><input id="password" class="field" type="password" placeholder="Panel password"><button id="loginBtn" class="btn">Unlock dashboard</button><div id="loginStatus" class="status">Secure access required.</div></section>
<div id="dash" class="hidden"><section class="grid"><div class="panel"><div class="head"><h3>Pairing Code</h3><span class="tag">OPTION 01</span></div><p class="muted">WhatsApp number with country code</p><input id="numCode" class="field" placeholder="9477XXXXXXX" inputmode="numeric"><button id="codeBtn" class="btn">Generate Pairing Code</button><div id="codeStatus" class="status">Enter number to begin.</div><div id="codeValue" class="code"></div><p class="muted">WhatsApp → Linked devices → Link with phone number instead.</p></div><div class="panel"><div class="head"><h3>QR Pair</h3><span class="tag">OPTION 02</span></div><p class="muted">WhatsApp number with country code</p><input id="numQr" class="field" placeholder="9477XXXXXXX" inputmode="numeric"><button id="qrBtn" class="btn alt">Generate QR Code</button><div id="qrStatus" class="status">Scan using WhatsApp linked devices.</div><div id="qrValue" class="qr hidden"></div><p class="muted">WhatsApp → Linked devices → Link a device.</p></div></section><section class="panel sessions"><div class="head"><h3>Connected sessions</h3><button id="refresh" class="btn alt" style="width:auto">Refresh</button></div><div id="sessions" class="muted">Loading...</div></section></div><footer>ZERO MD MINI · Powered by ZERO MD V2</footer></main>
<script>
var token='',timer=null;function el(x){return document.getElementById(x)}function api(url,opt){opt=opt||{};opt.headers=Object.assign({'Content-Type':'application/json','Authorization':'Bearer '+token},opt.headers||{});return fetch(url,opt).then(function(r){return r.json().then(function(j){if(!r.ok)throw Error(j.error||'Request failed');return j})})}
el('loginBtn').onclick=function(){fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:el('password').value})}).then(function(r){return r.json().then(function(j){if(!r.ok)throw Error(j.error);return j})}).then(function(j){token=j.token;el('login').classList.add('hidden');el('dash').classList.remove('hidden');refresh()}).catch(function(e){el('loginStatus').textContent=e.message})};
function start(method){var num=el(method==='code'?'numCode':'numQr').value.replace(/\D/g,'');if(num.length<8){el(method+'Status').textContent='Enter valid number with country code.';return}var btn=el(method+'Btn');btn.disabled=true;el(method+'Status').textContent='Starting WhatsApp pairing...';el('codeValue').textContent='';el('qrValue').innerHTML='';el('qrValue').classList.add('hidden');api('/api/pair',{method:'POST',body:JSON.stringify({number:num,method:method})}).then(function(j){poll(method,j.id)}).catch(function(e){el(method+'Status').textContent=e.message;btn.disabled=false})}
function poll(method,id){clearInterval(timer);timer=setInterval(function(){api('/api/pair/'+id).then(function(j){el(method+'Status').textContent=j.error||({waiting:'Waiting for WhatsApp...',scan_qr:'QR ready — scan it now.',show_code:'Pairing code generated.',saving:'Linked. Saving session...',connected:'Connected successfully.'}[j.status]||j.status);if(j.code)el('codeValue').textContent=(j.code.match(/.{1,4}/g)||[j.code]).join('-');if(j.qr){el('qrValue').classList.remove('hidden');el('qrValue').innerHTML='';new QRCode(el('qrValue'),{text:j.qr,width:220,height:220})}if(j.status==='connected'||j.status==='closed'||j.status==='error'){clearInterval(timer);el('codeBtn').disabled=false;el('qrBtn').disabled=false;if(j.status==='connected')refresh()}}).catch(function(e){clearInterval(timer);el(method+'Status').textContent=e.message;el('codeBtn').disabled=false;el('qrBtn').disabled=false})},1500)}
el('codeBtn').onclick=function(){start('code')};el('qrBtn').onclick=function(){start('qr')};el('refresh').onclick=refresh;
function refresh(){api('/api/sessions').then(function(j){if(!j.sessions.length){el('sessions').textContent='No linked sessions yet.';return}el('sessions').innerHTML=j.sessions.map(function(s){return '<div class="session"><div><b>+'+s.number+'</b><small>'+s.status+'</small></div><div><span class="tag">'+s.status.toUpperCase()+'</span> <button class="remove" data-n="'+s.number+'">Remove</button></div></div>'}).join('');Array.prototype.forEach.call(el('sessions').querySelectorAll('.remove'),function(b){b.onclick=function(){if(confirm('Remove +'+b.dataset.n+'?'))api('/api/sessions/'+b.dataset.n,{method:'DELETE'}).then(refresh).catch(function(e){alert(e.message)})}})}).catch(function(e){el('sessions').textContent=e.message})}
</script></body></html>`;
app.get('/',(q,s)=>s.type('html').send(html));
app.use((e,q,s,n)=>{console.error('Panel error:',e.message);s.status(500).json({error:'Internal panel error'});});
await mongoose.connect(URI,{serverSelectionTimeoutMS:15000});
await ensureSessionEncryptionKey();
await db().createIndex({number:1},{unique:true});
fs.mkdirSync(pairRoot,{recursive:true});fs.mkdirSync(workerRoot,{recursive:true});
await restoreAll();
const server=app.listen(PORT,'0.0.0.0',()=>console.log('ZERO MD MINI dashboard listening on '+PORT));
function shutdown(){if(stopping)return;stopping=true;for(const p of pending.values()){try{p.handed=true;p.sock.end(new Error('Panel shutdown'));}catch{}}for(const c of workers.values())c.kill('SIGTERM');server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),8000).unref();}
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);

import fs from 'fs';
import path from 'path';
import http from 'http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 3001;
const DATA_FILE = process.env.DATA_FILE || path.join(process.cwd(), 'data.json');
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || 'ivg2820tzs0uhh1gqwqwhd8mhxv5le';

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

function loadDb() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return { users: {}, chats: {}, messages: {} }; }
}
let db = loadDb();
function saveDb() { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); }
function now() { return Date.now(); }
function cleanLogin(v){ return String(v||'').trim().toLowerCase().replace(/^@/,'').replace(/[^a-z0-9_]/g,''); }
function uid(prefix='id'){ return prefix + '_' + Math.random().toString(36).slice(2,10) + '_' + Date.now().toString(36); }

async function twitchUserFromToken(token){
  const r = await fetch('https://api.twitch.tv/helix/users', { headers: { 'Client-ID': TWITCH_CLIENT_ID, 'Authorization': 'Bearer ' + token } });
  if(!r.ok) throw new Error('bad_token');
  const j = await r.json();
  const u = j.data && j.data[0];
  if(!u) throw new Error('no_user');
  return { login: cleanLogin(u.login), display_name: u.display_name || u.login, profile_image_url: u.profile_image_url || '' };
}

async function auth(req,res,next){
  try{
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if(!token) return res.status(401).json({error:'no_token'});
    const user = await twitchUserFromToken(token);
    db.users[user.login] = { ...(db.users[user.login]||{}), ...user, lastSeen: now() };
    saveDb();
    req.user = user;
    next();
  }catch(e){ return res.status(401).json({error:'unauthorized'}); }
}

function publicChat(chat, login){
  const members = Array.isArray(chat.members) ? chat.members : [];
  const subs = Array.isArray(chat.subscribers) ? chat.subscribers : (chat.type === 'channel' ? members : []);
  const admins = Array.isArray(chat.admins) ? chat.admins : [];
  const out = {
    id:chat.id, type:chat.type, name:chat.name, username:chat.username||'', avatar:chat.avatar||'',
    description:chat.description||'', owner:chat.owner||'', admins:admins, chatAdmins:admins,
    members: members.length, subscribers: subs.length,
    joined: !!(login && members.includes(login)),
    subscribed: !!(login && subs.includes(login)),
    restricted: chat.restricted,
    createdAt:chat.createdAt||0, updatedAt:chat.updatedAt||0
  };
  if (chat.type === 'dm') out.members = members;
  return out;
}
function canSeeChat(chat, login){
  if(!chat) return false;
  if(chat.type==='channel' || chat.type==='group') return true; // discoverable; posting rules separate
  if(chat.type==='dm') return (chat.members||[]).includes(login);
  return false;
}
function canPost(chat, login){
  if(!chat) return false;
  if(chat.type==='dm') return (chat.members||[]).includes(login);
  const isStaff = chat.owner===login || (chat.admins||[]).includes(login);
  if(chat.type==='channel') return isStaff;
  if(chat.type==='group') {
    // Restricted by default: only owner/admins can post.
    if (chat.restricted === false) return (chat.members||[]).includes(login) || isStaff;
    return isStaff;
  }
  return false;
}

app.get('/health', (req,res)=> res.json({ok:true, service:'twchat-api'}));

app.get('/', (req,res)=> {
  res.type('html').send('<!doctype html><html><head><meta charset="utf-8"><title>TwChat API</title></head><body style="font-family:Arial;background:#0f0f12;color:#fff;padding:24px"><h2>TwChat API работает</h2><p>Это сервер (backend), а не сам сайт чата.</p><p>Сайт: <a href="https://twchat.surge.sh/" style="color:#b48cff">https://twchat.surge.sh/</a></p><p>Подключить сайт к этому серверу: <code>https://twchat.surge.sh/?api=' + req.protocol + '://' + req.get('host') + '</code></p><p>Проверка: <a href="/health" style="color:#b48cff">/health</a></p></body></html>');
});

app.get('/me', auth, (req,res)=> res.json({user:req.user}));

app.get('/bootstrap', auth, (req,res)=>{
  const login = req.user.login;
  const chats = Object.values(db.chats).filter(c => canSeeChat(c, login)).map(c => publicChat(c, login));
  // include dm chats where member
  const dmChats = Object.values(db.chats).filter(c => c.type==='dm' && (c.members||[]).includes(login)).map(c => publicChat(c, login));
  const all = {};
  [...chats, ...dmChats].forEach(c=>{ all[c.id]=c; });
  // last messages for member chats
  const messages = {};
  Object.values(all).forEach(c=>{
    if(c.type==='dm' || c.type==='group' || c.type==='channel'){
      // only include messages for chats the user is in / channels are public
      if(c.type==='channel' || c.type==='group' || (c.type==='dm' && (db.chats[c.id].members||[]).includes(login))){
        messages[c.id] = (db.messages[c.id]||[]).slice(-100);
      }
    }
  });
  res.json({ user:req.user, chats:Object.values(all), messages });
});

app.get('/users/search', auth, async (req,res)=>{
  const q = cleanLogin(req.query.q||'');
  const out = [];
  // local known users
  for(const u of Object.values(db.users)){
    const l = cleanLogin(u.login);
    if(!q || l.includes(q) || String(u.display_name||'').toLowerCase().includes(String(req.query.q||'').toLowerCase())) {
      out.push({ login:l, display_name:u.display_name||l, profile_image_url:u.profile_image_url||'' });
    }
  }
  // twitch exact/lookup best-effort
  try{
    const token = (req.headers.authorization||'').slice(7);
    if(q){
      const r = await fetch('https://api.twitch.tv/helix/search/channels?query='+encodeURIComponent(q)+'&first=10', { headers:{'Client-ID':TWITCH_CLIENT_ID,'Authorization':'Bearer '+token}});
      if(r.ok){ const j=await r.json(); (j.data||[]).forEach(ch=> out.push({ login:cleanLogin(ch.broadcaster_login), display_name:ch.display_name, profile_image_url:ch.thumbnail_url||'' })); }
      if(/^[a-z0-9_]{2,25}$/.test(q)){
        const r2 = await fetch('https://api.twitch.tv/helix/users?login='+encodeURIComponent(q), { headers:{'Client-ID':TWITCH_CLIENT_ID,'Authorization':'Bearer '+token}});
        if(r2.ok){ const j2=await r2.json(); (j2.data||[]).forEach(u=> out.unshift({ login:cleanLogin(u.login), display_name:u.display_name||u.login, profile_image_url:u.profile_image_url||'' })); }
      }
    }
  }catch{}
  const seen=new Set();
  res.json({items: out.filter(u=>{ const k=cleanLogin(u.login); if(!k||seen.has(k)) return false; seen.add(k); return true; }).slice(0,20)});
});

app.get('/communities/search', auth, (req,res)=>{
  const q = String(req.query.q||'').trim().toLowerCase().replace(/^@/,'');
  const type = req.query.type === 'group' ? 'group' : 'channel';
  const items = Object.values(db.chats).filter(c=>c.type===type).filter(c=>{
    if(!q) return true;
    const hay = [c.name,c.username,c.owner,c.description].map(v=>String(v||'').toLowerCase()).join(' ');
    return hay.includes(q);
  }).map(c => publicChat(c, req.user.login)).slice(0,50);
  res.json({items});
});

app.post('/dm/open', auth, (req,res)=>{
  const me = req.user.login;
  const peer = cleanLogin(req.body.login||'');
  if(!peer) return res.status(400).json({error:'bad_login'});
  if(peer===me) return res.status(400).json({error:'self'});
  let chat = Object.values(db.chats).find(c=>c.type==='dm' && c.members.includes(me) && c.members.includes(peer));
  if(!chat){
    const peerUser = db.users[peer] || { login:peer, display_name:req.body.display_name||peer, profile_image_url:req.body.avatar||'' };
    chat = { id: uid('dm'), type:'dm', name:'DM', username:'', avatar:'', description:'', owner:'', admins:[], members:[me,peer].sort(), createdAt:now(), updatedAt:now() };
    db.chats[chat.id]=chat;
    db.messages[chat.id]=db.messages[chat.id]||[];
    saveDb();
  }
  res.json({chat: publicChat(chat, me), messages: (db.messages[chat.id]||[]).slice(-100), peer: db.users[peer] || {login:peer, display_name:req.body.display_name||peer, profile_image_url:req.body.avatar||''} });
});

app.post('/communities/create', auth, (req,res)=>{
  const me = req.user.login;
  const type = req.body.type === 'group' ? 'group' : 'channel';
  const name = String(req.body.name||'').trim().slice(0,60);
  const username = cleanLogin(req.body.username||name).slice(0,30);
  if(!name || !username) return res.status(400).json({error:'bad'});
  const exists = Object.values(db.chats).some(c=> (c.type==='group'||c.type==='channel') && cleanLogin(c.username)===username);
  if(exists) return res.status(409).json({error:'exists'});
  const chat = { id: uid(type), type, name, username, avatar:String(req.body.avatar||''), description:String(req.body.description||'').slice(0,500), owner:me, admins:[], members:[me], subscribers: type==='channel' ? [me] : [], restricted: type==='group' ? true : undefined, createdAt:now(), updatedAt:now() };
  db.chats[chat.id]=chat; db.messages[chat.id]=[];
  saveDb();
  broadcast({ type:'chat_created', chat: publicChat(chat, me) });
  res.json({chat: publicChat(chat, me)});
});

app.post('/communities/join', auth, (req,res)=>{
  const me=req.user.login; const chat=db.chats[req.body.chatId];
  if(!chat || (chat.type!=='group'&&chat.type!=='channel')) return res.status(404).json({error:'not_found'});
  chat.members = Array.from(new Set([...(chat.members||[]), me]));
  chat.updatedAt=now(); saveDb();
  res.json({chat: publicChat(chat, me), messages:(db.messages[chat.id]||[]).slice(-100)});
});

app.post('/communities/subscribe', auth, (req,res)=>{
  const me = req.user.login;
  const chat = db.chats[req.body.chatId];
  if(!chat || (chat.type!=='group' && chat.type!=='channel')) return res.status(404).json({error:'not_found'});
  const join = req.body.join !== false;
  const listName = chat.type === 'channel' ? 'subscribers' : 'members';
  chat[listName] = Array.isArray(chat[listName]) ? chat[listName] : [];
  if(join){
    chat[listName] = Array.from(new Set([...chat[listName], me]));
    if(chat.type==='channel') chat.members = Array.isArray(chat.members) ? Array.from(new Set([...chat.members, me])) : chat.members;
  } else {
    chat[listName] = chat[listName].filter(function(x){ return x !== me; });
    if(chat.type==='channel' && Array.isArray(chat.members)) chat.members = chat.members.filter(function(x){ return x !== me; });
  }
  chat.updatedAt = now();
  saveDb();
  const pub = publicChat(chat, me);
  broadcast({ type:'chat_updated', chat: pub });
  res.json({ chat: pub });
});

app.post('/messages/send', auth, (req,res)=>{
  const me=req.user.login; const chat=db.chats[req.body.chatId];
  if(!chat) return res.status(404).json({error:'not_found'});
  if(!canPost(chat, me)) return res.status(403).json({error:'forbidden'});
  const text = String(req.body.text||'').trim();
  const attachment = req.body.attachment && typeof req.body.attachment==='object' ? {
    name:String(req.body.attachment.name||'file').slice(0,120),
    url:String(req.body.attachment.url||'').slice(0,500000),
    kind:String(req.body.attachment.kind||'file').slice(0,20)
  } : null;
  if(!text && !attachment) return res.status(400).json({error:'empty'});
  const msg = { id: uid('m'), chatId:chat.id, from:'user', authorLogin:me, authorName:req.user.display_name||me, authorAvatar:req.user.profile_image_url||'', text:text.slice(0,4000), ts:now(), attachment, replyTo:req.body.replyTo||null, reactions:{like:[],dislike:[]} };
  db.messages[chat.id]=db.messages[chat.id]||[];
  db.messages[chat.id].push(msg);
  if(db.messages[chat.id].length>500) db.messages[chat.id]=db.messages[chat.id].slice(-500);
  chat.updatedAt=now(); saveDb();
  broadcast({ type:'message', chatId:chat.id, message:msg });
  res.json({message:msg});
});

app.post('/messages/react', auth, (req,res)=>{
  const me=req.user.login; const chat=db.chats[req.body.chatId];
  if(!chat || !canSeeChat(chat, me)) return res.status(404).json({error:'not_found'});
  const list = db.messages[chat.id] || [];
  const msg = list.find(function(m){ return m && m.id === req.body.messageId; });
  if(!msg) return res.status(404).json({error:'message_not_found'});
  const kind = req.body.kind === 'dislike' ? 'dislike' : 'like';
  msg.reactions = msg.reactions && typeof msg.reactions === 'object' ? msg.reactions : { like: [], dislike: [] };
  msg.reactions.like = Array.isArray(msg.reactions.like) ? msg.reactions.like : [];
  msg.reactions.dislike = Array.isArray(msg.reactions.dislike) ? msg.reactions.dislike : [];
  const was = msg.reactions[kind].includes(me);
  msg.reactions.like = msg.reactions.like.filter(function(x){ return x !== me; });
  msg.reactions.dislike = msg.reactions.dislike.filter(function(x){ return x !== me; });
  if(!was) msg.reactions[kind].push(me);
  saveDb();
  broadcast({ type:'message_reaction', chatId: chat.id, messageId: msg.id, reactions: msg.reactions });
  res.json({ ok:true, reactions: msg.reactions });
});

app.get('/messages', auth, (req,res)=>{
  const me=req.user.login; const chat=db.chats[req.query.chatId];
  if(!chat || !canSeeChat(chat, me)) return res.status(404).json({error:'not_found'});
  if(chat.type==='dm' && !(chat.members||[]).includes(me)) return res.status(403).json({error:'forbidden'});
  res.json({messages:(db.messages[chat.id]||[]).slice(-200)});
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const sockets = new Map(); // ws -> {login}

function wsSend(ws, data){ try{ ws.send(JSON.stringify(data)); }catch{} }
function broadcast(data){
  const msg = JSON.stringify(data);
  for(const [ws,meta] of sockets.entries()){
    if(ws.readyState!==1) continue;
    try{
      if(data.type==='message'){
        const chat=db.chats[data.chatId];
        if(!chat) continue;
        if(chat.type==='dm' && !(chat.members||[]).includes(meta.login)) continue;
        // groups/channels are public to discover; but send only to connected clients (cheap) - client filters
      }
      ws.send(msg);
    }catch{}
  }
}

wss.on('connection', (ws)=>{
  ws.on('message', async (raw)=>{
    let data; try{ data=JSON.parse(String(raw)); }catch{ return; }
    if(data.type==='auth'){
      try{
        const user = await twitchUserFromToken(String(data.token||''));
        db.users[user.login] = { ...(db.users[user.login]||{}), ...user, lastSeen: now() }; saveDb();
        sockets.set(ws,{login:user.login});
        wsSend(ws,{type:'auth_ok', user});
      }catch{ wsSend(ws,{type:'auth_error'}); }
    }
  });
  ws.on('close', ()=> sockets.delete(ws));
});

// Ensure official channel exists
(function ensureOfficial(){
  const id='community:official-twchats';
  const existing = Object.values(db.chats).find(c=>c.id===id || (c.type==='channel' && cleanLogin(c.username)==='twchats'));
  if(!existing){
    db.chats[id]={ id, type:'channel', name:'TwChats', username:'twchats', avatar:'twchat.png', description:'Официальный канал TwChats. Новости и общение сообщества.', owner:'miseven15', admins:[], members:['miseven15'], subscribers:['miseven15'], createdAt:now(), updatedAt:now() };
    db.messages[id]=db.messages[id]||[];
    saveDb();
  }
})();

server.listen(PORT, ()=> console.log('TwChat server listening on '+PORT));

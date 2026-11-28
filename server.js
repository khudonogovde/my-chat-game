const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12e6 });
app.use(express.static('public'));

const VAPID_FILE = path.join(__dirname, 'vapid.json');
let vapidKeys;
try { vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); }
catch {
  vapidKeys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys));
}
webpush.setVapidDetails('mailto:admin@example.com', vapidKeys.publicKey, vapidKeys.privateKey);

app.get('/vapid-public-key', (_, res) => res.json({ key: vapidKeys.publicKey }));

const rooms = {};
const COLORS = ['#e74c3c','#3498db','#2ecc71','#f1c40f','#9b59b6','#e67e22','#1abc9c','#e91e63'];
const MAX_HISTORY = 80, CHAT_COOLDOWN_MS = 300;

const pushSubs = new Map();

function getRoom(id) {
  if (!rooms[id]) rooms[id] = { players:{}, history:[], cooldown:new Map(), nextId:1 };
  return rooms[id];
}

const previewCache = new Map();
async function fetchPreview(url) {
  if (previewCache.has(url)) return previewCache.get(url);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LinkBot/1.0)' },
      redirect: 'follow', signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 200_000);
    const get = re => { const m = html.match(re); return m ? m[1].trim() : null; };
    const p = {
      url,
      title: get(/<meta[^>]+(?:property|name)=["']og:title["'][^>]+content=["']([^"']+)["']/i) || get(/<title[^>]*>([^<]+)<\/title>/i) || url,
      description: get(/<meta[^>]+(?:property|name)=["']og:description["'][^>]+content=["']([^"']+)["']/i) || get(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i),
      image: get(/<meta[^>]+(?:property|name)=["']og:image["'][^>]+content=["']([^"']+)["']/i),
    };
    previewCache.set(url, p);
    setTimeout(() => previewCache.delete(url), 600_000);
    return p;
  } catch { return null; }
}
const URL_RE = /(https?:\/\/[^\s<>"']+)/i;

function sendPushToRoom(roomId, title, body, exceptSocketId) {
  for (const [endpoint, info] of pushSubs) {
    if (info.roomId !== roomId) continue;
    if (info.socketId === exceptSocketId) continue;
    if (!info.away) continue;
    webpush.sendNotification(info.sub, JSON.stringify({ title, body })).catch(err => {
      if (err.statusCode === 404 || err.statusCode === 410) pushSubs.delete(endpoint);
    });
  }
}
function sendPushToSocket(socketId, title, body) {
  for (const [endpoint, info] of pushSubs) {
    if (info.socketId !== socketId) continue;
    if (!info.away) continue;
    webpush.sendNotification(info.sub, JSON.stringify({ title, body })).catch(err => {
      if (err.statusCode === 404 || err.statusCode === 410) pushSubs.delete(endpoint);
    });
  }
}

io.on('connection', socket => {
  let currentRoom = null;

  socket.on('push-subscribe', ({ subscription, away }) => {
    if (!subscription?.endpoint) return;
    pushSubs.set(subscription.endpoint, {
      sub: subscription, roomId: currentRoom, socketId: socket.id, away: !!away,
    });
  });
  socket.on('away', ({ away }) => {
    for (const info of pushSubs.values()) {
      if (info.socketId === socket.id) info.away = !!away;
    }
  });

  socket.on('joinRoom', ({ roomId, name, publicKey, avatar }) => {
    if (currentRoom) leaveRoom();
    const id = String(roomId || 'lobby').trim().slice(0, 32) || 'lobby';
    const room = getRoom(id);
    currentRoom = id;
    room.players[socket.id] = {
      x: 80 + Math.random() * 400, y: 80 + Math.random() * 300,
      color: COLORS[Object.keys(room.players).length % COLORS.length],
      name: String(name || 'User_' + Math.floor(1000 + Math.random() * 9000)).trim().slice(0, 20),
      lastRead: Date.now(),
      publicKey: publicKey || null,
      avatar: (typeof avatar === 'string' && avatar.length < 200_000) ? avatar : null,
    };
    socket.join(id);
    socket.emit('init', { id: socket.id, roomId: id, players: room.players, history: room.history });
    socket.to(id).emit('playerJoined', { id: socket.id, ...room.players[socket.id] });
  });

  function leaveRoom() {
    if (!currentRoom || !rooms[currentRoom]) { currentRoom = null; return; }
    const room = rooms[currentRoom];
    delete room.players[socket.id];
    room.cooldown.delete(socket.id);
    socket.to(currentRoom).emit('playerLeft', socket.id);
    if (!Object.keys(room.players).length) delete rooms[currentRoom];
    socket.leave(currentRoom);
    currentRoom = null;
  }
  socket.on('leaveRoom', leaveRoom);

  socket.on('setName', name => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    const clean = String(name).trim().slice(0, 20);
    if (!clean) return;
    room.players[socket.id].name = clean;
    io.to(currentRoom).emit('playerRenamed', { id: socket.id, name: clean });
  });

  socket.on('setAvatar', avatar => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    const clean = (typeof avatar === 'string' && avatar.length < 200_000) ? avatar : null;
    room.players[socket.id].avatar = clean;
    io.to(currentRoom).emit('playerAvatar', { id: socket.id, avatar: clean });
  });

  socket.on('move', ({ x, y }) => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    room.players[socket.id].x = x; room.players[socket.id].y = y;
    socket.to(currentRoom).emit('playerMoved', { id: socket.id, x, y });
  });

  socket.on('canvasEmote', emoji => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    const clean = String(emoji || '').slice(0, 4);
    if (!clean) return;
    const p = room.players[socket.id];
    io.to(currentRoom).emit('canvasEmote', { id: socket.id, emoji: clean, x: p.x, y: p.y });
  });

  socket.on('chatMessage', payload => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    const last = room.cooldown.get(socket.id) || 0;
    if (Date.now() - last < CHAT_COOLDOWN_MS) return;
    room.cooldown.set(socket.id, Date.now());
    if (!payload || typeof payload !== 'object') return;
    if (JSON.stringify(payload).length > 9e6) return;

    const msg = {
      id: room.nextId++, from: socket.id,
      name: room.players[socket.id].name, color: room.players[socket.id].color,
      avatar: room.players[socket.id].avatar,
      type: payload.type || 'text',
      encrypted: payload.encrypted || null,
      text: payload.text || null,
      audioUrl: payload.audioUrl || null,
      fileUrl: payload.fileUrl || null,
      fileName: payload.fileName || null,
      fileType: payload.fileType || null,
      fileSize: payload.fileSize || null,
      linkPreview: null,
      mentions: Array.isArray(payload.mentions) ? payload.mentions.slice(0, 20) : [],
      to: payload.to || null,
      replyTo: payload.replyTo || null,
      reactions: {}, edited: false, deleted: false,
      time: Date.now(),
    };
    room.history.push(msg);
    if (room.history.length > MAX_HISTORY) room.history.shift();

    if (msg.to) {
      io.to(socket.id).emit('chatMessage', msg);
      io.to(msg.to).emit('chatMessage', msg);
      const preview = msg.type === 'voice' ? '🎤 Голосовое' : msg.type === 'image' ? '🖼 Фото' : msg.type === 'file' ? `📄 ${msg.fileName}` : msg.encrypted ? '🔒 Зашифрованное сообщение' : (msg.text || '').slice(0, 100);
      sendPushToSocket(msg.to, `💬 ${msg.name} → вам`, preview);
    } else {
      io.to(currentRoom).emit('chatMessage', msg);
      const preview = msg.type === 'voice' ? '🎤 Голосовое' : msg.type === 'image' ? '🖼 Фото' : msg.type === 'file' ? `📄 ${msg.fileName}` : msg.encrypted ? '🔒 Зашифрованное сообщение' : (msg.text || '').slice(0, 100);
      sendPushToRoom(currentRoom, `💬 ${msg.name}`, preview, socket.id);
      for (const mid of msg.mentions) {
        if (mid === socket.id) continue;
        sendPushToSocket(mid, `🔔 ${msg.name} упомянул вас`, preview);
      }
    }
    socket.to(currentRoom).emit('typing', { id: socket.id, isTyping: false });

    if (!msg.encrypted && msg.text) {
      const m = msg.text.match(URL_RE);
      if (m) fetchPreview(m[1]).then(preview => {
        if (!preview) return;
        msg.linkPreview = preview;
        io.to(currentRoom).emit('chatLinkPreview', { msgId: msg.id, preview });
      });
    }
  });

  socket.on('chatEdit', ({ msgId, text, encrypted }) => {
    const room = rooms[currentRoom]; if (!room) return;
    const m = room.history.find(x => x.id === msgId);
    if (!m || m.from !== socket.id) return;
    if (encrypted) m.encrypted = encrypted;
    else m.text = String(text || '').trim().slice(0, 1000);
    m.edited = true;
    io.to(currentRoom).emit('chatEdit', { msgId, text: m.text, encrypted: m.encrypted });
  });

  socket.on('chatDelete', ({ msgId }) => {
    const room = rooms[currentRoom]; if (!room) return;
    const m = room.history.find(x => x.id === msgId);
    if (!m || m.from !== socket.id) return;
    m.deleted = true; m.text = null; m.audioUrl = null; m.fileUrl = null; m.encrypted = null;
    io.to(currentRoom).emit('chatDelete', { msgId });
  });

  socket.on('chatReaction', ({ msgId, emoji }) => {
    const room = rooms[currentRoom]; if (!room) return;
    const m = room.history.find(x => x.id === msgId);
    if (!m) return;
    if (!m.reactions[emoji]) m.reactions[emoji] = [];
    const arr = m.reactions[emoji];
    const i = arr.indexOf(socket.id);
    if (i >= 0) arr.splice(i, 1); else arr.push(socket.id);
    if (!arr.length) delete m.reactions[emoji];
    io.to(currentRoom).emit('chatReaction', { msgId, reactions: m.reactions });
  });

  socket.on('chatRead', () => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    room.players[socket.id].lastRead = Date.now();
    socket.to(currentRoom).emit('chatRead', { id: socket.id, lastRead: room.players[socket.id].lastRead });
  });

  socket.on('typing', ({ isTyping }) => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    socket.to(currentRoom).emit('typing', { id: socket.id, name: room.players[socket.id].name, isTyping: !!isTyping });
  });

  socket.on('webrtc-offer', ({ targetId, sdp }) => {
    if (!currentRoom || !rooms[currentRoom]?.players[targetId]) return;
    io.to(targetId).emit('webrtc-offer', { fromId: socket.id, sdp });
  });
  socket.on('webrtc-answer', ({ targetId, sdp }) => io.to(targetId).emit('webrtc-answer', { fromId: socket.id, sdp }));
  socket.on('webrtc-ice-candidate', ({ targetId, candidate }) => io.to(targetId).emit('webrtc-ice-candidate', { fromId: socket.id, candidate }));
  socket.on('webrtc-decline', ({ targetId }) => io.to(targetId).emit('webrtc-decline', { fromId: socket.id }));

  socket.on('screenShareStarted', () => socket.to(currentRoom).emit('screenShareStarted', { id: socket.id, name: rooms[currentRoom]?.players[socket.id]?.name }));
  socket.on('screenShareStopped', () => socket.to(currentRoom).emit('screenShareStopped', { id: socket.id }));

  socket.on('disconnect', () => {
    for (const [endpoint, info] of pushSubs) if (info.socketId === socket.id) pushSubs.delete(endpoint);
    leaveRoom();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server: http://localhost:${PORT}`));

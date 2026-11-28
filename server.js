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

function getRoom(id) {
  if (!rooms[id]) rooms[id] = { players: {}, history: [], cooldown: new Map(), nextId: 1, coins: [] };
  return rooms[id];
}

// Генерация монет каждые 3 секунды
setInterval(() => {
  for (const roomId in rooms) {
    const room = rooms[roomId];
    if (Object.keys(room.players).length > 0 && room.coins.length < 15) {
      room.coins.push({
        id: Math.random().toString(36).substr(2, 9),
        x: 30 + Math.random() * 740,
        y: 30 + Math.random() * 740
      });
      io.to(roomId).emit('coinsUpdate', room.coins);
    }
  }
}, 3000);

io.on('connection', socket => {
  let currentRoom = null;

  socket.on('joinRoom', ({ roomId, name, publicKey, avatar }) => {
    if (currentRoom) leaveRoom();
    const id = String(roomId || 'lobby').trim().slice(0, 32) || 'lobby';
    const room = getRoom(id);
    currentRoom = id;
    room.players[socket.id] = {
      x: 400, y: 400,
      color: COLORS[Object.keys(room.players).length % COLORS.length],
      name: String(name || 'User_' + Math.floor(1000 + Math.random() * 9000)).trim().slice(0, 20),
      lastRead: Date.now(), publicKey: publicKey || null,
      avatar: (typeof avatar === 'string' && avatar.length < 200_000) ? avatar : null,
      score: 0
    };
    socket.join(id);
    socket.emit('init', { id: socket.id, roomId: id, players: room.players, history: room.history, coins: room.coins });
    socket.to(id).emit('playerJoined', { id: socket.id, ...room.players[socket.id] });
  });

  function leaveRoom() {
    if (!currentRoom || !rooms[currentRoom]) { currentRoom = null; return; }
    const room = rooms[currentRoom];
    delete room.players[socket.id];
    socket.to(currentRoom).emit('playerLeft', socket.id);
    if (!Object.keys(room.players).length) delete rooms[currentRoom];
    socket.leave(currentRoom);
    currentRoom = null;
  }
  socket.on('leaveRoom', leaveRoom);

  // Движение и сбор монет
  socket.on('move', ({ x, y }) => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    room.players[socket.id].x = x; room.players[socket.id].y = y;

    let collected = false;
    room.coins = room.coins.filter(coin => {
      const dist = Math.hypot(coin.x - x, coin.y - y);
      if (dist < 25) {
        room.players[socket.id].score += 1;
        io.to(currentRoom).emit('scoreUpdate', { id: socket.id, score: room.players[socket.id].score });
        collected = true;
        return false;
      }
      return true;
    });

    if (collected) io.to(currentRoom).emit('coinsUpdate', room.coins);
    socket.to(currentRoom).emit('playerMoved', { id: socket.id, x, y });
  });

  // Чат
  socket.on('chatMessage', payload => {
    const room = rooms[currentRoom];
    if (!room?.players[socket.id]) return;
    const last = room.cooldown.get(socket.id) || 0;
    if (Date.now() - last < CHAT_COOLDOWN_MS) return;
    room.cooldown.set(socket.id, Date.now());
    if (!payload || typeof payload !== 'object') return;

    const msg = {
      id: room.nextId++, from: socket.id, name: room.players[socket.id].name, color: room.players[socket.id].color,
      avatar: room.players[socket.id].avatar, type: payload.type || 'text', encrypted: payload.encrypted || null,
      text: payload.text || null, to: payload.to || null, time: Date.now(),
    };
    room.history.push(msg);
    if (room.history.length > MAX_HISTORY) room.history.shift();

    if (msg.to) {
      io.to(socket.id).emit('chatMessage', msg);
      io.to(msg.to).emit('chatMessage', msg);
    } else {
      io.to(currentRoom).emit('chatMessage', msg);
    }
  });

  // WebRTC Сигналинг
  socket.on('webrtc-offer', ({ targetId, sdp }) => {
    if (!currentRoom || !rooms[currentRoom]?.players[targetId]) return;
    io.to(targetId).emit('webrtc-offer', { fromId: socket.id, sdp });
  });
  socket.on('webrtc-answer', ({ targetId, sdp }) => io.to(targetId).emit('webrtc-answer', { fromId: socket.id, sdp }));
  socket.on('webrtc-ice-candidate', ({ targetId, candidate }) => io.to(targetId).emit('webrtc-ice-candidate', { fromId: socket.id, candidate }));

  socket.on('disconnect', () => leaveRoom());
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server: http://localhost:${PORT}`));

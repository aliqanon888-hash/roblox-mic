const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json());

let codes = {};
let users = {};
let levels = {};

app.post('/roblox', (req, res) => {
  const { action, code, userId, username, players, muted } = req.body;

  if (action === 'register') {
    if (users[userId]) delete codes[users[userId]];
    codes[code] = { userId, username, socketId: null, pos: { x: 0, y: 0, z: 0 } };
    users[userId] = code;
    levels[userId] = 0;
    return res.json({ status: 'ok' });
  }

  if (action === 'mute') {
    const c = users[userId];
    if (c && codes[c] && codes[c].socketId) {
      io.to(codes[c].socketId).emit('set-mute', muted);
    }
    if (muted) levels[userId] = 0;
    return res.json({ status: 'ok' });
  }

  if (action === 'update' && players) {
    players.forEach(p => {
      const c = users[p.userId];
      if (c && codes[c]) {
        codes[c].pos = p.pos;
      }
    });
    io.emit('positions', codes);
    return res.json({ status: 'ok', levels: levels });
  }

  res.json({ status: 'unknown' });
});

app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>مايك روبلوكس الخارجي</title>
<style>
  body { font-family: sans-serif; background: #121212; color: white; text-align: center; padding: 30px; }
  input { padding: 12px; font-size: 18px; border-radius: 8px; border: none; text-align: center; width: 220px; text-transform: uppercase; }
  button { padding: 12px 24px; font-size: 18px; border-radius: 8px; border: none; background: #00b06f; color: white; cursor: pointer; margin-top: 10px; font-weight: bold; }
  #status { margin-top: 20px; font-size: 16px; color: #aaa; }
</style>
</head>
<body>
  <h2>🎙️ المايك الخارجي للعبة</h2>
  <p>أدخل الكود الذي ظهر لك داخل روبلوكس:</p>
  <input id="codeInput" placeholder="مثال: A1B2C3" /><br>
  <button onclick="connectMic()">تشغيل المايك والاتصال</button>
  <div id="status">في انتظار إدخال الكود...</div>
  <div id="audioContainer"></div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    let myCode = "";
    let localStream;
    let peers = {};
    let audios = {};
    let isMuted = false;
    const MAX_DIST = 50;

    async function connectMic() {
      myCode = document.getElementById('codeInput').value.trim().toUpperCase();
      if (!myCode) return alert("اكتب الكود أولاً!");
      try {
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        document.getElementById('status').innerText = "جاري التحقق من الكود...";
        socket.emit('join', myCode);
        startAudioAnalyzer(localStream);
      } catch (e) {
        alert("لازم تسمح للمتصفح باستخدام المايكروفون!");
      }
    }

    function startAudioAnalyzer(stream) {
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      setInterval(() => {
        if (!myCode || isMuted) {
          socket.emit('voice-level', 0);
          return;
        }
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        let avg = sum / dataArray.length;
        let level = Math.min(1, Math.max(0, (avg - 8) / 45));
        socket.emit('voice-level', level);
      }, 150);
    }

    socket.on('set-mute', (muted) => {
      isMuted = muted;
      if (localStream) {
        localStream.getAudioTracks().forEach(track => track.enabled = !muted);
        document.getElementById('status').innerText = muted ? "🔇 المايك مكتوم من اللعبة" : "✅ المايك مفتوح الآن!";
      }
    });

    socket.on('joined', () => {
      document.getElementById('status').style.color = "#00ff88";
      document.getElementById('status').innerText = "✅ متصل الآن! ارجع للعبة وتكلم (لا تقفل هذه الصفحة)";
      socket.emit('ready-for-peers');
    });

    socket.on('error-msg', (msg) => {
      document.getElementById('status').style.color = "#ff5555";
      document.getElementById('status').innerText = "❌ " + msg;
    });

    socket.on('user-joined', async (targetId) => {
      const pc = createPeer(targetId);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit('signal', { to: targetId, signal: offer });
    });

    socket.on('signal', async ({ from, signal }) => {
      let pc = peers[from] || createPeer(from);
      if (signal.type === 'offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('signal', { to: from, signal: answer });
      } else if (signal.type === 'answer') {
        await pc.setRemoteDescription(new RTCSessionDescription(signal));
      } else if (signal.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(signal));
      }
    });

    function createPeer(targetId) {
      const serverAddr = 'stun.l.' + 'google.com:19302';
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + serverAddr }] });
      peers[targetId] = pc;
      if (localStream) {
        localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
      }
      pc.onicecandidate = e => { if (e.candidate) socket.emit('signal', { to: targetId, signal: e.candidate }); };
      pc.ontrack = e => {
        if (!audios[targetId]) {
          const audio = document.createElement('audio');
          audio.srcObject = e.streams[0];
          audio.autoplay = true;
          audio.playsInline = true;
          audios[targetId] = audio;
          document.getElementById('audioContainer').appendChild(audio);
          audio.play().catch(err => console.log(err));
        }
      };
      return pc;
    }

    socket.on('positions', (allCodes) => {
      const me = allCodes[myCode];
      if (!me) return;
      for (let c in allCodes) {
        if (c === myCode) continue;
        const other = allCodes[c];
        if (other.socketId && audios[other.socketId]) {
          const dx = me.pos.x - other.pos.x;
          const dy = me.pos.y - other.pos.y;
          const dz = me.pos.z - other.pos.z;
          const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
          audios[other.socketId].volume = dist >= MAX_DIST ? 0 : Math.max(0, 1 - (dist / MAX_DIST));
        }
      }
    });
  </script>
</body>
</html>
  `);
});

io.on('connection', (socket) => {
  socket.on('join', (code) => {
    if (!codes[code]) return socket.emit('error-msg', 'الكود غير صحيح أو منتهي! اطلب كود جديد من اللعبة.');
    codes[code].socketId = socket.id;
    socket.code = code;
    socket.userId = codes[code].userId;
    socket.emit('joined');
  });

  socket.on('voice-level', (lvl) => {
    if (socket.userId) {
      levels[socket.userId] = lvl;
    }
  });

  socket.on('ready-for-peers', () => {
    socket.broadcast.emit('user-joined', socket.id);
  });

  socket.on('signal', (data) => {
    io.to(data.to).emit('signal', { from: socket.id, signal: data.signal });
  });

  socket.on('disconnect', () => {
    if (socket.code && codes[socket.code]) {
      codes[socket.code].socketId = null;
    }
    if (socket.userId) {
      levels[socket.userId] = 0;
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));

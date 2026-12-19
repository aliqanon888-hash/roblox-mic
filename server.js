const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json({ limit: '10mb' }));

let codes = {};
let users = {};
let levels = {};
let activeCalls = {};
let radioChannels = {};
let radioTalking = {};
let voiceNotes = {};
let pendingVoiceDeliveries = {};

app.post('/roblox', (req, res) => {
  const { action, code, userId, username, players, muted, targetId, channel, talking, voiceId } = req.body;
  if (action === 'register') {
    if (users[userId]) delete codes[users[userId]];
    codes[code] = { userId, username, socketId: null, pos: { x: 0, y: 0, z: 0 } };
    users[userId] = code;
    levels[userId] = 0;
    return res.json({ status: 'ok' });
  }
  if (action === 'radio') {
    if (channel && channel > 0) radioChannels[userId] = channel;
    else { delete radioChannels[userId]; delete radioTalking[userId]; }
    return res.json({ status: 'ok' });
  }
  if (action === 'radio-talk') {
    radioTalking[userId] = talking === true;
    return res.json({ status: 'ok' });
  }
  if (action === 'call-start') {
    activeCalls[userId] = targetId;
    activeCalls[targetId] = userId;
    return res.json({ status: 'ok' });
  }
  if (action === 'call-end') {
    const other = activeCalls[userId];
    delete activeCalls[userId];
    if (other) delete activeCalls[other];
    return res.json({ status: 'ok' });
  }
  if (action === 'voice-record-start') {
    const c = users[userId];
    if (c && codes[c] && codes[c].socketId) io.to(codes[c].socketId).emit('start-voice-record');
    return res.json({ status: 'ok' });
  }
  if (action === 'voice-record-stop') {
    const c = users[userId];
    if (c && codes[c] && codes[c].socketId) io.to(codes[c].socketId).emit('stop-voice-record', { targetId });
    return res.json({ status: 'ok' });
  }
  if (action === 'voice-play') {
    const c = users[userId];
    const audioData = voiceNotes[voiceId];
    if (c && codes[c] && codes[c].socketId && audioData) {
      io.to(codes[c].socketId).emit('play-voice-note', { audio: audioData });
    }
    return res.json({ status: 'ok' });
  }
  if (action === 'leave') {
    const other = activeCalls[userId];
    delete activeCalls[userId];
    if (other) delete activeCalls[other];
    delete radioChannels[userId];
    delete radioTalking[userId];
    const c = users[userId];
    if (c && codes[c]) {
      if (codes[c].socketId) io.to(codes[c].socketId).emit('force-disconnect');
      delete codes[c];
    }
    delete users[userId];
    delete levels[userId];
    return res.json({ status: 'ok' });
  }
  if (action === 'mute') {
    const c = users[userId];
    if (c && codes[c] && codes[c].socketId) io.to(codes[c].socketId).emit('set-mute', muted);
    if (muted) levels[userId] = 0;
    return res.json({ status: 'ok' });
  }
  if (action === 'update' && players) {
    players.forEach(p => {
      const c = users[p.userId];
      if (c && codes[c]) codes[c].pos = p.pos;
    });
    io.emit('positions', { codes, activeCalls, radioChannels, radioTalking });
    let connectedUsers = {};
    for (let uId in users) {
      const c = users[uId];
      if (c && codes[c] && codes[c].socketId) connectedUsers[uId] = true;
    }
    let readyVoices = pendingVoiceDeliveries;
    pendingVoiceDeliveries = {};
    return res.json({ status: 'ok', levels: levels, connected: connectedUsers, readyVoices: readyVoices });
  }
  res.json({ status: 'unknown' });
});
const htmlPage = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>مايك روبلوكس الخارجي</title>
<style>
  body { font-family: sans-serif; background: #121212; color: white; text-align: center; padding: 20px; }
  input[type="text"] { padding: 12px; font-size: 18px; border-radius: 8px; border: none; text-align: center; width: 220px; text-transform: uppercase; }
  button { padding: 12px 24px; font-size: 18px; border-radius: 8px; border: none; background: #00b06f; color: white; cursor: pointer; margin-top: 10px; font-weight: bold; }
  #status { margin-top: 15px; font-size: 15px; color: #aaa; }
  #nearbyBox { max-width: 420px; margin: 25px auto 0; background: #1e1e1e; border-radius: 12px; padding: 15px; display: none; }
  #nearbyBox h3 { margin: 0 0 12px; font-size: 16px; color: #00ff88; border-bottom: 1px solid #333; padding-bottom: 8px; }
  .player-row { display: flex; align-items: center; justify-content: space-between; background: #2a2a2a; padding: 10px 12px; border-radius: 8px; margin-bottom: 8px; }
  .player-name { font-weight: bold; font-size: 14px; color: #fff; text-align: right; }
  .player-dist { font-size: 11px; color: #aaa; display: block; }
  .vol-control { display: flex; align-items: center; gap: 8px; }
  input[type="range"] { width: 110px; accent-color: #00b06f; cursor: pointer; }
  .vol-pct { font-size: 12px; width: 40px; text-align: left; color: #00ff88; font-weight: bold; }
</style>
</head>
<body>
  <h2>🎙️ المايك الخارجي للعبة</h2>
  <p>أدخل الكود الذي ظهر لك داخل روبلوكس:</p>
  <input type="text" id="codeInput" placeholder="مثال: A1B2C3" /><br>
  <button id="joinBtn">تشغيل المايك والاتصال</button>
  <div id="status">في انتظار إدخال الكود...</div>
  <div id="nearbyBox">
    <h3>👥 المتصلون معك (قرب / جوال / راديو)</h3>
    <div id="nearbyList">لا يوجد أحد حالياً...</div>
  </div>
  <div id="audioContainer"></div>
  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    let myCode = "";
    let localStream;
    let peers = {};
    let audios = {};
    let gainNodes = {};
    let userVolumes = {};
    let isMuted = false;
    let audioContext;
    let mediaRecorder = null;
    let audioChunks = [];
    let recordTargetId = null;
    let recordStartTime = 0;
    const MAX_DIST = 50;

    document.getElementById('joinBtn').addEventListener('click', async () => {
      myCode = document.getElementById('codeInput').value.trim().toUpperCase();
      if (!myCode) return alert("اكتب الكود أولاً!");
      try {
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        document.getElementById('status').innerText = "جاري التحقق من الكود...";
        socket.emit('join', myCode);
        startAudioAnalyzer(localStream);
      } catch (e) {
        alert("لازم تسمح للمتصفح باستخدام المايكروفون!");
      }
    });

    function startAudioAnalyzer(stream) {
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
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

    socket.on('start-voice-record', () => {
      if (!localStream) return;
      audioChunks = [];
      recordStartTime = Date.now();
      mediaRecorder = new MediaRecorder(localStream);
      mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data); };
      mediaRecorder.onstop = () => {
        const dur = Math.max(1, Math.round((Date.now() - recordStartTime) / 1000));
        const blob = new Blob(audioChunks, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onloadend = () => {
          socket.emit('upload-voice-note', { audio: reader.result, targetId: recordTargetId, duration: dur });
        };
        reader.readAsDataURL(blob);
      };
      mediaRecorder.start();
      document.getElementById('status').innerText = "🔴 جاري تسجيل رسالة صوتية للواتساب...";
    });

    socket.on('stop-voice-record', (data) => {
      recordTargetId = data.targetId;
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
        document.getElementById('status').innerText = "✅ متصل الآن! ارجع للعبة والعب (لا تقفل هذه الصفحة)";
      }
    });

    socket.on('play-voice-note', (data) => {
      if (data && data.audio) {
        const aud = new Audio(data.audio);
        aud.play().catch(err => console.log(err));
      }
    });
    socket.on('force-disconnect', () => {
      if (localStream) localStream.getTracks().forEach(t => t.stop());
      Object.values(peers).forEach(p => p.close());
      peers = {}; audios = {}; gainNodes = {}; myCode = "";
      document.getElementById('audioContainer').innerHTML = "";
      document.getElementById('nearbyBox').style.display = "none";
      document.getElementById('status').style.color = "#ff5555";
      document.getElementById('status').innerText = "🔴 تم قطع الاتصال لأنك خرجت من اللعبة.";
    });

    socket.on('set-mute', (muted) => {
      isMuted = muted;
      if (localStream) {
        localStream.getAudioTracks().forEach(t => t.enabled = !muted);
        document.getElementById('status').innerText = muted ? "🔇 المايك مكتوم من اللعبة" : "✅ المايك مفتوح الآن!";
      }
    });

    socket.on('joined', () => {
      document.getElementById('status').style.color = "#00ff88";
      document.getElementById('status').innerText = "✅ متصل الآن! ارجع للعبة والعب (لا تقفل هذه الصفحة)";
      document.getElementById('nearbyBox').style.display = "block";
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
      if (localStream) localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
      pc.onicecandidate = e => { if (e.candidate) socket.emit('signal', { to: targetId, signal: e.candidate }); };
      pc.ontrack = e => {
        if (!audios[targetId]) {
          const audio = document.createElement('audio');
          audio.srcObject = e.streams[0];
          audio.autoplay = true;
          audio.playsInline = true;
          audio.muted = true;
          audios[targetId] = audio;
          document.getElementById('audioContainer').appendChild(audio);
          audio.play().catch(err => console.log(err));

          const streamSource = audioContext.createMediaStreamSource(e.streams[0]);
          const gainNode = audioContext.createGain();
          gainNode.gain.value = 1.0;
          streamSource.connect(gainNode);
          gainNode.connect(audioContext.destination);
          gainNodes[targetId] = gainNode;
        }
      };
      return pc;
    }
    socket.on('positions', ({ codes: allCodes, activeCalls, radioChannels, radioTalking }) => {
      const me = allCodes[myCode];
      if (!me) {
        Object.values(gainNodes).forEach(g => g.gain.value = 0);
        return;
      }
      const listDiv = document.getElementById('nearbyList');
      let currentNearbyIds = new Set();
      const myRadio = radioChannels && radioChannels[me.userId];

      for (let c in allCodes) {
        if (c === myCode) continue;
        const other = allCodes[c];
        if (!other.socketId) continue;

        const isOnCallWithMe = (activeCalls && activeCalls[me.userId] === other.userId);
        const otherRadio = radioChannels && radioChannels[other.userId];
        const isSameRadio = (myRadio && otherRadio && myRadio === otherRadio);
        const isOtherTalkingOnRadio = isSameRadio && (radioTalking && radioTalking[other.userId] === true);

        const dx = me.pos.x - other.pos.x;
        const dy = me.pos.y - other.pos.y;
        const dz = me.pos.z - other.pos.z;
        const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);

        if (userVolumes[other.userId] === undefined) userVolumes[other.userId] = 1.0;

        if (gainNodes[other.socketId]) {
          const distFactor = (isOnCallWithMe || isOtherTalkingOnRadio) ? 1.0 : (dist >= MAX_DIST ? 0 : Math.max(0, 1 - (dist / MAX_DIST)));
          gainNodes[other.socketId].gain.value = distFactor * userVolumes[other.userId];
        }

        if (dist < MAX_DIST || isOnCallWithMe || isSameRadio) {
          currentNearbyIds.add(other.userId);
          let row = document.getElementById('row-' + other.userId);
          let statusTxt = 'يبعد ' + Math.round(dist) + 'm';
          if (isOnCallWithMe) statusTxt = '📞 مكالمة جوال';
          else if (isSameRadio) statusTxt = isOtherTalkingOnRadio ? '📻 يتحدث الآن #' + myRadio : '📻 راديو #' + myRadio;

          if (!row) {
            row = document.createElement('div');
            row.className = 'player-row';
            row.id = 'row-' + other.userId;

            const nameDiv = document.createElement('div');
            nameDiv.className = 'player-name';
            nameDiv.textContent = '@' + other.username;

            const distSpan = document.createElement('span');
            distSpan.className = 'player-dist';
            distSpan.id = 'dist-' + other.userId;
            distSpan.textContent = statusTxt;
            nameDiv.appendChild(distSpan);

            const ctrlDiv = document.createElement('div');
            ctrlDiv.className = 'vol-control';

            const slider = document.createElement('input');
            slider.type = 'range';
            slider.min = '0';
            slider.max = '2';
            slider.step = '0.1';
            slider.value = userVolumes[other.userId];

            const pctSpan = document.createElement('span');
            pctSpan.className = 'vol-pct';
            pctSpan.id = 'pct-' + other.userId;
            pctSpan.textContent = Math.round(userVolumes[other.userId] * 100) + '%';

            slider.addEventListener('input', () => {
              userVolumes[other.userId] = parseFloat(slider.value);
              pctSpan.textContent = Math.round(slider.value * 100) + '%';
            });

            ctrlDiv.appendChild(slider);
            ctrlDiv.appendChild(pctSpan);
            row.appendChild(nameDiv);
            row.appendChild(ctrlDiv);
            listDiv.appendChild(row);
          } else {
            const distEl = document.getElementById('dist-' + other.userId);
            if (distEl) distEl.textContent = statusTxt;
          }
        }
      }

      Array.from(listDiv.children).forEach(child => {
        if (child.id && child.id.startsWith('row-')) {
          const uId = child.id.replace('row-', '');
          if (!currentNearbyIds.has(uId)) child.remove();
        }
      });

      let emptyMsg = document.getElementById('emptyMsg');
      if (currentNearbyIds.size === 0) {
        if (!emptyMsg) {
          emptyMsg = document.createElement('div');
          emptyMsg.id = 'emptyMsg';
          emptyMsg.style.color = '#888';
          emptyMsg.style.fontSize = '13px';
          emptyMsg.textContent = 'لا يوجد أحد متصل بك حالياً...';
          listDiv.appendChild(emptyMsg);
        }
      } else if (emptyMsg) {
        emptyMsg.remove();
      }
    });
  </script>
</body>
</html>`;

app.get('/', (req, res) => res.send(htmlPage));

io.on('connection', (socket) => {
  socket.on('join', (code) => {
    if (!codes[code]) return socket.emit('error-msg', 'الكود غير صحيح أو منتهي! اطلب كود جديد من اللعبة.');
    codes[code].socketId = socket.id;
    socket.code = code;
    socket.userId = codes[code].userId;
    socket.emit('joined');
  });
  socket.on('voice-level', (lvl) => { if (socket.userId) levels[socket.userId] = lvl; });
  socket.on('upload-voice-note', (data) => {
    if (!socket.userId || !data || !data.audio) return;
    const voiceId = 'v_' + Date.now() + '_' + Math.floor(Math.random() * 9999);
    voiceNotes[voiceId] = data.audio;
    pendingVoiceDeliveries[socket.userId] = { voiceId, targetId: data.targetId, duration: data.duration || 1 };
  });
  socket.on('ready-for-peers', () => socket.broadcast.emit('user-joined', socket.id));
  socket.on('signal', (data) => io.to(data.to).emit('signal', { from: socket.id, signal: data.signal }));
  socket.on('disconnect', () => {
    if (socket.code && codes[socket.code]) codes[socket.code].socketId = null;
    if (socket.userId) levels[socket.userId] = 0;
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('Server running on port ' + PORT));
process.on('uncaughtException', (err) => console.error('خطأ غير متوقع:', err));
process.on('unhandledRejection', (reason) => console.error('مشكلة في الاتصال:', reason));

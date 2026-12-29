'use strict';
/* Baham Tell Free — iPhone PWA client.
   Talks to the relay server over WebSocket; call audio is WebRTC.
   Ringing: if this page is open we play a ringtone; if closed, the
   service worker shows a push notification (tap to open and answer). */

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

let ws = null;
let room = localStorage.getItem('btf-room') || params.get('room') || '';
let pc = null;            // RTCPeerConnection for call audio
let localStream = null;
let callActive = false;
let ringTimer = null;
let audioCtx = null;
let pendingIce = [];
let audioStarted = false;
let sendQueue = [];       // messages held while WS is down, flushed on reconnect
let lastPong = 0;
let heartbeatTimer = null;
let offerTimer = null;
let reconnectMs = 2000;

$('room').value = room;

// ---------- diagnostics log (injected, no index.html change needed) ----------
const logBox = document.createElement('section');
logBox.className = 'card';
logBox.innerHTML = '<h2>سجل التشخيص</h2><div id="dbgLog" dir="ltr" style="font-size:11px;line-height:1.5;max-height:180px;overflow:auto;text-align:left;white-space:pre-wrap;word-break:break-all"></div>';
document.body.appendChild(logBox);
function dlog(msg) {
  const el = $('dbgLog');
  if (!el) return;
  const t = new Date().toTimeString().slice(0, 8);
  el.textContent += `${t} ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}
dlog('pwa v1.7 loaded (direct probe + speaker fallback + hangup retry)');

// ---------- ringtone (WebAudio, no file needed) ----------
function startRinging() {
  stopRinging();
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => {
      if (!audioCtx) return;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.001, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.9);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(); osc.stop(audioCtx.currentTime + 1);
      if (navigator.vibrate) navigator.vibrate(400);
    };
    beep();
    ringTimer = setInterval(beep, 2000);
  } catch (_) { /* audio blocked until user gesture; push still works */ }
}
function stopRinging() { if (ringTimer) { clearInterval(ringTimer); ringTimer = null; } }

// ---------- WebSocket ----------
function setStatus(text, online) {
  $('status').textContent = text;
  $('status').className = 'status' + (online ? ' online' : '');
}

function connect() {
  room = $('room').value.trim();
  if (room.length < 6) { alert('كود الربط لازم يكون 6 حروف على الأقل — اختار كود طويل وصعب التخمين'); return; }
  localStorage.setItem('btf-room', room);
  if (ws && ws.readyState === WebSocket.OPEN && connect._room === room) {
    // Already connected to this room: don't tear down a live socket
    // (pageshow + visibilitychange + retry timer used to race here).
    return;
  }
  connect._room = room;
  if (ws) { ws.onclose = null; try { ws.close(); } catch (_) {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?role=web&room=${encodeURIComponent(room)}`);
  const mine = ws;
  ws.onopen = () => {
    if (ws !== mine) return;
    reconnectMs = 2000;
    lastPong = Date.now();
    dlog('ws open');
    setStatus('متصل بالسيرفر…', true);
    // Flush anything queued while disconnected (offer/ICE/dial/answer
    // used to be silently dropped, leaving the call stuck on dialing).
    const q = sendQueue; sendQueue = [];
    for (const m of q) { dlog('flush queued ' + m.type); mine.send(JSON.stringify(m)); }
    mine.send(JSON.stringify({ type: 'status_request' }));
    startHeartbeat();
  };
  ws.onclose = (ev) => {
    if (ws !== mine) return;
    dlog('ws close code=' + ev.code);
    stopHeartbeat();
    // Never hide an in-progress call UI just because the socket dropped.
    setStatus('غير متصل — إعادة محاولة', false);
    const delay = reconnectMs;
    reconnectMs = Math.min(reconnectMs * 2, 15000);
    setTimeout(() => { if (room && !document.hidden) connect(); }, delay);
  };
  ws.onerror = () => dlog('ws error');
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) { playPcm(ev.data); return; }
    try { handle(JSON.parse(ev.data)); } catch (e) { dlog('bad msg ' + e.message); }
  };
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastPong > 45000) {
      dlog('ws stale (no pong) — reconnecting');
      try { ws.close(); } catch (_) {}
      return;
    }
    ws.send(JSON.stringify({ type: 'ping' }));
  }, 20000);
}
function stopHeartbeat() { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } }

// Keep the free Render instance awake while the page is open
// (it sleeps after ~15 min without HTTP traffic, killing sockets).
setInterval(() => { fetch('/healthz').catch(() => {}); }, 4 * 60 * 1000);

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return; }
  if (obj.type !== 'ping') { sendQueue.push(obj); dlog('queued (ws down) ' + obj.type); }
  if (room && !document.hidden) connect();
}

// ---------- call UI ----------
function showCall(stateText, number, mode) {
  $('callCard').classList.remove('hidden');
  $('callCard').classList.toggle('ringing', mode === 'ringing');
  $('callState').textContent = stateText;
  $('callNumber').textContent = number || '';
  $('answerBtn').classList.toggle('hidden', mode !== 'ringing');
  $('rejectBtn').classList.toggle('hidden', mode !== 'ringing');
  $('hangupBtn').classList.toggle('hidden', mode !== 'active');
}
function hideCall() {
  fallbackToSpeaker._used = false;
  directMode = false;
  directLiveLocal = false;
  clearTimeout(pendingHangupTimer);
  stopRinging();
  $('callCard').classList.add('hidden');
  callActive = false;
  audioStarted = false;
  pendingIce = [];
  stopDirectAudio();
  closePeer();
}

// ---------- direct audio (PCM over WS, shell daemon on Android) ----------
let directAvailable = false;
let directMode = false;       // currently using direct PCM audio
let directLiveLocal = false;  // non-silent PCM actually received
let directFallbackTimer = null;
let pcmCtx = null, pcmNextTime = 0, pcmMicNode = null, pcmStream = null;
function playPcm(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== 1) return;
  pcmCtx = pcmCtx || new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  if (pcmCtx.state === 'suspended') pcmCtx.resume();
  // 1-byte header; copy to an aligned buffer (old code read at offset 2,
  // misaligning every sample).
  const pcm = new Int16Array(buf.slice(1));
  const audioBuf = pcmCtx.createBuffer(1, pcm.length, 16000);
  const ch = audioBuf.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    ch[i] = pcm[i] / 32768;
    const a = Math.abs(pcm[i]); if (a > peak) peak = a;
  }
  if (peak >= 300 && !directLiveLocal) {
    directLiveLocal = true;
    clearTimeout(directFallbackTimer);
    dlog('direct PCM LIVE peak=' + peak);
  }
  const src = pcmCtx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(pcmCtx.destination);
  const now = pcmCtx.currentTime;
  if (pcmNextTime < now + 0.05) pcmNextTime = now + 0.08; // small jitter buffer
  src.start(pcmNextTime);
  pcmNextTime += audioBuf.duration;
}
async function startDirectAudio() {
  directMode = true;
  directLiveLocal = false;
  dlog('direct audio mode (probing; speaker fallback armed)');
  send({ type: 'direct_audio', active: true });
  pcmCtx = pcmCtx || new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  await pcmCtx.resume();
  pcmStream = await navigator.mediaDevices.getUserMedia({ audio: {
    echoCancellation: { ideal: true }, noiseSuppression: { ideal: true }, autoGainControl: { ideal: true }
  } });
  const src = pcmCtx.createMediaStreamSource(pcmStream);
  pcmMicNode = pcmCtx.createScriptProcessor(1024, 1, 1);
  pcmMicNode.onaudioprocess = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const input = e.inputBuffer.getChannelData(0);
    const frame = new ArrayBuffer(1 + input.length * 2);
    const dv = new DataView(frame);
    dv.setUint8(0, 2);
    for (let i = 0; i < input.length; i++) {
      const v = Math.max(-1, Math.min(1, input[i]));
      dv.setInt16(1 + i * 2, v * 32767, true);
    }
    ws.send(frame);
  };
  src.connect(pcmMicNode);
  pcmMicNode.connect(pcmCtx.destination);
  dlog('direct mic streaming');
}
function armDirectFallback() {
  clearTimeout(directFallbackTimer);
  if (!directMode || directLiveLocal) return;
  // Daemon probes 5 configs x1.6s; give it ~9s from call-active, then
  // fall back to the speaker bridge instead of sitting silent.
  directFallbackTimer = setTimeout(() => {
    if (directMode && !directLiveLocal && callActive) {
      dlog('direct silent — falling back to speaker bridge');
      fallbackToSpeaker();
    }
  }, 9000);
}
function fallbackToSpeaker() {
  fallbackToSpeaker._used = true;
  directMode = false;
  stopDirectAudio();
  audioStarted = false;
  startAudio().catch((e) => { audioStarted = false; dlog('fallback audio failed: ' + e.message); });
}
function stopDirectAudio() {
  clearTimeout(directFallbackTimer);
  send({ type: 'direct_audio', active: false });
  if (pcmMicNode) { pcmMicNode.disconnect(); pcmMicNode = null; }
  if (pcmStream) { pcmStream.getTracks().forEach((t) => t.stop()); pcmStream = null; }
  pcmNextTime = 0;
}

// ---------- WebRTC audio (web offers, Android answers) ----------
async function startAudio() {
  if (directAvailable && !fallbackToSpeaker._used) {
    if (audioStarted) return;
    audioStarted = true;
    await startDirectAudio();
    callActive = true;
    showCall('المكالمة شغالة', $('callNumber').textContent, 'active');
    return;
  }
  if (audioStarted && pc) return;
  audioStarted = true;
  closePeer();
  pendingIce = [];
  pc = new RTCPeerConnection({ iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' }
  ] });
  pc.ontrack = (e) => {
    dlog('remote track received');
    const el = $('remoteAudio');
    el.srcObject = e.streams[0];
    el.muted = false; el.volume = 1;
    el.play().then(() => dlog('remote audio playing')).catch((err) => dlog('remote audio play failed: ' + err.message));
  };
  pc.oniceconnectionstatechange = () => {
    if (!pc) return;
    dlog('ice state: ' + pc.iceConnectionState);
    if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      callActive = true;
      showCall('المكالمة شغالة', $('callNumber').textContent, 'active');
    }
    if (pc.iceConnectionState === 'failed') dlog('ICE FAILED — network/TURN problem');
  };
  pc.onconnectionstatechange = () => { if (pc) dlog('pc state: ' + pc.connectionState); };
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'webrtc_ice', candidate: e.candidate.toJSON() }); };
  dlog('requesting mic…');
  localStream = await navigator.mediaDevices.getUserMedia({ audio: {
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    channelCount: { ideal: 1 }
  } });
  const micTrack = localStream.getAudioTracks()[0];
  try {
    await micTrack.applyConstraints({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  } catch (_) {}
  dlog('mic ok settings=' + JSON.stringify(micTrack.getSettings ? micTrack.getSettings() : {}));
  startEchoDucking(localStream);
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  dlog('sending webrtc_offer');
  send({ type: 'webrtc_offer', sdp: pc.localDescription.sdp });
  // If no answer comes back (offer lost in a socket drop, Android busy),
  // resend the same offer a few times instead of sitting silent forever.
  let tries = 0;
  clearInterval(offerTimer);
  offerTimer = setInterval(() => {
    if (!pc || pc.remoteDescription || tries >= 4) { clearInterval(offerTimer); return; }
    tries++;
    dlog('no answer yet — resending offer (' + tries + ')');
    send({ type: 'webrtc_offer', sdp: pc.localDescription.sdp });
  }, 6000);
}
// Echo guard: the Android speakerphone plays Yusuf's voice and its mic
// sends it straight back, so he hears himself delayed. While he is
// speaking loudly, duck the incoming (echo-carrying) audio; restore it
// shortly after he stops so the caller stays clear between sentences.
let duckTimer = null;
function startEchoDucking(stream) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    clearInterval(duckTimer);
    let quietSince = 0;
    duckTimer = setInterval(() => {
      if (!pc) { clearInterval(duckTimer); return; }
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) { const d = (v - 128) / 128; sum += d * d; }
      const rms = Math.sqrt(sum / data.length);
      const el = $('remoteAudio');
      if (rms > 0.12) { el.volume = 0.5; quietSince = 0; }
      else if (el.volume < 1) {
        if (!quietSince) quietSince = Date.now();
        else if (Date.now() - quietSince > 350) el.volume = 1;
      }
    }, 80);
  } catch (e) { dlog('echo ducking unavailable: ' + e.message); }
}
function closePeer() {
  clearInterval(duckTimer);
  clearInterval(offerTimer);
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
}

// ---------- incoming events from Android ----------
async function handle(msg) {
  switch (msg.type) {
    case 'pong':
      lastPong = Date.now();
      break;
    case 'debug':
      dlog('android: ' + msg.msg);
      break;
    case 'presence':
      dlog('presence androidOnline=' + msg.androidOnline);
      setStatus(msg.androidOnline ? 'الأندرويد متصل ✓' : 'الأندرويد غير متصل', msg.androidOnline);
      break;
    case 'incoming_call':
      dlog('incoming_call');
      showCall('مكالمة واردة…', msg.number, 'ringing');
      startRinging();
      break;
    case 'call_state':
      dlog('call_state: ' + msg.state);
      if (msg.state === 'active') {
        stopRinging(); callActive = true;
        clearTimeout(pendingHangupTimer);
        armDirectFallback();
        showCall('المكالمة شغالة', msg.number || $('callNumber').textContent, 'active');
        startAudio().catch((e) => { audioStarted = false; alert('مش قادر أوصل للميكروفون: ' + e.message); });
      } else if (msg.state === 'ended' || msg.state === 'idle') {
        dlog('call ended confirmed');
        hideCall();
      } else if (msg.state === 'dialing') {
        // Never let a late 'dialing' overwrite an already-active call.
        if (!callActive) showCall('بيتصل…', msg.number, 'active');
      }
      break;
    case 'sms_received':
      addSms(msg.from, msg.body, msg.time);
      break;
    case 'sms_sent_result':
      addSms('أنت ← ' + msg.to, msg.ok ? msg.body : msg.body + '  (فشل الإرسال)', Date.now());
      break;
    case 'webrtc_answer':
      dlog('webrtc_answer received');
      clearInterval(offerTimer);
      if (pc && !pc.remoteDescription) {
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        for (const c of pendingIce) { try { await pc.addIceCandidate(c); } catch (_) {} }
        pendingIce = [];
      }
      break;
    case 'webrtc_ice':
      if (msg.candidate) {
        if (pc && pc.remoteDescription) { try { await pc.addIceCandidate(msg.candidate); } catch (_) {} }
        else pendingIce.push(msg.candidate);
      }
      break;
    case 'direct_audio':
      directAvailable = !!msg.available;
      dlog('direct_audio available=' + directAvailable + ' live=' + !!msg.live + ' silent=' + !!msg.silent);
      if (msg.silent && directMode && callActive) {
        dlog('daemon reports ALL SILENT — speaker fallback now');
        fallbackToSpeaker();
      }
      if (msg.live) { directLiveLocal = true; clearTimeout(directFallbackTimer); }
      break;
    case 'error':
      alert(msg.message || 'حصل خطأ في الأندرويد');
      break;
  }
}

function addSms(from, body, time) {
  const div = document.createElement('div');
  div.className = 'sms';
  const when = time ? new Date(time).toLocaleString('ar-EG') : '';
  div.innerHTML = '<b></b><small></small><div></div>';
  div.children[0].textContent = from || '';
  div.children[1].textContent = when;
  div.children[2].textContent = body || '';
  $('smsList').prepend(div);
  if (from && !String(from).startsWith('أنت')) $('smsTo').value = from;
}

// ---------- buttons ----------
$('connectBtn').onclick = connect;
$('answerBtn').onclick = () => {
  stopRinging();
  // Start audio inside the tap gesture so iOS allows mic + playback.
  startAudio().catch((e) => { audioStarted = false; alert('مش قادر أوصل للميكروفون: ' + e.message); });
  send({ type: 'answer' });
};
let pendingHangupTimer = null;
function endCallFromPwa(kind) {
  stopRinging();
  dlog(kind + ' tapped — sending (with retries until Android confirms ended)');
  send({ type: kind });
  showCall('بينهي المكالمة…', $('callNumber').textContent, 'active');
  let tries = 0;
  clearTimeout(pendingHangupTimer);
  const retry = () => {
    tries++;
    if (tries <= 3) {
      dlog('no ended confirmation — resending ' + kind + ' (' + tries + ')');
      send({ type: kind });
      pendingHangupTimer = setTimeout(retry, 2500);
    } else {
      dlog('giving up waiting for ended confirmation');
      hideCall();
    }
  };
  pendingHangupTimer = setTimeout(retry, 2500);
}
$('rejectBtn').onclick = () => endCallFromPwa('reject');
$('hangupBtn').onclick = () => endCallFromPwa('hangup');
$('dialBtn').onclick = () => {
  const n = $('dialNumber').value.trim();
  if (!n) return;
  callActive = false;
  dlog('dial tapped');
  showCall('بيتصل…', n, 'active');
  // Start WebRTC inside the tap gesture (iOS mic/playback permission),
  // don't wait for the Android 'active' event which can race 'dialing'.
  startAudio().catch((e) => { audioStarted = false; alert('مش قادر أوصل للميكروفون: ' + e.message); });
  send({ type: 'dial', number: n });
};
$('smsSendBtn').onclick = () => {
  const to = $('smsTo').value.trim(); const body = $('smsBody').value.trim();
  if (to && body) { send({ type: 'sms_send', to, body }); $('smsBody').value = ''; }
};

// ---------- push notifications ----------
function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

$('pushBtn').onclick = async () => {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert('المتصفح ده مش بيدعم الإشعارات. على الآيفون لازم تضيف الصفحة للشاشة الرئيسية الأول (iOS 16.4 أو أحدث) وتفتحها من الأيقونة.');
      return;
    }
    room = $('room').value.trim();
    if (room.length < 6) { alert('اكتب كود الربط الأول'); return; }
    const reg = await navigator.serviceWorker.register('/sw.js');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { alert('الإشعارات مرفوضة — فعّلها من إعدادات الآيفون'); return; }
    const { key } = await (await fetch('/api/vapid-public-key')).json();
    const old = await reg.pushManager.getSubscription();
    if (old) await old.unsubscribe();
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key)
    });
    await fetch('/api/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room, subscription: sub })
    });
    alert('تمام، إشعارات الرنين مفعّلة ✓');
  } catch (e) {
    alert('فشل تفعيل الإشعارات: ' + e.message);
  }
};

// actions coming from a tapped push notification
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'notification-action') {
      if (!ws || ws.readyState !== WebSocket.OPEN) connect();
      if (e.data.action === 'answer') setTimeout(() => send({ type: 'answer' }), 800);
      if (e.data.action === 'reject') setTimeout(() => send({ type: 'reject' }), 800);
    }
  });
}

if (room) connect();
const pendingAction = params.get('action');
if (pendingAction === 'answer') setTimeout(() => send({ type: 'answer' }), 1200);
if (pendingAction === 'reject') setTimeout(() => send({ type: 'reject' }), 1200);

document.addEventListener('visibilitychange', () => { if (!document.hidden && room && (!ws || ws.readyState !== WebSocket.OPEN)) connect(); });
window.addEventListener('pageshow', () => { if (room && (!ws || ws.readyState !== WebSocket.OPEN)) connect(); });

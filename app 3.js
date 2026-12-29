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

$('room').value = room;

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
  if (ws) { ws.onclose = null; ws.close(); }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?role=web&room=${encodeURIComponent(room)}`);
  ws.onopen = () => setStatus('متصل بالسيرفر…', true);
  ws.onclose = () => { if (document.hidden) return; setStatus('غير متصل — إعادة محاولة', false); setTimeout(() => { if (room && !document.hidden) connect(); }, 4000); };
  ws.onmessage = (ev) => { try { handle(JSON.parse(ev.data)); } catch (_) {} };
}

function send(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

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
  stopRinging();
  $('callCard').classList.add('hidden');
  callActive = false;
  audioStarted = false;
  pendingIce = [];
  closePeer();
}

// ---------- WebRTC audio (web offers, Android answers) ----------
async function startAudio() {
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
    const el = $('remoteAudio');
    el.srcObject = e.streams[0];
    el.play().catch(() => {});
  };
  pc.oniceconnectionstatechange = () => {
    if (pc && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')) {
      showCall('المكالمة شغالة', $('callNumber').textContent, 'active');
    }
  };
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'webrtc_ice', candidate: e.candidate.toJSON() }); };
  localStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: 'webrtc_offer', sdp: pc.localDescription.sdp });
}
function closePeer() {
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
}

// ---------- incoming events from Android ----------
async function handle(msg) {
  switch (msg.type) {
    case 'presence':
      setStatus(msg.androidOnline ? 'الأندرويد متصل ✓' : 'الأندرويد غير متصل', msg.androidOnline);
      break;
    case 'incoming_call':
      showCall('مكالمة واردة…', msg.number, 'ringing');
      startRinging();
      break;
    case 'call_state':
      if (msg.state === 'active') {
        stopRinging(); callActive = true;
        showCall('المكالمة شغالة', msg.number || $('callNumber').textContent, 'active');
        startAudio().catch((e) => { audioStarted = false; alert('مش قادر أوصل للميكروفون: ' + e.message); });
      } else if (msg.state === 'ended' || msg.state === 'idle') {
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
      if (pc) {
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
$('rejectBtn').onclick = () => { stopRinging(); send({ type: 'reject' }); hideCall(); };
$('hangupBtn').onclick = () => { send({ type: 'hangup' }); hideCall(); };
$('dialBtn').onclick = () => {
  const n = $('dialNumber').value.trim();
  if (!n) return;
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

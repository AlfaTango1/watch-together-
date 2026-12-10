/* Смотрим вместе — синхронный просмотр + видеочат (WebRTC через PeerJS, mesh). */
'use strict';

const $ = (s) => document.querySelector(s);
const NATIVE = window.Android || null;
const PREFIX = 'smotrim-vmeste-v1-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
};

const S = {
  peer: null, lobby: null, lobbyTries: 0, myId: null, roomId: null, roomOwner: null, code: null,
  isHost: false, inRoom: false, joined: false, joinError: null, joinedAt: 0,
  name: '', peers: new Map(),
  local: null, facing: 'user', micOn: true, camOn: true, noCam: false,
  media: null, adapter: null, leader: null, lastState: null, ignoreUntil: 0, userT: null,
  theater: false, pickMode: 'new', ytPromise: null, siteUrl: '',
};

/* ---------------- helpers ---------------- */
let toastT = null;
function toast(text, ms = 2600) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), ms);
}
function fmt(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function randomCode() { let s = ''; for (let i = 0; i < 5; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]; return s; }
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}
function PeerClass() { return window.Peer || (window.peerjs && window.peerjs.Peer) || null; }
async function ensureLibs() {
  if (PeerClass()) return;
  for (const u of ['https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js',
                   'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js']) {
    try { await loadScript(u); if (PeerClass()) return; } catch (e) { /* try next */ }
  }
  throw new Error(t('err_lib'));
}
async function ensureHls() {
  if (window.Hls) return true;
  try { await loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js'); } catch (e) { /* ignore */ }
  return !!window.Hls;
}
function extractUrl(raw) {
  raw = (raw || '').trim();
  if (!raw) return '';
  const m = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (m) return m[0];
  if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(raw)) return 'https://' + raw;
  return '';
}

/* ---------------- ICE / PeerJS ---------------- */
function iceServers() {
  const list = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ];
  const u = store.get('turnUrl', '').trim();
  if (u) {
    list.push({ urls: u.split(',').map((x) => x.trim()).filter(Boolean),
                username: store.get('turnUser', ''), credential: store.get('turnPass', '') });
  }
  return list;
}
function peerOptions() { return { debug: 1, config: { iceServers: iceServers() } }; }

function openPeer(id) {
  return new Promise((resolve, reject) => {
    const P = PeerClass();
    const p = id ? new P(id, peerOptions()) : new P(peerOptions());
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { p.destroy(); } catch (e) {} reject(new Error(t('err_server_timeout'))); } }, 15000);
    p.on('open', (myId) => {
      if (done) return;
      done = true; clearTimeout(timer);
      S.peer = p; S.myId = myId;
      bindPeer(p);
      resolve(p);
    });
    p.on('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { p.destroy(); } catch (x) {}
      reject(e);
    });
  });
}

function bindPeer(p) {
  p.on('connection', (c) => setupConn(c));
  p.on('call', (call) => {
    getPeer(call.peer, call.metadata && call.metadata.name);
    call.answer(S.local);
    setupCall(call);
  });
  p.on('disconnected', () => {
    if (p !== S.peer || p.destroyed) return;
    setNet(t('net_reconnect'));
    setTimeout(() => { try { if (p === S.peer && p.disconnected && !p.destroyed) p.reconnect(); } catch (e) {} }, 2000);
  });
  p.on('open', () => setNet(''));
  p.on('error', (e) => {
    const type = e && e.type;
    if (type === 'peer-unavailable') {
      const m = String(e.message || '').match(/peer\s+(\S+)/i);
      const id = m ? m[1] : null;
      if (id && id === S.roomId && !S.joined) S.joinError = t('err_room_not_found');
      else if (id) dropPeer(id, true);
      return;
    }
    if (['network', 'server-error', 'socket-error', 'socket-closed', 'disconnected'].includes(type)) {
      setNet(t('net_offline'));
      setTimeout(() => { try { if (p === S.peer && p.disconnected && !p.destroyed) p.reconnect(); } catch (x) {} }, 3000);
    }
    console.warn('peer error', type, e);
  });
}

function setNet(text) {
  const el = $('#net');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

/* ---------------- peers / connections ---------------- */
function getPeer(id, name) {
  let pe = S.peers.get(id);
  if (!pe) {
    pe = { id, name: name || '', conn: null, call: null, offset: null, rtt: null, pings: 0,
           greeted: false, temp: false, tile: null, mic: true, cam: true };
    S.peers.set(id, pe);
  } else if (name && !pe.name) pe.name = name;
  return pe;
}
function nameOf(id) {
  if (id === S.myId) return t('you');
  const pe = S.peers.get(id);
  return (pe && pe.name) || t('guest');
}
function send(c, m) { if (c && c.open) { try { c.send(m); } catch (e) { console.warn(e); } } }
function broadcast(m) { for (const pe of S.peers.values()) if (!pe.temp) send(pe.conn, m); }

function setupConn(c) {
  const pe = getPeer(c.peer, c.metadata && c.metadata.name);
  if (pe.conn && pe.conn !== c) { try { pe.conn.close(); } catch (e) {} }
  pe.conn = c;
  c.on('open', () => {
    send(c, { t: 'hello', name: S.name, mic: S.micOn, cam: S.camOn && !S.noCam });
    send(c, { t: 'ping', a: Date.now() });
  });
  c.on('data', (d) => onData(c.peer, d, c));
  c.on('close', () => { if (pe.conn === c) dropPeer(c.peer); });
  c.on('error', (e) => console.warn('conn error', e));
}

function connectTo(id, name) {
  if (!S.peer || id === S.myId) return;
  getPeer(id, name);
  const c = S.peer.connect(id, { reliable: true, metadata: { name: S.name } });
  if (c) setupConn(c);
  placeCall(id);
}
function placeCall(id) {
  if (!S.local || !S.peer) return;
  const call = S.peer.call(id, S.local, { metadata: { name: S.name } });
  if (call) setupCall(call);
}
function setupCall(call) {
  const pe = getPeer(call.peer, call.metadata && call.metadata.name);
  if (pe.call && pe.call !== call) { const old = pe.call; pe.call = null; try { old.close(); } catch (e) {} }
  pe.call = call;
  call.on('stream', (st) => {
    if (pe.temp) return;
    ensureTile(pe);
    const v = pe.tile.querySelector('video');
    if (v.srcObject !== st) {
      v.srcObject = st;
      v.volume = chatVolume();
      v.play().catch(() => {});
    }
  });
  call.on('close', () => {
    if (pe.call === call) { pe.call = null; if (pe.tile) pe.tile.querySelector('video').srcObject = null; }
  });
  call.on('error', (e) => console.warn('call error', e));
}

function dropPeer(id, silent) {
  const pe = S.peers.get(id);
  if (!pe) return;
  S.peers.delete(id);
  try { if (pe.conn) pe.conn.close(); } catch (e) {}
  try { if (pe.call) pe.call.close(); } catch (e) {}
  if (pe.tile) pe.tile.remove();
  if (!silent && pe.greeted && !pe.temp && S.inRoom) {
    toast(t('left_toast', { name: pe.name || t('guest') }));
    sysMsg(t('left_msg', { name: pe.name || t('guest') }));
  }
  if (S.leader === id) S.leader = null;
  if (S.inRoom && pe.greeted && !pe.temp && id === S.roomOwner) maybeElect();
  updatePeople();
}

function welcomeFor(excludeId) {
  const peers = [];
  for (const p of S.peers.values()) if (p.greeted && !p.temp && p.id !== excludeId) peers.push({ id: p.id, name: p.name });
  return { t: 'welcome', peers, media: S.media, state: readyState() };
}
function readyState() { return S.adapter && S.adapter.ready && S.media ? localState() : null; }

function onWelcome(id, m) {
  const pe = S.peers.get(id);
  if (m.lobby) {
    // Временный «вахтёр» комнаты: берём список участников и отключаемся от него.
    if (pe) pe.temp = true;
    setTimeout(() => dropPeer(id, true), 600);
    if (m.owner) S.roomOwner = m.owner;
  } else {
    S.roomOwner = id;
    placeCall(id);
  }
  for (const p of m.peers || []) {
    if (p.id === S.myId || S.peers.has(p.id)) continue;
    connectTo(p.id, p.name);
  }
  if (m.media) applyMedia(m.media, null, true);
  if (m.state) onState(m.lobby ? m.owner : id, m.state, true);
  S.joined = true;
}

function onData(id, m, c) {
  if (!m || typeof m !== 'object') return;
  const pe = S.peers.get(id);
  if (!pe) return;
  switch (m.t) {
    case 'hello': {
      pe.name = String(m.name || t('guest')).slice(0, 24);
      pe.mic = m.mic !== false; pe.cam = m.cam !== false;
      if (!pe.greeted) {
        pe.greeted = true;
        ensureTile(pe);
        if (S.inRoom && Date.now() - S.joinedAt > 2000) toast(t('joined_toast', { name: pe.name }));
        sysMsg(t('in_room_msg', { name: pe.name }));
      }
      updateTile(pe);
      if (S.myId === S.roomOwner && S.isHost) send(c, welcomeFor(id));
      updatePeople();
      break;
    }
    case 'welcome': onWelcome(id, m); break;
    case 'owner': S.roomOwner = id; break;
    case 'ping': send(c, { t: 'pong', a: m.a, b: Date.now() }); break;
    case 'pong': {
      const now = Date.now(), rtt = now - m.a;
      if (pe.rtt == null || rtt < pe.rtt) { pe.rtt = rtt; pe.offset = m.b - (m.a + rtt / 2); }
      if (++pe.pings < 5) setTimeout(() => send(c, { t: 'ping', a: Date.now() }), 500);
      break;
    }
    case 'media':
      applyMedia(m.media, pe.name);
      if (m.state) onState(id, m.state, true);
      break;
    case 'state': onState(id, m); break;
    case 'status': pe.mic = !!m.mic; pe.cam = !!m.cam; updateTile(pe); break;
    case 'chat': chatMsg(pe.name || t('guest'), String(m.text || '').slice(0, 300), false); break;
    case 'bye': dropPeer(id); break;
    default: break;
  }
}

/* ---------- «вахтёр» комнаты, если создатель ушёл ---------- */
function maybeElect() {
  const ids = [S.myId];
  for (const p of S.peers.values()) if (p.greeted && !p.temp) ids.push(p.id);
  ids.sort();
  if (ids[0] === S.myId) { S.lobbyTries = 0; setTimeout(startLobby, 2000); }
}
function startLobby() {
  if (!S.inRoom || S.lobby || S.isHost || !S.roomId) return;
  const P = PeerClass();
  const lp = new P(S.roomId, peerOptions());
  S.lobby = lp;
  lp.on('open', () => {
    S.roomOwner = S.myId;
    broadcast({ t: 'owner' });
  });
  lp.on('connection', (c) => {
    c.on('open', () => {
      const peers = [{ id: S.myId, name: S.name }];
      for (const p of S.peers.values()) if (p.greeted && !p.temp && p.id !== c.peer) peers.push({ id: p.id, name: p.name });
      send(c, { t: 'welcome', lobby: true, owner: S.myId, peers, media: S.media, state: readyState() });
      setTimeout(() => { try { c.close(); } catch (e) {} }, 5000);
    });
  });
  lp.on('error', (e) => {
    if (e && e.type === 'unavailable-id') {
      try { lp.destroy(); } catch (x) {}
      if (S.lobby === lp) S.lobby = null;
      // Адрес ещё занят старым соединением создателя — пробуем позже.
      if (++S.lobbyTries < 8) setTimeout(startLobby, 5000);
    }
  });
  lp.on('disconnected', () => {
    setTimeout(() => { try { if (S.lobby === lp && !lp.destroyed) lp.reconnect(); } catch (e) {} }, 3000);
  });
}

/* ---------------- local camera / mic ---------------- */
function videoConstraints() {
  const q = store.get('camQuality', 'mid');
  const size = q === 'low' ? [320, 240] : q === 'high' ? [1280, 720] : [640, 480];
  return { facingMode: S.facing, width: { ideal: size[0] }, height: { ideal: size[1] }, frameRate: { ideal: 24, max: 30 } };
}
const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

function silentAudioTrack() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const dst = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator();
    const g = ctx.createGain(); g.gain.value = 0;
    osc.connect(g); g.connect(dst); osc.start();
    return dst.stream.getAudioTracks()[0];
  } catch (e) { return null; }
}
function blackVideoTrack() {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 240;
  const x = c.getContext('2d');
  const draw = () => { x.fillStyle = '#111'; x.fillRect(0, 0, c.width, c.height); };
  draw(); setInterval(draw, 1000);
  return c.captureStream(2).getVideoTracks()[0];
}

async function startLocalMedia() {
  if (S.local) return S.local;
  let st = null;
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    try { st = await md.getUserMedia({ audio: AUDIO, video: videoConstraints() }); }
    catch (e) {
      try { st = await md.getUserMedia({ audio: AUDIO }); toast(t('cam_audio_only')); }
      catch (e2) { toast(t('no_media_access')); }
    }
  }
  if (!st) st = new MediaStream();
  if (!st.getAudioTracks().length) { const t = silentAudioTrack(); if (t) st.addTrack(t); S.micOn = false; }
  if (!st.getVideoTracks().length) { st.addTrack(blackVideoTrack()); S.noCam = true; S.camOn = false; }
  S.local = st;
  return st;
}

function sendStatus() { broadcast({ t: 'status', mic: S.micOn, cam: S.camOn && !S.noCam }); }
function toggleMic() {
  if (!S.local) return;
  S.micOn = !S.micOn;
  S.local.getAudioTracks().forEach((t) => { t.enabled = S.micOn; });
  sendStatus(); updateCallBar();
}
function toggleCam() {
  if (!S.local || S.noCam) return toast(t('cam_unavailable'));
  S.camOn = !S.camOn;
  S.local.getVideoTracks().forEach((t) => { t.enabled = S.camOn; });
  sendStatus(); updateCallBar();
}
async function flipCam() {
  if (!S.local || S.noCam) return toast(t('cam_unavailable'));
  const next = S.facing === 'user' ? 'environment' : 'user';
  const old = S.local.getVideoTracks()[0];
  try {
    if (old) old.stop();
    S.facing = next;
    const ns = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() });
    const track = ns.getVideoTracks()[0];
    track.enabled = S.camOn;
    if (old) S.local.removeTrack(old);
    S.local.addTrack(track);
    for (const pe of S.peers.values()) {
      const pc = pe.call && pe.call.peerConnection;
      if (!pc) continue;
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video') ||
                     pc.getSenders().find((s) => !s.track);
      if (sender) sender.replaceTrack(track).catch(() => {});
    }
    renderLocalTile();
  } catch (e) {
    toast(t('cam_flip_fail'));
  }
}

/* ---------------- tiles ---------------- */
const MIC_OFF_SVG = '<svg class="ic"><use href="#i-mic-off"/></svg>';
function tileHTML(muted) {
  return `<video autoplay playsinline${muted ? ' muted' : ''}></video><div class="av"><span></span></div>` +
         `<span class="nm"></span><span class="st">${MIC_OFF_SVG}</span>`;
}
function initial(name) { return (String(name || '?').trim()[0] || '?').toUpperCase(); }
function renderLocalTile() {
  let el = $('#tile-me');
  if (!el) {
    el = document.createElement('div');
    el.id = 'tile-me'; el.className = 'tile me';
    el.innerHTML = tileHTML(true);
    $('#tiles').prepend(el);
  }
  const v = el.querySelector('video');
  if (v.srcObject !== S.local) v.srcObject = S.local;
  v.muted = true;
  v.play().catch(() => {});
  el.querySelector('.nm').textContent = t('you');
  el.querySelector('.av span').textContent = initial(S.name);
  el.classList.toggle('back', S.facing !== 'user');
  el.classList.toggle('nocam', !S.camOn || S.noCam);
  el.classList.toggle('muted', !S.micOn);
}
function ensureTile(pe) {
  if (pe.tile || pe.temp) return;
  const el = document.createElement('div');
  el.className = 'tile';
  el.innerHTML = tileHTML(false);
  $('#tiles').appendChild(el);
  pe.tile = el;
  updateTile(pe);
}
function updateTile(pe) {
  if (!pe.tile) return;
  pe.tile.querySelector('.nm').textContent = pe.name || t('guest');
  pe.tile.querySelector('.av span').textContent = initial(pe.name);
  pe.tile.classList.toggle('muted', !pe.mic);
  pe.tile.classList.toggle('nocam', !pe.cam);
}
function updatePeople() {
  let n = 1;
  for (const p of S.peers.values()) if (p.greeted && !p.temp) n++;
  $('#peopleN').textContent = n;
  $('#peopleText').textContent = t('people_count', { n });
}
function setIcon(btn, id) { btn.querySelector('use').setAttribute('href', '#' + id); }
function updateCallBar() {
  $('#micBtn').classList.toggle('off', !S.micOn);
  setIcon($('#micBtn'), S.micOn ? 'i-mic' : 'i-mic-off');
  const camOn = S.camOn && !S.noCam;
  $('#camBtn').classList.toggle('off', !camOn);
  setIcon($('#camBtn'), camOn ? 'i-cam' : 'i-cam-off');
  renderLocalTile();
}
function chatVolume() { return Number($('#chatVol').value) / 100; }
function movieVolume() { return Number($('#movieVol').value) / 100; }

/* ---------------- chat ---------------- */
function chatLogAppend(el) {
  const log = $('#chatLog');
  const empty = $('#chatEmpty');
  if (empty) empty.classList.add('hidden');
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
}
function chatMsg(name, text, me) {
  if (!text) return;
  const d = document.createElement('div');
  d.className = 'm' + (me ? ' me' : '');
  d.innerHTML = `<span class="who">${esc(name)}</span>${esc(text)}`;
  chatLogAppend(d);
  if (!me) toast(`💬 ${name}: ${text}`, 3500);
}
function sysMsg(text) {
  const d = document.createElement('div');
  d.className = 'sys'; d.textContent = text;
  chatLogAppend(d);
}
function sendChat() {
  const inp = $('#chatInput');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  broadcast({ t: 'chat', text });
  chatMsg(t('you'), text, true);
}

/* ================= ПЛЕЕРЫ ================= */
function ytId(u) {
  try {
    const x = new URL(u);
    if (/youtu\.be$/i.test(x.hostname)) return x.pathname.slice(1).split('/')[0] || null;
    if (x.searchParams.get('v')) return x.searchParams.get('v');
    const m = x.pathname.match(/\/(embed|shorts|live|v)\/([\w-]{6,})/);
    if (m) return m[2];
  } catch (e) { /* ignore */ }
  return null;
}
function detect(url) {
  if (/^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(url)) {
    const id = ytId(url);
    if (id) return { kind: 'youtube', id };
  }
  if (/\.m3u8(\?|#|$)/i.test(url)) return { kind: 'hls' };
  if (/\.(mp4|webm|m4v|mov|ogv|ogg|mp3|m4a|mkv|aac|wav)(\?|#|$)/i.test(url)) return { kind: 'file' };
  return { kind: 'site' };
}

function showPlaceholder(key, withPick, vars) {
  S.ph = { key, withPick, vars };
  $('#placeholder').classList.remove('hidden');
  $('#phText').textContent = t(key, vars);
  $('#phPick').classList.toggle('hidden', !withPick);
}
function hidePlaceholder() { $('#placeholder').classList.add('hidden'); }

function wireAdapter(a) {
  a.onUser = onLocalUser;
  a.onReady = () => {
    hidePlaceholder();
    a.setVolume(movieVolume());
    if (S.lastState) applyStateNow(0.8);
    updatePlayBtn();
  };
  return a;
}

/* ----- файл / поток ----- */
function FileAdapter(url, isHls) {
  const v = $('#fileVideo');
  const a = { kind: 'file', ready: false };
  let hls = null, destroyed = false, triedNative = false;
  v.classList.remove('hidden');
  const onEv = (e) => { if (a.ready && a.onUser) a.onUser(e.type); updatePlayBtn(); };
  const onMeta = () => { if (!a.ready) { a.ready = true; if (a.onReady) a.onReady(); } };
  const onErr = () => {
    if (destroyed || !v.error) return;
    if (NATIVE && !/^blob:/.test(url)) {
      toast(t('file_as_site'));
      switchAdapter(SiteAdapter(url));
    } else toast(t('video_fail'));
  };
  const evs = ['play', 'pause', 'seeked', 'ratechange'];
  evs.forEach((t) => v.addEventListener(t, onEv));
  v.addEventListener('loadedmetadata', onMeta);
  v.addEventListener('error', onErr);

  const useNative = () => { triedNative = true; v.src = url; };
  if (isHls && !v.canPlayType('application/vnd.apple.mpegurl')) {
    ensureHls().then((ok) => {
      if (destroyed) return;
      if (ok && window.Hls.isSupported()) {
        hls = new window.Hls();
        hls.on(window.Hls.Events.ERROR, (_e, d) => {
          if (d && d.fatal && !triedNative) { hls.destroy(); hls = null; useNative(); }
        });
        hls.loadSource(url);
        hls.attachMedia(v);
      } else useNative();
    });
  } else useNative();

  a.play = () => { const p = v.play(); if (p) p.catch(() => toast(t('tap_play'))); };
  a.pause = () => v.pause();
  a.seek = (t) => { v.currentTime = t; };
  a.time = () => v.currentTime || 0;
  a.duration = () => (isFinite(v.duration) ? v.duration : 0);
  a.playing = () => !v.paused && !v.ended;
  a.rate = () => v.playbackRate || 1;
  a.setRate = (r) => { v.playbackRate = r; };
  a.setVolume = (x) => { v.volume = Math.max(0, Math.min(1, x)); };
  a.destroy = () => {
    destroyed = true;
    evs.forEach((t) => v.removeEventListener(t, onEv));
    v.removeEventListener('loadedmetadata', onMeta);
    v.removeEventListener('error', onErr);
    if (hls) { try { hls.destroy(); } catch (e) {} }
    v.pause(); v.removeAttribute('src'); v.load();
    v.classList.add('hidden');
  };
  return a;
}

/* ----- YouTube ----- */
function loadYT() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (!S.ytPromise) {
    S.ytPromise = new Promise((res, rej) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(); };
      loadScript('https://www.youtube.com/iframe_api').catch((e) => { S.ytPromise = null; rej(e); });
      setTimeout(() => { if (!(window.YT && window.YT.Player)) { S.ytPromise = null; rej(new Error('timeout')); } }, 20000);
    });
  }
  return S.ytPromise;
}
function YouTubeAdapter(id, url) {
  const a = { kind: 'youtube', ready: false };
  const wrap = $('#ytWrap');
  wrap.classList.remove('hidden');
  wrap.innerHTML = '<div id="ytPlayer"></div>';
  let p = null, destroyed = false, poll = null, lastT = 0, lastCheck = 0, wasPlaying = false;

  loadYT().then(() => {
    if (destroyed) return;
    p = new window.YT.Player('ytPlayer', {
      videoId: id, width: '100%', height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1, enablejsapi: 1, origin: location.origin },
      events: {
        onReady: () => { a.ready = true; if (a.onReady) a.onReady(); },
        onStateChange: (e) => {
          if (e.data === 1) wasPlaying = true;
          if (e.data === 2 || e.data === 0) wasPlaying = false;
          if (!a.ready) return;
          if (e.data === 1 && a.onUser) a.onUser('play');
          if (e.data === 2 && a.onUser) a.onUser('pause');
          updatePlayBtn();
        },
        onPlaybackRateChange: () => { if (a.onUser) a.onUser('ratechange'); },
        onError: (e) => {
          if (destroyed) return;
          if (NATIVE) { toast(t('yt_embed_blocked')); switchAdapter(SiteAdapter(url)); }
          else toast(t('yt_error', { code: e.data }));
        },
      },
    });
    poll = setInterval(() => {
      if (!a.ready || !p || !p.getCurrentTime) return;
      const now = performance.now(), t = p.getCurrentTime() || 0;
      if (lastCheck) {
        const expected = lastT + (p.getPlayerState() === 1 ? ((now - lastCheck) / 1000) * a.rate() : 0);
        if (Math.abs(t - expected) > 2 && a.onUser) a.onUser('seeked');
      }
      lastT = t; lastCheck = now;
    }, 500);
  }).catch(() => {
    if (destroyed) return;
    if (NATIVE) switchAdapter(SiteAdapter(url)); else toast(t('yt_load_fail'));
  });

  a.play = () => { if (p && p.playVideo) p.playVideo(); };
  a.pause = () => { if (p && p.pauseVideo) p.pauseVideo(); };
  a.seek = (t) => { if (p && p.seekTo) { lastCheck = 0; p.seekTo(t, true); } };
  a.time = () => (p && p.getCurrentTime ? p.getCurrentTime() || 0 : 0);
  a.duration = () => (p && p.getDuration ? p.getDuration() || 0 : 0);
  a.playing = () => {
    if (!p || !p.getPlayerState) return false;
    const s = p.getPlayerState();
    return s === 1 || (s === 3 && wasPlaying);
  };
  a.rate = () => (p && p.getPlaybackRate ? p.getPlaybackRate() || 1 : 1);
  a.setRate = (r) => { if (p && p.setPlaybackRate) p.setPlaybackRate(r); };
  a.setVolume = (x) => { if (p && p.setVolume) p.setVolume(Math.round(x * 100)); };
  a.destroy = () => {
    destroyed = true;
    clearInterval(poll);
    try { if (p && p.destroy) p.destroy(); } catch (e) {}
    wrap.innerHTML = '';
    wrap.classList.add('hidden');
  };
  return a;
}

/* ----- любой сайт (нативный браузер приложения поверх области плеера) ----- */
function SiteAdapter(url) {
  const a = { kind: 'site', ready: false };
  const st = { time: 0, paused: true, rate: 1, duration: 0, at: performance.now() };
  if (!NATIVE) {
    // В обычном браузере: показываем страницу без синхронизации.
    const f = $('#siteFrame');
    f.classList.remove('hidden');
    f.src = url;
    toast(t('site_app_only'));
    a.play = a.pause = a.seek = a.setRate = a.setVolume = () => {};
    a.time = () => 0; a.duration = () => 0; a.playing = () => false; a.rate = () => 1;
    a.destroy = () => { f.src = 'about:blank'; f.classList.add('hidden'); };
    return a;
  }
  $('#siteHole').classList.remove('hidden');
  $('#siteHoleText').textContent = t('page_loading');
  $('#siteBar').classList.remove('hidden');
  try { $('#siteHost').textContent = new URL(url).hostname; } catch (e) { $('#siteHost').textContent = ''; }
  reportRect();
  NATIVE.setSiteVisible(true);
  NATIVE.siteLoad(url);
  setTimeout(reportRect, 300);

  const cmd = (o) => { try { NATIVE.siteCommand(JSON.stringify(o)); } catch (e) {} };
  a.onSite = (m) => {
    if (m.type === 'page') {
      if (m.url) { try { $('#siteHost').textContent = new URL(m.url).hostname; } catch (e) {} S.siteUrl = m.url; }
      if (m.phase === 'start') a.ready = false;
      return;
    }
    if (m.type === 'blocked') { toast(t('tap_play_once')); return; }
    if (typeof m.time === 'number') {
      st.time = m.time; st.paused = !!m.paused; st.rate = m.rate || 1; st.duration = m.duration || 0;
      st.at = performance.now();
    }
    if (!a.ready && (m.type === 'video' || m.type === 'tick' || m.type === 'event')) {
      a.ready = true;
      if (a.onReady) a.onReady();
      toast(t('site_video_found'));
    }
    if (m.type === 'event' && a.ready && a.onUser) a.onUser(m.ev);
    updatePlayBtn();
  };
  a.applyState = (playing, time, rate, tol) => {
    st.time = time; st.paused = !playing; st.rate = rate || st.rate; st.at = performance.now();
    cmd({ cmd: 'state', playing, time, rate, tol });
  };
  a.play = () => a.applyState(true, a.time(), st.rate, 9999);
  a.pause = () => a.applyState(false, a.time(), st.rate, 9999);
  a.seek = (t) => a.applyState(!st.paused, t, st.rate, 0);
  a.time = () => st.time + (!st.paused ? ((performance.now() - st.at) / 1000) * st.rate : 0);
  a.duration = () => st.duration;
  a.playing = () => !st.paused;
  a.rate = () => st.rate;
  a.setRate = (r) => a.applyState(!st.paused, a.time(), r, 9999);
  a.setVolume = (x) => cmd({ cmd: 'volume', value: x });
  a.destroy = () => {
    NATIVE.setSiteVisible(false);
    NATIVE.siteStop();
    $('#siteHole').classList.add('hidden');
    $('#siteBar').classList.add('hidden');
  };
  return a;
}

function reportRect() {
  if (!NATIVE || !S.adapter || S.adapter.kind !== 'site') return;
  const r = $('#stage').getBoundingClientRect();
  const d = window.devicePixelRatio || 1;
  NATIVE.setSiteRect(Math.round(r.left * d), Math.round(r.top * d), Math.round(r.width * d), Math.round(r.height * d));
}

function destroyAdapter() {
  if (S.adapter) { try { S.adapter.destroy(); } catch (e) { console.warn(e); } }
  S.adapter = null;
  updatePlayBtn();
}
function switchAdapter(a) {
  destroyAdapter();
  S.adapter = wireAdapter(a);
  reportRect();
}

function applyMedia(media, fromName, quiet) {
  if (!media) return;
  if (S.media && S.media.id === media.id) return;
  S.media = media;
  S.lastState = null;
  destroyAdapter();
  if (fromName && !quiet) toast(t('opened_new', { name: fromName }));
  if (media.local) {
    $('#urlInput').value = '';
    showPlaceholder('local_file_prompt', true, { name: fromName || t('peer_generic'), file: media.name });
    return;
  }
  $('#urlInput').value = media.url || '';
  showPlaceholder('loading', false);
  const d = detect(media.url);
  let a;
  if (d.kind === 'youtube') a = YouTubeAdapter(d.id, media.url);
  else if (d.kind === 'file' || d.kind === 'hls') a = FileAdapter(media.url, d.kind === 'hls');
  else a = SiteAdapter(media.url);
  switchAdapter(a);
}

function userLoad() {
  const url = extractUrl($('#urlInput').value);
  if (!url) return toast(t('paste_link'));
  $('#urlInput').blur();
  const media = { id: newId(), url, by: S.name };
  applyMedia(media, null);
  S.leader = S.myId;
  broadcast({ t: 'media', media });
}
function onFilePicked(f) {
  if (!f) return;
  const blobUrl = URL.createObjectURL(f);
  if (S.pickMode === 'match' && S.media && S.media.local) {
    if (f.name !== S.media.name) toast(t('file_name_differs'));
    destroyAdapter();
    showPlaceholder('loading', false);
    switchAdapter(FileAdapter(blobUrl, false));
  } else {
    const media = { id: newId(), local: true, name: f.name, size: f.size, by: S.name };
    S.media = media; S.lastState = null;
    destroyAdapter();
    showPlaceholder('loading', false);
    switchAdapter(FileAdapter(blobUrl, false));
    S.leader = S.myId;
    broadcast({ t: 'media', media });
    toast(t('others_pick_file'));
  }
  S.pickMode = 'new';
}

/* ================= СИНХРОНИЗАЦИЯ ================= */
function localState() {
  const a = S.adapter;
  return { t: 'state', mid: S.media && S.media.id, playing: a.playing(), pos: a.time(), rate: a.rate(), at: Date.now(), by: S.myId };
}
function toLocalTime(from, at) {
  const pe = S.peers.get(from);
  const off = pe && pe.offset != null ? pe.offset : 0;
  return at - off;
}
function expectedPos(ls) {
  return ls.pos + (ls.playing ? ((Date.now() - ls.localAt) / 1000) * (ls.rate || 1) : 0);
}
function onState(from, s, quiet) {
  if (!s || typeof s.pos !== 'number') return;
  if (S.media && s.mid && s.mid !== S.media.id) return;
  // Своё свежее действие (пауза, перемотка) важнее плановой сверки времени от ведущего.
  if (s.hb && Date.now() - (S.localActionAt || 0) < 2000) return;
  const by = s.by || from;
  S.leader = by;
  S.lastState = Object.assign({}, s, { localAt: toLocalTime(from, s.at) });
  if (!S.adapter || !S.adapter.ready) return;
  applyStateNow(s.hb ? 2.0 : s.force ? 0.3 : 0.8);
  if (!quiet && !s.hb) toast(`${nameOf(by)}: ${s.playing ? t('st_playing') : t('st_paused')} · ${fmt(s.pos)}`);
}
function applyTo(a, playing, time, rate, tol) {
  if (a.applyState) return a.applyState(playing, time, rate, tol);
  if (rate && Math.abs(a.rate() - rate) > 0.01) a.setRate(rate);
  if (Math.abs(a.time() - time) > tol) a.seek(time);
  if (playing && !a.playing()) a.play();
  else if (!playing && a.playing()) a.pause();
}
function applyStateNow(tol) {
  const ls = S.lastState, a = S.adapter;
  if (!ls || !a || !a.ready) return;
  const pos = expectedPos(ls);
  const rate = ls.rate || 1;
  const needSeek = Math.abs(a.time() - pos) > tol;
  const needPlay = a.playing() !== !!ls.playing;
  const needRate = Math.abs(a.rate() - rate) > 0.01;
  if (!needSeek && !needPlay && !needRate) return; // уже синхронно — ничего не трогаем
  S.ignoreUntil = Date.now() + 1200;
  applyTo(a, !!ls.playing, pos, rate, tol);
  setTimeout(updatePlayBtn, 300);
}
/** Событие плеера — это просто исполнение уже известного состояния (эхо), а не новое действие? */
function isEcho(ev) {
  const ls = S.lastState, a = S.adapter;
  if (!ls || !a) return false;
  if (ev === 'play') return !!ls.playing;
  if (ev === 'pause') return !ls.playing;
  if (ev === 'seeked') return Math.abs(a.time() - expectedPos(ls)) < 1.5;
  if (ev === 'ratechange') return Math.abs(a.rate() - (ls.rate || 1)) < 0.01;
  return false;
}
function onLocalUser(ev) {
  if (Date.now() < S.ignoreUntil) return;
  S.localActionAt = Date.now();
  (S.userEvs = S.userEvs || []).push(ev);
  clearTimeout(S.userT);
  S.userT = setTimeout(() => {
    const evs = S.userEvs || [];
    S.userEvs = [];
    if (!S.adapter || !S.adapter.ready || !S.media) return;
    if (evs.every(isEcho)) { updatePlayBtn(); return; }
    S.leader = S.myId;
    const st = localState();
    S.lastState = Object.assign({}, st, { localAt: st.at });
    broadcast(st);
    updatePlayBtn();
  }, 150);
}
/** Наши кнопки управления: применить у себя и сразу разослать всем. */
function doControl(playing, time, force) {
  const a = S.adapter;
  if (!a || !a.ready || !S.media) return toast(t('not_ready'));
  S.localActionAt = Date.now();
  S.ignoreUntil = Date.now() + 1200;
  const d = a.duration && a.duration();
  if (d) time = Math.min(time, Math.max(0, d - 1));
  time = Math.max(0, time);
  applyTo(a, playing, time, a.rate(), 0.3);
  S.leader = S.myId;
  const st = { t: 'state', mid: S.media.id, playing, pos: time, rate: a.rate(), at: Date.now(), by: S.myId, force: !!force };
  S.lastState = Object.assign({}, st, { localAt: st.at });
  broadcast(st);
  setTimeout(updatePlayBtn, 300);
}

// Ведущий (тот, кто последним управлял) раз в 3 секунды присылает своё время — остальные подстраиваются.
setInterval(() => {
  if (!S.inRoom || !S.adapter || !S.adapter.ready || !S.media) return;
  if (!S.leader) {
    const ids = [S.myId];
    for (const p of S.peers.values()) if (p.greeted && !p.temp) ids.push(p.id);
    ids.sort();
    S.leader = ids[0];
  }
  if (S.leader === S.myId && S.adapter.playing()) broadcast(Object.assign(localState(), { hb: true }));
}, 3000);

function updatePlayBtn() {
  const a = S.adapter;
  setIcon($('#playBtn'), a && a.ready && a.playing() ? 'i-pause' : 'i-play');
}
function paintRange(el) {
  const max = Number(el.max) || 1;
  el.style.setProperty('--p', (Math.max(0, Math.min(1, Number(el.value) / max)) * 100).toFixed(2) + '%');
}
let seeking = false;
function updateTime() {
  const a = S.adapter, bar = $('#seekBar');
  if (!a || !a.ready) {
    $('#timeCur').textContent = '0:00'; $('#timeDur').textContent = '0:00';
    if (!seeking) { bar.max = 1000; bar.value = 0; paintRange(bar); }
    return;
  }
  const d = a.duration ? a.duration() : 0, cur = a.time();
  $('#timeCur').textContent = fmt(seeking ? Number(bar.value) : cur);
  $('#timeDur').textContent = d ? fmt(d) : '--:--';
  if (!seeking) {
    bar.max = d ? Math.floor(d) : 1000;
    bar.value = d ? Math.floor(cur) : 0;
    paintRange(bar);
  }
}
setInterval(() => { updateTime(); updatePlayBtn(); }, 500);

/* ================= ВХОД / ВЫХОД ================= */
function prepareName() {
  S.name = ($('#nameInput').value.trim() || t('guest')).slice(0, 24);
  store.set('name', S.name);
}
function setHomeBusy(busy, text) {
  $('#createBtn').disabled = busy;
  $('#joinBtn').disabled = busy;
  $('#homeStatus').textContent = text || '';
}
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (S.joinError) throw new Error(S.joinError);
    if (fn()) return;
    await sleep(100);
  }
  throw new Error(t('err_join'));
}
function errText(e) {
  if (!e) return t('err_generic');
  if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') return t('err_network');
  if (e.type === 'browser-incompatible') return t('err_incompatible');
  return e.message || String(e);
}

async function createRoom() {
  prepareName();
  setHomeBusy(true, t('creating'));
  try {
    await ensureLibs();
    await startLocalMedia();
    for (let i = 0; i < 5 && !S.peer; i++) {
      const code = randomCode();
      try { await openPeer(PREFIX + code); S.code = code; }
      catch (e) { if (!e || e.type !== 'unavailable-id') throw e; }
    }
    if (!S.peer) throw new Error(t('err_create'));
    S.isHost = true; S.roomId = S.myId; S.roomOwner = S.myId; S.joined = true;
    enterRoom();
    sysMsg(t('room_created_msg'));
  } catch (e) {
    cleanup();
    setHomeBusy(false, errText(e));
    return;
  }
  setHomeBusy(false, '');
}

async function joinRoom() {
  const code = $('#codeInput').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) { $('#homeStatus').textContent = t('enter_code'); return; }
  prepareName();
  setHomeBusy(true, t('connecting'));
  try {
    await ensureLibs();
    await startLocalMedia();
    await openPeer(null);
    S.code = code; S.roomId = PREFIX + code; S.roomOwner = S.roomId;
    S.isHost = false; S.joined = false; S.joinError = null;
    const c = S.peer.connect(S.roomId, { reliable: true, metadata: { name: S.name } });
    setupConn(c);
    await waitFor(() => S.joined, 20000);
    store.set('lastCode', code);
    enterRoom();
  } catch (e) {
    cleanup();
    setHomeBusy(false, errText(e));
    return;
  }
  setHomeBusy(false, '');
}

function enterRoom() {
  S.inRoom = true;
  S.joinedAt = Date.now();
  $('#home').classList.add('hidden');
  $('#room').classList.remove('hidden');
  $('#codeText').textContent = S.code;
  if (!S.media) showPlaceholder('ph_empty', false);
  renderLocalTile();
  for (const pe of S.peers.values()) if (pe.greeted) ensureTile(pe);
  updatePeople(); updateCallBar();
  if (NATIVE) NATIVE.keepScreenOn(true);
  setTimeout(reportRect, 100);
}

function cleanup() {
  S.inRoom = false;
  for (const pe of [...S.peers.values()]) dropPeer(pe.id, true);
  try { if (S.peer) S.peer.destroy(); } catch (e) {}
  try { if (S.lobby) S.lobby.destroy(); } catch (e) {}
  S.peer = null; S.lobby = null; S.myId = null; S.roomId = null; S.roomOwner = null;
  destroyAdapter();
  S.media = null; S.lastState = null; S.leader = null;
  if (S.local) S.local.getTracks().forEach((t) => t.stop());
  S.local = null; S.noCam = false; S.camOn = true; S.micOn = true;
  S.inRoom = false; S.joined = false; S.joinError = null;
}
function leaveRoom() {
  broadcast({ t: 'bye' });
  setTimeout(() => {
    cleanup();
    $('#tiles').innerHTML = '';
    $('#chatLog').innerHTML = `<div id="chatEmpty" class="empty" data-i18n="chat_empty">${esc(t('chat_empty'))}</div>`;
    setTheater(false);
    $('#room').classList.add('hidden');
    $('#home').classList.remove('hidden');
    if (NATIVE) { NATIVE.keepScreenOn(false); NATIVE.setSiteVisible(false); }
  }, 250);
}

function setTheater(on) {
  S.theater = on;
  document.body.classList.toggle('theater', on);
  if (NATIVE) NATIVE.setLandscape(on);
  setTimeout(reportRect, 150);
  setTimeout(reportRect, 700);
}

function shareCode() {
  const text = t('share_text', { code: S.code });
  if (NATIVE) NATIVE.share(text);
  else if (navigator.share) navigator.share({ text }).catch(() => {});
  else if (navigator.clipboard) navigator.clipboard.writeText(S.code).then(() => toast(t('code_copied')));
}

/* ================= ИНТРО и КРАТКАЯ ИНСТРУКЦИЯ ================= */
const HEART_PATH = 'M12 20.5s-7.5-4.6-9.2-9.4C1.6 7.6 4 4.5 7.3 4.5c2 0 3.6 1.1 4.7 2.7 1.1-1.6 2.7-2.7 4.7-2.7 3.3 0 5.7 3.1 4.5 6.6-1.7 4.8-9.2 9.4-9.2 9.4z';
const HEART_COLORS = ['#ffffff', '#ffd1e3', '#ff9ac0', '#ff6c9f', '#f04d86', '#d9a6ff'];
function spawnHearts() {
  const box = $('#hearts');
  box.innerHTML = '';
  const rnd = (a, b) => a + Math.random() * (b - a);
  for (let i = 0; i < 26; i++) {
    const h = document.createElement('div');
    h.className = 'heart-fly';
    const size = rnd(12, 38);
    h.style.left = rnd(-2, 98) + '%';
    h.style.width = h.style.height = size + 'px';
    h.style.animationDuration = rnd(5, 10) + 's';
    h.style.animationDelay = rnd(-8, 1.5) + 's';
    h.style.setProperty('--o', rnd(0.45, 0.95).toFixed(2));
    const col = HEART_COLORS[Math.floor(Math.random() * HEART_COLORS.length)];
    h.innerHTML = `<svg viewBox="0 0 24 24" style="animation-duration:${rnd(1.6, 3.2).toFixed(1)}s"><path d="${HEART_PATH}" fill="${col}"/></svg>`;
    box.appendChild(h);
  }
  for (let i = 0; i < 30; i++) {
    const s = document.createElement('i');
    s.className = 'twinkle';
    s.style.left = rnd(0, 100) + '%';
    s.style.top = rnd(0, 100) + '%';
    s.style.animationDelay = rnd(0, 2.4) + 's';
    box.appendChild(s);
  }
}
function showIntro(done) {
  const el = $('#intro');
  el.classList.remove('hidden', 'out');
  spawnHearts();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    el.classList.add('out');
    setTimeout(() => { el.classList.add('hidden'); $('#hearts').innerHTML = ''; if (done) done(); }, 700);
  };
  el.onclick = finish;
  setTimeout(finish, 4300);
}

let guideIndex = 0, guideScrollT = null;
function guideCount() { return $('#guideSlides').children.length; }
function updateGuideButton() {
  $('#guideNext').textContent = guideIndex >= guideCount() - 1 ? t('start') : t('next');
}
function syncGuideDots() {
  const box = $('#guideSlides');
  guideIndex = Math.round(box.scrollLeft / Math.max(1, box.clientWidth));
  document.querySelectorAll('#guideDots i').forEach((d, i) => d.classList.toggle('on', i === guideIndex));
  updateGuideButton();
}
function openGuide() {
  $('#guide').classList.remove('hidden');
  const box = $('#guideSlides');
  box.scrollLeft = 0;
  guideIndex = 0;
  syncGuideDots();
}
function closeGuide() {
  $('#guide').classList.add('hidden');
  store.set('guideSeen', '1');
}
function guideNext() {
  if (guideIndex >= guideCount() - 1) return closeGuide();
  const box = $('#guideSlides');
  box.scrollTo({ left: (guideIndex + 1) * box.clientWidth, behavior: 'smooth' });
}

/* ================= связь с Android ================= */
window.WTNative = {
  onSite(json) {
    let m;
    try { m = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { return; }
    if (S.adapter && S.adapter.kind === 'site' && S.adapter.onSite) S.adapter.onSite(m);
  },
  onBack() {
    if (S.theater) { setTheater(false); return true; }
    if (S.inRoom) {
      if (window.confirm(t('confirm_leave'))) leaveRoom();
      return true;
    }
    return false;
  },
  onResume() { setTimeout(reportRect, 200); },
};

/* ================= UI ================= */
function refreshLangDynamic() {
  if (S.ph && !$('#placeholder').classList.contains('hidden')) showPlaceholder(S.ph.key, S.ph.withPick, S.ph.vars);
  if ($('#tile-me')) renderLocalTile();
  for (const pe of S.peers.values()) updateTile(pe);
  if (!$('#siteHole').classList.contains('hidden')) $('#siteHoleText').textContent = t('page_loading');
  const empty = $('#chatEmpty');
  if (empty) empty.textContent = t('chat_empty');
  updatePeople();
  updateGuideButton();
}
function updateNameAvatar() {
  const v = $('#nameInput').value.trim();
  $('#nameAvatar').textContent = v ? initial(v) : '?';
}

function bindUI() {
  applyLang();
  document.querySelectorAll('[data-lang]').forEach((b) => {
    b.onclick = () => { applyLang(b.dataset.lang); refreshLangDynamic(); };
  });
  $('#nameInput').value = store.get('name', '');
  updateNameAvatar();
  $('#nameInput').addEventListener('input', updateNameAvatar);
  $('#codeInput').value = '';
  $('#turnUrl').value = store.get('turnUrl', '');
  $('#turnUser').value = store.get('turnUser', '');
  $('#turnPass').value = store.get('turnPass', '');
  $('#camQuality').value = store.get('camQuality', 'mid');

  $('#createBtn').onclick = createRoom;
  $('#createBtn2').onclick = createRoom;
  $('#helpBtn').onclick = openGuide;
  $('#howLink').onclick = openGuide;
  $('#settingsBtn').onclick = () => {
    const d = $('#settings');
    d.open = true;
    d.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('#guideNext').onclick = guideNext;
  $('#guideSkip').onclick = closeGuide;
  $('#guideSlides').addEventListener('scroll', () => {
    clearTimeout(guideScrollT);
    guideScrollT = setTimeout(syncGuideDots, 60);
  }, { passive: true });
  $('#joinBtn').onclick = joinRoom;
  $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  $('#saveSettings').onclick = () => {
    store.set('turnUrl', $('#turnUrl').value.trim());
    store.set('turnUser', $('#turnUser').value.trim());
    store.set('turnPass', $('#turnPass').value.trim());
    store.set('camQuality', $('#camQuality').value);
    toast(t('saved'));
  };

  $('#loadBtn').onclick = userLoad;
  $('#urlInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') userLoad(); });
  $('#pasteBtn').onclick = async () => {
    try {
      const t = NATIVE && NATIVE.clipboardText ? NATIVE.clipboardText() : await navigator.clipboard.readText();
      if (t) { $('#urlInput').value = t.trim(); userLoad(); } else toast(t('clipboard_empty'));
    } catch (e) { toast(t('paste_manually')); }
  };
  $('#fileBtn').onclick = () => { S.pickMode = 'new'; $('#filePick').value = ''; $('#filePick').click(); };
  $('#phPick').onclick = () => { S.pickMode = 'match'; $('#filePick').value = ''; $('#filePick').click(); };
  $('#filePick').addEventListener('change', (e) => onFilePicked(e.target.files && e.target.files[0]));

  $('#siteBack').onclick = () => NATIVE && NATIVE.siteBack();
  $('#siteReload').onclick = () => NATIVE && NATIVE.siteReload();
  $('#sharePage').onclick = () => {
    const url = NATIVE ? NATIVE.getSiteUrl() : '';
    if (!url || !/^https?:/i.test(url)) return toast(t('page_not_loaded'));
    // У себя страница уже открыта — просто отправляем её остальным.
    const media = { id: newId(), url, by: S.name };
    S.media = media; S.lastState = null; S.leader = S.myId;
    $('#urlInput').value = url;
    broadcast({ t: 'media', media, state: readyState() });
    toast(t('page_sent'));
  };

  $('#playBtn').onclick = () => { const a = S.adapter; if (a && a.ready) doControl(!a.playing(), a.time()); };
  $('#back10').onclick = () => { const a = S.adapter; if (a && a.ready) doControl(a.playing(), a.time() - 10); };
  $('#fwd10').onclick = () => { const a = S.adapter; if (a && a.ready) doControl(a.playing(), a.time() + 10); };
  $('#syncBtn').onclick = () => {
    const a = S.adapter;
    if (!a || !a.ready) return toast(t('not_ready'));
    doControl(a.playing(), a.time(), true);
    toast(t('synced_all'));
  };

  $('#micBtn').onclick = toggleMic;
  $('#camBtn').onclick = toggleCam;
  $('#flipBtn').onclick = flipCam;
  $('#movieVol').addEventListener('input', () => { paintRange($('#movieVol')); $('#movieVolPct').textContent = $('#movieVol').value; if (S.adapter && S.adapter.ready) S.adapter.setVolume(movieVolume()); });
  $('#chatVol').addEventListener('input', () => {
    paintRange($('#chatVol'));
    $('#chatVolPct').textContent = $('#chatVol').value;
    for (const pe of S.peers.values()) if (pe.tile) pe.tile.querySelector('video').volume = chatVolume();
  });

  paintRange($('#movieVol')); paintRange($('#chatVol'));
  const bar = $('#seekBar');
  bar.addEventListener('input', () => {
    seeking = true;
    paintRange(bar);
    $('#timeCur').textContent = fmt(Number(bar.value));
  });
  bar.addEventListener('change', () => {
    const a = S.adapter;
    seeking = false;
    if (a && a.ready && a.duration && a.duration()) doControl(a.playing(), Number(bar.value));
    else updateTime();
  });

  $('#chatSend').onclick = sendChat;
  $('#chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

  $('#codeChip').onclick = shareCode;
  $('#theaterBtn').onclick = () => setTheater(!S.theater);
  $('#leaveBtn').onclick = () => { if (window.confirm(t('confirm_leave'))) leaveRoom(); };

  if (window.ResizeObserver) new ResizeObserver(reportRect).observe($('#stage'));
  window.addEventListener('resize', () => setTimeout(reportRect, 120));
  $('#side').addEventListener('scroll', reportRect, { passive: true });
}

bindUI();
// Каждый запуск — интро; при первом запуске после него — краткая инструкция.
showIntro(() => { if (store.get('guideSeen', '') !== '1') openGuide(); });

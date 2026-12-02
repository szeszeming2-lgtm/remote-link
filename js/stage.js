// "Screen": the full-screen view that other devices can control.
//
// It shows live screens/cameras from linked devices, and photos, videos, music, YouTube
// and messages that a linked device sends here. Linked devices can press play/pause,
// skip, change the volume, go to the next photo, point at things, and ask for full screen.
import { me } from './store.js';
import { peerOf, onlinePeers, onMsg } from './net.js';
import { incoming, outgoing, stopWatching, sendPointer } from './media.js';
import { h, $, emit, on, clamp, fmtTime } from './util.js';
import { icon } from './icons.js';

let root, mainEl, gridEl, stripEl, idleEl, ptrLayer, bar, fsAsk, drawer, titleEl, soundBtn, pointBtn, gridBtn, fsBtn, closeBtn, clockEl, chipsEl;
let item = null; // what a remote sent: { kind, name, url, from, vid, start, text }
let itemEl = null, mediaEl = null, yt = null;
const album = [];
let idx = -1;
let focus = null; // 'item' | tile key
let grid = false, pointing = false;
const tiles = new Map(); // key -> { key, wrap, video, label, ptrs, self }
const controllers = new Set();
const stagePtrs = new Map();
let calmT = 0, statusT = 0, wake = null, drawerRender = null, idleRender = null, idleLinkEl = null;

export const isOpen = () => !!root && !root.hidden;
export const setDrawerRenderer = (fn) => { drawerRender = fn; };
export const setIdleRenderer = (fn) => { idleRender = fn; };

// ---------------------------------------------------------------- full screen
export const fsSupported = () => !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
export const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement) || document.body.classList.contains('immersive');
export async function enterFs() {
  const el = document.documentElement;
  try {
    if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else document.body.classList.add('immersive');
  } catch { document.body.classList.add('immersive'); }
  fsAsk && (fsAsk.hidden = true);
  syncBar(); sendStatus();
}
export function exitFs() {
  document.body.classList.remove('immersive');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (document.webkitFullscreenElement) document.webkitExitFullscreen?.();
  syncBar(); sendStatus();
}
const toggleFs = () => (isFs() ? exitFs() : enterFs());
for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(ev, () => { syncBar(); sendStatus(); emit('fs'); });

// ---------------------------------------------------------------- build
function build() {
  if (root) return;
  const ib = (name, label, fn, cls = '') => h('button', { class: 'st-btn ' + cls, 'aria-label': label, title: label, onclick: (e) => { e.stopPropagation(); fn(); }, svg: icon(name) });
  titleEl = h('div', { class: 'st-title' });
  soundBtn = ib('volume', 'Sound on/off', () => { if (mediaEl) { mediaEl.muted = !mediaEl.muted; if (!mediaEl.muted) mediaEl.play?.().catch(() => {}); } else toggleTileSound(); syncBar(); sendStatus(); });
  pointBtn = ib('pointer', 'Point at their screen', () => { pointing = !pointing; syncBar(); });
  gridBtn = ib('grid', 'Show all side by side', () => { grid = !grid; layout(); });
  closeBtn = ib('x', 'Close this', () => closeFocused());
  fsBtn = ib('expand', 'Full screen', toggleFs);
  bar = h('div', { class: 'st-bar' },
    ib('back', 'Back', () => { exitFs(); history.length > 1 && location.hash === '#/screen' ? history.back() : (location.hash = '#/'); }),
    titleEl, h('div', { class: 'st-sp' }),
    soundBtn, pointBtn, gridBtn,
    ib('devices', 'Devices', () => openDrawer()),
    closeBtn, fsBtn);
  mainEl = h('div', { class: 'st-main' });
  gridEl = h('div', { class: 'st-grid' });
  stripEl = h('div', { class: 'st-strip' });
  clockEl = h('div', { class: 'st-clock' });
  chipsEl = h('div', { class: 'st-chips' });
  idleEl = h('div', { class: 'st-idle' },
    clockEl,
    h('div', { class: 'st-me' }, 'This is ', h('b', { class: 'st-myname' }), '’s screen'),
    h('p', null, 'Photos, videos, YouTube, messages and live screens from your linked devices show up here. They can control it like a remote.'),
    chipsEl,
    h('div', { class: 'st-idle-btns' },
      h('button', { class: 'btn pri st-idle-fs', onclick: (e) => { e.stopPropagation(); enterFs(); }, svg: icon('expand') }, 'Full screen'),
      h('button', { class: 'btn', onclick: (e) => { e.stopPropagation(); openDrawer(); }, svg: icon('devices') }, 'Devices')),
    (idleLinkEl = h('div', { class: 'st-link' })));
  ptrLayer = h('div', { class: 'st-ptrs' });
  fsAsk = h('button', { class: 'st-fsask', hidden: true, onclick: (e) => { e.stopPropagation(); enterFs(); } },
    h('span', { svg: icon('expand') }), h('b', null, 'Tap to go full screen'), h('small', { class: 'st-fsask-who' }));
  drawer = h('div', { class: 'st-drawer', hidden: true, onclick: (e) => { if (e.target === drawer) drawer.hidden = true; } },
    h('div', { class: 'st-drawer-in' },
      h('div', { class: 'st-drawer-top' }, h('b', null, 'Devices'), h('button', { class: 'st-btn', 'aria-label': 'Close', onclick: () => (drawer.hidden = true), svg: icon('x') })),
      h('div', { class: 'st-drawer-body' })));
  root = h('div', { id: 'stage', class: 'stage', hidden: true }, mainEl, gridEl, stripEl, idleEl, ptrLayer, bar, fsAsk, drawer);
  root.addEventListener('pointermove', wakeBar);
  root.addEventListener('pointerdown', wakeBar);
  document.body.append(root);
  addEventListener('resize', () => { for (const t of tiles.values()) placePtrs(t); });
  setInterval(tickClock, 10000);
  tickClock();
  document.addEventListener('keydown', onKey);
}

function onKey(e) {
  if (!isOpen() || e.target.closest?.('input,textarea')) return;
  if (e.key === 'f' || e.key === 'F') toggleFs();
  else if (e.key === 'g' || e.key === 'G') { grid = !grid; layout(); }
  else if (e.key === ' ') { e.preventDefault(); command('toggle'); }
  else if (e.key === 'ArrowRight') command(isMedia() ? 'skip' : 'next', 10);
  else if (e.key === 'ArrowLeft') command(isMedia() ? 'skip' : 'prev', -10);
  else if (e.key === 'Escape' && drawer && !drawer.hidden) drawer.hidden = true;
}

function tickClock() {
  if (!clockEl) return;
  clockEl.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const n = $('.st-myname', root);
  if (n) n.textContent = me.name;
  chipsEl.replaceChildren(...onlinePeers().map((p) => h('span', { class: 'chip' }, h('i', { class: 'dot on' }), p.info.name)));
  if (!onlinePeers().length) chipsEl.append(h('span', { class: 'chip mute' }, 'No linked devices online yet'));
  if (idleRender && idleLinkEl && !idleEl.hidden) idleRender(idleLinkEl);
}

function wakeBar() {
  root.classList.remove('calm');
  clearTimeout(calmT);
  if (focus || isFs()) calmT = setTimeout(() => root.classList.add('calm'), 3200);
}

function openDrawer() {
  drawer.hidden = false;
  const body = $('.st-drawer-body', drawer);
  if (drawerRender) drawerRender(body);
}
export function refreshDrawer() { if (drawer && !drawer.hidden && drawerRender) drawerRender($('.st-drawer-body', drawer)); }

// ---------------------------------------------------------------- open / close
export function open() {
  build();
  root.hidden = false;
  document.body.classList.add('on-stage');
  syncTiles();
  layout();
  tickClock();
  wakeBar();
  keepAwake();
  sendStatus();
}
export function close() {
  if (!root || root.hidden) return;
  root.hidden = true;
  drawer.hidden = true;
  document.body.classList.remove('on-stage');
  for (const [k, t] of tiles) if (t.self) { t.wrap.remove(); tiles.delete(k); }
  wake?.release?.().catch(() => {}); wake = null;
  sendStatus();
}
async function keepAwake() {
  try { if (!wake && 'wakeLock' in navigator && !document.hidden) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && isOpen()) keepAwake(); });

const showStage = () => { if (location.hash !== '#/screen') location.hash = '#/screen'; else open(); };

// ---------------------------------------------------------------- live tiles
function makeTile(key, it, self) {
  const video = h('video', { autoplay: true, playsInline: true, muted: true });
  video.setAttribute('playsinline', '');
  const ptrs = h('div', { class: 'tile-ptrs' });
  const label = h('div', { class: 'tile-label' });
  const waitEl = h('div', { class: 'tile-wait' }, 'Connecting…');
  const wrap = h('div', { class: 'tile', 'data-key': key }, video, waitEl, ptrs, label);
  const t = { key, wrap, video, label, ptrs, waitEl, self, marks: new Map() };
  wrap.addEventListener('click', (e) => { if (focus !== key || grid) { e.stopPropagation(); focus = key; grid = false; layout(); } });
  wrap.addEventListener('pointermove', (e) => pointAt(t, e, false));
  wrap.addEventListener('pointerdown', (e) => pointAt(t, e, true));
  video.addEventListener('loadedmetadata', () => placePtrs(t));
  video.addEventListener('resize', () => placePtrs(t));
  tiles.set(key, t);
  updateTile(t, it);
  return t;
}
function updateTile(t, it) {
  const stream = it.stream;
  if (stream && t.video.srcObject !== stream) { t.video.srcObject = stream; t.video.play().catch(() => {}); }
  t.waitEl.hidden = !!stream;
  t.label.textContent = t.self ? `You · your ${it.kind}` : `${it.name} · ${it.kind}`;
  t.wrap.style.setProperty('--c', it.color || '#5b8cff');
}
function syncTiles() {
  if (!root) return;
  const want = new Map();
  for (const [k, it] of incoming) want.set(k, { it, self: false });
  if (isOpen()) for (const sh of outgoing.values()) want.set('self:' + sh.sid, { it: { kind: sh.kind, stream: sh.stream, name: me.name, color: me.color }, self: true });
  for (const [k, t] of tiles) if (!want.has(k)) { t.wrap.remove(); tiles.delete(k); if (focus === k) focus = null; }
  for (const [k, { it, self }] of want) {
    const t = tiles.get(k);
    if (t) updateTile(t, it); else makeTile(k, it, self);
  }
}

function contentRect(t) {
  const r = t.video.getBoundingClientRect();
  const vw = t.video.videoWidth || 16, vh = t.video.videoHeight || 9;
  const s = Math.min(r.width / vw, r.height / vh);
  const w = vw * s, hh = vh * s;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - hh) / 2, width: w, height: hh, ox: (r.width - w) / 2, oy: (r.height - hh) / 2 };
}
let lastPtr = 0;
function pointAt(t, e, down) {
  if (!pointing || t.self || focus !== t.key || grid) return;
  const now = Date.now();
  if (!down && now - lastPtr < 33) return;
  lastPtr = now;
  const r = contentRect(t);
  const x = clamp((e.clientX - r.left) / r.width, 0, 1), y = clamp((e.clientY - r.top) / r.height, 0, 1);
  sendPointer(t.key, x, y, down);
  mark(t, { id: me.id, name: 'You', color: me.color, x, y, down });
}
function mark(t, p) {
  let m = t.marks.get(p.id);
  if (!m) {
    m = { el: h('div', { class: 'ptr' }, h('span')) };
    t.marks.set(p.id, m);
    t.ptrs.append(m.el);
  }
  m.el.style.setProperty('--c', p.color);
  m.el.firstChild.textContent = p.name;
  Object.assign(m, { x: p.x, y: p.y });
  placeMark(t, m);
  m.el.classList.remove('gone');
  if (p.down) { m.el.classList.remove('click'); void m.el.offsetWidth; m.el.classList.add('click'); }
  clearTimeout(m.hide);
  m.hide = setTimeout(() => m.el.classList.add('gone'), 3500);
}
function placeMark(t, m) {
  const r = contentRect(t);
  m.el.style.left = r.ox + m.x * r.width + 'px';
  m.el.style.top = r.oy + m.y * r.height + 'px';
}
function placePtrs(t) { for (const m of t.marks.values()) placeMark(t, m); }

function toggleTileSound() {
  const t = tiles.get(focus);
  if (!t) return;
  t.video.muted = !t.video.muted;
  if (!t.video.muted) t.video.play().catch(() => {});
}

// ---------------------------------------------------------------- items sent by a remote
const isMedia = () => !!mediaEl || item?.kind === 'youtube';

function clearItem() {
  if (yt) { removeEventListener('message', yt.onmsg); yt = null; }
  itemEl?.remove();
  itemEl = null; mediaEl = null; item = null;
}

function showItem(it) {
  build();
  clearItem();
  item = it;
  if (it.kind === 'image') itemEl = h('img', { class: 'st-item', src: it.url, alt: it.name });
  else if (it.kind === 'video' || it.kind === 'audio') {
    mediaEl = h(it.kind, { class: 'st-item', src: it.url, playsInline: true, controls: false });
    mediaEl.setAttribute('playsinline', '');
    for (const ev of ['play', 'pause', 'volumechange', 'loadedmetadata', 'ended']) mediaEl.addEventListener(ev, () => { syncBar(); sendStatus(); });
    mediaEl.addEventListener('click', (e) => { e.stopPropagation(); command('toggle'); });
    if (it.kind === 'audio') itemEl = h('div', { class: 'st-audio' }, h('div', { class: 'st-audio-ic', svg: icon('music') }), h('b', null, it.name), mediaEl);
    else itemEl = mediaEl;
    const p = mediaEl.play();
    p?.catch(() => { mediaEl.muted = true; mediaEl.play().catch(() => {}); syncBar(); sendStatus(); });
  } else if (it.kind === 'youtube') {
    const src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(it.vid)}?enablejsapi=1&autoplay=1&playsinline=1&rel=0&start=${Math.max(0, it.start | 0)}&origin=${encodeURIComponent(location.origin)}`;
    const frame = h('iframe', { class: 'st-item st-yt', src, allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen', title: 'YouTube video', referrerpolicy: 'strict-origin-when-cross-origin' });
    itemEl = frame;
    yt = { frame, time: 0, dur: 0, state: -1, vol: 100, muted: false };
    yt.onmsg = (e) => {
      if (e.source !== frame.contentWindow) return;
      let d; try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (d?.event === 'infoDelivery' && d.info) {
        const i = d.info;
        if (i.currentTime != null) yt.time = i.currentTime;
        if (i.duration) yt.dur = i.duration;
        if (i.playerState != null) yt.state = i.playerState;
        if (i.volume != null) yt.vol = i.volume;
        if (i.muted != null) yt.muted = i.muted;
        sendStatusSoon();
      }
    };
    addEventListener('message', yt.onmsg);
    frame.addEventListener('load', () => {
      const ping = () => frame.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), '*');
      ping(); setTimeout(ping, 600); setTimeout(ping, 1500);
    });
  } else if (it.kind === 'text') {
    const len = it.text.length;
    itemEl = h('div', { class: 'st-text', style: { fontSize: `clamp(22px, ${len < 40 ? 8 : len < 140 ? 5 : 3}vw, ${len < 40 ? 120 : 64}px)` } }, h('div', { class: 'st-text-from' }, `From ${it.from}`), h('p', null, it.text));
  }
  if (itemEl) itemEl.dataset.item = '1';
  focus = 'item';
  grid = false;
  showStage();
  layout();
  sendStatus();
}

function ytCmd(func, args = []) { yt?.frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), '*'); }

function showAlbum(i) {
  if (!album.length) return;
  idx = (i + album.length) % album.length;
  showItem(album[idx]);
}

function closeFocused() {
  if (focus === 'item') { clearItem(); focus = null; }
  else if (focus && tiles.has(focus)) {
    const t = tiles.get(focus);
    if (!t.self) stopWatching(focus);
    focus = null;
  }
  layout();
  sendStatus();
}

// ---------------------------------------------------------------- layout
function layout() {
  if (!root) return;
  syncTiles();
  if (focus === 'item' && !item) focus = null;
  if (focus && focus !== 'item' && !tiles.has(focus)) focus = null;
  if (!focus) focus = item ? 'item' : [...tiles.keys()].find((k) => !k.startsWith('self:')) || [...tiles.keys()][0] || null;
  const showGrid = grid && tiles.size > 1;
  root.classList.toggle('has-content', !!focus);
  root.classList.toggle('grid-on', showGrid);
  idleEl.hidden = !!focus;
  const mainKids = [], stripKids = [], gridKids = [];
  if (showGrid) {
    for (const t of tiles.values()) { t.wrap.classList.remove('thumb'); gridKids.push(t.wrap); }
    if (item && itemEl) stripKids.push(itemThumb());
  } else {
    if (focus === 'item' && itemEl) mainKids.push(itemEl);
    else if (item && itemEl) stripKids.push(itemThumb());
    for (const [k, t] of tiles) {
      t.wrap.classList.toggle('thumb', k !== focus);
      (k === focus ? mainKids : stripKids).push(t.wrap);
    }
  }
  mainEl.replaceChildren(...mainKids);
  gridEl.replaceChildren(...gridKids);
  stripEl.replaceChildren(...stripKids);
  for (const t of tiles.values()) { if (t.video.paused) t.video.play().catch(() => {}); placePtrs(t); }
  syncBar();
  wakeBar();
}
function itemThumb() {
  const label = item.kind === 'image' ? 'Photo' : item.kind === 'youtube' ? 'YouTube' : item.kind === 'text' ? 'Message' : item.kind === 'audio' ? 'Music' : 'Video';
  return h('button', { class: 'tile thumb item-thumb', onclick: (e) => { e.stopPropagation(); focus = 'item'; grid = false; layout(); } }, h('span', { svg: icon(item.kind === 'image' ? 'image' : item.kind === 'text' ? 'message' : 'play') }), h('div', { class: 'tile-label' }, `${label} from ${item.from}`));
}

function syncBar() {
  if (!root) return;
  const t = focus && focus !== 'item' ? tiles.get(focus) : null;
  titleEl.textContent = focus === 'item' && item ? `${item.name || ''}${item.from ? ' · from ' + item.from : ''}` : t ? t.label.textContent : `${me.name} · Screen`;
  const media = focus === 'item' && mediaEl;
  soundBtn.hidden = !(media || (t && !t.self && t.video.srcObject?.getAudioTracks().length));
  const muted = media ? mediaEl.muted : t ? t.video.muted : false;
  soundBtn.innerHTML = icon(muted ? 'mute' : 'volume');
  pointBtn.hidden = !(t && !t.self && !grid);
  pointBtn.classList.toggle('on', pointing);
  root.classList.toggle('pointing', pointing && !!t && !t.self);
  gridBtn.hidden = tiles.size < 2;
  gridBtn.classList.toggle('on', grid);
  closeBtn.hidden = !focus;
  fsBtn.innerHTML = icon(isFs() ? 'shrink' : 'expand');
  const idleFs = $('.st-idle-fs', root);
  if (idleFs) idleFs.hidden = isFs();
  fsBtn.title = isFs() ? 'Leave full screen' : 'Full screen';
}

// ---------------------------------------------------------------- remote control
function command(a, v, from) {
  build();
  switch (a) {
    case 'open': showStage(); break;
    case 'fs':
      showStage();
      if (!isFs()) { fsAsk.hidden = false; $('.st-fsask-who', fsAsk).textContent = from ? `${from.info.name} asked for full screen` : ''; }
      break;
    case 'unfs': exitFs(); break;
    case 'play': case 'pause': case 'toggle': {
      const play = a === 'play' || (a === 'toggle' && (mediaEl ? mediaEl.paused : yt ? yt.state !== 1 : false));
      if (mediaEl) play ? mediaEl.play().catch(() => { mediaEl.muted = true; mediaEl.play().catch(() => {}); }) : mediaEl.pause();
      else if (yt) { ytCmd(play ? 'playVideo' : 'pauseVideo'); yt.state = play ? 1 : 2; }
      break;
    }
    case 'skip': case 'seek': {
      const cur = mediaEl ? mediaEl.currentTime : yt ? yt.time : 0;
      const dur = mediaEl ? mediaEl.duration : yt ? yt.dur : 0;
      let to = a === 'skip' ? cur + (+v || 0) : +v || 0;
      to = clamp(to, 0, isFinite(dur) && dur > 0 ? dur - 0.2 : to);
      if (mediaEl) mediaEl.currentTime = to;
      else if (yt) { ytCmd('seekTo', [to, true]); yt.time = to; }
      break;
    }
    case 'vol': {
      const vol = clamp(+v, 0, 1);
      if (mediaEl) { mediaEl.volume = vol; mediaEl.muted = vol === 0; }
      else if (yt) { ytCmd('setVolume', [Math.round(vol * 100)]); ytCmd(vol ? 'unMute' : 'mute'); yt.vol = vol * 100; yt.muted = !vol; }
      else for (const t of tiles.values()) if (!t.self) { t.video.volume = vol; t.video.muted = vol === 0; }
      break;
    }
    case 'mute':
      if (mediaEl) { mediaEl.muted = !mediaEl.muted; if (!mediaEl.muted) mediaEl.play().catch(() => {}); }
      else if (yt) { ytCmd(yt.muted ? 'unMute' : 'mute'); yt.muted = !yt.muted; }
      else toggleTileSound();
      break;
    case 'next': if (album.length > 1) showAlbum(idx + 1); break;
    case 'prev': if (album.length > 1) showAlbum(idx - 1); break;
    case 'close': if (focus === 'item' || item) { focus = 'item'; closeFocused(); } break;
  }
  syncBar();
  sendStatusSoon();
}

export function status() {
  const s = { t: 'stage', open: isOpen(), fs: isFs(), item: item ? { kind: item.kind, name: item.name } : null, live: tiles.size, idx, count: album.length };
  if (mediaEl) Object.assign(s, { playing: !mediaEl.paused, time: mediaEl.currentTime || 0, dur: isFinite(mediaEl.duration) ? mediaEl.duration : 0, vol: mediaEl.volume, muted: mediaEl.muted });
  else if (yt) Object.assign(s, { playing: yt.state === 1, time: yt.time, dur: yt.dur, vol: yt.vol / 100, muted: yt.muted });
  return s;
}
function sendStatus() {
  if (!controllers.size) return;
  const s = status();
  for (const id of controllers) { const p = peerOf(id); if (p) p.send(s); else controllers.delete(id); }
}
function sendStatusSoon() { clearTimeout(statusT); statusT = setTimeout(sendStatus, 80); }
setInterval(() => { if (controllers.size && (mediaEl ? !mediaEl.paused : yt?.state === 1)) sendStatus(); }, 1000);

// Stage-wide pointers from remote touchpads.
on('stageptr', (p) => {
  build();
  let m = stagePtrs.get(p.id);
  if (!m) { m = h('div', { class: 'ptr big' }, h('span')); stagePtrs.set(p.id, m); ptrLayer.append(m); }
  if (p.hide) { m.classList.add('gone'); return; }
  m.style.setProperty('--c', p.color);
  m.firstChild.textContent = p.name;
  m.style.left = p.x * 100 + '%';
  m.style.top = p.y * 100 + '%';
  m.classList.remove('gone');
  if (p.down) { m.classList.remove('click'); void m.offsetWidth; m.classList.add('click'); }
  clearTimeout(m._t);
  m._t = setTimeout(() => m.classList.add('gone'), 4000);
});

// Pointers on live tiles (relayed by the sharer, or viewers pointing at our own share).
on('ptr', (p) => { const t = tiles.get(p.key); if (t) mark(t, p); });

on('incoming', (e) => {
  if (!root && !e?.added) return;
  build();
  const fresh = e?.added && !tiles.has(e.added.key);
  syncTiles();
  if (fresh) { focus = e.added.key; grid = false; showStage(); }
  layout();
  sendStatusSoon();
});
on('shares', () => { if (isOpen()) layout(); });
on('peer', () => { if (isOpen()) tickClock(); });
on('nearby', () => { if (isOpen()) { tickClock(); refreshDrawer(); } });
on('links', () => { if (isOpen()) tickClock(); });

on('stagefile', (it) => {
  const kind = it.mime.startsWith('image/') ? 'image' : it.mime.startsWith('video/') ? 'video' : it.mime.startsWith('audio/') ? 'audio' : null;
  if (!kind) { emit('gotfile', it); return; }
  const entry = { kind, name: it.name, url: it.url, from: it.from, peerId: it.peerId };
  album.push(entry);
  idx = album.length - 1;
  showItem(entry);
});

onMsg('show', (p, m) => {
  if (m.kind === 'youtube' && /^[\w-]{6,20}$/.test(m.vid || '')) showItem({ kind: 'youtube', vid: m.vid, start: +m.start || 0, name: 'YouTube', from: p.info.name });
  else if (m.kind === 'text' && m.text) showItem({ kind: 'text', text: String(m.text).slice(0, 600), name: 'Message', from: p.info.name });
});
onMsg('rc', (p, m) => command(String(m.a), m.v, p));
on('localshow', (it) => showItem(it));
onMsg('rcopen', (p) => { controllers.add(p.id); p.send(status()); });
onMsg('rcclose', (p) => controllers.delete(p.id));
onMsg('stage', (p, m) => emit('stagestatus', { id: p.id, s: m }));
// Health check a linked device can ask for (used when testing other browsers).
onMsg('dbg', async (p) => {
  const vids = [...document.querySelectorAll('#stage video')].map((v) => ({ w: v.videoWidth, t: +v.currentTime.toFixed(2), rs: v.readyState, paused: v.paused, muted: v.muted, live: !!v.srcObject }));
  const rtp = [];
  try { (await p.pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') rtp.push({ kind: r.kind, frames: r.framesDecoded, bytes: r.bytesReceived, w: r.frameWidth, codec: r.codecId }); }); } catch {}
  p.send({ t: 'dbgres', vids, rtp, sig: p.pc.signalingState, tx: p.pc.getTransceivers().map((t) => `${t.mid}:${t.currentDirection}`), ui: debugState() });
});
onMsg('dbgres', (p, m) => { window.__dbg = m; });
on('peerclosed', ({ peer }) => controllers.delete(peer.id));

/** Test hook: what the stage shows right now. */
export function debugState() {
  return { open: isOpen(), focus, grid, item: item && { kind: item.kind, name: item.name }, tiles: [...tiles.keys()], album: album.length, idx, fsAsk: fsAsk ? !fsAsk.hidden : false, media: mediaEl ? { paused: mediaEl.paused, time: mediaEl.currentTime, muted: mediaEl.muted, vol: mediaEl.volume } : null, controllers: [...controllers] };
}
export { command };

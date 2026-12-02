// Live screen and camera sharing between linked devices.
//
// A device can show its screen (or camera) to one or many linked devices at once, and a
// device can ask another to share. Sharing always needs a tap on the sharing device:
// browsers never let a page see the screen without the person choosing to.
import { peerOf, onMsg } from './net.js';
import { emit, on, isPhoneUA, clamp } from './util.js';

export const outgoing = new Map(); // sid -> { sid, stream, kind, viewers:Set, auto }
export const incoming = new Map(); // `${peerId}:${sid}` -> { key, peerId, sid, kind, name, stream }
const key = (peerId, sid) => `${peerId}:${sid}`;
export const FAKE = new URLSearchParams(location.search).has('fake') || localStorage.getItem('rl.test.fake') === '1';

export const canShareScreen = () => FAKE || (!!navigator.mediaDevices?.getDisplayMedia && !isPhoneUA() && !/iPad/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)));
export const canShareCamera = () => FAKE || !!navigator.mediaDevices?.getUserMedia;

// A moving test picture, used only by automated tests (?fake).
function fakeStream(kind) {
  const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
  const g = c.getContext('2d');
  let f = 0;
  const draw = () => {
    f++;
    g.fillStyle = kind === 'screen' ? '#16234a' : '#3a1d3f';
    g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#5b8cff';
    g.fillRect((f * 6) % 1280, 300, 120, 120);
    g.fillStyle = '#fff';
    g.font = 'bold 64px system-ui';
    g.fillText(`${kind} ${f}`, 60, 120);
  };
  draw();
  const s = c.captureStream(30);
  const t = setInterval(draw, 33);
  s.getVideoTracks()[0].addEventListener('ended', () => clearInterval(t));
  s._stopFake = () => clearInterval(t);
  return s;
}

export async function capture(kind) {
  if (FAKE) return fakeStream(kind);
  if (kind === 'screen') {
    if (!navigator.mediaDevices?.getDisplayMedia) throw Object.assign(new Error('This device can’t share its screen from a browser. Try “camera” instead.'), { code: 'noscreen' });
    return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } }, audio: true });
  }
  return navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
}

/** Start sharing to these devices. auto = stop by itself when nobody watches any more. */
export async function startShare(kind, ids, { auto = false } = {}) {
  let sh = [...outgoing.values()].find((s) => s.kind === kind);
  if (!sh) {
    const stream = await capture(kind);
    for (const t of stream.getVideoTracks()) t.contentHint = kind === 'screen' ? 'detail' : 'motion';
    sh = { sid: stream.id, stream, kind, viewers: new Set(), auto, startedAt: Date.now() };
    outgoing.set(sh.sid, sh);
    stream.getVideoTracks()[0]?.addEventListener('ended', () => stopShare(sh.sid));
  } else if (!auto) sh.auto = false;
  for (const id of ids) addViewer(sh, id);
  emit('shares');
  return sh;
}

export function addViewer(sh, id) {
  const p = peerOf(id);
  if (!p || sh.viewers.has(id)) return;
  sh.viewers.add(id);
  p.send({ t: 'share', sid: sh.sid, kind: sh.kind });
  p.addStream(sh.stream);
  emit('shares');
}
export function removeViewer(sh, id, tell = true) {
  if (!sh.viewers.delete(id)) return;
  const p = peerOf(id);
  if (p) { if (tell) p.send({ t: 'unshare', sid: sh.sid }); p.removeStream(sh.sid); }
  if (sh.auto && !sh.viewers.size) stopShare(sh.sid);
  emit('shares');
}
export function stopShare(sid) {
  const sh = outgoing.get(sid);
  if (!sh) return;
  outgoing.delete(sid);
  for (const id of sh.viewers) {
    const p = peerOf(id);
    if (p) { p.send({ t: 'unshare', sid }); p.removeStream(sid); }
  }
  sh.stream._stopFake?.();
  for (const t of sh.stream.getTracks()) t.stop();
  emit('shares');
}
export const stopAllShares = () => { for (const sid of [...outgoing.keys()]) stopShare(sid); };

/** Ask a linked device to share its screen or camera with us. */
export function askToWatch(id, kind = 'screen') {
  const p = peerOf(id);
  if (!p) return false;
  return p.send({ t: 'watch', kind });
}
/** We stop watching one of their shares. */
export function stopWatching(k) {
  const it = incoming.get(k);
  if (!it) return;
  incoming.delete(k);
  peerOf(it.peerId)?.send({ t: 'unwatch', sid: it.sid });
  emit('incoming');
}

// ---- pointers: everyone watching a share can point at it; the sharer passes it on
export function sendPointer(k, x, y, down) {
  const it = incoming.get(k);
  if (!it) return;
  peerOf(it.peerId)?.send({ t: 'ptr', sid: it.sid, x, y, down: !!down });
}

// ---------------------------------------------------------------- messages

onMsg('share', (p, m) => {
  if (typeof m.sid !== 'string') return;
  const k = key(p.id, m.sid);
  const it = incoming.get(k) || { key: k, peerId: p.id, sid: m.sid, stream: null };
  Object.assign(it, { kind: m.kind === 'camera' ? 'camera' : 'screen', name: p.info.name, color: p.info.color });
  incoming.set(k, it);
  emit('incoming', { added: it });
});
onMsg('unshare', (p, m) => {
  if (incoming.delete(key(p.id, m.sid))) emit('incoming');
});
onMsg('watch', (p, m) => emit('watchask', { peer: p, kind: m.kind === 'camera' ? 'camera' : 'screen' }));
onMsg('watchno', (p) => emit('toast', { text: `${p.info.name} didn’t share.` }));
onMsg('unwatch', (p, m) => { const sh = outgoing.get(m.sid); if (sh) removeViewer(sh, p.id, false); });
onMsg('ptr', (p, m) => {
  const x = clamp(+m.x || 0, 0, 1), y = clamp(+m.y || 0, 0, 1);
  if (m.stage) return emit('stageptr', { id: p.id, name: p.info.name, color: p.info.color, x, y, down: !!m.down, hide: !!m.hide });
  if (m.from) { // relayed by the sharer: someone else pointing at the share we watch
    const k = key(p.id, m.sid);
    if (incoming.has(k)) emit('ptr', { key: k, id: m.from, name: String(m.name || '').slice(0, 28), color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#fff', x, y, down: !!m.down });
    return;
  }
  const sh = outgoing.get(m.sid);
  if (!sh || !sh.viewers.has(p.id)) return;
  emit('ptr', { key: 'self:' + sh.sid, id: p.id, name: p.info.name, color: p.info.color, x, y, down: !!m.down });
  for (const v of sh.viewers) if (v !== p.id) peerOf(v)?.send({ t: 'ptr', sid: sh.sid, x, y, down: !!m.down, from: p.id, name: p.info.name, color: p.info.color });
});

on('track', ({ peer, stream }) => {
  if (!stream) return;
  const k = key(peer.id, stream.id);
  const it = incoming.get(k) || { key: k, peerId: peer.id, sid: stream.id, kind: 'screen', name: peer.info.name, color: peer.info.color };
  it.stream = stream;
  incoming.set(k, it);
  stream.onremovetrack = () => {
    if (!stream.getTracks().some((t) => t.readyState === 'live')) { if (incoming.delete(k)) emit('incoming'); }
  };
  emit('incoming', { added: it });
});

on('peerclosed', ({ peer }) => {
  let changed = false;
  for (const [k, it] of incoming) if (it.peerId === peer.id) { incoming.delete(k); changed = true; }
  if (changed) emit('incoming');
  for (const sh of outgoing.values()) if (sh.viewers.delete(peer.id)) { if (sh.auto && !sh.viewers.size) stopShare(sh.sid); emit('shares'); }
});

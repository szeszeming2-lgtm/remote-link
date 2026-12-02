// Finding devices on the same Wi-Fi with no typing.
//
// Devices on one Wi-Fi share the same internet address. Each device takes a numbered
// "spot" whose name comes from a scrambled form of that address, then says hello to the
// other spots. Whoever is there answers with its name. Nothing is linked until someone
// taps Link and the other device says yes.
//
// "Link with a code" works the same way across any network: the code is the spot name.
import { me, links } from './store.js';
import { Signal, payload, newCid } from './signal.js';
import { sig, dial } from './net.js';
import { emit, on, rid, sha256hex, cleanName } from './util.js';

const SLOTS = 8;
export const found = new Map(); // id -> { id, name, kind, color, seen }
export const state = { status: 'starting', keys: [] };
const nets = new Map(); // network hash -> { hash, sig, slot }
let codeSig = null, codeTimer = 0, started = false;
const codeWaits = new Map(); // code -> resolve

// Two ways to learn "which network am I on":
// 1. a STUN check (the same thing video calls use). iCloud Private Relay doesn't hide this one,
//    and on IPv6 Wi-Fi every device on the network shares the first half of its address.
// 2. asking api.ipify.org (a backup when STUN is blocked).
// Devices that share any of these find each other.
function stunAddrs(ms = 3500) {
  return new Promise((resolve) => {
    const out = new Set();
    let pc;
    try { pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] }); } catch { resolve([]); return; }
    let done = false;
    const finish = () => { if (done) return; done = true; try { pc.close(); } catch {} resolve([...out]); };
    pc.onicecandidate = (e) => {
      if (!e.candidate) return finish();
      const c = e.candidate;
      const parts = (c.candidate || '').split(' ');
      const type = c.type || parts[7];
      const addr = c.address || parts[4];
      if (type === 'srflx' && addr) out.add(addr);
    };
    pc.createDataChannel('probe');
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(finish);
    setTimeout(finish, ms);
  });
}
async function ipify() {
  for (const u of ['https://api.ipify.org?format=json', 'https://ipv4.icanhazip.com']) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(u, { cache: 'no-store', signal: ctl.signal });
      clearTimeout(t);
      const txt = (await r.text()).trim();
      const ip = txt.startsWith('{') ? JSON.parse(txt).ip : txt;
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
    } catch {}
  }
  return null;
}
function expand6(a) {
  a = String(a).split('%')[0].toLowerCase();
  if (!/^[0-9a-f:]+$/.test(a)) return null;
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const L = halves[0] ? halves[0].split(':') : [];
  const R = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  const g = R === null ? L : [...L, ...new Array(8 - L.length - R.length).fill('0'), ...R];
  if (g.length !== 8 || g.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return g.map((x) => x.replace(/^0+(?=.)/, ''));
}
/** A network "key" for an address: the whole IPv4 address, or the first half of an IPv6 one. */
export function keyOf(a) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) {
    const [x, y] = a.split('.').map(Number);
    if (x === 10 || x === 127 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y < 32) || (x === 100 && y >= 64 && y < 128)) return null;
    return 'v4:' + a;
  }
  const g = expand6(a);
  if (!g || /^(fe8|fe9|fea|feb|fc|fd)/.test(g[0].padStart(4, '0'))) return null;
  return 'v6:' + g.slice(0, 4).join(':');
}
async function networkKeys() {
  const test = localStorage.getItem('rl.test.ip');
  if (test) return ['v4:' + test];
  const [stun, ip] = await Promise.all([stunAddrs(), ipify()]);
  const keys = new Set();
  for (const a of stun) { const k = keyOf(a); if (k) keys.add(k); }
  if (ip) keys.add('v4:' + ip);
  return [...keys].sort().slice(0, 3);
}

export const debugKeys = () => networkKeys();
const lobbyId = (hash, n) => `rlnkl${hash}s${n}`;
const info = (extra) => ({ v: 1, name: me.name, kind: me.kind, color: me.color, ...extra });
const linked = (id) => links.some((l) => l.id === id);

export function start() {
  if (started) return;
  started = true;
  on('here', ({ src, meta }) => {
    if (meta.code && codeWaits.has(meta.code)) { codeWaits.get(meta.code)(src); codeWaits.delete(meta.code); }
    note(src, meta);
  });
  setInterval(() => { if (!document.hidden) scan(); }, 6000);
  setInterval(prune, 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { for (const n of nets.values()) n.sig?.wake(); scan(); } });
  addEventListener('online', refreshNets);
  on('net', (s) => { if (s === 'on') scan(); });
  refreshNets();
  setInterval(refreshNets, 120000);
}

async function refreshNets() {
  const keys = await networkKeys();
  state.keys = keys;
  if (!keys.length) {
    if (!nets.size) { state.status = 'noip'; emit('nearby'); }
    return;
  }
  const hashes = await Promise.all(keys.map(async (k) => (await sha256hex('remote-link|net|v2|' + k)).slice(0, 12)));
  let changed = false;
  for (const [h, n] of nets) if (!hashes.includes(h)) { n.sig?.stop(); nets.delete(h); changed = true; }
  for (const h of hashes) if (!nets.has(h)) { const n = { hash: h, sig: null, slot: -1 }; nets.set(h, n); claim(n, 0); changed = true; }
  if (changed) { found.clear(); emit('nearby'); }
}

function claim(n, k) {
  n.sig?.stop();
  n.sig = null;
  if (k >= SLOTS) { n.slot = -1; return; }
  const s = (n.sig = new Signal(lobbyId(n.hash, k), rid(12)).start());
  s.addEventListener('open', () => { n.slot = k; state.status = 'on'; emit('nearby'); scan(); });
  s.addEventListener('taken', () => { if (n.sig === s) claim(n, k + 1); });
  s.addEventListener('msg', (e) => onSpotMsg(e.detail));
}

/** Someone said hello to our spot (or code): note them and answer from our own id. */
function onSpotMsg({ type, src, payload: p }) {
  const meta = p.metadata || {};
  if (type !== 'OFFER' || meta.rl !== 'hello' || !src || src === me.id) return;
  note(src, meta);
  sig?.send('ANSWER', src, payload('ANSWER', p.connectionId || newCid(), info({ rl: 'here', code: meta.code || undefined })));
}

function note(id, meta) {
  if (!id || id === me.id || !/^rlnk[a-z0-9]{8,40}$/.test(id)) return;
  const was = found.get(id);
  found.set(id, { id, name: cleanName(meta.name), kind: String(meta.kind || 'laptop'), color: /^#[0-9a-f]{6}$/i.test(meta.color) ? meta.color : '#5b8cff', seen: Date.now() });
  if (!was || was.name !== meta.name || was.kind !== meta.kind) emit('nearby');
}

function prune() {
  let changed = false;
  for (const [id, d] of found) if (Date.now() - d.seen > 20000) { found.delete(id); changed = true; }
  if (changed) emit('nearby');
}

export function scan() {
  if (!sig?.open) return;
  for (const n of nets.values()) {
    for (let k = 0; k < SLOTS; k++) {
      if (k === n.slot) continue;
      sig.send('OFFER', lobbyId(n.hash, k), payload('OFFER', newCid(), info({ rl: 'hello' })));
    }
  }
}

/** Devices seen on this Wi-Fi that are not linked yet. */
export const unlinked = () => [...found.values()].filter((d) => !linked(d.id)).sort((a, b) => a.name.localeCompare(b.name));

// ---------------------------------------------------------------- codes (any network)

export function showCode(onCode) {
  stopCode();
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const s = (codeSig = new Signal('rlnkc' + code, rid(12)).start());
  s.addEventListener('taken', () => { if (codeSig === s) showCode(onCode); });
  s.addEventListener('open', () => onCode(code));
  s.addEventListener('msg', (e) => {
    const m = e.detail;
    if (m.payload?.metadata?.rl === 'hello') {
      m.payload.metadata.code = code;
      onSpotMsg(m);
      emit('codeused', { src: m.src });
    }
  });
  codeTimer = setTimeout(stopCode, 10 * 60 * 1000);
  return code;
}
export function stopCode() {
  clearTimeout(codeTimer);
  codeSig?.stop();
  codeSig = null;
}

/** Type someone's code: find their device, then ask it to link. Resolves the device id or null. */
export function useCode(code) {
  code = String(code).replace(/\D/g, '');
  return new Promise((resolve) => {
    if (code.length !== 6 || !sig?.open) return resolve(null);
    const t = setTimeout(() => { codeWaits.delete(code); resolve(null); }, 9000);
    codeWaits.set(code, (src) => { clearTimeout(t); dial(src, 'link'); resolve(src); });
    sig.send('OFFER', 'rlnkc' + code, payload('OFFER', newCid(), info({ rl: 'hello', code })));
  });
}

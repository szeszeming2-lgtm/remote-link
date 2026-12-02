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

const SLOTS = 12;
export const found = new Map(); // id -> { id, name, kind, color, seen }
export const state = { status: 'starting', slot: -1, hash: '' };
let lobby = null, codeSig = null, codeTimer = 0, ipTimer = 0, started = false;
const codeWaits = new Map(); // code -> resolve

async function publicIp() {
  const test = localStorage.getItem('rl.test.ip');
  if (test) return test;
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

const lobbyId = (n) => `rlnkl${state.hash}s${n}`;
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { lobby?.wake(); scan(); } });
  addEventListener('online', refreshIp);
  on('net', (s) => { if (s === 'on') scan(); });
  refreshIp();
  ipTimer = setInterval(refreshIp, 120000);
}

async function refreshIp() {
  const ip = await publicIp();
  if (!ip) {
    if (!state.hash) { state.status = 'noip'; emit('nearby'); }
    return;
  }
  const hash = (await sha256hex('remote-link|wifi|v1|' + ip)).slice(0, 12);
  if (hash === state.hash && lobby) return;
  state.hash = hash;
  found.clear();
  claim(0);
}

function claim(n) {
  lobby?.stop();
  lobby = null;
  if (n >= SLOTS) { state.status = 'full'; state.slot = -1; emit('nearby'); return; }
  const s = (lobby = new Signal(lobbyId(n), rid(12)).start());
  s.addEventListener('open', () => { state.slot = n; state.status = 'on'; emit('nearby'); scan(); });
  s.addEventListener('taken', () => { if (lobby === s) claim(n + 1); });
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
  if (!sig?.open || !state.hash) return;
  for (let n = 0; n < SLOTS; n++) {
    if (n === state.slot) continue;
    sig.send('OFFER', lobbyId(n), payload('OFFER', newCid(), info({ rl: 'hello' })));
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

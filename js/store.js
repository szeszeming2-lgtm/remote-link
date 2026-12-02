// What this device remembers: who it is, and the devices it is linked with (forever,
// until you unlink). Everything lives in this browser only; there is no account.
import { rid, emit, cleanName } from './util.js';

const K = { me: 'rl.me', links: 'rl.links', notes: 'rl.notes', set: 'rl.settings' };
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

export const COLORS = ['#5b8cff', '#ff6b9a', '#2fd49a', '#ffb547', '#b07cff', '#3fd0ff', '#ff7d4d', '#9be15d'];

export function detectKind() {
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua) || /Android.+Mobile/.test(ua)) return 'phone';
  if (/iPad/.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) || /Android/.test(ua)) return 'tablet';
  if (/SmartTV|SMART-TV|Tizen|Web0S|BRAVIA|AFT|CrKey|TV/.test(ua)) return 'tv';
  if (/Macintosh|Windows|CrOS|Linux/.test(ua)) return 'laptop';
  return 'desktop';
}
function defaultName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua))) return 'iPad';
  if (/Android.+Mobile/.test(ua)) return 'Android phone';
  if (/Android/.test(ua)) return 'Android tablet';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Computer';
}

function createMe() {
  const m = { id: 'rlnk' + rid(20), token: rid(12), name: defaultName(), kind: detectKind(), color: COLORS[Math.floor(Math.random() * COLORS.length)], created: Date.now() };
  save(K.me, m);
  return m;
}

export const me = load(K.me, null) || createMe();
export function setMe(patch) {
  if (patch.name != null) patch.name = cleanName(patch.name);
  Object.assign(me, patch);
  save(K.me, me);
  backup();
  emit('me', me);
}

/** Linked devices: { id, name, kind, color, key, since, lastSeen } */
export let links = load(K.links, []).filter((l) => l && l.id && l.key);
const saveLinks = () => { save(K.links, links); backup(); emit('links', links); };

// A second copy of who we are and our links in IndexedDB, which writes to disk right away.
// If the browser is force-quit just after linking, the quick copy may be lost but this one isn't.
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('remote-link', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function backup() {
  try {
    const db = await idb();
    const tx = db.transaction('kv', 'readwrite', { durability: 'strict' });
    tx.objectStore('kv').put({ me, links, at: Date.now() }, 'state');
    await new Promise((r) => { tx.oncomplete = tx.onerror = tx.onabort = r; });
    db.close();
  } catch {}
}
/** At start-up: bring back anything the quick copy lost. */
export async function restore() {
  try {
    const db = await idb();
    const tx = db.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').get('state');
    const saved = await new Promise((r) => { req.onsuccess = () => r(req.result); req.onerror = () => r(null); });
    db.close();
    if (!saved) { backup(); return; }
    let changed = false;
    if (saved.me?.id && saved.me.id !== me.id && saved.me.created <= me.created) { Object.assign(me, saved.me); save(K.me, me); changed = true; }
    if (saved.me?.id === me.id) {
      for (const l of saved.links || []) if (l?.id && l.key && !links.some((x) => x.id === l.id)) { links.push(l); changed = true; }
    }
    if (changed) { save(K.links, links); emit('links', links); emit('me', me); }
    backup();
  } catch {}
}
export const getLink = (id) => links.find((l) => l.id === id) || null;
export function addLink(l) { links = links.filter((x) => x.id !== l.id).concat([l]); saveLinks(); }
export function updateLink(id, patch) {
  const l = getLink(id);
  if (!l) return;
  Object.assign(l, patch);
  saveLinks();
}
export function removeLink(id) {
  const had = !!getLink(id);
  links = links.filter((l) => l.id !== id);
  saveLinks();
  return had;
}

export const settings = Object.assign({ sound: true }, load(K.set, {}));
export function setSetting(k, v) { settings[k] = v; save(K.set, settings); emit('settings', settings); }

/** Text notes people sent here (files stay in memory only). */
export let notes = load(K.notes, []);
export function addNote(n) { notes = [n, ...notes].slice(0, 60); save(K.notes, notes); }
export function removeNote(id) { notes = notes.filter((n) => n.id !== id); save(K.notes, notes); }

export function forgetEverything() {
  for (const k of Object.values(K)) localStorage.removeItem(k);
  try { indexedDB.deleteDatabase('remote-link'); } catch {}
}

// Ask the browser not to clear our storage on its own (keeps links "forever").
export async function askPersist() {
  try { return navigator.storage?.persist ? await navigator.storage.persist() : false; } catch { return false; }
}

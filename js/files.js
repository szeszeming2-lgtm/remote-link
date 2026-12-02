// Sending files and notes straight to a linked device (nothing goes through a server).
import { peerOf, onMsg } from './net.js';
import { addNote, notes, removeNote } from './store.js';
import { emit, on, rid, sleep } from './util.js';

export const transfers = new Map(); // fid -> { fid, dir, peerId, name, size, mime, done, status, purpose }
export const received = []; // files that arrived this session: { id, name, size, mime, blob, url, from, peerId, at }
const incomingNow = new Map(); // peerId -> transfer being received
const queues = new Map(); // peerId -> promise chain
let tick = 0;
const changed = (force) => { const n = Date.now(); if (force || n - tick > 120) { tick = n; emit('transfers'); } };

/** purpose: 'inbox' (just send) or 'stage' (show it on their screen when it arrives) */
export function sendFiles(peerId, files, purpose = 'inbox') {
  const list = [...files];
  for (const f of list) {
    const tr = { fid: rid(10), dir: 'out', peerId, name: f.name || 'file', size: f.size, mime: f.type || 'application/octet-stream', done: 0, status: 'waiting', purpose };
    transfers.set(tr.fid, tr);
    const prev = queues.get(peerId) || Promise.resolve();
    queues.set(peerId, prev.then(() => sendOne(tr, f)).catch(() => {}));
  }
  changed(true);
}

function waitLow(dc) {
  return new Promise((res) => {
    const done = () => { dc.removeEventListener('bufferedamountlow', done); clearInterval(t); res(); };
    dc.addEventListener('bufferedamountlow', done);
    const t = setInterval(() => { if (dc.bufferedAmount < dc.bufferedAmountLowThreshold || dc.readyState !== 'open') done(); }, 200);
  });
}

async function sendOne(tr, f) {
  const p = peerOf(tr.peerId);
  if (!p || p.file.readyState !== 'open') { tr.status = 'failed'; changed(true); return; }
  tr.status = 'sending';
  changed(true);
  const max = p.pc.sctp?.maxMessageSize || 65536;
  const chunk = Math.max(16384, Math.min(65536, max));
  p.file.send(JSON.stringify({ k: 'start', fid: tr.fid, name: tr.name, size: tr.size, mime: tr.mime, purpose: tr.purpose }));
  let off = 0;
  try {
    while (off < tr.size) {
      if (p.state === 'closed' || p.file.readyState !== 'open') throw new Error('lost');
      const block = await f.slice(off, Math.min(tr.size, off + chunk * 16)).arrayBuffer();
      for (let i = 0; i < block.byteLength; i += chunk) {
        if (p.file.bufferedAmount > 8 * 1024 * 1024) await waitLow(p.file);
        if (p.file.readyState !== 'open') throw new Error('lost');
        p.file.send(block.slice(i, i + chunk));
      }
      off += block.byteLength;
      tr.done = off;
      changed();
    }
    p.file.send(JSON.stringify({ k: 'end', fid: tr.fid }));
    while (p.file.bufferedAmount > 0 && p.file.readyState === 'open') await sleep(50);
    tr.status = 'sent';
  } catch {
    tr.status = 'failed';
  }
  changed(true);
}

on('filedata', ({ peer, data }) => {
  if (typeof data === 'string') {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.k === 'start') {
      const tr = { fid: String(m.fid), dir: 'in', peerId: peer.id, from: peer.info.name, name: String(m.name || 'file').slice(0, 120), size: +m.size || 0, mime: String(m.mime || 'application/octet-stream'), purpose: m.purpose === 'stage' ? 'stage' : 'inbox', done: 0, status: 'receiving', parts: [] };
      incomingNow.set(peer.id, tr);
      transfers.set(tr.fid, tr);
      changed(true);
    } else if (m.k === 'end') {
      const tr = incomingNow.get(peer.id);
      if (!tr || tr.fid !== m.fid) return;
      incomingNow.delete(peer.id);
      const blob = new Blob(tr.parts, { type: tr.mime });
      tr.parts = null;
      tr.status = 'got';
      const item = { id: tr.fid, name: tr.name, size: blob.size, mime: tr.mime, blob, url: URL.createObjectURL(blob), from: tr.from, peerId: peer.id, at: Date.now() };
      received.unshift(item);
      changed(true);
      emit('inbox');
      emit(tr.purpose === 'stage' ? 'stagefile' : 'gotfile', item);
    }
    return;
  }
  const tr = incomingNow.get(peer.id);
  if (!tr) return;
  tr.parts.push(data);
  tr.done += data.byteLength;
  changed();
});

on('peerclosed', ({ peer }) => {
  const tr = incomingNow.get(peer.id);
  if (tr) { tr.status = 'failed'; tr.parts = null; incomingNow.delete(peer.id); changed(true); }
});

// ---- short notes and links
export function sendNote(peerId, text) {
  const p = peerOf(peerId);
  text = String(text || '').trim().slice(0, 4000);
  if (!p || !text) return false;
  return p.send({ t: 'note', text });
}
onMsg('note', (p, m) => {
  const text = String(m.text || '').slice(0, 4000);
  if (!text) return;
  const n = { id: rid(10), text, from: p.info.name, peerId: p.id, at: Date.now() };
  addNote(n);
  emit('inbox');
  emit('gotnote', n);
});

export function deleteItem(id) {
  const i = received.findIndex((r) => r.id === id);
  if (i >= 0) { URL.revokeObjectURL(received[i].url); received.splice(i, 1); }
  removeNote(id);
  emit('inbox');
}
export const inboxCount = () => received.length + notes.length;

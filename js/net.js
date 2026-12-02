// Direct, encrypted connections between devices (WebRTC), linking, and staying linked.
//
// Linking: device A asks device B. Both screens show the same 4-digit code (made from the
// two ends of the encrypted connection, so a go-between would change it). When B says yes,
// B makes a secret key and gives it to A over that connection. From then on, every time the
// two meet they prove they still hold the key, so a stranger can't pretend to be one of them.
import { me, links, getLink, addLink, updateLink, removeLink } from './store.js';
import { Signal, payload, newCid } from './signal.js';
import { emit, on, rid, b64, hmacHex, sha256hex, cleanName } from './util.js';

const ICE = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ],
};

export let sig = null;
export const peers = new Map(); // device id -> Peer
const handlers = new Map(); // message type -> fn(peer, msg)
const cooldown = new Map(); // id -> time before which link requests are ignored
const sched = new Map(); // id -> { next, wait } redial timing

/** Other modules register what to do with their message types. */
export const onMsg = (t, fn) => handlers.set(t, fn);

export function status() {
  if (!sig) return 'off';
  if (sig.open) return 'on';
  return navigator.onLine === false ? 'nonet' : 'connecting';
}

/** A linked device that is connected and proved who it is, or null. */
export function peerOf(id) {
  const p = peers.get(id);
  return p && p.authed && p.state === 'online' ? p : null;
}
export const onlinePeers = () => [...peers.values()].filter((p) => p.authed && p.state === 'online');
export const isOnline = (id) => !!peerOf(id);

const fingerprints = (pc) => {
  const grab = (d) => (d?.sdp?.match(/a=fingerprint:\S+ (\S+)/) || [])[1] || '';
  return [grab(pc.localDescription), grab(pc.remoteDescription)].sort().join('|');
};

class Peer {
  constructor(id, { initiator, purpose, cid }) {
    this.id = id;
    this.initiator = initiator;
    this.purpose = purpose || 'auto';
    this.cid = cid || newCid();
    this.state = 'connecting';
    this.authed = false;
    this.polite = me.id > id;
    this.making = false; this.ignore = false; this.ready = false;
    this.pendingIce = [];
    this.senders = new Map();
    this.nonce = rid(24);
    this.lastHeard = Date.now();
    const l = getLink(id);
    this.info = { name: l?.name || 'Device', kind: l?.kind || 'laptop', color: l?.color || '#5b8cff' };

    const pc = (this.pc = new RTCPeerConnection(ICE));
    this.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0, ordered: true });
    this.file = pc.createDataChannel('file', { negotiated: true, id: 1, ordered: true });
    this.file.binaryType = 'arraybuffer';
    this.file.bufferedAmountLowThreshold = 1 << 20;

    pc.onicecandidate = (e) => {
      if (!e.candidate || this.state === 'closed') return;
      const c = e.candidate.toJSON();
      if (this.ready) this.send({ t: 'ice', c });
      else sig?.send('CANDIDATE', this.id, { candidate: c, type: 'data', connectionId: this.cid });
    };
    pc.onnegotiationneeded = () => this.renegotiate();
    pc.onconnectionstatechange = () => this.onPcState();
    pc.ontrack = (e) => emit('track', { peer: this, track: e.track, stream: e.streams[0] });
    this.ctl.onopen = () => this.onOpen();
    this.ctl.onclose = () => this.close('closed');
    this.ctl.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } this.onMessage(m); };
    this.file.onmessage = (e) => { if (this.authed) emit('filedata', { peer: this, data: e.data }); };
    this.timer = setTimeout(() => { if (!this.ready) this.close('timeout'); }, 25000);
  }

  // ---- first meeting, through the meeting server
  async offer() {
    await this.pc.setLocalDescription();
    const d = this.pc.localDescription;
    sig.send('OFFER', this.id, payload('OFFER', this.cid, { rl: 'rtc', v: 1, purpose: this.purpose }, { type: d.type, sdp: d.sdp }));
  }
  async answer(sdp) {
    await this.pc.setRemoteDescription(sdp);
    await this.flushIce();
    await this.pc.setLocalDescription();
    const d = this.pc.localDescription;
    sig.send('ANSWER', this.id, payload('ANSWER', this.cid, { rl: 'rtc', v: 1 }, { type: d.type, sdp: d.sdp }));
  }
  async onAnswer(sdp) {
    if (this.pc.signalingState !== 'have-local-offer') return;
    await this.pc.setRemoteDescription(sdp);
    await this.flushIce();
  }
  addRemoteIce(c) {
    if (!c) return;
    if (!this.pc.remoteDescription) this.pendingIce.push(c);
    else this.pc.addIceCandidate(c).catch(() => {});
  }
  async flushIce() {
    const list = this.pendingIce; this.pendingIce = [];
    for (const c of list) await this.pc.addIceCandidate(c).catch(() => {});
  }

  // ---- later changes (adding a screen share etc.) go over our own channel
  async renegotiate() {
    if (!this.ready || this.state === 'closed') return;
    try {
      this.making = true;
      await this.pc.setLocalDescription();
      const d = this.pc.localDescription;
      this.send({ t: 'sdp', d: { type: d.type, sdp: d.sdp } });
    } catch (e) { console.warn('renegotiate', e); }
    finally { this.making = false; }
  }
  async onSdp(d) {
    try {
      const collision = d.type === 'offer' && (this.making || this.pc.signalingState !== 'stable');
      this.ignore = !this.polite && collision;
      if (this.ignore) return;
      await this.pc.setRemoteDescription(d);
      if (d.type === 'offer') {
        await this.pc.setLocalDescription();
        const l = this.pc.localDescription;
        this.send({ t: 'sdp', d: { type: l.type, sdp: l.sdp } });
      }
    } catch (e) { console.warn('sdp', e); }
  }

  onPcState() {
    const s = this.pc.connectionState;
    if (s === 'failed') this.close('failed');
    else if (s === 'disconnected') {
      clearTimeout(this.dt);
      this.dt = setTimeout(() => { if (this.pc.connectionState === 'disconnected') this.close('lost'); }, 7000);
    }
  }

  onOpen() {
    this.ready = true;
    this.state = 'open';
    clearTimeout(this.timer);
    this.fp = fingerprints(this.pc);
    this.send({ t: 'hi', v: 1, id: me.id, name: me.name, kind: me.kind, color: me.color, nonce: this.nonce, purpose: this.purpose, linked: !!getLink(this.id) });
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastHeard > 16000) return this.close('silent');
      this.send({ t: 'ping', ts: Date.now() });
    }, 4000);
    emit('peer', this);
  }

  async code() {
    const x = await sha256hex('rl-code|' + this.fp);
    return String(parseInt(x.slice(0, 8), 16) % 10000).padStart(4, '0');
  }

  async onMessage(m) {
    this.lastHeard = Date.now();
    switch (m.t) {
      case 'hi': return this.onHi(m);
      case 'proof': return this.onProof(m);
      case 'linkok': return this.onLinkOk(m);
      case 'linkno':
        emit('linkresult', { peer: this, ok: false });
        return this.close('declined');
      case 'unknown':
        if (removeLink(this.id)) emit('toast', { text: `${this.info.name} forgot this link. Link again to use it.` });
        return this.close('unknown');
      case 'unlink':
        if (removeLink(this.id)) emit('toast', { text: `${this.info.name} unlinked from this device.` });
        return this.close('unlinked');
      case 'sdp': return this.onSdp(m.d);
      case 'ice':
        try { await this.pc.addIceCandidate(m.c); } catch (e) { if (!this.ignore) console.warn('ice', e); }
        return;
      case 'ping': return this.send({ t: 'pong', ts: m.ts });
      case 'pong': this.rtt = Date.now() - m.ts; emit('rtt', this); return;
      case 'bye': return this.close('bye');
      case 'me':
        if (!this.authed) return;
        this.info = { name: cleanName(m.name), kind: m.kind, color: m.color };
        updateLink(this.id, { ...this.info });
        emit('peer', this);
        return;
    }
    if (!this.authed) return; // everything else is only for linked, proven devices
    const fn = handlers.get(m.t);
    if (fn) { try { fn(this, m); } catch (e) { console.warn('handler', m.t, e); } }
  }

  async onHi(m) {
    if (m.id !== this.id) return this.close('wrong id');
    this.info = { name: cleanName(m.name), kind: String(m.kind || 'laptop'), color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#5b8cff' };
    this.theirNonce = String(m.nonce || '');
    let link = getLink(this.id);
    if (link && m.linked === false) { removeLink(this.id); link = null; } // they forgot us
    if (link) {
      const mac = await hmacHex(link.key, `rl-proof|${this.theirNonce}|${this.fp}`);
      this.send({ t: 'proof', mac });
      return;
    }
    if (this.initiator && this.purpose === 'link') { emit('linkwait', { peer: this, code: await this.code() }); return; }
    if (!this.initiator && m.purpose === 'link') {
      this.asking = true;
      emit('linkask', { peer: this, code: await this.code() });
      return;
    }
    this.send({ t: 'unknown' });
    if (m.linked) emit('toast', { text: `${this.info.name} still has a link to this device. Link again from here.` });
    setTimeout(() => this.close('not linked'), 300);
  }

  async onProof(m) {
    const link = getLink(this.id);
    if (!link || this.authed) return;
    const want = await hmacHex(link.key, `rl-proof|${this.nonce}|${this.fp}`);
    if (m.mac !== want) {
      emit('toast', { text: `Couldn't confirm it's really ${this.info.name}. Unlink and link again if this keeps happening.`, bad: true });
      return this.close('bad proof');
    }
    updateLink(this.id, { ...this.info, lastSeen: Date.now() });
    this.goOnline();
  }

  onLinkOk(m) {
    if (!this.initiator || this.purpose !== 'link' || this.authed || typeof m.key !== 'string') return;
    addLink({ id: this.id, ...this.info, key: m.key, since: Date.now(), lastSeen: Date.now() });
    this.goOnline();
    emit('linkresult', { peer: this, ok: true });
  }

  goOnline() {
    this.authed = true;
    this.state = 'online';
    sched.delete(this.id);
    emit('online', this);
    emit('peer', this);
  }

  send(o) {
    if (this.ctl.readyState !== 'open') return false;
    try { this.ctl.send(JSON.stringify(o)); return true; } catch { return false; }
  }

  addStream(stream) {
    if (this.senders.has(stream.id)) return;
    this.senders.set(stream.id, stream.getTracks().map((t) => this.pc.addTrack(t, stream)));
  }
  removeStream(sid) {
    for (const s of this.senders.get(sid) || []) { try { this.pc.removeTrack(s); } catch {} }
    this.senders.delete(sid);
  }

  close(reason) {
    if (this.state === 'closed') return;
    const wasOnline = this.authed;
    this.state = 'closed';
    clearTimeout(this.timer); clearTimeout(this.dt); clearInterval(this.pinger);
    try { this.ctl.close(); } catch {}
    try { this.file.close(); } catch {}
    try { this.pc.close(); } catch {}
    if (peers.get(this.id) === this) peers.delete(this.id);
    emit('peerclosed', { peer: this, reason, wasOnline });
    emit('peer', this);
  }
}

// ---------------------------------------------------------------- start

export function start() {
  sig = new Signal(me.id, me.token).start();
  sig.addEventListener('open', () => { emit('net', status()); redialAll(true); });
  sig.addEventListener('close', () => emit('net', status()));
  sig.addEventListener('taken', () => emit('net', 'taken'));
  sig.addEventListener('msg', (e) => onSignal(e.detail).catch((err) => console.warn('signal', err)));
  sig.addEventListener('expire', (e) => {
    const p = peers.get(e.detail.src);
    if (p && p.initiator && !p.ready) p.close('offline');
  });
  setInterval(() => redialAll(false), 4000);
  const wake = () => { sig.wake(); redialAll(true); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  addEventListener('online', wake);
  addEventListener('pagehide', () => { for (const p of peers.values()) p.send({ t: 'bye' }); });
  on('me', () => { for (const p of onlinePeers()) p.send({ t: 'me', name: me.name, kind: me.kind, color: me.color }); });
}

async function onSignal({ type, src, payload: p }) {
  const meta = p.metadata || {};
  if (!src || src === me.id) return;
  if (type === 'ANSWER' && meta.rl === 'here') return emit('here', { src, meta });
  if (type === 'OFFER' && meta.rl === 'rtc' && p.sdp?.type === 'offer') return incoming(src, p, meta);
  if (type === 'ANSWER' && meta.rl === 'rtc') {
    const peer = peers.get(src);
    if (peer && peer.initiator && peer.cid === p.connectionId) await peer.onAnswer(p.sdp);
    return;
  }
  if (type === 'CANDIDATE') {
    const peer = peers.get(src);
    if (peer && peer.cid === p.connectionId) peer.addRemoteIce(p.candidate);
  }
}

function incoming(src, p, meta) {
  const link = getLink(src);
  if (!link && meta.purpose !== 'link') return; // strangers may only ask to link
  if (!link) {
    if ((cooldown.get(src) || 0) > Date.now()) return;
    if ([...peers.values()].filter((x) => !x.authed).length >= 4) return;
  }
  const old = peers.get(src);
  if (old) {
    if (old.initiator && !old.ready && !old.polite) return; // both called at once: ours wins
    old.close('replaced');
  }
  const peer = new Peer(src, { initiator: false, purpose: meta.purpose, cid: p.connectionId });
  peers.set(src, peer);
  emit('peer', peer);
  peer.answer(p.sdp).catch(() => peer.close('answer failed'));
}

/** Call a device. purpose 'link' asks to link; 'auto' reconnects a linked device. */
export function dial(id, purpose = 'auto') {
  if (!id || id === me.id) return null;
  const old = peers.get(id);
  if (old && old.state !== 'closed') {
    if (purpose === 'link' && !old.authed && !old.asking) old.close('restart');
    else return old;
  }
  if (!sig?.open) return null;
  const peer = new Peer(id, { initiator: true, purpose });
  peers.set(id, peer);
  emit('peer', peer);
  peer.offer().catch(() => peer.close('offer failed'));
  return peer;
}

function redialAll(force) {
  if (!sig?.open) return;
  const now = Date.now();
  for (const l of links) {
    const p = peers.get(l.id);
    if (p && p.state !== 'closed') continue;
    let s = sched.get(l.id);
    if (force || !s) s = { next: 0, wait: 6000 };
    if (now >= s.next) {
      s.next = now + s.wait + Math.random() * 2000;
      s.wait = Math.min(60000, s.wait * 2);
      dial(l.id, 'auto');
    }
    sched.set(l.id, s);
  }
}

// ---------------------------------------------------------------- linking answers

export function acceptLink(peer) {
  if (peer.state === 'closed') return false;
  const key = b64(crypto.getRandomValues(new Uint8Array(32)));
  addLink({ id: peer.id, ...peer.info, key, since: Date.now(), lastSeen: Date.now() });
  peer.asking = false;
  peer.send({ t: 'linkok', key });
  peer.goOnline();
  emit('linkresult', { peer, ok: true });
  return true;
}
export function declineLink(peer) {
  peer.asking = false;
  peer.send({ t: 'linkno' });
  cooldown.set(peer.id, Date.now() + 30000);
  setTimeout(() => peer.close('declined'), 300);
}
export function cancelLink(id) {
  const p = peers.get(id);
  if (p && !p.authed) p.close('cancelled');
}

export function unlink(id) {
  const p = peers.get(id);
  if (p) { p.send({ t: 'unlink' }); setTimeout(() => p.close('unlinked'), 250); }
  removeLink(id);
  sched.delete(id);
}

export function reconnectNow() { sig?.wake(); redialAll(true); }

// Finding the other device on the internet. We use the free PeerJS meeting server only to
// pass short "hello" and connection-setup notes; everything after that goes straight
// between the two devices over WebRTC (encrypted). The server only accepts notes shaped
// like the ones the PeerJS library sends, so ours use exactly that shape.
import { rid } from './util.js';

const BASE = 'wss://0.peerjs.com:443/peerjs?key=peerjs';
export const newCid = () => 'dc_' + rid(13);

/** A note in PeerJS shape. `meta` carries our own data. */
export function payload(kind, cid, meta, sdp) {
  return {
    sdp: sdp || { type: kind === 'ANSWER' ? 'answer' : 'offer', sdp: 'v=0\r\n' },
    type: 'data', connectionId: cid, label: cid, reliable: true, serialization: 'json', metadata: meta,
  };
}

export class Signal extends EventTarget {
  constructor(id, token) {
    super();
    this.id = id; this.token = token;
    this.ws = null; this.open = false; this.stopped = true; this.tries = 0;
  }
  start() { this.stopped = false; this.connect(); return this; }
  connect() {
    clearTimeout(this.rt);
    let ws;
    try { ws = new WebSocket(`${BASE}&id=${encodeURIComponent(this.id)}&token=${this.token}&version=1.5.5`); }
    catch { this.retry(); return; }
    this.ws = ws;
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } if (this.ws === ws) this.onmsg(m); };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.open = false; clearInterval(this.hb);
      this.fire('close');
      if (!this.stopped) this.retry();
    };
    ws.onerror = () => {};
  }
  onmsg(m) {
    switch (m.type) {
      case 'OPEN':
        this.open = true; this.tries = 0;
        clearInterval(this.hb);
        this.hb = setInterval(() => this.raw({ type: 'HEARTBEAT' }), 5000);
        this.fire('open');
        break;
      case 'ID-TAKEN': this.stop(); this.fire('taken'); break;
      case 'ERROR': case 'INVALID-KEY': this.fire('error', m.payload); break;
      case 'EXPIRE': this.fire('expire', { src: m.src }); break;
      case 'OFFER': case 'ANSWER': case 'CANDIDATE': case 'LEAVE':
        this.fire('msg', { type: m.type, src: m.src, payload: m.payload || {} });
        break;
    }
  }
  retry() {
    const d = Math.min(15000, 700 * 2 ** this.tries++) + Math.random() * 500;
    clearTimeout(this.rt);
    this.rt = setTimeout(() => { if (!this.stopped) this.connect(); }, d);
  }
  /** Call when the page wakes up or the network comes back. */
  wake() {
    if (this.stopped) return;
    if (!this.ws || this.ws.readyState > 1) { this.tries = 0; this.connect(); }
    else if (this.open) this.raw({ type: 'HEARTBEAT' });
  }
  raw(o) { if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(o)); return true; } return false; }
  send(type, dst, p) { return this.open ? this.raw({ type, payload: p, dst }) : false; }
  stop() {
    this.stopped = true; this.open = false;
    clearInterval(this.hb); clearTimeout(this.rt);
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch {}
  }
  fire(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }
}

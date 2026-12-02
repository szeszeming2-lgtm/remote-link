// Everything you see and tap (except the full-screen Screen, which is stage.js).
import { me, links, getLink, setMe, notes, COLORS, askPersist, forgetEverything } from './store.js';
import { peers, peerOf, isOnline, onlinePeers, dial, acceptLink, declineLink, cancelLink, unlink, status as netStatus, sig } from './net.js';
import * as nearby from './nearby.js';
import { outgoing, incoming, startShare, stopShare, addViewer, askToWatch, canShareScreen, canShareCamera, stopWatching } from './media.js';
import { transfers, received, sendFiles, sendNote, deleteItem } from './files.js';
import * as stage from './stage.js';
import { h, $, on, emit, ago, fmtBytes, fmtTime, safeUrl, isIOS, isStandalone, isTouch, clamp } from './util.js';
import { icon, devIcon, KINDS } from './icons.js';
import { qrSvg } from './qr.js';

const app = $('#app');
const layer = $('#layer');
let mainEl, navEl, bannersEl, toastsEl;
let view = null;
const stageStatus = new Map(); // device id -> last status of its Screen

// ---------------------------------------------------------------- small parts
const btn = (ic, label, fn, cls = '') => h('button', { class: 'btn ' + cls, onclick: fn, svg: ic ? icon(ic) : null }, label);
const ibtn = (ic, label, fn, cls = '') => h('button', { class: 'ibtn ' + cls, onclick: fn, 'aria-label': label, title: label, svg: icon(ic) });
const devBadge = (kind, color, size = '') => h('div', { class: 'dev-ic ' + size, style: { '--c': color || '#5b8cff' }, svg: devIcon(kind) });
const go = (hash) => { location.hash = hash; };

export function toast(text, { action, bad, ms = 4200 } = {}) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, h('span', null, text));
  if (action) t.append(h('button', { class: 'toast-act', onclick: () => { action.fn(); t.remove(); } }, action.label));
  toastsEl.append(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 300); }, ms);
}

/** A dialog. It lives in the top layer so it shows even in full screen. */
export function modal({ title, body = [], actions = [], onClose, cls = '' }) {
  const content = h('div', { class: 'modal-body' });
  const acts = h('div', { class: 'modal-acts' });
  const box = h('div', { class: 'modal ' + cls, role: 'dialog', 'aria-modal': 'true' }, h('h3', null, title), content, acts);
  const wrap = h('div', { class: 'modal-wrap', onclick: (e) => { if (e.target === wrap) m.close(); } }, box);
  const m = {
    el: box,
    closed: false,
    set(kids, newActs) {
      content.replaceChildren(...[kids].flat().filter(Boolean));
      if (newActs) acts.replaceChildren(...newActs.map((a) => h('button', { class: 'btn ' + (a.cls || ''), onclick: () => a.fn(m) }, a.label)));
    },
    title(t) { $('h3', box).textContent = t; },
    close() { if (m.closed) return; m.closed = true; wrap.classList.remove('in'); setTimeout(() => wrap.remove(), 200); onClose?.(); },
  };
  m.set(body, actions);
  layer.append(wrap);
  requestAnimationFrame(() => wrap.classList.add('in'));
  const f = box.querySelector('input,textarea');
  if (f && !isTouch()) setTimeout(() => f.focus(), 60);
  return m;
}

function confirmBox(title, text, okLabel, fn, cls = 'bad') {
  modal({ title, body: [h('p', null, text)], actions: [{ label: 'Cancel', fn: (m) => m.close() }, { label: okLabel, cls, fn: (m) => { m.close(); fn(); } }] });
}

function statusLine(l) {
  const p = peers.get(l.id);
  if (isOnline(l.id)) return { cls: 'on', text: 'Online' + (p.rtt ? ` · ${p.rtt} ms` : '') };
  if (p && p.state !== 'closed') return { cls: 'wait', text: 'Connecting…' };
  return { cls: '', text: `Offline · seen ${ago(l.lastSeen)}` };
}

// ---------------------------------------------------------------- shell
export function start() {
  app.replaceChildren(
    h('header', { class: 'top' },
      h('a', { class: 'brand', href: '#/' }, h('img', { src: 'icons/icon.svg', alt: '' }), h('span', null, 'Remote Link')),
      (navEl = h('nav', { class: 'nav' },
        navLink('', 'devices', 'Devices'), navLink('screen', 'screen', 'Screen'), navLink('inbox', 'inbox', 'Inbox'), navLink('settings', 'gear', 'Settings')))),
    (bannersEl = h('div', { class: 'banners' })),
    (mainEl = h('main', { id: 'main' })));
  toastsEl = h('div', { class: 'toasts', 'aria-live': 'polite' });
  layer.append(toastsEl);
  stage.setDrawerRenderer(renderDrawer);
  stage.setIdleRenderer(renderIdleLink);

  addEventListener('hashchange', route);
  route();
  const refresh = () => { view?.update?.(); banners(); navBadges(); stage.refreshDrawer(); };
  for (const ev of ['links', 'peer', 'nearby', 'net', 'me', 'inbox', 'shares', 'incoming']) on(ev, refresh);
  on('rtt', () => view?.light?.());
  on('transfers', () => view?.transfers?.());
  setInterval(() => view?.light?.() ?? view?.update?.(), 15000);
  wirePrompts();
  refresh();
}

function navLink(r, ic, label) {
  return h('a', { href: '#/' + r, 'data-r': r || 'home', svg: icon(ic) }, h('span', null, label), h('b', { class: 'nbadge', hidden: true }));
}
function navBadges() {
  const b = $('a[data-r="inbox"] .nbadge', navEl);
  const n = received.length + notes.filter((x) => x.at > (+localStorage.getItem('rl.seenInbox') || 0)).length;
  b.hidden = !n || view?.name === 'inbox';
  b.textContent = n > 9 ? '9+' : String(n);
}

function parseRoute() {
  const hs = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  const [a, b, c] = hs.split('/');
  if (a === 'd' && b) return { name: 'device', id: b, tab: ['remote', 'watch', 'send'].includes(c) ? c : 'remote' };
  if (['screen', 'inbox', 'settings', 'help'].includes(a)) return { name: a };
  return { name: 'home' };
}

function route() {
  const hs = location.hash;
  const m = hs.match(/^#link=(rlnk[a-z0-9]{8,40})$/);
  if (m) { history.replaceState(null, '', location.pathname + location.search + '#/'); linkTo(m[1], 'that device'); }
  const r = parseRoute();
  view?.unmount?.();
  if (r.name === 'screen') { stage.open(); view = { name: 'screen' }; }
  else {
    stage.close();
    view = r.name === 'device' ? deviceView(r.id, r.tab) : r.name === 'inbox' ? inboxView() : r.name === 'settings' ? settingsView() : r.name === 'help' ? helpView() : homeView();
    view.mount(mainEl);
  }
  for (const a of navEl.children) a.classList.toggle('on', a.dataset.r === (r.name === 'device' ? 'home' : r.name));
  navBadges();
  if (r.name !== 'screen') scrollTo(0, 0);
}

function banners() {
  const kids = [];
  const s = netStatus();
  if (s === 'nonet') kids.push(h('div', { class: 'banner warn' }, h('span', { svg: icon('wifi') }), 'No internet. Linked devices can’t be reached until it’s back.'));
  else if (s === 'connecting') kids.push(h('div', { class: 'banner' }, h('i', { class: 'spin' }), 'Connecting…'));
  for (const sh of outgoing.values()) {
    const names = [...sh.viewers].map((id) => getLink(id)?.name || 'a device');
    kids.push(h('div', { class: 'banner live' }, h('i', { class: 'rec' }),
      h('span', null, names.length ? `Showing your ${sh.kind} to ${names.join(', ')}` : `Your ${sh.kind} is ready to show`),
      h('button', { class: 'btn sm', onclick: () => stopShare(sh.sid), svg: icon('stop') }, 'Stop')));
  }
  bannersEl.replaceChildren(...kids);
}

// ---------------------------------------------------------------- linking prompts
let linking = null; // { id, m }
export function linkTo(id, name) {
  if (getLink(id)) { go('#/d/' + id); return; }
  linking?.m.close();
  const m = modal({
    title: `Linking with ${name}`,
    body: [h('div', { class: 'big-wait' }, h('i', { class: 'spin lg' }), h('p', null, `Asking ${name}…`))],
    actions: [{ label: 'Cancel', fn: (mm) => mm.close() }],
    onClose: () => { if (linking?.m === m) { cancelLink(id); linking = null; } },
  });
  linking = { id, m, t: setTimeout(() => { if (linking?.m === m && !getLink(id)) m.set([h('p', null, `${name} didn’t answer. Make sure Remote Link is open on it, then try again.`)], [{ label: 'OK', fn: (mm) => mm.close() }]); }, 45000) };
  if (sig?.open) dial(id, 'link');
  else { const off = on('net', (st) => { if (st === 'on') { off(); if (linking?.m === m) dial(id, 'link'); } }); } // opened from a QR code: wait until we're connected
}

// ---- QR code: point a phone's Camera at it to link (works on any network, even with a VPN)
export const inviteUrl = () => `${location.origin}${location.pathname}#link=${me.id}`;
let qrCache = null;
const qrMarkup = () => (qrCache && qrCache.url === inviteUrl() ? qrCache.svg : (qrCache = { url: inviteUrl(), svg: qrSvg(inviteUrl()) }).svg);
function qrCard() {
  return h('div', { class: 'qr-card' },
    h('div', { class: 'qr-box', svg: qrMarkup() }),
    h('div', { class: 'qr-steps' },
      h('b', null, 'Link a phone with its camera'),
      h('ol', null,
        h('li', null, 'Open the ', h('b', null, 'Camera'), ' on your phone.'),
        h('li', null, 'Point it at this square.'),
        h('li', null, 'Tap the link that pops up.'),
        h('li', null, 'Tap ', h('b', null, 'Link'), ' on this screen.')),
      h('p', { class: 'mute small' }, 'Works on any Wi-Fi or mobile data, even with a VPN.')));
}
/** What the full-screen Screen shows so other devices can link without leaving full screen. */
function renderIdleLink(el) {
  const near = nearby.unlinked();
  el.replaceChildren(
    h('div', { class: 'qr-box sm', svg: qrMarkup() }),
    h('div', { class: 'st-link-text' },
      h('b', null, 'Link another device'),
      h('p', null, 'Point its Camera at this square, or tap it below if it’s nearby.'),
      h('div', { class: 'row wrap' }, ...near.slice(0, 4).map((d) => h('button', { class: 'btn sm pri', onclick: (e) => { e.stopPropagation(); linkTo(d.id, d.name); }, svg: icon('link') }, `Link ${d.name}`)))));
}

function wirePrompts() {
  on('linkwait', ({ peer, code }) => {
    if (!linking || linking.id !== peer.id) return;
    linking.m.title(`Linking with ${peer.info.name}`);
    linking.m.set([
      h('div', { class: 'code-pair' }, devBadge(peer.info.kind, peer.info.color, 'lg'), h('div', null, h('p', null, `On ${peer.info.name}, tap `, h('b', null, 'Link'), '.'), h('p', { class: 'mute' }, 'Both screens should show this code:'))),
      h('div', { class: 'code' }, code),
    ]);
  });
  on('linkresult', ({ peer, ok }) => {
    if (linking && linking.id === peer.id) {
      clearTimeout(linking.t);
      const m = linking.m;
      linking = null;
      if (ok) { m.set([h('div', { class: 'big-ok', svg: icon('check') }), h('p', { class: 'center' }, `Linked with ${peer.info.name}. It will reconnect by itself from now on.`)], [{ label: 'Done', cls: 'pri', fn: (mm) => mm.close() }]); setTimeout(() => m.close(), 2500); }
      else m.set([h('p', null, `${peer.info.name} said no.`)], [{ label: 'OK', fn: (mm) => mm.close() }]);
    } else if (ok) toast(`Linked with ${peer.info.name}`);
    nearby.stopCode();
    codeModal?.close();
  });
  on('peerclosed', ({ peer, reason }) => {
    if (linking && linking.id === peer.id && !getLink(peer.id) && !['replaced', 'restart', 'cancelled'].includes(reason)) {
      clearTimeout(linking.t);
      const m = linking.m; linking = null;
      m.set([h('p', null, reason === 'declined' ? `${peer.info.name} said no.` : `Couldn’t reach that device. Make sure Remote Link is open on it, then try again.`)], [{ label: 'OK', fn: (mm) => mm.close() }]);
    }
    if (peer.askModal && !peer.askModal.closed) peer.askModal.close();
  });
  on('linkask', ({ peer, code }) => {
    const m = modal({
      title: `${peer.info.name} wants to link`,
      cls: 'ask',
      body: [
        h('div', { class: 'code-pair' }, devBadge(peer.info.kind, peer.info.color, 'lg'), h('div', null, h('p', null, 'Link with ', h('b', null, peer.info.name), '? Then it can send things here and use this Screen like a remote.'))),
        h('p', { class: 'mute' }, 'Check that both screens show this code:'),
        h('div', { class: 'code' }, code),
      ],
      actions: [
        { label: 'Not now', fn: (mm) => { declineLink(peer); mm.close(); } },
        { label: 'Link', cls: 'pri', fn: (mm) => { acceptLink(peer); mm.close(); toast(`Linked with ${peer.info.name}`); } },
      ],
      onClose: () => { if (peer.asking) declineLink(peer); },
    });
    peer.askModal = m;
  });
  on('watchask', ({ peer, kind }) => {
    const already = [...outgoing.values()].find((s) => s.kind === kind);
    const share = (k, mm) => {
      mm.close();
      startShare(k, [peer.id], { auto: true }).catch((e) => { peer.send({ t: 'watchno' }); if (e?.name !== 'NotAllowedError') toast(e?.message || 'Couldn’t start sharing.', { bad: true }); });
    };
    const acts = [{ label: 'No', fn: (mm) => { peer.send({ t: 'watchno' }); mm.close(); } }];
    if (already) acts.push({ label: 'Allow', cls: 'pri', fn: (mm) => { addViewer(already, peer.id); mm.close(); } });
    else {
      if (kind === 'camera' || !canShareScreen()) { if (canShareCamera()) acts.push({ label: 'Share camera', cls: 'pri', fn: (mm) => share('camera', mm) }); }
      else { if (canShareCamera()) acts.push({ label: 'Camera', fn: (mm) => share('camera', mm) }); acts.push({ label: 'Share screen', cls: 'pri', fn: (mm) => share('screen', mm) }); }
    }
    const note = kind === 'screen' && !canShareScreen() ? h('p', { class: 'mute' }, 'This device can’t share its screen from a browser, but it can share its camera.') : null;
    peer.askModal = modal({ title: `${peer.info.name} wants to see your ${kind}`, cls: 'ask', body: [h('div', { class: 'code-pair' }, devBadge(peer.info.kind, peer.info.color, 'lg'), h('p', null, already ? `You’re already sharing your ${kind}. Let ${peer.info.name} watch too?` : `Pick what to share. You can stop any time.`)), note], actions: acts });
  });
  on('toast', (t) => toast(t.text, { bad: t.bad }));
  on('gotfile', (it) => toast(`${it.from} sent ${it.name}`, { action: { label: 'Open', fn: () => go('#/inbox') } }));
  on('gotnote', (n) => toast(`${n.from}: ${n.text.slice(0, 60)}`, { action: { label: 'Open', fn: () => go('#/inbox') } }));
}

// ---------------------------------------------------------------- code + invite
let codeModal = null;
function showCodeModal() {
  codeModal?.close();
  const m = (codeModal = modal({
    title: 'Your link code',
    body: [h('div', { class: 'big-wait' }, h('i', { class: 'spin lg' }), h('p', null, 'Making a code…'))],
    actions: [{ label: 'Close', fn: (mm) => mm.close() }],
    onClose: () => { nearby.stopCode(); if (codeModal === m) codeModal = null; },
  }));
  nearby.showCode((code) => {
    if (m.closed) return;
    m.set([
      h('p', null, 'On your other device, open Remote Link, tap ', h('b', null, 'Type a code'), ' and enter:'),
      h('div', { class: 'code big' }, code.slice(0, 3) + ' ' + code.slice(3)),
      h('p', { class: 'mute' }, 'Works on any Wi-Fi or mobile data. The code stops working in 10 minutes.'),
    ]);
  });
}
function enterCodeModal() {
  const input = h('input', { class: 'code-in', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '7', placeholder: '123 456', 'aria-label': 'Code' });
  const err = h('p', { class: 'err', hidden: true });
  const tryIt = async (m) => {
    const code = input.value.replace(/\D/g, '');
    if (code.length !== 6) { err.textContent = 'Type all 6 numbers.'; err.hidden = false; return; }
    m.set([h('div', { class: 'big-wait' }, h('i', { class: 'spin lg' }), h('p', null, 'Looking for that device…'))], []);
    const id = await nearby.useCode(code);
    if (!id) { m.set([input, err], acts); err.textContent = 'No device found with that code. Check the numbers and that Remote Link is still open on it.'; err.hidden = false; return; }
    m.close();
    linkTo(id, 'your device');
  };
  const acts = [{ label: 'Cancel', fn: (mm) => mm.close() }, { label: 'Link', cls: 'pri', fn: tryIt }];
  const m = modal({ title: 'Type a code', body: [h('p', null, 'Type the code shown on your other device.'), input, err], actions: acts });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') tryIt(m); });
}
async function shareInvite() {
  const url = `${location.origin}${location.pathname}#link=${me.id}`;
  const data = { title: 'Remote Link', text: `Link with my ${me.name} on Remote Link:`, url };
  try {
    if (navigator.share && isTouch()) { await navigator.share(data); return; }
  } catch (e) { if (e?.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(url); toast('Invite link copied. Open it on your other device.'); }
  catch { modal({ title: 'Invite link', body: [h('p', null, 'Open this link on your other device:'), h('input', { class: 'full', value: url, readonly: true, onfocus: (e) => e.target.select() })], actions: [{ label: 'Done', fn: (m) => m.close() }] }); }
}

function pickShareModal(preset) {
  const online = onlinePeers();
  if (!online.length) { toast('No linked devices are online. Open Remote Link on them first.'); return; }
  const kinds = [canShareScreen() && 'screen', canShareCamera() && 'camera'].filter(Boolean);
  let kind = kinds[0];
  const checks = online.map((p) => h('label', { class: 'pick' }, h('input', { type: 'checkbox', checked: !preset || preset === p.id, value: p.id }), devBadge(p.info.kind, p.info.color, 'sm'), h('span', null, p.info.name)));
  const kindRow = h('div', { class: 'seg' }, ...kinds.map((k) => h('button', { class: k === kind ? 'on' : '', onclick: (e) => { kind = k; for (const b of kindRow.children) b.classList.toggle('on', b === e.currentTarget); }, svg: icon(k === 'screen' ? 'screen' : 'camera') }, k === 'screen' ? 'My screen' : 'My camera')));
  modal({
    title: 'Show on other devices',
    body: [kindRow, h('p', { class: 'mute' }, 'Show it on:'), h('div', { class: 'picks' }, checks)],
    actions: [{ label: 'Cancel', fn: (m) => m.close() }, {
      label: 'Start', cls: 'pri', fn: (m) => {
        const ids = checks.map((c) => $('input', c)).filter((i) => i.checked).map((i) => i.value);
        if (!ids.length) return;
        m.close();
        startShare(kind, ids).catch((e) => { if (e?.name !== 'NotAllowedError') toast(e?.message || 'Couldn’t start sharing.', { bad: true }); });
      },
    }],
  });
}

// ---------------------------------------------------------------- home
function meCard() {
  const count = links.length;
  return h('div', { class: 'me-card' },
    devBadge(me.kind, me.color, 'xl'),
    h('div', { class: 'me-text' },
      h('div', { class: 'eyebrow' }, 'This device'),
      h('div', { class: 'me-name' }, me.name, h('button', { class: 'link-btn', 'aria-label': 'Rename this device', onclick: renameModal, svg: icon('pencil') })),
      h('div', { class: 'mute' }, netStatus() === 'on' ? (count ? `Ready · linked to ${count} device${count > 1 ? 's' : ''}` : 'Ready to link') : 'Connecting…')),
    h('div', { class: 'me-acts' },
      btn('screen', 'Use as a screen', () => { go('#/screen'); stage.enterFs(); }, 'pri'),
      canShareScreen() ? btn('share', 'Show my screen', () => pickShareModal()) : canShareCamera() ? btn('camera', 'Show my camera', () => pickShareModal()) : null));
}
function renameModal() {
  const input = h('input', { class: 'full', value: me.name, maxlength: '28', 'aria-label': 'Device name' });
  const save = (m) => { setMe({ name: input.value }); m.close(); };
  const m = modal({ title: 'Name this device', body: [h('p', null, 'Your other devices will see this name.'), input], actions: [{ label: 'Cancel', fn: (mm) => mm.close() }, { label: 'Save', cls: 'pri', fn: save }] });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(m); });
}

function linkCard(l) {
  const st = statusLine(l);
  const online = isOnline(l.id);
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  return h('div', { class: 'card dev' + (online ? ' online' : ''), tabindex: '0', role: 'button', 'data-id': l.id, onclick: () => go('#/d/' + l.id), onkeydown: (e) => { if (e.key === 'Enter') go('#/d/' + l.id); } },
    h('div', { class: 'card-top' },
      devBadge(l.kind, l.color),
      h('div', { class: 'card-text' }, h('b', null, l.name), h('div', { class: 'status' }, h('i', { class: 'dot ' + st.cls }), h('span', { class: 'stx' }, st.text))),
      h('span', { class: 'chev', svg: icon('chevron') })),
    online ? h('div', { class: 'card-acts' },
      btn('remote', 'Remote', stop(() => go(`#/d/${l.id}/remote`)), 'sm'),
      btn('eye', 'Watch', stop(() => watch(l.id)), 'sm'),
      btn('send', 'Send', stop(() => go(`#/d/${l.id}/send`)), 'sm')) : null);
}
function nearCard(d) {
  const p = peers.get(d.id);
  const busy = p && !p.authed && p.state !== 'closed';
  return h('div', { class: 'card dev near', 'data-id': d.id },
    devBadge(d.kind, d.color),
    h('div', { class: 'card-text' }, h('b', null, d.name), h('div', { class: 'status mute' }, h('span', { svg: icon('wifi') }), 'On your Wi-Fi')),
    h('button', { class: 'btn pri sm', disabled: busy, onclick: () => linkTo(d.id, d.name), svg: icon('link') }, busy ? 'Waiting…' : 'Link'));
}
function nearbyBody(list) {
  const near = nearby.unlinked();
  if (near.length) return near.map(nearCard);
  const st = nearby.state.status;
  const tip = h('p', { class: 'mute small' }, 'Not showing up? A VPN, iCloud Private Relay or mobile data can hide it. ', me.kind === 'phone' ? 'Scan the QR code on the computer instead.' : 'Use the QR code above instead.');
  if (st === 'noip') return [h('div', { class: 'empty' }, h('p', null, 'Couldn’t check which Wi-Fi you’re on.'), tip)];
  return [h('div', { class: 'empty scanning' }, h('div', { class: 'radar-anim' }, h('i'), h('i'), h('span', { svg: icon(me.kind === 'phone' ? 'phone' : 'laptop') })),
    h('div', null, h('b', null, 'Looking for devices…'), h('p', { class: 'mute' }, 'Open Remote Link on your other device, on the same Wi-Fi. It shows up here.'), tip))];
}

function homeView() {
  let linksEl, nearEl, meEl;
  return {
    name: 'home',
    mount(el) {
      el.replaceChildren(
        (meEl = h('section', { class: 'hero' })),
        h('section', { class: 'sec' }, h('h2', null, 'Your devices'), (linksEl = h('div', { class: 'grid' }))),
        me.kind === 'phone'
          ? h('section', { class: 'sec' }, h('h2', null, 'Link with a computer'), h('div', { class: 'panel' }, h('p', { class: 'flat' }, 'Open Remote Link on the computer. Then point this phone’s ', h('b', null, 'Camera'), ' at the square code on its screen and tap the link that pops up.')))
          : h('section', { class: 'sec' }, h('h2', null, 'Link with a QR code'), qrCard()),
        h('section', { class: 'sec' }, h('h2', null, h('span', { class: 'pulse-ic', svg: icon('radar') }), 'Nearby on your Wi-Fi'), (nearEl = h('div', { class: 'grid' }))),
        h('section', { class: 'sec' }, h('h2', null, 'Link another way'),
          h('div', { class: 'row wrap' }, btn('hash', 'Show my code', showCodeModal), btn('plus', 'Type a code', enterCodeModal), btn('share', 'Send an invite link', shareInvite)),
          h('p', { class: 'mute small' }, 'Codes and invite links work even when the devices are on different networks.')));
      this.update();
    },
    update() {
      meEl.replaceChildren(meCard());
      linksEl.replaceChildren(...(links.length ? [...links].sort((a, b) => isOnline(b.id) - isOnline(a.id) || a.name.localeCompare(b.name)).map(linkCard)
        : [h('div', { class: 'empty' }, h('b', null, 'No linked devices yet'), h('p', { class: 'mute' }, 'Link a device once and it stays linked. Next time you open Remote Link on both, they reconnect by themselves.'))]));
      nearEl.replaceChildren(...nearbyBody(links.length));
    },
    light() { this.update(); },
  };
}

function watch(id) {
  const name = getLink(id)?.name || 'that device';
  if (askToWatch(id, 'screen')) toast(`Asked ${name} to share. Tap “Share screen” on ${name}.`, { ms: 6000 });
}

// ---------------------------------------------------------------- device page
function deviceView(id, tab) {
  let headEl, tabsEl, bodyEl, pane = null;
  const link = () => getLink(id);
  const v = {
    name: 'device', id,
    mount(el) {
      if (!link()) {
        el.replaceChildren(h('div', { class: 'empty' }, h('b', null, 'This device isn’t linked.'), h('p', null, btn('back', 'Back to devices', () => go('#/')))));
        return;
      }
      el.replaceChildren(
        (headEl = h('div', { class: 'dev-head' })),
        (tabsEl = h('div', { class: 'seg tabs' },
          ...[['remote', 'remote', 'Remote'], ['watch', 'eye', 'Watch'], ['send', 'send', 'Send']].map(([t, ic, label]) =>
            h('a', { href: `#/d/${id}/${t}`, class: t === tab ? 'on' : '', svg: icon(ic) }, label)))),
        (bodyEl = h('div', { class: 'dev-body' })));
      this.update();
    },
    mountTab() {
      if (!bodyEl) return;
      pane?.unmount?.();
      const online = isOnline(id);
      if (!online) {
        pane = null;
        const p = peers.get(id);
        bodyEl.replaceChildren(h('div', { class: 'empty off' }, h('div', { class: 'off-ic', svg: devIcon(link().kind) }),
          h('b', null, p && p.state !== 'closed' ? `Connecting to ${link().name}…` : `${link().name} is offline`),
          h('p', { class: 'mute' }, `Open Remote Link on ${link().name}. It reconnects by itself, usually in a few seconds.`)));
        this.wasOnline = false;
        return;
      }
      this.wasOnline = true;
      pane = tab === 'watch' ? watchPane(id) : tab === 'send' ? sendPane(id) : remotePane(id);
      bodyEl.replaceChildren(pane.el);
    },
    update() {
      const l = link();
      if (!l) { if (headEl) go('#/'); return; }
      if (!headEl) return;
      const st = statusLine(l);
      headEl.replaceChildren(
        ibtn('back', 'Back', () => go('#/'), 'ghost'),
        devBadge(l.kind, l.color),
        h('div', { class: 'card-text' }, h('b', { class: 'dev-name' }, l.name), h('div', { class: 'status' }, h('i', { class: 'dot ' + st.cls }), h('span', { class: 'stx' }, st.text))),
        ibtn('unlink', 'Unlink', () => confirmBox(`Unlink ${l.name}?`, `${l.name} won’t be able to connect to this device until you link again.`, 'Unlink', () => { unlink(id); go('#/'); })));
      if (isOnline(id) !== this.wasOnline) this.mountTab();
      else pane?.update?.();
    },
    light() {
      const l = link();
      if (!l || !headEl) return;
      const st = statusLine(l);
      $('.stx', headEl).textContent = st.text;
    },
    transfers() { pane?.transfers?.(); },
    unmount() { pane?.unmount?.(); },
  };
  return v;
}

function sectionTitle(text) { return h('h2', { class: 'sub' }, text); }

// ---- Remote: control their Screen
function remotePane(id) {
  const p0 = peerOf(id);
  const name = p0.info.name;
  const send = (o) => peerOf(id)?.send(o);
  const rc = (a, v) => send({ t: 'rc', a, v });
  send({ t: 'rcopen' });

  const stateEl = h('div', { class: 'rc-state' });
  const seek = h('input', { type: 'range', class: 'seek', min: '0', max: '1000', value: '0', 'aria-label': 'Position' });
  const tCur = h('span', { class: 'mono' }, '0:00'), tDur = h('span', { class: 'mono' }, '0:00');
  const playBtn = h('button', { class: 'rbtn big', 'aria-label': 'Play or pause', onclick: () => rc('toggle'), svg: icon('play') });
  const vol = h('input', { type: 'range', class: 'vol', min: '0', max: '100', value: '100', 'aria-label': 'Volume' });
  const muteBtn = ibtn('volume', 'Mute', () => rc('mute'), 'ghost');
  let seeking = false, volT = 0;
  seek.addEventListener('input', () => { seeking = true; const s = stageStatus.get(id); if (s?.dur) tCur.textContent = fmtTime((seek.value / 1000) * s.dur); });
  seek.addEventListener('change', () => { const s = stageStatus.get(id); if (s?.dur) rc('seek', (seek.value / 1000) * s.dur); setTimeout(() => (seeking = false), 600); });
  vol.addEventListener('input', () => { clearTimeout(volT); volT = setTimeout(() => rc('vol', vol.value / 100), 60); });

  const media = h('div', { class: 'rc-media' },
    h('div', { class: 'seek-row' }, tCur, seek, tDur),
    h('div', { class: 'rc-row' },
      h('button', { class: 'rbtn', 'aria-label': 'Previous', onclick: () => rc('prev'), svg: icon('prev') }),
      h('button', { class: 'rbtn', 'aria-label': 'Back 10 seconds', onclick: () => rc('skip', -10) }, h('span', { svg: icon('rew') }), h('small', null, '10')),
      playBtn,
      h('button', { class: 'rbtn', 'aria-label': 'Forward 10 seconds', onclick: () => rc('skip', 10) }, h('span', { svg: icon('fwd') }), h('small', null, '10')),
      h('button', { class: 'rbtn', 'aria-label': 'Next', onclick: () => rc('next'), svg: icon('next') })),
    h('div', { class: 'vol-row' }, muteBtn, vol));

  // Touchpad: move your finger and a pointer moves on their Screen.
  const dotEl = h('i', { class: 'pad-dot' });
  const pad = h('div', { class: 'pad', 'aria-label': `Touchpad: point on ${name}’s screen` }, h('span', { class: 'pad-hint' }, h('span', { svg: icon('pointer') }), `Move your finger here to point on ${name}’s screen`), dotEl);
  let last = 0, hideT = 0, down = false;
  const ptr = (e, isDown) => {
    const r = pad.getBoundingClientRect();
    const x = clamp((e.clientX - r.left) / r.width, 0, 1), y = clamp((e.clientY - r.top) / r.height, 0, 1);
    dotEl.style.left = x * 100 + '%'; dotEl.style.top = y * 100 + '%';
    pad.classList.add('active');
    const n = Date.now();
    if (!isDown && n - last < 33) return;
    last = n;
    send({ t: 'ptr', stage: true, x, y, down: !!isDown });
    clearTimeout(hideT);
    hideT = setTimeout(() => pad.classList.remove('active'), 3000);
  };
  pad.addEventListener('pointerdown', (e) => { down = true; pad.setPointerCapture(e.pointerId); ptr(e, true); });
  pad.addEventListener('pointermove', (e) => { if (down || e.pointerType === 'mouse') ptr(e, false); });
  pad.addEventListener('pointerup', () => { down = false; });
  pad.addEventListener('pointercancel', () => { down = false; });

  // Send something to show on their Screen.
  const fileIn = h('input', { type: 'file', accept: 'image/*,video/*,audio/*', multiple: true, hidden: true, onchange: () => { if (fileIn.files.length) { sendFiles(id, fileIn.files, 'stage'); toast(`Sending to ${name}’s screen…`); } fileIn.value = ''; } });
  const tiles = [
    ['image', 'Photo or video', () => fileIn.click()],
    ['youtube', 'YouTube', () => youtubeModal(id, name)],
    ['message', 'Message', () => messageModal(id, name)],
    canShareScreen() && ['screen', 'My screen', () => startShare('screen', [id]).catch((e) => { if (e?.name !== 'NotAllowedError') toast(e.message, { bad: true }); })],
    canShareCamera() && ['camera', 'My camera', () => startShare('camera', [id]).catch((e) => { if (e?.name !== 'NotAllowedError') toast(e.message, { bad: true }); })],
  ].filter(Boolean);
  const showGrid = h('div', { class: 'show-grid' }, ...tiles.map(([ic, label, fn]) => h('button', { class: 'show-tile', onclick: fn }, h('span', { svg: icon(ic) }), label)), fileIn);

  const xfers = h('div', { class: 'xfers' });
  const el = h('div', { class: 'pane remote' },
    stateEl,
    h('div', { class: 'cols' },
      h('div', { class: 'col' }, sectionTitle('Controls'), h('div', { class: 'panel' }, media), sectionTitle('Point'), pad),
      h('div', { class: 'col' }, sectionTitle(`Show on ${name}`), showGrid, xfers)));

  const keys = (e) => {
    if (e.target.closest('input,textarea') || document.querySelector('.modal-wrap')) return;
    if (e.key === ' ') { e.preventDefault(); rc('toggle'); }
    else if (e.key === 'ArrowRight') rc('skip', 10);
    else if (e.key === 'ArrowLeft') rc('skip', -10);
  };
  addEventListener('keydown', keys);
  const offStatus = on('stagestatus', ({ id: from, s }) => { if (from === id) { stageStatus.set(id, s); render(); } });

  function render() {
    const s = stageStatus.get(id) || {};
    const it = s.item;
    const what = it ? (it.kind === 'youtube' ? 'a YouTube video' : it.kind === 'text' ? 'a message' : it.name) : s.live ? 'a live screen' : null;
    stateEl.replaceChildren(
      h('div', { class: 'rc-what' },
        h('span', { class: 'rc-ic', svg: icon(it?.kind === 'image' ? 'image' : it?.kind === 'youtube' ? 'youtube' : it?.kind === 'text' ? 'message' : it ? 'video' : 'screen') }),
        h('div', null, h('b', null, s.open ? (what ? `Showing ${what}` : 'Screen is open and ready') : `${name}’s Screen is closed`),
          h('div', { class: 'mute small' }, s.open ? (s.fs ? 'Full screen' : 'Not full screen') + (s.count > 1 ? ` · ${s.idx + 1} of ${s.count}` : '') : 'Open it to show things there.'))),
      h('div', { class: 'row wrap' },
        !s.open ? btn('screen', 'Open Screen', () => rc('open'), 'pri') : null,
        s.open && !s.fs ? btn('expand', 'Full screen', () => rc('fs')) : null,
        s.open && s.fs ? btn('shrink', 'Exit full screen', () => rc('unfs')) : null,
        it ? btn('x', 'Close', () => rc('close'), 'ghost') : null));
    const hasMedia = s.dur > 0 || s.playing != null;
    media.classList.toggle('dim', !hasMedia && !(s.count > 1));
    playBtn.innerHTML = icon(s.playing ? 'pause' : 'play');
    if (!seeking) seek.value = s.dur ? String(Math.round((s.time / s.dur) * 1000)) : '0';
    tCur.textContent = fmtTime(s.time || 0);
    tDur.textContent = fmtTime(s.dur || 0);
    if (document.activeElement !== vol && s.vol != null) vol.value = String(Math.round((s.muted ? 0 : s.vol) * 100));
    muteBtn.innerHTML = icon(s.muted ? 'mute' : 'volume');
  }
  render();
  const pane = {
    el,
    update: render,
    transfers() { xfers.replaceChildren(...transferRows(id, 'stage')); },
    unmount() { send({ t: 'rcclose' }); removeEventListener('keydown', keys); offStatus(); },
  };
  pane.transfers();
  return pane;
}

export function parseYouTube(s) {
  const u = safeUrl(s) || safeUrl('https://' + String(s).trim());
  if (!u) return null;
  const url = new URL(u);
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  let vid = null;
  if (host === 'youtu.be') vid = url.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    vid = url.searchParams.get('v');
    const m = url.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]+)/);
    if (!vid && m) vid = m[2];
  }
  if (!vid || !/^[\w-]{6,20}$/.test(vid)) return null;
  const t = url.searchParams.get('t') || url.searchParams.get('start') || '0';
  const tm = String(t).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  const start = tm ? (+tm[1] || 0) * 3600 + (+tm[2] || 0) * 60 + (+tm[3] || 0) : 0;
  return { vid, start };
}

function youtubeModal(id, name) {
  const input = h('input', { class: 'full', placeholder: 'https://youtu.be/…', inputmode: 'url', 'aria-label': 'YouTube link' });
  const err = h('p', { class: 'err', hidden: true });
  const go2 = (m) => {
    const y = parseYouTube(input.value);
    if (!y) { err.textContent = 'That doesn’t look like a YouTube link.'; err.hidden = false; return; }
    peerOf(id)?.send({ t: 'show', kind: 'youtube', vid: y.vid, start: y.start });
    m.close();
    toast(`Playing on ${name}`);
  };
  const m = modal({ title: `Play YouTube on ${name}`, body: [h('p', null, 'Paste a YouTube link. Copy it from the YouTube app with Share → Copy link.'), input, err], actions: [{ label: 'Cancel', fn: (mm) => mm.close() }, { label: 'Play', cls: 'pri', fn: go2 }] });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go2(m); });
}
function messageModal(id, name) {
  const input = h('textarea', { class: 'full', rows: '3', maxlength: '600', placeholder: 'Dinner is ready!', 'aria-label': 'Message' });
  modal({ title: `Show a message on ${name}`, body: [h('p', null, 'It shows big on their Screen.'), input], actions: [{ label: 'Cancel', fn: (m) => m.close() }, { label: 'Show', cls: 'pri', fn: (m) => { const t = input.value.trim(); if (!t) return; peerOf(id)?.send({ t: 'show', kind: 'text', text: t }); m.close(); toast(`Shown on ${name}`); } }] });
}

// ---- Watch: see their screen, or show yours
function watchPane(id) {
  const name = peerOf(id).info.name;
  const el = h('div', { class: 'pane watch' });
  function render() {
    const theirs = [...incoming.values()].filter((it) => it.peerId === id);
    const mine = [...outgoing.values()].filter((sh) => sh.viewers.has(id));
    el.replaceChildren(
      h('div', { class: 'cols' },
        h('div', { class: 'col' },
          sectionTitle(`See ${name}`),
          h('div', { class: 'panel stack' },
            btn('screen', `See ${name}’s screen`, () => watch(id), 'pri wide'),
            btn('camera', `See ${name}’s camera`, () => { if (askToWatch(id, 'camera')) toast(`Asked ${name} to share its camera.`); }, 'wide'),
            h('p', { class: 'mute small' }, `${name} has to tap Share for it to start. Screens can be shared from computers; phones and iPads can share their camera.`)),
          theirs.length ? h('div', { class: 'panel stack' }, ...theirs.map((it) => h('div', { class: 'row between' }, h('span', null, h('i', { class: 'rec' }), ` ${name}’s ${it.kind}`), h('div', { class: 'row' }, btn('expand', 'Open', () => go('#/screen'), 'sm'), btn('x', 'Stop', () => stopWatching(it.key), 'sm ghost'))))) : null),
        h('div', { class: 'col' },
          sectionTitle(`Show ${name} yours`),
          h('div', { class: 'panel stack' },
            mine.length ? mine.map((sh) => h('div', { class: 'row between' }, h('span', null, h('i', { class: 'rec' }), ` Showing your ${sh.kind}`), btn('stop', 'Stop', () => (sh.viewers.size > 1 ? stopShareFor(sh, id) : stopShare(sh.sid)), 'sm'))) : null,
            canShareScreen() ? btn('screen', 'Show my screen', () => startShare('screen', [id]).catch((e) => { if (e?.name !== 'NotAllowedError') toast(e.message, { bad: true }); }), 'wide') : null,
            canShareCamera() ? btn('camera', 'Show my camera', () => startShare('camera', [id]).catch((e) => { if (e?.name !== 'NotAllowedError') toast(e.message, { bad: true }); }), 'wide') : null,
            !canShareScreen() ? h('p', { class: 'mute small' }, 'This device can’t share its screen from a browser. It can show its camera.') : null))));
  }
  render();
  return { el, update: render };
}
function stopShareFor(sh, id) {
  sh.viewers.delete(id);
  const p = peerOf(id);
  if (p) { p.send({ t: 'unshare', sid: sh.sid }); p.removeStream(sh.sid); }
  emit('shares');
}

// ---- Send: files and notes
function transferRows(id, purpose) {
  const list = [...transfers.values()].filter((t) => t.peerId === id && (!purpose || t.purpose === purpose)).slice(-6).reverse();
  return list.map((t) => {
    const pct = t.size ? Math.round((t.done / t.size) * 100) : 100;
    const label = t.status === 'failed' ? 'Failed' : t.status === 'sent' ? 'Sent' : t.status === 'got' ? 'Received' : t.status === 'waiting' ? 'Waiting' : `${pct}%`;
    return h('div', { class: 'xfer ' + t.status },
      h('span', { svg: icon(t.dir === 'in' ? 'download' : 'send') }),
      h('div', { class: 'xfer-main' }, h('div', { class: 'row between' }, h('span', { class: 'ell' }, t.name), h('small', { class: 'mute' }, `${label} · ${fmtBytes(t.size)}`)), h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } }))));
  });
}
function sendPane(id) {
  const name = peerOf(id).info.name;
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { if (fileIn.files.length) sendFiles(id, fileIn.files); fileIn.value = ''; } });
  const drop = h('div', { class: 'drop', tabindex: '0', role: 'button', onclick: () => fileIn.click(), onkeydown: (e) => { if (e.key === 'Enter') fileIn.click(); } },
    h('span', { svg: icon('file') }), h('b', null, 'Choose files'), h('span', { class: 'mute small' }, isTouch() ? 'Photos, videos, anything' : 'or drop them here'), fileIn);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files.length) sendFiles(id, e.dataTransfer.files); });
  const text = h('textarea', { class: 'full', rows: '3', maxlength: '4000', placeholder: 'Type a note or paste a link…', 'aria-label': 'Note' });
  const sendText = () => { if (sendNote(id, text.value)) { text.value = ''; toast(`Sent to ${name}`); } };
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendText(); });
  const xfers = h('div', { class: 'xfers' });
  const el = h('div', { class: 'pane send' },
    h('div', { class: 'cols' },
      h('div', { class: 'col' }, sectionTitle(`Send files to ${name}`), drop, xfers),
      h('div', { class: 'col' }, sectionTitle('Send a note or link'), h('div', { class: 'panel stack' }, text, btn('send', 'Send', sendText, 'pri')))));
  const pane = { el, transfers() { xfers.replaceChildren(...transferRows(id)); } };
  pane.transfers();
  return pane;
}

// ---------------------------------------------------------------- inbox
function inboxView() {
  let listEl;
  return {
    name: 'inbox',
    mount(el) {
      localStorage.setItem('rl.seenInbox', String(Date.now()));
      el.replaceChildren(h('section', { class: 'sec' }, h('h1', { class: 'page-title' }, 'Inbox'), h('p', { class: 'mute' }, 'Files and notes your devices sent here. Files stay until you close Remote Link, so save the ones you want to keep.'), (listEl = h('div', { class: 'inbox' }))));
      this.update();
    },
    update() {
      const items = [...received.map((r) => ({ ...r, type: 'file' })), ...notes.map((n) => ({ ...n, type: 'note' }))].sort((a, b) => b.at - a.at);
      listEl.replaceChildren(...(items.length ? items.map(inboxItem) : [h('div', { class: 'empty' }, h('b', null, 'Nothing here yet'), h('p', { class: 'mute' }, 'Open a linked device and use Send.'))]));
      navBadges();
    },
    transfers() {},
  };
}
function inboxItem(it) {
  const del = ibtn('trash', 'Delete', () => deleteItem(it.id), 'ghost');
  if (it.type === 'note') {
    const url = safeUrl(it.text.trim());
    const yt = parseYouTube(it.text.trim());
    return h('div', { class: 'card inbox-item' },
      h('div', { class: 'thumb note', svg: icon('message') }),
      h('div', { class: 'card-text' }, h('p', { class: 'note-text' }, url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, it.text) : it.text), h('small', { class: 'mute' }, `From ${it.from} · ${ago(it.at)}`)),
      h('div', { class: 'card-acts' },
        yt ? ibtn('play', 'Play here', () => playHere({ kind: 'youtube', vid: yt.vid, start: yt.start, name: 'YouTube', from: it.from })) : null,
        ibtn('copy', 'Copy', () => navigator.clipboard?.writeText(it.text).then(() => toast('Copied')).catch(() => toast('Couldn’t copy'))),
        del));
  }
  const kind = it.mime.startsWith('image/') ? 'image' : it.mime.startsWith('video/') ? 'video' : it.mime.startsWith('audio/') ? 'audio' : 'file';
  const thumb = kind === 'image' ? h('img', { class: 'thumb', src: it.url, alt: '' }) : kind === 'video' ? h('video', { class: 'thumb', src: it.url, muted: true, preload: 'metadata' }) : h('div', { class: 'thumb', svg: icon(kind === 'audio' ? 'music' : 'file') });
  const canShareFile = !!navigator.canShare?.({ files: [new File([it.blob], it.name, { type: it.mime })] });
  return h('div', { class: 'card inbox-item' }, thumb,
    h('div', { class: 'card-text' }, h('b', { class: 'ell' }, it.name), h('small', { class: 'mute' }, `${fmtBytes(it.size)} · from ${it.from} · ${ago(it.at)}`)),
    h('div', { class: 'card-acts' },
      kind !== 'file' ? ibtn('expand', 'Show on this screen', () => emit('stagefile', it)) : null,
      canShareFile && isTouch() ? ibtn('share', 'Share or save', () => navigator.share({ files: [new File([it.blob], it.name, { type: it.mime })] }).catch(() => {})) : null,
      h('a', { class: 'ibtn', href: it.url, download: it.name, 'aria-label': 'Save', title: 'Save', svg: icon('download') }),
      del));
}
function playHere(item) {
  go('#/screen');
  setTimeout(() => emit('localshow', item), 50);
}

// ---------------------------------------------------------------- settings + help
function settingsView() {
  let linksEl, persistEl;
  return {
    name: 'settings',
    mount(el) {
      const nameIn = h('input', { class: 'full', value: me.name, maxlength: '28', 'aria-label': 'Device name' });
      nameIn.addEventListener('change', () => { setMe({ name: nameIn.value }); nameIn.value = me.name; toast('Saved'); });
      const kinds = h('div', { class: 'seg wrap' }, ...Object.entries(KINDS).map(([k, label]) => h('button', { class: me.kind === k ? 'on' : '', onclick: () => { setMe({ kind: k }); for (const b of kinds.children) b.classList.toggle('on', b.dataset.k === k); }, 'data-k': k, svg: devIcon(k) }, label)));
      const colors = h('div', { class: 'swatches' }, ...COLORS.map((c) => h('button', { class: 'sw' + (me.color === c ? ' on' : ''), style: { background: c }, 'aria-label': 'Color ' + c, onclick: (e) => { setMe({ color: c }); for (const b of colors.children) b.classList.toggle('on', b === e.currentTarget); } })));
      el.replaceChildren(
        h('h1', { class: 'page-title' }, 'Settings'),
        h('section', { class: 'sec' }, h('h2', null, 'This device'),
          h('div', { class: 'panel stack' }, h('label', { class: 'lbl' }, 'Name'), nameIn, h('label', { class: 'lbl' }, 'Type'), kinds, h('label', { class: 'lbl' }, 'Pointer color'), colors)),
        h('section', { class: 'sec' }, h('h2', null, 'Linked devices'), (linksEl = h('div', { class: 'panel stack' }))),
        h('section', { class: 'sec' }, h('h2', null, 'Keep links forever'), (persistEl = h('div', { class: 'panel stack' }))),
        h('section', { class: 'sec' }, h('h2', null, 'Help'), h('div', { class: 'row wrap' }, btn('help', 'How Remote Link works', () => go('#/help')))),
        h('section', { class: 'sec' }, h('h2', null, 'Start over'),
          h('div', { class: 'panel stack' }, h('p', { class: 'mute small' }, 'Forget this device’s name and every link. Other devices will need to link again.'),
            btn('trash', 'Forget everything', () => confirmBox('Forget everything?', 'All links on this device are removed. This can’t be undone.', 'Forget', () => { for (const l of [...links]) unlink(l.id); setTimeout(() => { forgetEverything(); location.reload(); }, 400); }), 'bad'))),
        h('p', { class: 'mute small center' }, 'Remote Link · made for your own devices · ', h('span', { class: 'mono' }, window.RL_VERSION || 'dev')));
      this.update();
      this.persist();
    },
    async persist() {
      const ok = await askPersist();
      const kids = [h('p', null, ok ? 'This browser has promised to keep your links.' : 'Your links are saved on this device.')];
      if (isIOS() && !isStandalone()) kids.push(h('p', null, h('b', null, 'On iPhone or iPad: '), 'tap the Share button, then ', h('b', null, 'Add to Home Screen'), '. Open Remote Link from your Home Screen from now on. Safari can clear links from websites you haven’t opened for 7 days, but not from Home Screen apps.'));
      else if (isStandalone()) kids.push(h('p', { class: 'mute small' }, 'You’re using the installed app, so links are kept.'));
      else kids.push(h('p', { class: 'mute small' }, 'Tip: install it (browser menu → Install, or Add to Home Screen) so it opens like an app.'));
      persistEl.replaceChildren(...kids);
    },
    update() {
      linksEl.replaceChildren(...(links.length ? links.map((l) => h('div', { class: 'row between' },
        h('div', { class: 'row' }, devBadge(l.kind, l.color, 'sm'), h('div', null, h('b', null, l.name), h('div', { class: 'mute small' }, `Linked ${new Date(l.since).toLocaleDateString()} · ${isOnline(l.id) ? 'online' : 'seen ' + ago(l.lastSeen)}`))),
        btn('unlink', 'Unlink', () => confirmBox(`Unlink ${l.name}?`, `${l.name} won’t be able to connect until you link again.`, 'Unlink', () => unlink(l.id)), 'sm ghost'))) : [h('p', { class: 'mute' }, 'No linked devices yet.')]));
    },
  };
}

function helpView() {
  const q = (t, ...p) => h('div', { class: 'faq' }, h('h3', null, t), ...p.map((x) => h('p', null, x)));
  return {
    name: 'help',
    mount(el) {
      el.replaceChildren(
        h('div', { class: 'row' }, ibtn('back', 'Back', () => go('#/settings'), 'ghost'), h('h1', { class: 'page-title' }, 'How it works')),
        h('div', { class: 'panel' },
          q('Link once, stay linked', 'Open Remote Link on two devices on the same Wi-Fi. They find each other under “Nearby”. Tap Link on one, then Link on the other. Done: from now on they reconnect by themselves whenever Remote Link is open on both.', 'On different networks, use “Show my code” on one device and “Type a code” on the other.'),
          q('Many devices', 'Link as many devices as you like. Show your screen on several at once, or point at the same screen from several phones. Everyone watching sees everyone’s pointer.'),
          q('The remote', 'Open a linked device and use Remote. You can open its Screen, make it full screen, play photos, videos, music, YouTube and messages on it, then play, pause, skip, change the volume and point with your finger.'),
          q('What it can’t do', 'Websites aren’t allowed to move the real mouse or type into other apps on another device, so the remote controls what’s on Remote Link’s Screen, not the whole computer.', 'Browsers also pause pages in the background, so keep Remote Link open (or on its Screen) on the device you want to control.', 'Screens can be shared from computer browsers (Chrome, Edge, Safari, Firefox). iPhones and iPads can share their camera instead.', 'Devices on the same Wi-Fi connect best. Different networks usually work too, but some strict school or work networks block direct connections.'),
          q('Private', 'Devices talk to each other directly and encrypted. A free meeting server (PeerJS) only helps them find each other; it never sees your screen, files or messages. Linked devices prove who they are with a secret key each time they connect.')));
    },
  };
}

// ---------------------------------------------------------------- devices drawer inside the Screen
function renderDrawer(body) {
  const near = nearby.unlinked();
  body.replaceChildren(
    h('h4', null, 'Linked'),
    ...(links.length ? links.map((l) => { const st = statusLine(l); return h('div', { class: 'drow' }, devBadge(l.kind, l.color, 'sm'), h('div', { class: 'card-text' }, h('b', null, l.name), h('div', { class: 'status small' }, h('i', { class: 'dot ' + st.cls }), st.text)), isOnline(l.id) ? btn('remote', 'Remote', () => go(`#/d/${l.id}/remote`), 'sm') : null); }) : [h('p', { class: 'mute small' }, 'None yet.')]),
    h('h4', null, 'Nearby'),
    ...(near.length ? near.map((d) => h('div', { class: 'drow' }, devBadge(d.kind, d.color, 'sm'), h('div', { class: 'card-text' }, h('b', null, d.name), h('div', { class: 'mute small' }, 'On your Wi-Fi')), btn('link', 'Link', () => linkTo(d.id, d.name), 'sm pri'))) : [h('p', { class: 'mute small' }, 'Looking for devices on your Wi-Fi…')]),
    h('h4', null, 'Link with a camera'),
    h('div', { class: 'qr-box', svg: qrMarkup() }),
    h('p', { class: 'mute small' }, 'Point the other device’s Camera at this square.'),
    h('div', { class: 'row wrap' }, btn('hash', 'Show my code', showCodeModal, 'sm'), btn('plus', 'Type a code', enterCodeModal, 'sm')));
}

export const debug = { linkTo, showCodeModal, enterCodeModal, parseYouTube, inviteUrl };

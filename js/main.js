// Start-up: one active Remote Link per browser, then networking, finding, and the screens.
import * as store from './store.js';
import * as net from './net.js';
import * as nearby from './nearby.js';
import * as media from './media.js';
import * as files from './files.js';
import * as stage from './stage.js';
import * as ui from './ui.js';
import { VERSION } from './version.js';
import { h, $ } from './util.js';
import { icon } from './icons.js';

window.RL_VERSION = VERSION;

// Two tabs of the same browser would fight over one device id, so only one stays active.
let active = false;
function claimTab(force) {
  return new Promise((resolve) => {
    if (!('BroadcastChannel' in window)) { active = true; return resolve(true); }
    const bc = new BroadcastChannel('remote-link-tab');
    let done = false;
    bc.onmessage = (e) => {
      const t = e.data?.t;
      if (t === 'who' && active) bc.postMessage({ t: 'me' });
      else if (t === 'me' && !active && !done) { done = true; resolve(false); }
      else if (t === 'take' && active) { sessionStorage.setItem('rl.paused', '1'); location.reload(); }
    };
    if (force) { bc.postMessage({ t: 'take' }); setTimeout(() => { active = true; resolve(true); }, 400); return; }
    bc.postMessage({ t: 'who' });
    setTimeout(() => { if (!done) { done = true; active = true; resolve(true); } }, 250);
  });
}

function showPaused() {
  $('#app').replaceChildren(h('div', { class: 'paused' },
    h('img', { src: 'icons/icon.svg', alt: '', width: 72, height: 72 }),
    h('h1', null, 'Remote Link is open somewhere else'),
    h('p', { class: 'mute' }, 'It’s open in another tab or window of this browser. Only one can be active at a time.'),
    h('button', { class: 'btn pri', svg: icon('refresh'), onclick: async () => { sessionStorage.removeItem('rl.paused'); await claimTab(true); location.reload(); } }, 'Use it here')));
}

async function boot() {
  if (sessionStorage.getItem('rl.paused')) { sessionStorage.removeItem('rl.paused'); showPaused(); return; }
  if (!(await claimTab(false))) { showPaused(); return; }
  if (!window.RTCPeerConnection) {
    $('#app').replaceChildren(h('div', { class: 'paused' }, h('h1', null, 'This browser is too old'), h('p', null, 'Remote Link needs a newer browser (Chrome, Edge, Safari or Firefox).')));
    return;
  }
  await store.restore();
  ui.start();
  if (window.__gum) await window.__gum.catch(() => {}); // automated tests only
  net.start();
  nearby.start();
  store.askPersist();
  registerSW();
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && !new URLSearchParams(location.search).has('sw')) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) ui.toast('Remote Link was updated.', { action: { label: 'Reload', fn: () => location.reload() }, ms: 15000 });
  });
}

window.__rl = { store, net, nearby, media, files, stage, ui };
boot();

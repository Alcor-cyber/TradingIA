// Notifications : son (WebAudio), notifications locales, abonnement Web Push (iOS 16.4+ en mode écran d'accueil).
let audioCtx;

/** Débloque l'audio (iOS exige un geste utilisateur). */
export function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* pas d'audio */ }
}

/** Petit carillon à deux tons ; grave pour une alerte de vente. */
export function playSound(kind = 'alert') {
  if (!audioCtx) return;
  const tones = kind === 'sell' ? [660, 440, 330] : kind === 'report' ? [523, 659, 784] : [880, 1175];
  const t0 = audioCtx.currentTime;
  tones.forEach((f, i) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t0 + i * 0.18);
    g.gain.exponentialRampToValueAtTime(0.25, t0 + i * 0.18 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.3);
    o.connect(g).connect(audioCtx.destination);
    o.start(t0 + i * 0.18); o.stop(t0 + i * 0.18 + 0.32);
  });
  if (navigator.vibrate) navigator.vibrate(kind === 'sell' ? [200, 100, 200] : 150);
}

export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const permission = () => ('Notification' in window ? Notification.permission : 'unsupported');

export async function requestPermission() {
  if (!('Notification' in window)) return 'unsupported';
  return Notification.requestPermission();
}

/** Notification locale via le service worker (quand l'appli est ouverte et sans serveur). */
export async function localNotify({ title, body, tag, url }) {
  if (permission() !== 'granted') return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, { body, tag, data: { url }, icon: 'icons/icon-192.png', badge: 'icons/badge-72.png' });
    return true;
  } catch { return false; }
}

const b64ToBytes = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

/** Abonne l'appareil aux push du Worker. Retourne l'abonnement JSON. */
export async function subscribePush(vapidPublicKey) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const current = sub.options?.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey)));
    const wanted = btoa(String.fromCharCode(...b64ToBytes(vapidPublicKey)));
    if (current && current !== wanted) { await sub.unsubscribe(); sub = null; }
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidPublicKey) });
  return sub.toJSON();
}

export async function unsubscribePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
}

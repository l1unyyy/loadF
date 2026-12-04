(async () => {
// Safari может передавать жест масштабирования отдельно от touch-action.
for (const event of ['gesturestart', 'gesturechange']) {
  document.addEventListener(event, gesture => gesture.preventDefault(), { passive: false });
}

// Подключение к Telegram (если открыто не в Telegram, просто пропустим)
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
  if (tg.isVersionAtLeast?.('7.7')) tg.disableVerticalSwipes?.();
  const user = tg.initDataUnsafe && tg.initDataUnsafe.user;
  if (user) {
    document.getElementById('name').textContent = user.first_name;
    const avatar = document.getElementById('avatar');
    if (user.photo_url) {
      avatar.style.backgroundImage = `url(${user.photo_url})`;
      avatar.textContent = '';
    } else {
      avatar.textContent = user.first_name[0];
    }
  }
}

async function fetchWithTimeout(url, options = {}, timeout = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    // These endpoints have small JSON responses. Buffer the body under the same deadline.
    const body = await response.arrayBuffer();
    return new Response(body, {
      status: response.status, statusText: response.statusText, headers: response.headers
    });
  } finally {
    clearTimeout(timer);
  }
}

async function loadProfileBadge() {
  if (!tg?.initData) return;
  try {
    const response = await fetchWithTimeout('/api/profile', { method: 'POST', body: tg.initData }, 5000);
    if (response.ok) {
      const profile = await response.json();
      document.getElementById('owner-badge').hidden = profile.owner !== true;
    }
  } catch {
    // При недоступном сервере профиль открывается с обычным оформлением.
  }
}

// The server establishes the media session before any track or image requests.
await loadProfileBadge();

// Переключение вкладок
const tabs = document.querySelectorAll('.tab');
const screens = document.querySelectorAll('.screen');

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let lastHaptic = -Infinity;

function haptic(method, value) {
  const feedback = tg?.HapticFeedback;
  const now = performance.now();
  if (typeof feedback?.[method] !== 'function' || now - lastHaptic < 50) return;
  lastHaptic = now;
  try {
    if (value === undefined) feedback[method]();
    else feedback[method](value);
  } catch {
    // Тактильный отклик зависит от клиента Telegram.
  }
}

const scrollArea = document.querySelector('.main');
const scrollPositions = new Map();
let activeTab = document.querySelector('.tab.active');

function showScreen(tab, animate = true) {
  if (tab === activeTab) return;

  scrollPositions.set(activeTab.dataset.screen, scrollArea.scrollTop);
  activeTab = tab;
  tabs.forEach(item => item.classList.toggle('active', item === tab));
  screens.forEach(screen => {
    const active = screen.id === tab.dataset.screen;
    screen.classList.toggle('active', active);
    screen.classList.toggle('is-entering', active && animate);
  });
  scrollArea.scrollTop = scrollPositions.get(tab.dataset.screen) ?? 0;
  if (tab.dataset.screen === 'favorites') {
    loadFavoriteDurations();
    syncFavorites();
  }
  if (tab.dataset.screen === 'profile') loadProfileBadge();
}

tabs.forEach(tab => {
  tab.addEventListener('click', () => {
    if (tab === activeTab) return;
    showScreen(tab);
    haptic('selectionChanged');
  });
});

const palettes = [
  ['#593952', '#f5bbac'],
  ['#403766', '#c4b8ff'],
  ['#234b45', '#b7dec7']
];
const audio = document.getElementById('audio');
const play = document.getElementById('play');
const status = document.getElementById('status');
const shuffle = document.getElementById('shuffle');
const repeat = document.getElementById('repeat');
const seek = document.getElementById('seek');
const elapsed = document.getElementById('elapsed');
const durationLabel = document.getElementById('duration');
const app = document.querySelector('.app');
const skip = document.getElementById('next');
const previous = document.getElementById('previous');
let currentTrack = null;
let loading = false;

const WAVE_PREFETCH_LIMIT = 20;
const WAVE_REPEAT_MS = 60 * 60 * 1000;
const WAVE_RECENT_API_LIMIT = 256;
// Оставляем серверу слот для трека, который пользователь выбрал вручную.
const WAVE_PREFETCH_PARALLEL = 3;
const upcoming = [];
let generation = 0;
let listing = null;
let activeDownloads = 0;
let loadingQueueCover = false;
let playingUrl = null;
const coverImage = document.getElementById('track-cover');
coverImage.onload = () => { coverImage.hidden = false; };
coverImage.onerror = () => { coverImage.hidden = true; };

const scene = document.getElementById('wave-scene');
const scenePlay = document.getElementById('scene-play');
const sceneSong = document.getElementById('scene-song');
const sceneArtist = document.getElementById('scene-artist');
const sceneClock = document.getElementById('scene-clock');
const sceneSpots = [...scene.querySelectorAll('.scene__spot')];
const connection = navigator.connection;
const limitedHardware = navigator.deviceMemory <= 2 || navigator.hardwareConcurrency <= 4;

function updateSceneEconomy() {
  scene.classList.toggle('is-economical', limitedHardware || Boolean(connection?.saveData));
}

updateSceneEconomy();

let sceneMotionFrame;
const idleSceneSpeed = 0.4;
let sceneSpeed = idleSceneSpeed;

// TEMP: сохранение палитры карточки.
const sceneVariant = document.getElementById('scene-variant');
const sceneStorageKey = 'moya-volna.scene-variant';

function setSceneVariant(value) {
  if (![...sceneVariant.options].some(option => option.value === value)) return;
  scene.dataset.variant = value;
  sceneVariant.value = value;
}

try {
  const saved = localStorage.getItem(sceneStorageKey);
  const previousPalettes = {
    ember: 'sunset', lime: 'mint', green: 'mint', cyan: 'ocean', rose: 'rainbow', blue: 'ocean'
  };
  setSceneVariant(previousPalettes[saved] ?? saved);
} catch {
  // При недоступном хранилище остается вариант по умолчанию.
}

sceneVariant.addEventListener('change', () => {
  setSceneVariant(sceneVariant.value);
  haptic('selectionChanged');
  try {
    localStorage.setItem(sceneStorageKey, sceneVariant.value);
  } catch {
    // Выбор действует до закрытия страницы.
  }
});


// ===== Анимации карточки (цвета берутся из выбранной темы) =====
const fxSelect = document.getElementById('scene-motion');
const fxStorageKey = 'moya-volna.scene-motion';
const fxCanvas = document.createElement('canvas');
fxCanvas.className = 'scene__fx';
scene.querySelector('.scene__veil').append(fxCanvas);
const fx = fxCanvas.getContext('2d');
let fxW = 0, fxH = 0, fxT = 0, fxSpeed = .55, fxLast = 0, fxFrame = 0, fxRaf = 0, fxDirty = true, fxRGB = [];
const fxR = n => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

function fxColors() {
  const s = getComputedStyle(scene);
  fxRGB = [1, 2, 3, 4, 5].map(i => {
    const h = s.getPropertyValue('--spot-' + i).trim();
    return [1, 3, 5].map(k => parseInt(h.slice(k, k + 2), 16) || 255);
  });
}
// Цвет палитры: p — позиция 0..5 (плавный переход между цветами), a — прозрачность.
function fxM(p, a = 1) {
  p = ((p % 5) + 5) % 5;
  const k = Math.floor(p), f = p - k, c1 = fxRGB[k], c2 = fxRGB[(k + 1) % 5];
  return `rgba(${[0, 1, 2].map(j => Math.round(c1[j] + (c2[j] - c1[j]) * f)).join(',')},${a})`;
}
function fxResize() {
  const d = scene.classList.contains('is-economical') ? 1 : Math.min(devicePixelRatio || 1, 2);
  fxW = scene.clientWidth; fxH = scene.clientHeight;
  fxCanvas.width = fxW * d; fxCanvas.height = fxH * d;
  fx.setTransform(d, 0, 0, d, 0, 0);
  fxDirty = true;
}
new ResizeObserver(fxResize).observe(scene);

const fxModes = {
  // Круговой спектр
  ring(t) {
    const cx = fxW / 2, cy = fxH * .5, r = Math.min(fxW, fxH) * .2, n = 72;
    fx.lineCap = 'round'; fx.lineWidth = 3; fx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const a = i / n * 6.2832 + t * .15;
      const v = .5 + .5 * Math.sin(t * 2.2 + i * .5) * Math.sin(t * 1.1 + i * .19);
      const l = fxH * (.04 + .2 * v);
      fx.strokeStyle = fxM(i / n * 5, .9);
      fx.beginPath();
      fx.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      fx.lineTo(cx + Math.cos(a) * (r + l), cy + Math.sin(a) * (r + l));
      fx.stroke();
    }
  },
  // Радиальные лучи
  rays(t) {
    const cx = fxW / 2, cy = fxH * .5, n = 44, r0 = fxH * .07;
    fx.globalCompositeOperation = 'lighter'; fx.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const a = i / n * 6.2832 - t * .2;
      const v = .5 + .5 * Math.sin(t * 1.7 + i * 1.3) * Math.cos(t * .9 + i * .41);
      const r1 = r0 + fxH * (.08 + .4 * v);
      fx.strokeStyle = fxM(i / n * 5 + t * .2, .35 + .5 * v);
      fx.lineWidth = 2 + 2 * v;
      fx.beginPath();
      fx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      fx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      fx.stroke();
    }
    const gr = fx.createRadialGradient(cx, cy, 0, cx, cy, r0 * 2.4);
    gr.addColorStop(0, fxM(1, .7)); gr.addColorStop(1, fxM(1, 0));
    fx.fillStyle = gr; fx.fillRect(0, 0, fxW, fxH);
  },
  // Частицы
  particles(t) {
    const n = scene.classList.contains('is-economical') ? 36 : 64;
    fx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const x = fxR(i) * fxW + Math.sin(t * .4 + i) * 14;
      const y = fxH + 10 - ((fxR(i + 9) * fxH + t * (8 + fxR(i + 3) * 22)) % (fxH + 20));
      const r = 1 + fxR(i + 5) * 3, a = .35 + .5 * fxR(i + 1) * (.6 + .4 * Math.sin(t * 2 + i));
      fx.fillStyle = fxM(fxR(i + 7) * 5, a * .25); fx.beginPath(); fx.arc(x, y, r * 3, 0, 6.2832); fx.fill();
      fx.fillStyle = fxM(fxR(i + 7) * 5, a); fx.beginPath(); fx.arc(x, y, r, 0, 6.2832); fx.fill();
    }
  },
  // Геометрия: вложенные вращающиеся многоугольники
  geo(t) {
    const cx = fxW / 2, cy = fxH * .5, sides = [3, 4, 6, 5, 8, 3], u = Math.min(fxW, fxH);
    fx.globalCompositeOperation = 'lighter'; fx.lineWidth = 1.6; fx.lineJoin = 'round';
    sides.forEach((n, k) => {
      const R = u * (.07 + .06 * k) * (1 + .08 * Math.sin(t * 1.4 + k));
      const rot = t * (.25 + .08 * k) * (k % 2 ? -1 : 1);
      fx.beginPath();
      for (let i = 0; i <= n; i++) {
        const a = rot + i / n * 6.2832;
        i ? fx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R) : fx.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      }
      fx.fillStyle = fxM(k * .9, .06); fx.fill();
      fx.strokeStyle = fxM(k * .9 + t * .1, .9); fx.stroke();
    });
  },
};

function fxTick(now) {
  fxRaf = requestAnimationFrame(fxTick);
  if (document.hidden || !fxW || !fxH) { fxLast = 0; return; }
  let dt = fxLast ? Math.min((now - fxLast) / 1000, .1) : 0;
  fxLast = now;
  if (reducedMotion.matches) { if (!fxDirty) return; dt = 0; }
  fxSpeed += ((play.classList.contains('is-playing') ? 1.7 : .55) - fxSpeed) * Math.min(1, dt * 3);
  fxT += dt * fxSpeed; fxDirty = false;
  if (!fxRGB.length || ++fxFrame % 45 === 0) fxColors();
  fx.globalCompositeOperation = 'source-over'; fx.globalAlpha = 1;
  fx.fillStyle = '#0b0b10'; fx.fillRect(0, 0, fxW, fxH);
  fxModes[scene.dataset.motion]?.(fxT);
  fx.globalCompositeOperation = 'source-over';
}

function setSceneAnimation(value) {
  if (value !== 'waves' && !fxModes[value]) value = 'waves';
  scene.dataset.motion = value;
  fxSelect.value = value;
  cancelAnimationFrame(fxRaf);
  fxColors(); fxDirty = true; fxLast = 0;
  if (value !== 'waves') fxRaf = requestAnimationFrame(fxTick);
}

try { setSceneAnimation(localStorage.getItem(fxStorageKey) || 'waves'); } catch { setSceneAnimation('waves'); }

fxSelect.addEventListener('change', () => {
  setSceneAnimation(fxSelect.value);
  haptic('selectionChanged');
  try { localStorage.setItem(fxStorageKey, fxSelect.value); } catch { /* до закрытия страницы */ }
});
sceneVariant.addEventListener('change', () => { fxColors(); fxDirty = true; });

scenePlay.addEventListener('click', () => play.click());

function setSceneMotion(playing) {
  cancelAnimationFrame(sceneMotionFrame);
  if (reducedMotion.matches) {
    scene.classList.remove('is-drifting');
    sceneSpeed = idleSceneSpeed;
    return;
  }
  scene.classList.add('is-drifting');
  const animations = sceneSpots
    .flatMap(spot => spot.getAnimations?.() ?? [])
    .filter(animation => animation.animationName === 'spot-drift');
  if (!animations.length || animations.some(animation => !animation.updatePlaybackRate)) {
    return;
  }

  const from = sceneSpeed;
  const to = playing ? 1.8 : idleSceneSpeed;
  const started = performance.now();

  function step(now) {
    const progress = Math.min(1, (now - started) / (playing ? 420 : 650));
    sceneSpeed = from + (to - from) * (1 - (1 - progress) ** 2);
    animations.forEach(animation => animation.updatePlaybackRate(sceneSpeed));
    if (progress < 1) sceneMotionFrame = requestAnimationFrame(step);
  }

  animations.forEach(animation => animation.updatePlaybackRate(from));
  sceneMotionFrame = requestAnimationFrame(step);
}

reducedMotion.addEventListener('change', () => setSceneMotion(!audio.paused && !audio.ended));
connection?.addEventListener('change', () => {
  updateSceneEconomy();
  setSceneMotion(!audio.paused && !audio.ended);
});
setSceneMotion(false);

const mediaSession = navigator.mediaSession;
const previousTracks = [];

function updateMediaMetadata(track) {
  if (!mediaSession || typeof MediaMetadata !== 'function') return;
  const metadata = new MediaMetadata({
    title: track.title || 'Без названия',
    artist: track.performer || ''
  });
  mediaSession.metadata = metadata;
  if (!track.cover) return;

  // Переиспользуем уже загружаемую обложку мини-плеера и HTTP-кеш.
  const src = coverImage.src;
  coverImage.decode().then(() => {
    if (mediaSession.metadata !== metadata) return;
    metadata.artwork = [{ src, sizes: coverImage.naturalWidth + 'x' + coverImage.naturalHeight }];
  }).catch(() => {
    // При недоступной обложке сохраняем название и исполнителя.
  });
}

function updateMediaPosition() {
  if (!mediaSession) return;
  mediaSession.playbackState = audio.paused || audio.ended ? 'paused' : 'playing';
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
    mediaSession.setPositionState?.();
    return;
  }
  mediaSession.setPositionState?.({
    duration: audio.duration,
    position: Math.max(0, Math.min(audio.currentTime, audio.duration)),
    playbackRate: audio.playbackRate
  });
}

function registerMediaActions() {
  if (!mediaSession?.setActionHandler) return;

  function seekTo(position) {
    if (Number.isFinite(audio.duration) && Number.isFinite(position)) {
      audio.currentTime = Math.max(0, Math.min(position, audio.duration));
    }
  }

  const handlers = {
    play: () => { if (audio.paused) play.click(); },
    pause: () => audio.pause(),
    nexttrack: () => skip.click(),
    previoustrack: () => previous.click(),
    seekbackward: null,
    seekforward: null,
    seekto: ({ seekTime }) => seekTo(seekTime)
  };

  for (const [action, handler] of Object.entries(handlers)) {
    try {
      mediaSession.setActionHandler(action, handler);
    } catch (error) {
      // WebView может поддерживать только часть системных команд.
      if (error.name !== 'NotSupportedError' && error.name !== 'TypeError') throw error;
    }
  }
}

async function downloadAhead(entry) {
  const timer = setTimeout(() => entry.controller.abort(), 60000);
  try {
    const response = await fetch(entry.track.src, { signal: entry.controller.signal });
    if (response.ok) entry.blob = await response.blob();
  } catch {
    // При сбое отдельного файла плеер сможет повторить обычный запрос.
  } finally {
    clearTimeout(timer);
    activeDownloads--;
    startDownloads();
  }
}

function preloadQueueCover(entry) {
  loadingQueueCover = true;
  const image = new Image();
  entry.coverImage = image;
  let finished = false;

  function finish(keepImage) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    if (!keepImage) image.removeAttribute('src');
    loadingQueueCover = false;
    startDownloads();
  }

  entry.cancelCover = () => finish(false);
  const timeout = setTimeout(entry.cancelCover, 15000);
  image.src = entry.track.cover;
  image.decode().then(() => finish(true), entry.cancelCover);
}

function startDownloads() {
  if (audio.paused || audio.loop) return;
  if (!loadingQueueCover && activeDownloads < WAVE_PREFETCH_PARALLEL) {
    const entry = upcoming.find(item => item.track.cover && !item.coverImage);
    if (entry) preloadQueueCover(entry);
  }

  for (const entry of upcoming) {
    if (activeDownloads + Number(loadingQueueCover) >= WAVE_PREFETCH_PARALLEL) break;
    if (!entry.download) {
      activeDownloads++;
      entry.controller = new AbortController();
      entry.download = downloadAhead(entry);
    }
  }
}

function clearQueue() {
  generation++;
  listing?.controller.abort();
  listing = null;
  for (const entry of upcoming.splice(0)) {
    entry.controller?.abort();
    entry.cancelCover?.();
  }
}

// Один набор параметров Beta на исполнителя. Сигналы прослушивания храним локально.
const waveTasteKey = 'loadF.waveTaste.' + (tg?.initDataUnsafe?.user?.id ?? 'guest');
const waveRecentKey = waveTasteKey + '.recent';
const waveRecent = new Map();
let waveCurrentStarted = false;

function waveSongKey(track) {
  const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\p{P}\s]+/gu, ' ').trim();
  const artist = normalize(track.performer);
  const title = normalize(track.title);
  return artist && title && title !== 'без названия' ? JSON.stringify([artist, title]) : '';
}

function recentWaveTracks(now = Date.now()) {
  const cutoff = now - WAVE_REPEAT_MS;
  for (const [id, info] of waveRecent) {
    if (info.at <= cutoff || info.at > now) waveRecent.delete(id);
  }
  try {
    const saved = JSON.parse(localStorage.getItem(waveRecentKey) || '[]');
    for (const { id, key, at } of saved) {
      if (typeof id !== 'string' || typeof key !== 'string' || !Number.isFinite(at)
        || at <= cutoff || at > now) continue;
      if (at > (waveRecent.get(id)?.at ?? -Infinity)) waveRecent.set(id, { id, key, at });
    }
  } catch {
    // При недоступном хранилище ограничение продолжает работать в текущем сеансе.
  }
  return waveRecent;
}

function rememberWaveTrack(track) {
  const now = Date.now();
  recentWaveTracks(now);
  const id = String(track.id);
  waveRecent.set(id, { id, key: waveSongKey(track), at: now });
  try {
    localStorage.setItem(waveRecentKey, JSON.stringify([...waveRecent.values()]));
  } catch {
    // Ограничение уже сохранено в памяти этого сеанса.
  }
}

function eligibleWaveTracks(tracks, queued = []) {
  const recent = recentWaveTracks();
  const ids = new Set(recent.keys());
  const keys = new Set([...recent.values()].map(item => item.key).filter(Boolean));
  const add = track => {
    const id = String(track.id);
    const key = waveSongKey(track);
    if (ids.has(id) || (key && keys.has(key))) return false;
    ids.add(id);
    if (key) keys.add(key);
    return true;
  };
  // Заблокированные ID всё равно могут добавлять ключ альтернативного издания.
  for (const track of [currentTrack, ...queued].filter(Boolean)) {
    ids.add(String(track.id));
    const key = waveSongKey(track);
    if (key) keys.add(key);
  }
  return tracks.filter(add);
}

function waveQueueQuery(queued = [], attempted = [], initialRandom = false) {
  const ids = [currentTrack, ...queued].filter(Boolean).map(track => String(track.id));
  const historyIds = [...recentWaveTracks().values()].sort((a, b) => b.at - a.at).map(item => item.id);
  const recent = [...new Set([...attempted, ...historyIds])]
    .filter(id => /^[1-9]\d{0,18}$/.test(id)).slice(0, WAVE_RECENT_API_LIMIT);
  const query = new URLSearchParams({
    exclude: ids.join(','),
    recent: recent.join(','),
    shuffle: initialRandom || shuffle.getAttribute('aria-pressed') === 'true' ? '1' : '0'
  });
  const preferences = wavePreferences();
  const personalized = query.get('shuffle') !== '1' && preferences.size > 0;
  if (personalized) {
    query.set('personalized', '1');
    const preferred = [...preferences].filter(([, [yes, no]]) => yes > no);
    preferred.sort((a, b) => (b[1][0] - b[1][1]) - (a[1][0] - a[1][1]));
    for (const [artist] of preferred.slice(0, 8)) {
      const parameter = new URLSearchParams({ artist });
      if (query.toString().length + parameter.toString().length < 7500) query.append('artist', artist);
    }
  }
  return { query, personalized };
}

let waveHistory = new Map();
let waveDislikes = new Map();
try {
  const saved = JSON.parse(localStorage.getItem(waveTasteKey));
  waveHistory = new Map(saved?.history ?? []);
  waveDislikes = new Map(saved?.dislikes ?? []);
} catch {
  // При недоступном хранилище волна обучается в текущем сеансе.
}

function saveWaveTaste() {
  try {
    localStorage.setItem(waveTasteKey, JSON.stringify({
      history: [...waveHistory],
      dislikes: [...waveDislikes]
    }));
  } catch {
    // Продолжаем воспроизведение при недоступном хранилище.
  }
}

const waveSetupKey = waveTasteKey + '.setup';
let startingArtists = null;
try {
  const saved = JSON.parse(localStorage.getItem(waveSetupKey));
  if (Array.isArray(saved)) startingArtists = saved.filter(artist => typeof artist === 'string').slice(0, 8);
} catch {
  // При недоступном хранилище выбор действует в текущем сеансе.
}

function wavePreferences() {
  const preferences = new Map([...waveHistory].map(([artist, counts]) => [artist, [...counts]]));
  for (const artist of startingArtists ?? []) {
    const [yes, no] = preferences.get(artist) ?? [0, 0];
    preferences.set(artist, [yes + 2, no]);
  }
  for (const [artist, positive] of [
    ...[...reactions.values()].filter(Boolean).map(track => [track.performer, true]),
    ...[...waveDislikes.values()].map(artist => [artist, false])
  ]) {
    if (!artist) continue;
    const counts = preferences.get(artist) ?? [0, 0];
    counts[positive ? 0 : 1] += 3;
    preferences.set(artist, counts);
  }
  return preferences;
}

function recordWaveListening() {
  const artist = currentTrack?.performer;
  if (!artist || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  if (reactions.has(String(currentTrack.id)) || waveDislikes.has(String(currentTrack.id))) return;
  const played = audio.played;
  let seconds = 0;
  for (let i = 0; i < played.length; i++) seconds += played.end(i) - played.start(i);
  if (!seconds) return;
  const fraction = Math.min(1, seconds / audio.duration);
  const [yes, no] = waveHistory.get(artist) ?? [0, 0];
  const reward = fraction >= .9 ? 1 : fraction >= .5 ? .65 : fraction >= .2 ? .35 : 0;
  // Постепенно уменьшаем вес старых прослушиваний.
  waveHistory.set(artist, [yes * .95 + reward, no * .95 + 1 - reward]);
  saveWaveTaste();
}

// Marsaglia–Tsang для Gamma(shape >= 1); отношение двух Gamma даёт Beta.
function sampleGamma(shape) {
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    const normal = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
    const base = 1 + c * normal;
    if (base <= 0) continue;
    const v = base ** 3;
    const u = Math.random();
    if (Math.log(u) < .5 * normal ** 2 + d * (1 - v + Math.log(v))) return d * v;
  }
}

function rankWaveTracks(tracks, preferences) {
  const scores = new Map();
  const candidates = tracks.filter(track => !waveDislikes.has(String(track.id))
    && reactions.get(String(track.id)) !== false);
  for (const track of candidates) {
    if (scores.has(track.performer)) continue;
    const [yes, no] = preferences.get(track.performer) ?? [0, 0];
    const positive = sampleGamma(1 + yes);
    scores.set(track.performer, positive / (positive + sampleGamma(1 + no)));
  }

  const ranked = [];
  const counts = new Map();
  while (candidates.length) {
    const score = track => scores.get(track.performer) / (1 + (counts.get(track.performer) ?? 0));
    const best = candidates.reduce((index, track, i) => score(track) > score(candidates[index]) ? i : index, 0);
    const [track] = candidates.splice(best, 1);
    ranked.push(track);
    counts.set(track.performer, (counts.get(track.performer) ?? 0) + 1);
  }
  return ranked;
}

async function fillQueue() {
  if (audio.paused || audio.loop || !currentTrack || listing || upcoming.length >= WAVE_PREFETCH_LIMIT) return;
  const version = generation;
  const queuedAtRequest = upcoming.length;
  let consumedDuringRequest = false;
  const controller = new AbortController();
  const { query, personalized } = waveQueueQuery(upcoming.map(entry => entry.track));
  const timer = setTimeout(() => controller.abort(), 10000);
  const job = fetch('/api/wave/queue?' + query, { signal: controller.signal })
    .then(async response => {
      if (!response.ok) return;
      const tracks = await response.json();
      if (version !== generation) return;
      consumedDuringRequest = upcoming.length < queuedAtRequest;
      const availableSlots = WAVE_PREFETCH_LIMIT - upcoming.length;
      const ordered = personalized ? rankWaveTracks(tracks, wavePreferences()) : tracks;
      const candidates = eligibleWaveTracks(ordered, upcoming.map(entry => entry.track));
      for (const track of candidates.slice(0, availableSlots)) upcoming.push({ track });
      startDownloads();
    })
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      if (version !== generation) return;
      listing = null;
      if (consumedDuringRequest) fillQueue();
    });
  listing = { controller, job };
}

function showPlayback(playing, message) {
  play.classList.toggle('is-playing', playing);
  const label = playing ? 'Пауза' : 'Воспроизвести';
  play.setAttribute('aria-label', label);
  scenePlay.setAttribute('aria-label', label);
  setSceneMotion(playing);
  app.classList.toggle('paused', !playing);
  status.textContent = message;
}

async function startPlayback() {
  const track = currentTrack;
  status.textContent = 'Загружаю аудио…';
  if (audio.error) audio.load();
  try {
    const playback = audio.play();
    startDownloads();
    fillQueue();
    await playback;
  } catch (error) {
    if (track !== currentTrack || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') showPlayback(false, 'Нажми «Играть»');
    else showPlayback(false, 'Трек недоступен. Нажми «Дальше».');
  }
}

let playWhenSelected = false;

function takeWaveQueueEntry() {
  while (upcoming.length) {
    const entry = upcoming.shift();
    if (eligibleWaveTracks([entry.track]).length) return entry;
    entry.controller?.abort();
    entry.cancelCover?.();
  }
  return null;
}

async function fetchFreshWaveTrack(signal) {
  const attempted = [];
  // Ищем несколько страниц, если разные ID относятся к одной и той же песне.
  for (let page = 0; page < 4; page++) {
    const { query, personalized } = waveQueueQuery([], attempted, !currentTrack);
    const response = await fetch('/api/wave/queue?' + query, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Каталог недоступен. Попробуй ещё раз.');
    const tracks = await response.json();
    if (!tracks.length) break;
    const ordered = personalized ? rankWaveTracks(tracks, wavePreferences()) : tracks;
    const [track] = eligibleWaveTracks(ordered);
    if (track) return track;
    attempted.push(...tracks.map(track => String(track.id)));
  }
  throw new Error('Не нашёл треков без повтора за последний час. Попробуй позже или выбери песню вручную.');
}

async function nextTrack(startPlaying) {
  if (loading) return;
  loading = true;
  playWhenSelected = startPlaying;
  skip.disabled = true;
  previous.disabled = true;
  audio.pause();
  showPlayback(false, 'Выбираю трек…');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    if (!upcoming.length && listing) await listing.job;
    const entry = takeWaveQueueEntry();
    const track = entry?.track ?? await fetchFreshWaveTrack(controller.signal);
    rememberWaveTrack(track);
    // Готовый файл можно запустить прямо в обработчике нажатия.
    // Если файл ещё грузится, обычное воспроизведение использует общий кеш сервера.
    const blob = entry?.blob;
    if (!blob) entry?.controller?.abort();
    useTrack(track, blob, playWhenSelected);
  } catch (error) {
    const message = error.name === 'Error' ? error.message : 'Не удалось получить трек. Попробуй ещё раз.';
    showPlayback(false, message);
    haptic('notificationOccurred', 'error');
  } finally {
    clearTimeout(timeout);
    loading = false;
    playWhenSelected = false;
    skip.disabled = false;
    previous.disabled = !currentTrack;
  }
}

function useTrack(track, blob, startPlaying, rememberPrevious = true) {
  if (rememberPrevious && currentTrack && currentTrack.id !== track.id) {
    previousTracks.push(currentTrack);
    if (previousTracks.length > 50) previousTracks.shift();
  }
  const previousUrl = playingUrl;
  playingUrl = blob ? URL.createObjectURL(blob) : null;
  audio.src = playingUrl || track.src;
  if (previousUrl) URL.revokeObjectURL(previousUrl);
  currentTrack = track;
  waveCurrentStarted = false;
  updateReactionButtons();
  for (const result of document.querySelectorAll('#search-matches [data-track-id], #favorite-tracks [data-track-id]')) {
    if (result.dataset.trackId === String(track.id)) result.setAttribute('aria-current', 'true');
    else result.removeAttribute('aria-current');
  }
  coverImage.hidden = true;
  if (track.cover) {
    coverImage.src = track.cover;
    if (coverImage.complete && coverImage.naturalWidth) coverImage.hidden = false;
  } else coverImage.removeAttribute('src');
  sceneSong.textContent = track.title || 'Без названия';
  sceneArtist.textContent = track.performer || '';
  updateMediaMetadata(track);
  updateMediaPosition();
  document.getElementById('track-title').textContent = track.title;
  document.getElementById('performer').textContent = track.performer;
  document.getElementById('lyrics-track').textContent = track.title;
  document.getElementById('lyrics-body').textContent = 'Для этого трека текст пока не добавлен.';
  const [ink, glow] = palettes[track.id % palettes.length];
  app.style.setProperty('--ink', ink);
  app.style.setProperty('--glow', glow);
  updateTimeline(0, 0);
  showPlayback(false, startPlaying ? 'Запускаю…' : 'Готов к запуску');
  if (startPlaying) startPlayback();
}

const searchForm = document.getElementById('track-search');
const searchInput = document.getElementById('search-query');
const panel = document.getElementById('search-results');
const results = document.getElementById('search-matches');
const playerCard = document.querySelector('.player');
let searchPlayerAnimation;
let searchTimer;
let searchRequest;

const like = document.getElementById('like');
const dislike = document.getElementById('dislike');
const favorites = document.getElementById('favorite-tracks');
const reactionKey = 'loadF.reactions.' + (tg?.initDataUnsafe?.user?.id ?? 'guest');
const syncKey = reactionKey + '.sync';
let reactions = new Map();
let pendingFavorites = new Map();
let importedFavorites = false;
let syncingFavorites = false;
let resettingWave = false;
let waveRevision = 0;
try {
  const saved = JSON.parse(localStorage.getItem(syncKey));
  reactions = new Map(saved?.reactions ?? JSON.parse(localStorage.getItem(reactionKey) || '[]'));
  pendingFavorites = new Map(saved?.pending ?? []);
  importedFavorites = saved?.imported === true;
  waveRevision = saved?.revision ?? 0;
} catch {
  // При недоступном хранилище реакции действуют в текущем сеансе.
}

function queueFavoriteChange(id, liked) {
  if (!tg?.initData) return;
  pendingFavorites.set(id, [Number(id), liked]);
  syncFavorites();
}

async function syncFavorites() {
  if (!tg?.initData || syncingFavorites || resettingWave) return;
  syncingFavorites = true;
  if (!importedFavorites) {
    for (const [id, track] of reactions) {
      if (track && !pendingFavorites.has(id)) pendingFavorites.set(id, [Number(track.id), true, 'legacy']);
    }
  }
  const sent = new Map([...pendingFavorites].slice(0, 250));
  let acknowledged = false;
  try {
    const response = await fetchWithTimeout('/api/wave/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initData: tg.initData,
        revision: waveRevision,
        legacy: [...sent.values()].filter(change => change[2] === 'legacy').map(change => change[0]),
        changes: [...sent.values()].filter(change => change.length === 2)
      })
    });
    if (!response.ok) return;
    const tracks = await response.json();
    if (!Array.isArray(tracks) || resettingWave) return;
    const revision = Number(response.headers.get('X-Wave-Revision') ?? waveRevision);
    if (Number.isSafeInteger(revision) && revision > waveRevision) {
      applyWaveReset(revision);
      return;
    }

    for (const [id, change] of sent) {
      if (pendingFavorites.get(id) === change) pendingFavorites.delete(id);
    }
    const previousIds = [...reactions].filter(([, track]) => track).map(([id]) => id);
    const merged = new Map([...reactions].filter(([, track]) => track === false));
    for (const track of tracks) {
      const id = String(track.id);
      if (pendingFavorites.has(id)) continue;
      const duration = reactions.get(id)?.duration;
      merged.set(id, duration > 0 ? { ...track, duration } : track);
    }
    for (const [id, [, liked]] of pendingFavorites) {
      if (liked && reactions.get(id)) merged.set(id, reactions.get(id));
    }
    reactions = merged;
    importedFavorites = true;
    acknowledged = true;
    saveReactions();
    updateReactionButtons();
    const nextIds = [...reactions].filter(([, track]) => track).map(([id]) => id);
    if (JSON.stringify(previousIds) !== JSON.stringify(nextIds)) {
      renderFavorites();
      loadFavoriteDurations();
    }
  } catch {
    // Повторим синхронизацию при восстановлении сети или следующем открытии вкладки.
  } finally {
    syncingFavorites = false;
    if (acknowledged && pendingFavorites.size) syncFavorites();
  }
}

function updateReactionButtons() {
  const reaction = reactions.get(String(currentTrack?.id));
  like.disabled = dislike.disabled = !currentTrack;
  like.setAttribute('aria-pressed', String(Boolean(reaction)));
  dislike.setAttribute('aria-pressed', String(reaction === false));
}

function renderFavorites() {
  const liked = [...reactions.values()].filter(Boolean).reverse();
  favorites.replaceChildren(...liked.map(favoriteRow));
  favorites.hidden = !liked.length;
  document.querySelector('#favorites .empty').hidden = Boolean(liked.length);
}

function favoriteRow(track) {
  const item = document.createElement('div');
  item.className = 'favorite-row';

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'favorite-remove';
  remove.setAttribute('aria-label', `Убрать «${track.title}» из избранного`);
  remove.append(dislike.querySelector('svg').cloneNode(true));
  remove.addEventListener('click', () => {
    const next = item.nextElementSibling || item.previousElementSibling;
    reactions.delete(String(track.id));
    queueFavoriteChange(String(track.id), false);
    saveReactions();
    updateReactionButtons();
    item.remove();
    const empty = !favorites.childElementCount;
    favorites.hidden = empty;
    document.querySelector('#favorites .empty').hidden = !empty;
    (next?.querySelector('.favorite-remove') || activeTab).focus();
    haptic('impactOccurred', 'light');
  });

  const time = document.createElement('span');
  time.className = 'favorite-duration';
  time.textContent = track.duration > 0 ? clock(track.duration) : '—';
  item.append(trackRow(track), remove, time);
  return item;
}

function saveReactions() {
  try {
    localStorage.setItem(syncKey, JSON.stringify({
      reactions: [...reactions],
      pending: [...pendingFavorites],
      imported: importedFavorites,
      revision: waveRevision
    }));
  } catch {
    // Оставляем изменения в памяти при заполненном хранилище.
  }
}

function rememberDuration(track, seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const duration = Math.floor(seconds);
  const savedTrack = reactions.get(String(track.id));
  const changed = savedTrack && savedTrack.duration !== duration;
  track.duration = duration;
  if (!changed) return;
  savedTrack.duration = duration;
  saveReactions();
  const label = favorites.querySelector(`[data-track-id="${CSS.escape(String(track.id))}"] + .favorite-remove + .favorite-duration`);
  if (label) label.textContent = clock(track.duration);
}

let readingFavoriteDurations = false;
async function loadFavoriteDurations() {
  if (readingFavoriteDurations) return;
  readingFavoriteDurations = true;
  try {
    for (const track of reactions.values()) {
      if (activeTab.dataset.screen !== 'favorites') break;
      if (!track?.src || track.duration > 0) continue;
      const probe = new Audio();
      probe.preload = 'metadata';
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          rememberDuration(track, probe.duration);
          probe.removeAttribute('src');
          probe.load();
          resolve();
        };
        const timeout = setTimeout(finish, 8000);
        probe.addEventListener('loadedmetadata', finish, { once: true });
        probe.addEventListener('error', finish, { once: true });
        probe.src = track.src;
      });
    }
  } finally {
    readingFavoriteDurations = false;
  }
}

function reactToTrack(positive) {
  if (!currentTrack || loading) return;
  const id = String(currentTrack.id);
  const wasSelected = (positive ? like : dislike).getAttribute('aria-pressed') === 'true';
  reactions.delete(id);
  if (!wasSelected) reactions.set(id, positive ? currentTrack : false);
  if (!positive && !wasSelected && currentTrack.performer) waveDislikes.set(id, currentTrack.performer);
  else waveDislikes.delete(id);
  saveWaveTaste();
  if (positive || !wasSelected) queueFavoriteChange(id, positive && !wasSelected);
  saveReactions();
  updateReactionButtons();
  renderFavorites();
  haptic('impactOccurred', 'light');
  if (!positive && !wasSelected) nextTrack(true);
}

like.addEventListener('click', () => reactToTrack(true));
dislike.addEventListener('click', () => reactToTrack(false));
renderFavorites();
syncFavorites();
window.addEventListener('online', syncFavorites);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncFavorites();
});

function closeSearch() {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  panel.hidden = true;
}

function trackRow(track, index = 0, prioritizeCover = false) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'search-result';
  row.style.setProperty('--result-delay', index * 24 + 'ms');
  row.dataset.trackId = String(track.id);
  if (currentTrack?.id === track.id) row.setAttribute('aria-current', 'true');

  const thumbnail = document.createElement('span');
  thumbnail.className = 'search-result__cover';
  thumbnail.setAttribute('aria-hidden', 'true');
  if (track.cover) {
    const image = new Image(36, 36);
    image.alt = '';
    image.loading = prioritizeCover ? 'eager' : 'lazy';
    if (prioritizeCover) image.fetchPriority = 'high';
    image.decoding = 'async';
    image.addEventListener('error', () => { image.hidden = true; }, { once: true });
    image.src = track.cover;
    thumbnail.append(image);
  }

  const copy = document.createElement('span');
  copy.className = 'search-result__copy';
  const title = document.createElement('strong');
  title.textContent = track.title;
  copy.append(title);
  if (track.performer) {
    const artist = document.createElement('small');
    artist.textContent = track.performer;
    copy.append(artist);
  }
  row.append(thumbnail, copy);
  row.addEventListener('click', () => {
    if (loading) {
      statusLine.textContent = 'Плеер загружает трек. Попробуй ещё раз.';
      return;
    }
    closeSearch();
    searchInput.value = '';
    searchForm.classList.remove('has-query');
    showScreen(document.querySelector('[data-screen="wave"]'), false);
    document.getElementById('play').focus({ preventScroll: true });
    audio.pause();
    clearQueue();
    haptic('impactOccurred', 'light');
    useTrack(track, null, true);
    if (!reducedMotion.matches && playerCard.animate) {
      searchPlayerAnimation?.cancel();
      searchPlayerAnimation = playerCard.animate(
        [{ opacity: 0.65, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 170, easing: 'ease-out' }
      );
    }
  });
  return row;
}

async function searchTracks() {
  const request = new AbortController();
  searchRequest = request;
  const query = new URLSearchParams({ q: searchInput.value.trim() });
  try {
    const response = await fetch('/api/wave/search?' + query, { signal: request.signal });
    if (!response.ok) throw new Error('Search failed');
    const tracks = await response.json();
    if (request.signal.aborted) return;
    results.replaceChildren();
    for (const [index, track] of tracks.entries()) {
      results.append(trackRow(track, index, index < 4));
    }
    statusLine.textContent = tracks.length ? '' : 'Треки не найдены';
  } catch {
    if (!request.signal.aborted) {
      statusLine.textContent = 'Поиск недоступен. Попробуй ещё раз.';
      haptic('notificationOccurred', 'error');
    }
  }
}

const statusLine = document.getElementById('search-status');

function scheduleSearch(delay) {
  closeSearch();
  results.replaceChildren();
  statusLine.textContent = '';
  searchForm.classList.toggle('has-query', Boolean(searchInput.value));
  if (searchInput.value.trim().length < 2) return;
  panel.hidden = false;
  statusLine.textContent = 'Ищу…';
  searchTimer = setTimeout(searchTracks, delay);
}

document.getElementById('search-clear').addEventListener('click', () => {
  searchInput.value = '';
  searchInput.focus();
  scheduleSearch(0);
});

searchInput.addEventListener('input', () => scheduleSearch(280));
searchInput.addEventListener('focus', () => scheduleSearch(0));
searchForm.addEventListener('submit', event => {
  event.preventDefault();
  scheduleSearch(0);
});
searchForm.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    searchInput.focus();
    closeSearch();
  }
});
document.addEventListener('pointerdown', event => {
  if (!searchForm.contains(event.target)) closeSearch();
});

function clock(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}

function updateTimeline(position, duration) {
  const available = Number.isFinite(duration) && duration > 0;
  const seconds = available ? Math.min(position, duration) : 0;
  const elapsedLabel = clock(seconds);
  elapsed.textContent = elapsedLabel;
  if (sceneClock.textContent !== elapsedLabel) sceneClock.textContent = elapsedLabel;
  durationLabel.textContent = available ? clock(duration) : '–:––';
  seek.disabled = !available;
  seek.max = available ? duration : 1;
  seek.value = seconds;
  seek.setAttribute('aria-valuetext', elapsed.textContent + ' из ' + durationLabel.textContent);
  seek.parentElement.style.setProperty('--progress', available ? seconds / duration : 0);
  seek.parentElement.classList.toggle('is-resetting', !available || audio.seeking);
}

audio.addEventListener('durationchange', () => {
  if (currentTrack) rememberDuration(currentTrack, audio.duration);
});

for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'emptied', 'seeked']) {
  audio.addEventListener(event, () => updateTimeline(audio.currentTime, audio.duration));
}
seek.addEventListener('input', () => {
  if (Number.isFinite(audio.duration)) {
    audio.currentTime = Number(seek.value);
    updateTimeline(audio.currentTime, audio.duration);
  }
});
for (const event of ['playing', 'pause', 'ended', 'emptied', 'durationchange', 'seeked', 'ratechange']) {
  audio.addEventListener(event, updateMediaPosition);
}
const lastTrackKey = 'loadF.lastTrack.' + (tg?.initDataUnsafe?.user?.id ?? 'guest');

function restoreLastTrack() {
  let track;
  try {
    track = JSON.parse(localStorage.getItem(lastTrackKey) ?? localStorage.getItem('loadF.lastTrack'));
  } catch {
    // Без пригодной записи откроется обычная «Моя волна».
  }
  if (!track?.id || typeof track.src !== 'string' || !track.src) {
    nextTrack(false);
    return;
  }
  useTrack(track, null, false);
  previous.disabled = false;
}

function openWaveSetup() {
  const dialog = document.getElementById('wave-setup');
  const input = document.getElementById('wave-artist-query');
  const selected = document.getElementById('wave-artist-selected');
  const results = document.getElementById('wave-artist-results');
  const feedback = document.getElementById('wave-artist-status');
  const start = document.getElementById('wave-setup-start');
  const skipSetup = document.getElementById('wave-setup-skip');
  const choices = new Set();
  let artists = [];
  let searchTimer;
  let searchRequest;
  let submitting = false;

  function artistButton(name) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    button.setAttribute('aria-pressed', String(choices.has(name)));
    button.disabled = submitting || (choices.size >= 8 && !choices.has(name));
    button.onclick = () => {
      if (choices.has(name)) {
        choices.delete(name);
        render();
      } else if (choices.size < 8) {
        choices.add(name);
        input.value = '';
        input.dispatchEvent(new Event('input'));
        input.focus();
      }
    };
    return button;
  }

  function render() {
    selected.replaceChildren(...[...choices].map(artistButton));
    results.replaceChildren(...artists.filter(name => !choices.has(name)).map(artistButton));
    start.disabled = submitting || !choices.size;
  }

  function finish(tracks = []) {
    searchRequest?.abort();
    clearTimeout(searchTimer);
    startingArtists = tracks.length ? [...choices] : [];
    try {
      localStorage.setItem(waveSetupKey, JSON.stringify(startingArtists));
    } catch {
      // Продолжаем с выбранными исполнителями в текущем сеансе.
    }
    dialog.close();
    if (tracks.length) {
      upcoming.push(...tracks.map(track => ({ track })));
      nextTrack(false);
    } else restoreLastTrack();
  }

  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    const q = input.value.trim();
    artists = [];
    render();
    feedback.textContent = q ? 'Ищу исполнителей…' : 'Начни вводить имя исполнителя.';
    if (!q) return;
    searchTimer = setTimeout(async () => {
      const request = new AbortController();
      searchRequest = request;
      try {
        const response = await fetch('/api/wave/artists?' + new URLSearchParams({ q }), { signal: request.signal });
        if (!response.ok) throw new Error();
        const matches = await response.json();
        if (request.signal.aborted) return;
        artists = matches;
        feedback.textContent = artists.length ? '' : 'Исполнители не найдены.';
        render();
      } catch {
        if (!request.signal.aborted) feedback.textContent = 'Поиск недоступен. Попробуй ещё раз.';
      }
    }, 250);
  });

  start.addEventListener('click', async () => {
    if (submitting || !choices.size) return;
    submitting = true;
    searchRequest?.abort();
    clearTimeout(searchTimer);
    input.disabled = skipSetup.disabled = true;
    render();
    feedback.textContent = 'Собираю первые треки…';
    try {
      const query = new URLSearchParams();
      for (const name of choices) query.append('artist', name);
      const response = await fetchWithTimeout('/api/wave/starter?' + query);
      if (!response.ok) throw new Error();
      const tracks = await response.json();
      if (!tracks.length) {
        feedback.textContent = 'Треки не найдены. Выбери других исполнителей или пропусти этот шаг.';
        return;
      }
      finish(tracks);
    } catch {
      feedback.textContent = 'Не удалось собрать волну. Попробуй ещё раз или пропусти этот шаг.';
    } finally {
      submitting = false;
      input.disabled = skipSetup.disabled = false;
      render();
    }
  });

  skipSetup.addEventListener('click', () => finish());
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!submitting) finish();
  });
  dialog.showModal();
}

registerMediaActions();
if (startingArtists === null) openWaveSetup();
else restoreLastTrack();
updateTimeline(audio.currentTime, audio.duration);

play.addEventListener('click', () => {
  haptic('impactOccurred', 'light');
  if (loading) {
    playWhenSelected = !playWhenSelected;
    status.textContent = playWhenSelected ? 'Подбираю трек для запуска…' : 'Выбираю трек…';
  } else if (!currentTrack) nextTrack(true);
  else if (audio.paused) startPlayback();
  else {
    audio.pause();
    showPlayback(false, 'Пауза');
  }
});
audio.addEventListener('playing', () => {
  if (currentTrack) {
    if (!waveCurrentStarted) {
      rememberWaveTrack(currentTrack);
      waveCurrentStarted = true;
    }
    try {
      localStorage.setItem(lastTrackKey, JSON.stringify(currentTrack));
    } catch {
      // Продолжаем воспроизведение при недоступном хранилище.
    }
  }
  // WebKit can restore its default commands when audio becomes active.
  registerMediaActions();
  showPlayback(true, 'Играет');
  startDownloads();
  fillQueue();
});
audio.addEventListener('pause', () => {
  if (!loading && audio.paused && audio.currentTime > 0) showPlayback(false, 'Пауза');
});
audio.addEventListener('error', () => {
  showPlayback(false, 'Трек недоступен. Нажми «Дальше».');
  haptic('notificationOccurred', 'error');
});
audio.addEventListener('ended', () => {
  if (!loading) recordWaveListening();
  nextTrack(true);
});

skip.addEventListener('click', () => {
  if (!loading) recordWaveListening();
  haptic('impactOccurred', 'light');
  nextTrack(true);
});
previous.addEventListener('click', () => {
  if (loading || !currentTrack) return;
  haptic('impactOccurred', 'light');
  if (audio.currentTime > 3 || previousTracks.length === 0) {
    audio.currentTime = 0;
    return;
  }
  const track = previousTracks.pop();
  clearQueue();
  useTrack(track, null, !audio.paused, false);
});
shuffle.addEventListener('click', () => {
  haptic('impactOccurred', 'light');
  clearQueue();
  shuffle.setAttribute('aria-pressed', String(shuffle.getAttribute('aria-pressed') !== 'true'));
  fillQueue();
});
repeat.addEventListener('click', () => {
  haptic('impactOccurred', 'light');
  audio.loop = !audio.loop;
  repeat.setAttribute('aria-pressed', String(audio.loop));
  if (!audio.loop) {
    startDownloads();
    fillQueue();
  }
});

// Настройки и информация открываются поверх текущей вкладки.
document.querySelectorAll('[data-dialog]').forEach((button) => {
  const panel = document.getElementById(button.dataset.dialog);
  button.addEventListener('click', () => {
    if (panel.open) return;
    panel.showModal();
    if (button.closest('.topbar')) haptic('selectionChanged');
    if (panel.id === 'lyrics') haptic('impactOccurred', 'light');
  });
});

document.querySelectorAll('.sheet:not(#wave-setup, #wave-reset)').forEach(dialog => {
  function closeSheet(event) {
    event.preventDefault();
    if (dialog.classList.contains('is-closing')) return;
    if (dialog.id === 'settings' || dialog.id === 'about') haptic('impactOccurred', 'soft');
    if (reducedMotion.matches || typeof dialog.getAnimations !== 'function') {
      dialog.close();
      return;
    }

    dialog.classList.add('is-closing');
    const exit = dialog.getAnimations().find(animation => animation.animationName === 'sheet-out');
    const finish = () => {
      dialog.close();
      dialog.classList.remove('is-closing');
    };
    if (exit) exit.finished.then(finish, finish);
    else finish();
  }

  dialog.addEventListener('cancel', closeSheet);
  dialog.querySelector('form[method="dialog"]').addEventListener('submit', closeSheet);
});

function applyWaveReset(revision) {
  waveRevision = revision;
  importedFavorites = true;
  pendingFavorites.clear();
  reactions.clear();
  waveHistory.clear();
  waveDislikes.clear();
  waveRecent.clear();
  startingArtists = null;
  try {
    for (const key of [reactionKey, waveTasteKey, waveRecentKey, waveSetupKey, lastTrackKey, 'loadF.lastTrack']) {
      localStorage.removeItem(key);
    }
    saveReactions();
    if (JSON.parse(localStorage.getItem(syncKey))?.revision === revision) {
      location.reload();
      return;
    }
  } catch {
    // Если хранилище недоступно, сбрасываем текущий сеанс без перезагрузки.
  }

  clearQueue();
  previousTracks.length = 0;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  currentTrack = null;
  updateReactionButtons();
  renderFavorites();
  if (waveResetDialog.open) waveResetDialog.close();
  showScreen(document.querySelector('[data-screen="wave"]'), false);
  if (!document.getElementById('wave-setup').open) openWaveSetup();
}

const waveResetDialog = document.getElementById('wave-reset');
const waveResetCancel = document.getElementById('wave-reset-cancel');
const waveResetConfirm = document.getElementById('wave-reset-confirm');
const waveResetError = document.getElementById('wave-reset-error');

waveResetDialog.addEventListener('close', () => { waveResetError.textContent = ''; });
waveResetDialog.addEventListener('cancel', event => {
  if (resettingWave) event.preventDefault();
});
waveResetCancel.addEventListener('click', () => waveResetDialog.close());
waveResetConfirm.addEventListener('click', async () => {
  if (resettingWave) return;
  resettingWave = true;
  waveResetConfirm.disabled = waveResetCancel.disabled = true;
  waveResetError.textContent = 'Удаляю данные…';

  try {
    let revision = waveRevision;
    if (tg?.initData) {
      const response = await fetchWithTimeout('/api/wave/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: tg.initData, revision, reset: true })
      });
      const confirmed = Number(response.headers.get('X-Wave-Revision'));
      if (!response.ok || !Number.isSafeInteger(confirmed) || confirmed <= revision) throw new Error();
      revision = confirmed;
    }
    applyWaveReset(revision);
  } catch {
    waveResetError.textContent = 'Не удалось подтвердить удаление. Попробуй ещё раз.';
  } finally {
    resettingWave = false;
    waveResetConfirm.disabled = waveResetCancel.disabled = false;
  }
});

const aboutDialog = document.getElementById('about');
function isAboutBackdrop(event) {
  if (event.target !== aboutDialog) return false;
  const { left, right, top, bottom } = aboutDialog.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}

let pressedAboutBackdrop = false;
aboutDialog.addEventListener('pointerdown', event => {
  pressedAboutBackdrop = isAboutBackdrop(event);
});
aboutDialog.addEventListener('click', event => {
  if (pressedAboutBackdrop && isAboutBackdrop(event)) {
    aboutDialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  }
  pressedAboutBackdrop = false;
});

document.querySelectorAll('a[data-open]').forEach(link => {
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    haptic('impactOccurred', 'light');
    const method = link.dataset.open === 'telegram' ? 'openTelegramLink' : 'openLink';
    try {
      if (tg?.initData && typeof tg[method] === 'function') {
        tg[method](link.href);
        return;
      }
    } catch {
      // Вне поддерживаемого клиента используем обычную вкладку.
    }
    window.open(link.href, '_blank', 'noopener,noreferrer');
  });
});

const root = document.documentElement;
const slider = document.getElementById('theme');
const choices = [...document.querySelectorAll('[data-theme-index]')];
const themes = ['light', 'telegram', 'dark'];
const storageKey = 'moya-volna.theme';
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
let theme = 'telegram';

try {
  const saved = localStorage.getItem(storageKey);
  if (themes.includes(saved)) theme = saved;
} catch {
  // При запрете хранилища выбор действует в текущем сеансе.
}

function applyTheme() {
  const followTelegram = theme === 'telegram';
  const fallback = systemTheme.matches ? 'dark' : 'light';
  const params = tg?.themeParams || {};
  const hasTelegramTheme = Boolean(params.bg_color);
  root.dataset.scheme = followTelegram
    ? (hasTelegramTheme ? tg.colorScheme : fallback)
    : theme;

  const colors = {
    '--bg': params.bg_color,
    '--text': params.text_color,
    '--muted': params.hint_color,
    '--accent': params.link_color,
    '--line': params.section_separator_color
  };
  for (const [property, value] of Object.entries(colors)) {
    if (followTelegram && hasTelegramTheme && value) root.style.setProperty(property, value);
    else root.style.removeProperty(property);
  }

  slider.value = themes.indexOf(theme);
  slider.parentElement.style.setProperty('--theme-step', slider.value);
  slider.setAttribute('aria-valuetext', choices[slider.value].textContent);
  choices.forEach((choice) => {
    choice.setAttribute('aria-pressed', String(choice.dataset.themeIndex === slider.value));
  });
}

function selectTheme(index) {
  if (theme === themes[index]) return;
  theme = themes[index];
  haptic('selectionChanged');
  applyTheme();
  try {
    localStorage.setItem(storageKey, theme);
  } catch {
    // Оформление уже применено.
  }
}

slider.addEventListener('input', () => selectTheme(slider.value));
choices.forEach((choice) => {
  choice.addEventListener('click', () => selectTheme(choice.dataset.themeIndex));
});
tg?.onEvent('themeChanged', applyTheme);
systemTheme.addEventListener('change', applyTheme);
applyTheme();

})();

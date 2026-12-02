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

async function loadProfileBadge() {
  if (!tg?.initData) return;
  try {
    const response = await fetch('/api/profile', { method: 'POST', body: tg.initData });
    if (response.ok) {
      const profile = await response.json();
      document.getElementById('owner-badge').hidden = profile.owner !== true;
    }
  } catch {
    // При недоступном сервере профиль открывается с обычным оформлением.
  }
}

// Переключение вкладок
const tabs = document.querySelectorAll('.tab');
const screens = document.querySelectorAll('.screen');

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    if (tab.dataset.screen === 'profile') loadProfileBadge();
    tabs.forEach((t) => t.classList.toggle('active', t === tab));
    screens.forEach((s) => s.classList.toggle('active', s.id === tab.dataset.screen));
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
let currentTrack = null;
let loading = false;

// Очередь хранит до пяти файлов. Два фоновых скачивания оставляют
// серверу свободные слоты для текущего аудио и обложки.
const upcoming = [];
let generation = 0;
let listing = null;
let activeDownloads = 0;
let playingUrl = null;
const coverImage = document.getElementById('track-cover');
coverImage.onload = () => { coverImage.hidden = false; };
coverImage.onerror = () => { coverImage.hidden = true; };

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
    previoustrack: () => {
      if (loading) return;
      const previous = previousTracks.pop();
      if (!previous) {
        seekTo(0);
        return;
      }
      clearQueue();
      useTrack(previous, null, !audio.paused, false);
    },
    seekbackward: ({ seekOffset = 10 }) => seekTo(audio.currentTime - seekOffset),
    seekforward: ({ seekOffset = 10 }) => seekTo(audio.currentTime + seekOffset),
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

function startDownloads() {
  if (audio.paused || audio.loop) return;
  for (const entry of upcoming) {
    if (activeDownloads >= 2) break;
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
  upcoming.splice(0).forEach(entry => entry.controller?.abort());
}

async function fillQueue() {
  if (audio.paused || audio.loop || !currentTrack || listing || upcoming.length >= 5) return;
  const version = generation;
  const controller = new AbortController();
  const ids = [currentTrack.id, ...upcoming.map(entry => entry.track.id)];
  const query = new URLSearchParams({
    exclude: ids.join(','),
    shuffle: shuffle.getAttribute('aria-pressed') === 'true' ? '1' : '0'
  });
  const timer = setTimeout(() => controller.abort(), 10000);
  const job = fetch('/api/wave/queue?' + query, { signal: controller.signal })
    .then(async response => {
      if (!response.ok) return;
      const tracks = await response.json();
      if (version !== generation) return;
      for (const track of tracks) upcoming.push({ track });
      startDownloads();
    })
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      if (version === generation) listing = null;
    });
  listing = { controller, job };
}

function showPlayback(playing, message) {
  play.classList.toggle('is-playing', playing);
  play.setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  app.classList.toggle('paused', !playing);
  status.textContent = message;
}

async function startPlayback() {
  try {
    await audio.play();
  } catch (error) {
    if (error.name === 'NotAllowedError') showPlayback(false, 'Нажми «Играть»');
    else if (error.name !== 'AbortError') showPlayback(false, 'Трек недоступен. Нажми «Дальше».');
  }
}

async function nextTrack(startPlaying) {
  if (loading) return;
  loading = true;
  play.disabled = true;
  skip.disabled = true;
  audio.pause();
  showPlayback(false, 'Выбираю трек…');

  const query = new URLSearchParams({
    after: currentTrack?.id || 0,
    shuffle: shuffle.getAttribute('aria-pressed') === 'true' ? '1' : '0'
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    if (!upcoming.length && listing) await listing.job;
    const entry = upcoming.shift();
    let track = entry?.track;
    if (!track) {
      const response = await fetch('/api/wave/next?' + query, {
        signal: controller.signal, cache: 'no-store'
      });
      if (!response.ok) throw new Error(response.status === 404
        ? 'Нет доступных треков или каталог недоступен.' : 'Каталог недоступен. Попробуй ещё раз.');
      track = await response.json();
    }
    // Готовый файл можно запустить прямо в обработчике нажатия.
    // Если файл ещё грузится, обычное воспроизведение использует общий кеш сервера.
    const blob = entry?.blob;
    if (!blob) entry?.controller?.abort();
    useTrack(track, blob, startPlaying);
  } catch (error) {
    const message = error.name === 'Error' ? error.message : 'Не удалось получить трек. Попробуй ещё раз.';
    showPlayback(false, message);
  } finally {
    clearTimeout(timeout);
    loading = false;
    play.disabled = false;
    skip.disabled = false;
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
  coverImage.hidden = true;
  if (track.cover) coverImage.src = track.cover;
  else coverImage.removeAttribute('src');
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
let searchTimer;
let searchRequest;

function closeSearch() {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  panel.hidden = true;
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
    for (const track of tracks) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'search-result';
      row.textContent = track.title;
      if (track.performer) {
        const artist = document.createElement('small');
        artist.textContent = track.performer;
        row.append(artist);
      }
      row.addEventListener('click', () => {
        if (loading) {
          statusLine.textContent = 'Плеер загружает трек. Попробуй ещё раз.';
          return;
        }
        closeSearch();
        searchInput.value = '';
        document.querySelector('[data-screen="wave"]').click();
        document.getElementById('play').focus({ preventScroll: true });
        audio.pause();
        clearQueue();
        useTrack(track, null, true);
      });
      results.append(row);
    }
    statusLine.textContent = tracks.length ? '' : 'Треки не найдены';
  } catch {
    if (!request.signal.aborted) statusLine.textContent = 'Поиск недоступен. Попробуй ещё раз.';
  }
}

const statusLine = document.getElementById('search-status');

function scheduleSearch(delay) {
  closeSearch();
  results.replaceChildren();
  statusLine.textContent = '';
  if (searchInput.value.trim().length < 2) return;
  panel.hidden = false;
  statusLine.textContent = 'Ищу…';
  searchTimer = setTimeout(searchTracks, delay);
}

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
  elapsed.textContent = clock(seconds);
  durationLabel.textContent = available ? clock(duration) : '–:––';
  seek.disabled = !available;
  seek.max = available ? duration : 1;
  seek.value = seconds;
  seek.setAttribute('aria-valuetext', elapsed.textContent + ' из ' + durationLabel.textContent);
  seek.style.setProperty('--progress', (available ? 100 * seconds / duration : 0) + '%');
}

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
registerMediaActions();
nextTrack(false);
updateTimeline(audio.currentTime, audio.duration);

play.addEventListener('click', () => {
  if (!currentTrack) nextTrack(true);
  else if (audio.paused) startPlayback();
  else audio.pause();
});
audio.addEventListener('playing', () => {
  showPlayback(true, 'Играет');
  startDownloads();
  fillQueue();
});
audio.addEventListener('pause', () => {
  if (!loading && audio.paused && audio.currentTime > 0) showPlayback(false, 'Пауза');
});
audio.addEventListener('error', () => showPlayback(false, 'Трек недоступен. Нажми «Дальше».'));
audio.addEventListener('ended', () => nextTrack(true));

skip.addEventListener('click', () => nextTrack(true));
shuffle.addEventListener('click', () => {
  clearQueue();
  shuffle.setAttribute('aria-pressed', String(shuffle.getAttribute('aria-pressed') !== 'true'));
  fillQueue();
});
repeat.addEventListener('click', () => {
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
  button.addEventListener('click', () => panel.showModal());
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
  slider.setAttribute('aria-valuetext', choices[slider.value].textContent);
  choices.forEach((choice) => {
    choice.setAttribute('aria-pressed', String(choice.dataset.themeIndex === slider.value));
  });
}

function selectTheme(index) {
  theme = themes[index];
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

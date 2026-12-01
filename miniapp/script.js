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

// Переключение вкладок
const tabs = document.querySelectorAll('.tab');
const screens = document.querySelectorAll('.screen');

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    tabs.forEach((t) => t.classList.toggle('active', t === tab));
    screens.forEach((s) => s.classList.toggle('active', s.id === tab.dataset.screen));
  });
});

// Для подключения каталога замените демотреки и их оформление здесь.
const tracks = [
  { title: 'Тихая орбита', src: 'audio/orbit.mp3', ink: '#593952', glow: '#f5bbac' },
  { title: 'Преломление', src: 'audio/refraction.mp3', ink: '#403766', glow: '#c4b8ff' },
  { title: 'Импульс', src: 'audio/pulse.mp3', ink: '#234b45', glow: '#b7dec7' }
];
const audio = document.getElementById('audio');
const play = document.getElementById('play');
const status = document.getElementById('status');
const shuffle = document.getElementById('shuffle');
const repeat = document.getElementById('repeat');
const wave = document.getElementById('wave');
const seek = document.getElementById('seek');
const elapsed = document.getElementById('elapsed');
const durationLabel = document.getElementById('duration');
const app = document.querySelector('.app');
let currentTrack = 0;
let remaining = [];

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
    if (error.name !== 'AbortError') showPlayback(false, 'Не удалось воспроизвести');
  }
}

function nextTrack(startPlaying) {
  if (shuffle.getAttribute('aria-pressed') === 'true') {
    if (!remaining.length) {
      remaining = tracks.map((track, index) => index).filter(index => index !== currentTrack);
    }
    const position = Math.floor(Math.random() * remaining.length);
    currentTrack = remaining.splice(position, 1)[0];
  } else {
    currentTrack = (currentTrack + 1) % tracks.length;
  }

  audio.src = tracks[currentTrack].src;
  renderTrack();
  updateTimeline(0, 0);
  showPlayback(false, 'Готов к запуску');
  if (startPlaying) startPlayback();
}

function renderTrack() {
  const track = tracks[currentTrack];
  document.getElementById('track-title').textContent = track.title;
  document.getElementById('lyrics-track').textContent = track.title;
  document.getElementById('lyrics-body').textContent = track.lyrics || 'Инструментальный трек · без слов';
  wave.style.setProperty('--ink', track.ink);
  wave.style.setProperty('--glow', track.glow);
}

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
renderTrack();
updateTimeline(audio.currentTime, audio.duration);

play.addEventListener('click', () => {
  if (audio.paused) startPlayback();
  else audio.pause();
});
audio.addEventListener('playing', () => showPlayback(true, 'Играет'));
audio.addEventListener('pause', () => {
  if (audio.paused && audio.currentTime > 0) showPlayback(false, 'Пауза');
});
audio.addEventListener('error', () => showPlayback(false, 'Аудио недоступно'));
audio.addEventListener('ended', () => nextTrack(true));

document.getElementById('next').addEventListener('click', () => nextTrack(!audio.paused));
shuffle.addEventListener('click', () => {
  remaining = [];
  shuffle.setAttribute('aria-pressed', String(shuffle.getAttribute('aria-pressed') !== 'true'));
});
repeat.addEventListener('click', () => {
  audio.loop = !audio.loop;
  repeat.setAttribute('aria-pressed', String(audio.loop));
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

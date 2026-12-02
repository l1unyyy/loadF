"""Добавляет обложки трекам в канале, у которых их нет.

Запуск:  python add_covers.py --dry-run --limit 5     (проба, ничего не меняет)
         python add_covers.py                         (все необработанные)
         python add_covers.py --retry-missing         (ещё раз для тех, где обложки не было или стоит локальная)

Для каждого трека: пересылаем пост админу (чтобы увидеть, есть ли обложка), удаляем пересылку,
ищем обложку, перезаливаем аудио через edit_message_media и сохраняем новый file_id в базе.
"""
import argparse
import asyncio
import collections
import difflib
import io
import json
import logging
import os
import re
import sqlite3

import aiohttp
from yarl import URL
from aiogram import Bot
from aiogram.exceptions import TelegramBadRequest, TelegramRetryAfter
from aiogram.types import BufferedInputFile, InputMediaAudio

import tracks_db as db
from config import ADMIN_ID, CHANNEL_ID, TG_TOKEN

log = logging.getLogger("add_covers")
CHANNEL = int(CHANNEL_ID) if str(CHANNEL_ID).lstrip("-").isdigit() else CHANNEL_ID
DEFAULT_COVER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "default_cover.jpg")
POS_FILE = "covers_pos.txt"             # id последнего обработанного трека
HAS, LOCAL, MISSING, GONE = 1, 2, -1, -2          # значения колонки tracks.cover (0 = ещё не обработан)

try:
    db.con.execute("ALTER TABLE tracks ADD COLUMN cover INTEGER DEFAULT 0")
    db.con.commit()
except sqlite3.OperationalError:
    pass                                 # колонка уже есть


# ---------- поиск обложки: от точного совпадения до «хоть какая-то» ----------
MAX_THUMB = 200 * 1024          # лимит Telegram на thumbnail
NOISE = re.compile(r"[\(\[][^\)\]]*[\)\]]|\b(official|video|lyrics?|audio|клип|премьера)\b", re.I)


def _norm(s):
    return re.sub(r"[\W_]+", "", (s or "").lower())


def _query(title, performer):
    title, performer, _ = db.prepare(title, performer)
    title = re.sub(r"\s+", " ", NOISE.sub(" ", title)).strip()
    return title, performer


def _artist_ok(found_artist, performer, title=""):
    if not performer:
        return True
    fa, wp = _norm(found_artist), _norm(performer)
    return bool(fa) and (fa in wp or wp in fa or fa in _norm(title))


def _match(found_title, found_artist, title, performer):
    """Строго: название содержится одно в другом, исполнитель совпадает."""
    ft, wt = _norm(found_title), _norm(title)
    return bool(ft and wt and (ft in wt or wt in ft)) and _artist_ok(found_artist, performer, title)


def _loose_match(found_title, found_artist, title, performer):
    """Нестрого: похожее название (опечатки, лишние слова), исполнитель совпадает."""
    ft, wt = _norm(found_title), _norm(title)
    if not ft or not wt:
        return False
    similar = ft in wt or wt in ft or difflib.SequenceMatcher(None, ft, wt).ratio() >= 0.6
    return similar and _artist_ok(found_artist, performer, title)


async def read_bounded(response, limit):
    if response.content_length is not None and response.content_length > limit:
        return b""
    data = bytearray()
    async for chunk in response.content.iter_chunked(16 * 1024):
        if len(data) + len(chunk) > limit:
            return b""
        data.extend(chunk)
    return bytes(data)


async def _json(session, url, **params):
    async with session.get(url, params=params, allow_redirects=False) as response:
        if response.status != 200:
            return {}
        data = await read_bounded(response, 512 * 1024)
        return json.loads(data) if data else {}


def allowed_cover_url(value):
    try:
        url = URL(value)
        host = url.host or ""
        return (
            url.scheme == "https" and url.port == 443
            and url.user is None and url.password is None
            and (host.endswith(".dzcdn.net") or host.endswith(".mzstatic.com"))
        )
    except (TypeError, ValueError):
        return False


async def _dz(session, q, ok):
    """Deezer: обложка (250x250) первого результата, прошедшего проверку ok."""
    for d in (await _json(session, "https://api.deezer.com/search", q=q, limit=10)).get("data", []):
        if ok(d) and d.get("album", {}).get("cover_medium"):
            return d["album"]["cover_medium"]


async def _it(session, term, entity, ok):
    """iTunes: обложка (300x300) первого результата, прошедшего проверку ok."""
    for d in (await _json(session, "https://itunes.apple.com/search",
                          term=term, entity=entity, limit=10)).get("results", []):
        if ok(d) and d.get("artworkUrl100"):
            return d["artworkUrl100"].replace("100x100bb", "300x300bb")


async def _first(calls):
    for call in calls:
        try:
            url = await call()
            if url:
                return url
        except Exception as error:
            log.info("поиск обложки: %s", error)


def _dz_title(d):
    return d.get("title"), d.get("artist", {}).get("name")


def _it_title(d):
    return d.get("trackName"), d.get("artistName")


async def _step_exact(s, t, p):
    q = f'artist:"{p}" track:"{t}"' if p else t
    return await _first([
        lambda: _dz(s, q, lambda d: _match(*_dz_title(d), t, p)),
        lambda: _it(s, f"{p} {t}".strip(), "song", lambda d: _match(*_it_title(d), t, p)),
    ])


async def _step_loose(s, t, p):
    q = f"{p} {t}".strip()
    return await _first([
        lambda: _dz(s, q, lambda d: _loose_match(*_dz_title(d), t, p)),
        lambda: _it(s, q, "song", lambda d: _loose_match(*_it_title(d), t, p)),
    ])


async def _step_artist_album(s, t, p):
    if not p:
        return None
    return await _first([
        lambda: _dz(s, f'artist:"{p}"', lambda d: _artist_ok(d.get("artist", {}).get("name"), p)),
        lambda: _it(s, p, "album", lambda d: _artist_ok(d.get("artistName"), p)),
    ])


async def _step_artist_photo(s, t, p):
    if not p:
        return None

    async def photo():
        for d in (await _json(s, "https://api.deezer.com/search/artist", q=p, limit=5)).get("data", []):
            url = d.get("picture_medium")
            if url and "/artist//" not in url and _artist_ok(d.get("name"), p):
                return url
    return await _first([photo])


async def _step_any(s, t, p):
    q = f"{p} {t}".strip()
    return await _first([
        lambda: _dz(s, q, lambda d: True),
        lambda: _it(s, q, "song", lambda d: True),
    ])


TIERS = [
    ("точное совпадение", _step_exact),
    ("похожее название", _step_loose),
    ("альбом исполнителя", _step_artist_album),
    ("фото исполнителя", _step_artist_photo),
    ("первый результат поиска", _step_any),
]


async def find_cover(title, performer, strict=False):
    """Возвращает (JPEG-байты, название ступени) или None.
    strict=True останавливается на «похожее название» и не подставляет чужие обложки."""
    title, performer = _query(title, performer)
    if not (title or performer):
        return None
    timeout = aiohttp.ClientTimeout(total=10)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        for name, step in (TIERS[:2] if strict else TIERS):
            url = await step(session, title, performer)
            if not url or not allowed_cover_url(url):
                log.info("%s: нет допустимого URL", name)
                continue
            try:
                async with session.get(url, allow_redirects=False) as r:
                    data = await read_bounded(r, MAX_THUMB) if r.status == 200 else b""
            except Exception as error:
                log.info("%s: не скачалась картинка (%s)", name, type(error).__name__)
                continue
            if r.status == 200 and 0 < len(data) <= MAX_THUMB:
                log.info("%s: нашёл (%d КБ)", name, len(data) // 1024)
                return data, name
            log.info("%s: картинка не подошла (HTTP %s, %d байт)", name, r.status, len(data))
    return None


# ---------- работа с каналом ----------
def mark(track_id, state, file_id=None):
    with db.con:
        if file_id:
            db.con.execute("UPDATE tracks SET file_id=?, cover=? WHERE id=?", (file_id, state, track_id))
            db.con.execute("DELETE FROM unavailable_audio WHERE track_id=?", (track_id,))
        else:
            db.con.execute("UPDATE tracks SET cover=? WHERE id=?", (state, track_id))


async def retry(call):
    """Один повтор, если Telegram просит подождать."""
    try:
        return await call()
    except TelegramRetryAfter as e:
        log.warning("Лимит Telegram, жду %s с", e.retry_after)
        await asyncio.sleep(e.retry_after + 1)
        return await call()


async def process(bot, track_id, file_id, msg_id, state, dry, strict):
    try:
        fwd = await retry(lambda: bot.forward_message(ADMIN_ID, CHANNEL, msg_id))
    except TelegramBadRequest as e:
        log.info("#%s: пост недоступен (%s)", track_id, e)
        mark(track_id, GONE)
        return "недоступно"
    await bot.delete_message(ADMIN_ID, fwd.message_id)
    a = fwd.audio
    if a is None:
        mark(track_id, GONE)
        return "недоступно"
    if not dry:
        with db.con:
            db.remember_thumbnail(file_id, a)
    if a.thumbnail and state != LOCAL:      # у LOCAL стоит наша заглушка, её можно заменить
        log.info("#%s %s — уже с обложкой", track_id, a.title)
        mark(track_id, HAS)
        return "уже была"

    found = await find_cover(a.title, a.performer, strict)
    if not found and state == LOCAL:
        log.info("#%s %s — %s: лучше обложки так и не нашлось, оставляю локальную", track_id, a.performer, a.title)
        return "осталась локальная"
    if not found and os.path.isfile(DEFAULT_COVER):
        log.warning("#%s %s — %s: обложка нигде не найдена, использую локальную (%s)",
                    track_id, a.performer, a.title, os.path.basename(DEFAULT_COVER))
        with open(DEFAULT_COVER, "rb") as f:
            found = (f.read(), "локальная")
    if not found:
        log.info("#%s %s — %s: обложка не найдена", track_id, a.performer, a.title)
        mark(track_id, MISSING)
        return "не найдена"
    cover, tier = found
    if dry:
        log.info("#%s %s — %s: обложка найдена: %s (%d КБ), dry-run", track_id, a.performer, a.title, tier, len(cover) // 1024)
        return f"можно добавить ({tier})"

    buf = io.BytesIO()
    await bot.download(file_id, destination=buf)          # лимит Bot API: 20 МБ
    media = InputMediaAudio(
        media=BufferedInputFile(buf.getvalue(), filename=f"{a.performer or ''} - {a.title or track_id}.mp3"),
        thumbnail=BufferedInputFile(cover, filename="cover.jpg"),
        title=a.title, performer=a.performer, duration=a.duration,
    )
    msg = await retry(lambda: bot.edit_message_media(chat_id=CHANNEL, message_id=msg_id, media=media))
    with db.con:
        db.remember_thumbnail(msg.audio.file_id, msg.audio)
    mark(track_id, LOCAL if tier == "локальная" else HAS, msg.audio.file_id)                # после перезаливки file_id новый
    log.info("#%s %s — %s: обложка добавлена", track_id, a.performer, a.title)
    return f"добавлена ({tier})"


async def retry_thumbnail_call(call):
    while True:
        try:
            return await call()
        except TelegramRetryAfter as error:
            log.warning("Лимит Telegram при синхронизации: жду %s с", error.retry_after + 1)
            await asyncio.sleep(error.retry_after + 1)


async def sync_thumbnails(bot, limit, delay):
    """Read existing channel art without downloading or editing the music."""
    rows = db.con.execute("""
        SELECT t.id, t.file_id, t.msg_id FROM tracks t
        LEFT JOIN audio_thumbnails c ON c.audio_file_id = t.file_id
        WHERE c.audio_file_id IS NULL AND t.msg_id IS NOT NULL
        ORDER BY t.id LIMIT ?
    """, (limit,)).fetchall()
    total = len(rows)
    found = 0
    failed = 0
    delay = max(1.0, delay)
    log.info("Синхронизация обложек: записей к проверке — %d", total)
    for position, (track_id, file_id, msg_id) in enumerate(rows, 1):
        try:
            msg = await retry_thumbnail_call(lambda: bot.forward_message(
                ADMIN_ID, CHANNEL, msg_id, disable_notification=True))
            try:
                if msg.audio:
                    with db.con:
                        db.remember_thumbnail(file_id, msg.audio)
                    if msg.audio.thumbnail:
                        found += 1
            finally:
                await asyncio.sleep(1)
                await retry_thumbnail_call(lambda: bot.delete_message(ADMIN_ID, msg.message_id))
        except TelegramBadRequest as error:
            failed += 1
            log.warning("Обложка #%s: Telegram вернул Bad Request (%s). Продолжаю после паузы.",
                        track_id, error)
            await asyncio.sleep(10)
        if position == 1 or position % 10 == 0 or position == total:
            log.info("Проверено %d/%d · обложек найдено %d", position, total, found)
        if position < total:
            await asyncio.sleep(delay)
    log.info("Синхронизация завершена: проверено %d · обложек найдено %d · ошибок %d",
             total, found, failed)


async def main():
    p = argparse.ArgumentParser()
    p.add_argument("--limit", type=int, default=100000)
    p.add_argument("--delay", type=float, default=3.0, help="пауза между треками, с")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--retry-missing", action="store_true")
    p.add_argument("--strict", action="store_true",
                   help="только точное или похожее название, без подстановки обложек других треков")
    p.add_argument("--reset", action="store_true", help="начать сначала (забыть сохранённую позицию)")
    p.add_argument("--test", metavar='"Исполнитель - Название"',
                   help="только проверить поиск обложки, без Telegram и базы")
    p.add_argument("--sync-thumbnails", action="store_true",
                   help="сохранить ID уже существующих обложек для мини-апки")
    args = p.parse_args()
    if args.sync_thumbnails:
        async with Bot(TG_TOKEN) as bot:
            await sync_thumbnails(bot, args.limit, args.delay)
        return

    if args.test:
        performer, _, title = args.test.partition(" - ")
        if not title:
            performer, title = "", args.test
        found = await find_cover(title.strip(), performer.strip(), args.strict)
        if found:
            open("cover_test.jpg", "wb").write(found[0])
            print(f"Нашёл ({found[1]}), {len(found[0]) // 1024} КБ, сохранил в cover_test.jpg")
        else:
            print("Обложка не найдена")
        return

    if args.reset and os.path.exists(POS_FILE):
        os.remove(POS_FILE)
    # --retry-missing проходит по базе заново и позицию не использует
    use_pos = not args.retry_missing and not args.dry_run
    start = int(open(POS_FILE).read()) if use_pos and os.path.exists(POS_FILE) else 0
    states = (0, MISSING, LOCAL) if args.retry_missing else (0,)
    marks = ",".join("?" * len(states))
    rows = db.con.execute(
        f"SELECT id, file_id, msg_id, cover FROM tracks WHERE id>? AND cover IN ({marks}) AND msg_id IS NOT NULL "
        "ORDER BY id LIMIT ?", (0 if args.dry_run or args.retry_missing else start, *states, args.limit)).fetchall()
    log.info("Продолжаю после трека #%d. К обработке: %d", start, len(rows)) if start else \
        log.info("К обработке: %d", len(rows))

    async with Bot(TG_TOKEN) as bot:
        stats = collections.Counter()
        for n, (track_id, file_id, msg_id, state) in enumerate(rows, 1):
            log.info("[%d/%d]", n, len(rows))
            try:
                stats[await process(bot, track_id, file_id, msg_id, state, args.dry_run, args.strict)] += 1
            except TelegramBadRequest as e:
                log.warning("#%s: не удалось изменить пост (%s)", track_id, e)
                mark(track_id, GONE)
                stats["ошибка"] += 1
            except Exception:
                log.exception("#%s: ошибка", track_id)
                stats["ошибка"] += 1
            if use_pos:
                open(POS_FILE, "w").write(str(track_id))   # сохраняем после каждого трека
            await asyncio.sleep(args.delay)
    log.info("Готово. %s", ", ".join(f"{k}: {v}" for k, v in stats.items()) or "ничего не обработано")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(main())

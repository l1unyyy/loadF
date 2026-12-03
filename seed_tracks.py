"""Добавляет разрешённые треки из SoundCloud в канал и каталог веб-плеера."""

import argparse
import asyncio
import logging
import re
import shutil
from pathlib import Path

from aiogram import Bot
from aiogram.exceptions import TelegramBadRequest, TelegramRetryAfter
from aiogram.types import BufferedInputFile, FSInputFile
from yt_dlp.utils import DownloadError

import downloader


log = logging.getLogger(__name__)
PUBLISH_ATTEMPTS = 5
CHANNEL_ERRORS = (
    "chat not found", "chat_id is empty", "chat id is empty", "channel_invalid",
    "chat_admin_required", "not enough rights", "have no rights",
    "not a member", "chat_write_forbidden", "bot was kicked",
)


def fatal_publish_error(error):
    reason = str(error).casefold()
    return any(indicator in reason for indicator in CHANNEL_ERRORS)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artists", nargs="*", metavar="ИСПОЛНИТЕЛЬ")
    parser.add_argument("--artists-file", type=Path, help="UTF-8: один исполнитель на строке")
    parser.add_argument("--limit", type=int, help="Новых треков на исполнителя (5, со списком 15)")
    parser.add_argument("--dry-run", action="store_true", help="Показать список без публикации")
    args = parser.parse_args(argv)
    if args.artists_file:
        try:
            lines = args.artists_file.read_text(encoding="utf-8-sig").splitlines()
        except (OSError, UnicodeError) as error:
            parser.error(f"Не удалось прочитать список исполнителей: {error}")
        args.artists.extend(line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#"))
    artists = {}
    for name in args.artists:
        artists.setdefault(name.casefold(), name)
    args.artists = list(artists.values())
    if not args.artists:
        parser.error("Укажи исполнителей или --artists-file")
    if args.limit is None:
        args.limit = 15 if args.artists_file else 5
    if args.limit < 1:
        parser.error("--limit должен быть положительным")
    if any(not any(char.isalnum() for char in artist) for artist in args.artists):
        parser.error("Укажи имя исполнителя для каждого запроса")
    return args


def words(value):
    return re.findall(r"[^\W_]+", value.casefold())


async def get_cover(title, performer):
    from add_covers import DEFAULT_COVER, HAS, LOCAL, MAX_THUMB, find_cover

    try:
        # Не подставляем картинку от похожего, но другого исполнителя.
        found = await asyncio.wait_for(find_cover(title, performer, strict=True), timeout=12)
        if found and found[0].startswith(b"\xff\xd8\xff") and len(found[0]) <= MAX_THUMB:
            log.info("Обложка «%s»: %s", title, found[1])
            return found[0], HAS
    except Exception as error:
        log.warning("Поиск обложки «%s»: %s", title, type(error).__name__)
    try:
        fallback = Path(DEFAULT_COVER).read_bytes()
        if fallback.startswith(b"\xff\xd8\xff") and len(fallback) <= MAX_THUMB:
            log.info("Обложка «%s»: default_cover.jpg", title)
            return fallback, LOCAL
    except OSError:
        pass
    return None, 0


async def embed_cover(path, folder, cover):
    if not cover:
        return path
    cover_path = Path(folder) / "loadf-cover.jpg"
    tagged = Path(folder) / "loadf-tagged.mp3"
    try:
        cover_path.write_bytes(cover)
        ffmpeg = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-loglevel", "error", "-y",
            "-i", str(path), "-i", str(cover_path),
            "-map", "0:a:0", "-map", "1:v:0", "-c", "copy",
            "-id3v2_version", "3", "-disposition:v:0", "attached_pic", str(tagged),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, errors = await asyncio.wait_for(ffmpeg.communicate(), timeout=20)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            if ffmpeg.returncode is None:
                try:
                    ffmpeg.kill()
                except ProcessLookupError:
                    pass
            await ffmpeg.wait()
            raise
        if ffmpeg.returncode != 0:
            log.warning("Не удалось встроить обложку в MP3: %s", errors.decode(errors="replace").strip())
            return path
        return tagged
    except (OSError, asyncio.TimeoutError) as error:
        log.warning("Не удалось встроить обложку в MP3: %s", error)
        return path


async def publish(bot, channel_id, path, title, performer, cover=None):
    for attempt in range(PUBLISH_ATTEMPTS):
        try:
            return await bot.send_audio(
                channel_id, FSInputFile(path), title=title[:64], performer=performer[:64],
                thumbnail=BufferedInputFile(cover, filename="cover.jpg") if cover else None,
            )
        except TelegramRetryAfter as error:
            if attempt + 1 == PUBLISH_ATTEMPTS:
                raise
            log.info("Лимит Telegram. Повтор через %s с (%d/%d)",
                     error.retry_after + 1, attempt + 2, PUBLISH_ATTEMPTS)
            await asyncio.sleep(error.retry_after + 1)


async def seed(artists, limit, db, channel_id, bot=None):
    total = 0
    seen = set()
    for artist in artists:
        log.info("Поиск в SoundCloud: %s", artist)
        try:
            tracks = await asyncio.to_thread(downloader.search, "soundcloud", artist, limit * 4)
        except DownloadError as error:
            log.error("Поиск «%s» завершился ошибкой: %s", artist, error)
            continue

        artist_words = " ".join(words(artist))
        added = 0
        for track in tracks:
            uid, title, performer = track["uid"], track["title"], track["performer"]
            title, performer, norm = db.prepare(title, performer)
            # Поиск SoundCloud возвращает и похожих артистов. Сверяем имя целиком по словам.
            if not norm or f" {artist_words} " not in f" {' '.join(words(performer))} ":
                continue
            if norm in seen or db.find(uid, title, performer):
                continue

            if bot is None:
                log.info("Будет добавлен: %s — %s", performer, title)
            else:
                try:
                    path, folder = await asyncio.to_thread(downloader.download, track["url"])
                except (DownloadError, OSError, RuntimeError) as error:
                    log.warning("Пропускаю «%s»: %s", title, error)
                    continue
                try:
                    # Пока файл скачивался, его мог сохранить запущенный бот.
                    if db.find(uid, title, performer):
                        continue
                    cover, state = await get_cover(title, performer)
                    audio_path = await embed_cover(path, folder, cover)
                    # За время поиска обложки бот тоже мог сохранить этот трек.
                    if db.find(uid, title, performer):
                        continue
                    try:
                        message = await publish(bot, channel_id, audio_path, title, performer, cover)
                    except TelegramBadRequest as error:
                        if fatal_publish_error(error):
                            raise
                        if not cover or "thumbnail" not in str(error).casefold():
                            log.warning("Telegram отклонил «%s», пропускаю: %s", title, error)
                            continue
                        # Если отклонили превью, JPEG всё равно нужен приложению,
                        # а в MP3 он по возможности уже встроен.
                        log.info("Telegram отклонил превью «%s», отправляю без превью", title)
                        try:
                            message = await publish(bot, channel_id, audio_path, title, performer)
                        except TelegramBadRequest as retry_error:
                            if fatal_publish_error(retry_error):
                                raise
                            log.warning("Telegram отклонил «%s», пропускаю: %s", title, retry_error)
                            continue
                    file_id = message.audio.file_id
                    with db.con:
                        stored = db.add(uid, file_id, message.message_id,
                                        title, performer, track["source"])
                        if stored:
                            db.remember_thumbnail(file_id, message.audio)
                            db.remember_seed_cover(file_id, cover, state)
                    if not stored:
                        continue
                    log.info("Добавлен: %s — %s", performer, title)
                finally:
                    shutil.rmtree(folder, ignore_errors=True)

            seen.add(norm)
            added += 1
            if added == limit:
                break

        log.info("%s: %s %d из %d", artist, "найдено" if bot is None else "добавлено", added, limit)
        total += added
    return total


async def main(args):
    import tracks_db as db

    if args.dry_run:
        return await seed(args.artists, args.limit, db, None)

    from config import CHANNEL_ID, TG_TOKEN

    async with Bot(TG_TOKEN) as bot:
        return await seed(args.artists, args.limit, db, CHANNEL_ID, bot)


if __name__ == "__main__":
    args = parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    total = asyncio.run(main(args))
    log.info("Итого %s: %d", "найдено" if args.dry_run else "добавлено", total)

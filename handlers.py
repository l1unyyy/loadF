from aiogram.types import Message, InlineQueryResultCachedAudio, InlineQueryResultAudio, InlineQuery
from urllib.parse import quote
from aiogram import Router , F
from aiogram.filters import Command, CommandStart
import asyncio
from collections import OrderedDict
from pathlib import Path, PurePath
from time import monotonic, time
from concurrent.futures import ThreadPoolExecutor
from aiogram.exceptions import TelegramBadRequest
from aiogram.enums import ChatAction
import logging
import downloader
import tracks_db as db
from add_covers import DEFAULT_COVER, HAS, LOCAL, find_cover
from config import ADMIN_ID, AUDIO_BASE_URL, CHANNEL_ID
from media_access import INLINE_TTL, invalid_audio, sign_access
from email.mime import text

emoji_wave = "5818973781707722673"
emoji_github = "5314703247737376876"
emoji_dev = "5818813162815753343"
emoji_user = "5985378660343877179"
emoji_diamond = "6012666146648495705"
emoji_message = "5253742260054409879"
emoji_music = "5222472119295684375"
emoji_pods = "6021638234545592807"
emoji_info = "5352667722092139468"
emoji_info = "5332679880599418983"
emoji_python = "5404355553260480491"
emoji_rocket = "5372917041193828849"
emoji_hello = "5251678365059931202"

STICKER_ID = "CAACAgQAAxkBAAIBuWsEP35nQQXHMbLV7PMYQrYkj-0LAAI1HwACWdhxUCs3-Cy46P18PQQ" 
router = Router()
log = logging.getLogger(__name__)
# yt-dlp ищет в отдельном потоке, пока aiogram продолжает обрабатывать запросы.
search_workers = ThreadPoolExecutor(max_workers=6, thread_name_prefix="music-search")
SEARCH_TIMEOUT = 7
EXTERNAL_LIMIT = 12


search_inflight = {}
search_cache = OrderedDict()
search_window = None
search_counts = {}


def allow_inline_search(user_id):
    global search_window
    minute = int(monotonic() // 60)
    if search_window != minute:
        search_counts.clear()
        search_window = minute
    total = search_counts.get("total", 0)
    count = search_counts.get(user_id, 0)
    if total >= 600 or count >= 30:
        return False
    search_counts["total"] = total + 1
    search_counts[user_id] = count + 1
    return True


async def answer_results(q, rows, external):
    # Успешный ответ завершает inline-запрос. После ошибки ищем первую
    # пригодную группу и помечаем только подтверждённые одиночные ошибки.
    pending = [rows] if rows else []
    for _ in range(8):
        if not pending:
            break
        group = pending.pop()
        try:
            cached = [
                InlineQueryResultCachedAudio(id=str(row[0]), audio_file_id=row[1])
                for row in group
            ]
            await q.answer(cached + external, cache_time=30, is_personal=False)
            return
        except TelegramBadRequest as error:
            if not invalid_audio(error):
                raise
            if len(group) == 1:
                # Проверяем file_id без внешних результатов, прежде чем исключить его.
                if external:
                    try:
                        await q.answer(cached, cache_time=0)
                        log.info("Telegram отклонил смешанную выдачу, но принял сохранённое аудио: %s", error)
                        return
                    except TelegramBadRequest as cached_error:
                        if not invalid_audio(cached_error):
                            raise
                track_id, file_id, *_ = group[0]
                db.mark_unavailable(track_id, file_id)
                log.warning("Telegram отклонил аудио для записи %s", track_id)
            else:
                middle = len(group) // 2
                pending.extend((group[middle:], group[:middle]))
    await q.answer(external, cache_time=30 if external else 0)


async def search_source(source, query):
    key = (source, query.casefold())
    cached = search_cache.get(key)
    if cached and cached[0] > monotonic():
        search_cache.move_to_end(key)
        return cached[1]

    future = search_inflight.get(key)
    if future is None:
        if len(search_inflight) >= 6:
            return []
        loop = asyncio.get_running_loop()
        future = loop.run_in_executor(search_workers, downloader.search, source, query)
        search_inflight[key] = future

        def finished(result):
            search_inflight.pop(key, None)
            if result.cancelled():
                return
            try:
                tracks = result.result()
            except Exception as error:
                log.info("Внешний поиск %s: %s", source, type(error).__name__)
                return
            search_cache[key] = (monotonic() + 120, tracks)
            search_cache.move_to_end(key)
            if len(search_cache) > 256:
                search_cache.popitem(last=False)

        future.add_done_callback(finished)

    try:
        # Keep the slot occupied until the thread actually finishes.
        return await asyncio.wait_for(asyncio.shield(future), SEARCH_TIMEOUT)
    except Exception:
        return []


def search_result(track, token):
    uid = track["uid"]
    expires = int(time()) + INLINE_TTL
    sig = sign_access(token, "inline", uid, expires)
    return InlineQueryResultAudio(
        id=uid, audio_url=f"{AUDIO_BASE_URL}/tracks/{quote(uid, safe='')}.mp3?exp={expires}&sig={sig}",
        title=track["title"][:256], performer=track["performer"][:256] or None,
    )


@router.message(CommandStart())
async def cmd_start(message: Message):
    log.info(f"Пользователь {message.from_user.id} (@{message.from_user.username}) запустил бота")
    await message.bot.send_chat_action(
        chat_id=message.chat.id, 
        action=ChatAction.TYPING
    )
    await asyncio.sleep(0.3)
    me = await message.bot.me() 
    text = (
f"<b><tg-emoji emoji-id='{emoji_hello}'>✋</tg-emoji> Привет! Это loadF</b>\n\n"

f"<blockquote><tg-emoji emoji-id='{emoji_music}'>🎧</tg-emoji> <b>Найти трек</b>\n"
f"В любом чате набери <code>@{me.username}</code>, поставь пробел "
"и напиши название песни или имя исполнителя.\n\n"
f"<b>Пример:</b> <code>@{me.username} Daft Punk</code>\n"
"Выбери трек из результатов, чтобы отправить его прямо в чат."
"</blockquote>\n\n"
f"<blockquote><tg-emoji emoji-id='{emoji_wave}'>🌊</tg-emoji> <b>Включить «Мою волну»</b>\n"
"Открой мини-приложение и нажми <b>«Играть»</b>. "
"</blockquote>\n\n"

f"<blockquote><tg-emoji emoji-id='{emoji_info}'>💬</tg-emoji><b>Команды</b>\n"
"/help — посмотреть, что умеет бот\n"
"/owner — узнать, кто создал loadF"
"</blockquote>\n\n"

f"<b><tg-emoji emoji-id='{emoji_rocket}'>🚀</tg-emoji> Давай начнём!</b>"
)

    await message.answer(text, parse_mode="HTML" , disable_web_page_preview = True )

@router.message(Command("owner"))
async def cmd_owner(message : Message):
    await message.bot.send_chat_action(
            chat_id=message.chat.id, 
            action=ChatAction.TYPING
        )
    await asyncio.sleep(0.3)
    text = (
        f"<b><tg-emoji emoji-id='{emoji_diamond}' >💎</tg-emoji> Информация о проекте.</b>\n\n"
        f"<blockquote><b><tg-emoji emoji-id='{emoji_dev}' >🧑‍💻</tg-emoji> Разработчик:</b> @kiloware\n"
        f"<b><tg-emoji emoji-id='{emoji_message}' >✉️</tg-emoji> Связь:</b> <a href='https://t.me/kiloware'>Написать в ЛС.</a></blockquote>"
    )
    await message.answer(text, parse_mode="HTML")


@router.message(Command("help"))
async def cmd_help(message : Message):
    await message.bot.send_chat_action(
            chat_id=message.chat.id, 
            action=ChatAction.TYPING
        )
    await asyncio.sleep(0.3)
    me = await message.bot.me()
    text = (
f"<b><tg-emoji emoji-id='{emoji_info}'>ℹ️</tg-emoji> Возможности loadF</b>\n\n"
"Найди трек, который давно искал, или включи «Мою волну» и послушай, что будет дальше.\n\n"

f"<blockquote><tg-emoji emoji-id='{emoji_music}'>🎧</tg-emoji> <b>Поиск музыки</b>\n"
"В любом чате начни сообщение с имени бота, а через пробел добавь "
"название трека или имя исполнителя.\n\n"
f"<b>Пример</b>  <code>@{me.username} Daft Punk — Something About Us</code>\n\n"
"Выбери песню из результатов, чтобы отправить её прямо в чат."
"</blockquote>\n\n"

f"<blockquote><tg-emoji emoji-id='{emoji_wave}'>🌊</tg-emoji> <b>Моя волна</b>\n"
"Открой мини-приложение и нажми <b>«Играть»</b>. "
"Когда песня закончится, плеер сам включит следующую.\n\n"
"В плеере можно посмотреть обложку, перемотать песню, "
"включить повтор или перейти к следующему треку."
"</blockquote>\n\n"

f"<blockquote><tg-emoji emoji-id='{emoji_user}'>🧑‍💻</tg-emoji> <b>О проекте</b>\n"
"/owner — узнать, кто создал loadF.\n"
"Хочешь посмотреть, как устроен бот? Загляни в "
'<a href="https://github.com/l1unyyy/loadF">репозиторий на GitHub</a>.'
"</blockquote>"
)
    await message.answer(text, parse_mode = "HTML")

@router.message(Command("dbstat"))
async def dbstat(m: Message):
    if m.from_user.id != ADMIN_ID:
        return await m.answer("❌ У вас нет прав администратора.")
    await m.answer(f"Треков в базе: {db.count()}\nФайл: {db.DB_PATH}")


@router.inline_query()
async def inline_search(q: InlineQuery):
    query = q.query.strip()
    if len(query) > 120 or not any(char.isalnum() for char in query) or not allow_inline_search(q.from_user.id):
        return await q.answer([], cache_time=0)

    rows = db.search(query, 50)
    if rows or not AUDIO_BASE_URL:
        return await answer_results(q, rows, [])

    # Внешние источники нужны только при промахе в каталоге.
    batches = await asyncio.gather(
        search_source("soundcloud", query), search_source("youtube", query),
    )
    cached_norms = {db.prepare(row[2], row[3])[2] for row in rows}
    tracks = {}
    for batch in batches:
        for track in batch:
            norm = db.prepare(track["title"], track["performer"])[2]
            if norm and norm not in cached_norms:
                tracks.setdefault(track["uid"], track)
    # HTTP-сервис находит источник по UID даже после перезапуска.
    db.save_candidates(list(tracks.values()))
    if len(tracks) < EXTERNAL_LIMIT:
        for track in db.search_candidates(query, EXTERNAL_LIMIT * 2):
            norm = db.prepare(track["title"], track["performer"])[2]
            if norm and norm not in cached_norms:
                tracks.setdefault(track["uid"], track)
            if len(tracks) >= EXTERNAL_LIMIT:
                break

    external = [search_result(track, q.bot.token) for track in list(tracks.values())[:EXTERNAL_LIMIT]]
    log.info(
        "Inline-поиск: SQLite=%d, SoundCloud=%d, YouTube=%d, внешних в выдаче=%d",
        len(rows), len(batches[0]), len(batches[1]), len(external),
    )
    await answer_results(q, rows[:50 - len(external)], external)


channel_cover_slots = asyncio.Semaphore(2)
channel_covers_in_progress = set()


def is_catalog_channel(message: Message):
    channel = str(CHANNEL_ID or "").strip()
    if channel.lstrip("-").isdigit():
        return message.chat.id == int(channel)
    return bool(message.chat.username
                and channel.casefold() == "@" + message.chat.username.casefold())


def channel_track_needs_cover(track_id, file_id):
    return db.con.execute("""
        SELECT 1 FROM tracks t
        LEFT JOIN audio_thumbnails a ON a.audio_file_id = t.file_id
        LEFT JOIN seed_track_covers c ON c.audio_file_id = t.file_id
        WHERE t.id = ? AND t.file_id = ? AND a.thumbnail_id IS NULL
          AND (c.sha256 IS NULL OR t.cover = ?)
    """, (track_id, file_id, LOCAL)).fetchone() is not None


async def sync_channel_cover(track_id, file_id, title, performer):
    key = (track_id, file_id)
    if key in channel_covers_in_progress or not channel_track_needs_cover(*key):
        return
    channel_covers_in_progress.add(key)
    try:
        async with channel_cover_slots:
            found = await find_cover(title, performer)
        if found:
            cover, source = found
            state = HAS
        else:
            try:
                cover = Path(DEFAULT_COVER).read_bytes()
            except FileNotFoundError:
                log.info("Для трека %s обложка не найдена", track_id)
                return
            source = "локальная обложка"
            state = LOCAL
        with db.con:
            if channel_track_needs_cover(*key):
                if state == LOCAL and db.seed_cover(track_id):
                    return
                db.remember_seed_cover(file_id, cover, state)
                log.info("Обложка трека %s добавлена в каталог: %s", track_id, source)
    except Exception:
        log.exception("Не удалось синхронизировать обложку трека %s", track_id)
    finally:
        channel_covers_in_progress.discard(key)


@router.channel_post(F.audio, is_catalog_channel)
async def new_channel_track(m: Message):
    a = m.audio
    title = (a.title or "").strip() or PurePath(a.file_name or "").stem
    catalog_title = title or f"Трек {m.message_id}"
    with db.con:
        added = db.add(a.file_unique_id, a.file_id, m.message_id, catalog_title, a.performer)
        track = db.find(a.file_unique_id, catalog_title, a.performer)
        if track and track[1] == a.file_id and (added or a.thumbnail):
            db.remember_thumbnail(a.file_id, a)
    if added:
        log.info("Аудио из поста %s добавлено в каталог", m.message_id)
    if title and track and track[1] == a.file_id and not a.thumbnail:
        await sync_channel_cover(track[0], a.file_id, title, a.performer)
    
@router.message(F.text & ~F.text.startswith('/'))
async def handle_message_search(m: Message):
    me = await m.bot.me()
    await m.answer(f"Поиск работает только через инлайн : \n\n @{me.username} название трека")
 

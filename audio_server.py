import asyncio
import logging
import os
import shutil
import tempfile
import mimetypes
from io import BufferedWriter
from contextlib import asynccontextmanager
from pathlib import Path
from time import monotonic, time

from aiohttp import web
from aiogram.exceptions import TelegramBadRequest, TelegramRetryAfter
from aiogram.types import BufferedInputFile, FSInputFile

import downloader
import tracks_db as db
from add_covers import DEFAULT_COVER, HAS, LOCAL, find_cover
from config import ADMIN_ID, AUDIO_BASE_URL, AUDIO_PORT, CHANNEL_ID

from media_access import (
    LAUNCH_MAX_AGE, SESSION_COOKIE, invalid_audio, session_user, sign_access,
    valid_access, verified_launch,
)

log = logging.getLogger(__name__)
FILE_TTL = 180
MAX_PENDING = 4
MAX_MEDIA_BYTES = 24 * 1024**2
MAX_CACHE_BYTES = 512 * 1024**2
MAX_CACHE_FILES = 256
MAX_FAVORITES_BATCH = 250
MAX_LEGACY_FAVORITES = 5000


class LimitedMediaWriter(BufferedWriter):
    def write(self, data):
        if self.tell() + len(data) > MAX_MEDIA_BYTES:
            raise OSError("Telegram media exceeds the download limit")
        return super().write(data)

WAVE_PREFETCH_LIMIT = 20
WAVE_RECENT_LIMIT = 256
COVER_TIMEOUT = 8      # сколько максимум ждём поиск обложки, потом ставим локальную


class AudioServer:
    def __init__(self, bot):
        self.bot = bot
        self.pending = {}
        self.cover_slots = asyncio.Semaphore(2)
        self.cover_waiting = 0
        self.files = {}
        self.cache_bytes = 0
        self.request_windows = {}
        self.uploads = {}
        # Один yt-dlp/FFmpeg за раз для VPS с 1 ГБ RAM.
        self.download_slot = asyncio.Semaphore(1)

    def allow_request(self, scope, limit):
        minute = int(monotonic() // 60)
        if self.request_windows.get("minute") != minute:
            self.request_windows = {"minute": minute}
        count = self.request_windows.get(scope, 0)
        if count >= limit:
            raise web.HTTPTooManyRequests(headers={"Retry-After": "60"})
        self.request_windows[scope] = count + 1

    def evict_expired_files(self):
        now = monotonic()
        for key, (_, directory, expiry, size) in list(self.files.items()):
            if expiry <= now and key not in self.uploads:
                self.files.pop(key)
                self.cache_bytes -= size
                shutil.rmtree(directory, ignore_errors=True)

    def cache_file(self, key, path, directory):
        self.evict_expired_files()
        size = path.stat().st_size
        if (
            size > MAX_MEDIA_BYTES or len(self.files) >= MAX_CACHE_FILES
            or self.cache_bytes + size > MAX_CACHE_BYTES
        ):
            raise web.HTTPServiceUnavailable(headers={"Retry-After": "30"})
        self.files[key] = (path, directory, monotonic() + FILE_TTL, size)
        self.cache_bytes += size

    @staticmethod
    def media_response(path, content_type):
        return web.FileResponse(path, headers={
            "Content-Type": content_type,
            "Cache-Control": "private, no-store",
        })

    async def prepare(self, uid, candidate):
        title, performer, url, source = candidate
        queued_at = monotonic()
        async with self.download_slot:
            started_at = monotonic()
            filename, directory = await asyncio.to_thread(downloader.download, url)
        ready_at = monotonic()
        log.info("MP3 %s готов: очередь %.2f с, скачивание и подготовка %.2f с",
                 uid, started_at - queued_at, ready_at - started_at)
        path = Path(filename)
        try:
            self.cache_file(uid, path, directory)
        except (OSError, web.HTTPException):
            shutil.rmtree(directory, ignore_errors=True)
            raise
        if not db.find(uid, title, performer):
            # Отдача MP3 может начаться, пока отдельная задача загружает его в канал.
            self.uploads[uid] = asyncio.create_task(self.publish(uid, path, candidate))
        return path

    async def publish(self, uid, path, candidate):
        title, performer, _, source = candidate
        started_at = monotonic()
        try:
            cover, state = await self.get_cover(uid, title, performer)
            cover_at = monotonic()
            message = await self.bot.send_audio(
                CHANNEL_ID, FSInputFile(path), title=title[:64], performer=performer[:64] or None,
                thumbnail=BufferedInputFile(cover, filename="cover.jpg") if cover else None,
            )
            uploaded_at = monotonic()
            db.remember_thumbnail(message.audio.file_id, message.audio)
            if db.add(uid, message.audio.file_id, message.message_id, title, performer, source):
                # add_covers.py не будет трогать этот трек повторно (кроме --retry-missing для LOCAL)
                db.con.execute("UPDATE tracks SET cover=? WHERE uid=?", (state, uid))
            db.commit()
            log.info("Трек %s опубликован: обложка %.2f с, Telegram %.2f с, запись в SQLite %.3f с",
                     uid, cover_at - started_at, uploaded_at - cover_at, monotonic() - uploaded_at)
        except Exception:
            log.exception("Не удалось сохранить трек %s в канале", uid)
        finally:
            self.uploads.pop(uid, None)

    async def get_cover(self, uid, title, performer):
        """Обложка для нового трека: найденная в сети или локальная default_cover.jpg."""
        try:
            found = await asyncio.wait_for(find_cover(title, performer), COVER_TIMEOUT)
        except Exception as error:
            log.info("Трек %s: поиск обложки не удался (%s)", uid, error)
            found = None
        if found:
            log.info("Трек %s: обложка найдена (%s)", uid, found[1])
            return found[0], HAS
        if os.path.isfile(DEFAULT_COVER):
            log.warning("Трек %s: обложка нигде не найдена, использую локальную (%s)",
                        uid, os.path.basename(DEFAULT_COVER))
            with open(DEFAULT_COVER, "rb") as f:
                return f.read(), LOCAL
        return None, 0

    @staticmethod
    def observe_download(task):
        if not task.cancelled():
            task.exception()

    async def prepare_track(self, uid, candidate):
        try:
            return await self.prepare(uid, candidate)
        except web.HTTPException:
            raise
        except Exception:
            log.exception("Не удалось подготовить трек %s", uid)
            return None
        finally:
            self.pending.pop(uid, None)

    async def audio(self, request):
        uid = request.match_info["uid"]
        if not valid_access(
            self.bot.token, "inline", uid, request.query.get("exp", ""),
            request.query.get("sig", ""),
        ):
            raise web.HTTPUnauthorized()
        candidate = db.get_candidate(uid)
        if candidate is None:
            raise web.HTTPNotFound()

        cached = self.files.get(uid)
        if cached:
            path, directory, _, size = cached
            self.files[uid] = (path, directory, monotonic() + FILE_TTL, size)
        else:
            task = self.pending.get(uid)
            if task is None:
                if self.audio_slots_full():
                    raise web.HTTPServiceUnavailable(headers={"Retry-After": "5"})
                task = asyncio.create_task(self.prepare_track(uid, candidate))
                self.pending[uid] = task
                task.add_done_callback(self.observe_download)
            # Повторные HEAD/GET используют одну подготовку, даже если клиент отключился.
            path = await asyncio.shield(task)
            if path is None:
                raise web.HTTPBadGateway()

        return self.media_response(path, "audio/mpeg")

    async def profile(self, request):
        launch = verified_launch(self.bot.token, await request.text())
        if not launch:
            raise web.HTTPUnauthorized(text="Откройте loadF через Telegram заново")
        user = str(launch.user.id)
        expires = int(launch.auth_date.timestamp()) + LAUNCH_MAX_AGE
        signature = sign_access(self.bot.token, "miniapp", user, expires)
        response = web.json_response({"owner": launch.user.id == ADMIN_ID})
        response.set_cookie(
            SESSION_COOKIE, f"{user}.{expires}.{signature}",
            max_age=max(0, expires - int(time())), secure=True, httponly=True,
            samesite="None", path="/",
        )
        # Telegram Web embeds the Mini App. Partition its cookie by the hosting site.
        # aiohttp 3.x can emit Max-Age and SameSite on Python versions whose cookie
        # implementation does not yet know the Partitioned attribute.
        cookie = response.cookies.pop(SESSION_COOKIE)
        response.headers.add("Set-Cookie", cookie.OutputString() + "; Partitioned")
        return response

    async def wave_favorites(self, request):
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise ValueError
            init_data = payload.get("initData")
            if not isinstance(init_data, str):
                raise ValueError
        except ValueError:
            raise web.HTTPBadRequest(text="Некорректный запрос")

        launch = verified_launch(self.bot.token, init_data)
        if not launch:
            raise web.HTTPUnauthorized(text="Откройте loadF через Telegram заново")

        revision = payload.get("revision", 0)
        reset = payload.get("reset", False)
        if type(revision) is not int or not 0 <= revision < 2**53 - 1 or type(reset) is not bool:
            raise web.HTTPBadRequest(text="Некорректная версия данных волны")

        legacy = payload.get("legacy", [])
        changes = payload.get("changes", [])
        def valid_id(value):
            return type(value) is int and 0 < value <= 2**53 - 1

        if (
            not isinstance(legacy, list) or len(legacy) > MAX_LEGACY_FAVORITES
            or not all(map(valid_id, legacy))
            or not isinstance(changes, list) or len(changes) > MAX_FAVORITES_BATCH
            or not all(
                isinstance(change, list) and len(change) == 2
                and valid_id(change[0]) and type(change[1]) is bool
                for change in changes
            )
        ):
            raise web.HTTPBadRequest(text="Некорректный список треков")

        rows, revision = db.sync_miniapp_favorites(launch.user.id, legacy, changes, revision, reset)
        return web.json_response(
            [self.track_info(row) for row in rows],
            headers={"Cache-Control": "no-store", "X-Wave-Revision": str(revision)},
        )

    async def wave_next(self, request):
        try:
            previous = int(request.query.get("after", 0))
            if not 0 <= previous <= 2**63 - 1:
                raise ValueError
        except ValueError:
            raise web.HTTPBadRequest(text="Некорректный номер трека")

        row = db.next_wave_track(previous, request.query.get("shuffle") == "1")
        if row is None:
            raise web.HTTPNotFound(text="В каталоге пока нет доступных треков")
        return web.json_response(self.track_info(row), headers={"Cache-Control": "no-store"})

    @staticmethod
    def track_info(row):
        track_id, title, performer = row
        return {
            "id": track_id,
            "title": title or "Без названия",
            "performer": performer or "",
            "src": f"/api/wave/audio/{track_id}",
            "cover": f"/api/wave/cover/{track_id}",
        }

    async def wave_search(self, request):
        query = request.query.get("q", "").strip()
        if len(query) > 120:
            raise web.HTTPBadRequest(text="Слишком длинный запрос")
        rows = db.search(query, limit=12) if len(query) >= 2 else []
        return web.json_response(
            [self.track_info((track_id, title, performer)) for track_id, _, title, performer in rows],
            headers={"Cache-Control": "no-store"},
        )

    async def wave_artists(self, request):
        query = request.query.get("q", "").strip()
        if len(query) > 120:
            raise web.HTTPBadRequest(text="Слишком длинный запрос")
        return web.json_response(db.wave_artists(query) if query else [])

    async def wave_starter(self, request):
        artists = [
            name for name in request.query.getall("artist", [])[:8]
            if 0 < len(name) <= 120
        ]
        rows = db.wave_starter(artists)
        return web.json_response([self.track_info(row) for row in rows],
                                 headers={"Cache-Control": "no-store"})

    async def wave_queue(self, request):
        try:
            queue_raw = request.query["exclude"]
            recent_raw = request.query.get("recent", "")
            queue_ids = [int(value) for value in queue_raw.split(",")] if queue_raw else []
            recent_ids = [int(value) for value in recent_raw.split(",")] if recent_raw else []
            if (
                len(queue_ids) > WAVE_PREFETCH_LIMIT + 1
                or len(recent_ids) > WAVE_RECENT_LIMIT
                or not all(0 < n < 2**63 for n in (*queue_ids, *recent_ids))
            ):
                raise ValueError
        except (KeyError, ValueError):
            raise web.HTTPBadRequest(text="Некорректная очередь")
        limit = min(WAVE_PREFETCH_LIMIT, WAVE_PREFETCH_LIMIT + 1 - len(queue_ids))
        excluded = list(dict.fromkeys((*queue_ids, *recent_ids)))
        if limit and request.query.get("personalized") == "1":
            performers = [
                name for name in request.query.getall("artist", [])[:8]
                if 0 < len(name) <= 120
            ]
            rows = db.wave_candidates(excluded, performers, limit * 2)
        else:
            rows = db.wave_queue(queue_ids[-1] if queue_ids else 0, excluded,
                                request.query.get("shuffle") == "1", limit)
        return web.json_response([self.track_info(row) for row in rows],
                                 headers={"Cache-Control": "no-store"})

    def audio_slots_full(self):
        audio_downloads = sum(
            1 for key in self.pending if not isinstance(key, tuple) or key[0] != "cover"
        )
        return audio_downloads + len(self.uploads) >= MAX_PENDING

    async def wave_cover(self, request):
        track_id = int(request.match_info["track_id"])
        cover = db.seed_cover(track_id)
        if cover:
            return web.Response(body=cover[0], content_type="image/jpeg", headers={
                "Cache-Control": "private, max-age=300",
                "Vary": "Cookie",
            })
        row = db.con.execute("""
            SELECT c.thumbnail_id FROM audio_thumbnails c
            JOIN tracks t ON t.file_id = c.audio_file_id WHERE t.id = ?
        """, (track_id,)).fetchone()
        if not row or not row[0]:
            raise web.HTTPNotFound(headers={"Cache-Control": "no-store"})
        key = ("cover", track_id, row[0])
        if key in self.files or key in self.pending:
            return await self.catalog_file(key, row[0])
        if self.cover_waiting >= 24:
            raise web.HTTPServiceUnavailable(headers={"Retry-After": "2"})
        self.cover_waiting += 1
        try:
            await asyncio.wait_for(self.cover_slots.acquire(), timeout=12)
        except asyncio.TimeoutError:
            raise web.HTTPServiceUnavailable(headers={"Retry-After": "2"})
        finally:
            self.cover_waiting -= 1
        return await self.catalog_file(key, row[0], reserved_cover_slot=True)

    async def download_catalog_file(self, key, file_id):
        directory = tempfile.mkdtemp(prefix="loadf_wave_")
        try:
            info = await self.bot.get_file(file_id)
            if not info.file_path:
                raise web.HTTPNotFound(text="У трека нет доступного файла")
            suffix = Path(info.file_path).suffix.lower()
            if key[0] == "cover":
                suffix = ".jpg"
            elif suffix not in {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".mp4"}:
                suffix = ".mp3"
            path = Path(directory) / ("audio" + suffix)
            if (info.file_size or 0) > MAX_MEDIA_BYTES:
                raise web.HTTPRequestEntityTooLarge(max_size=MAX_MEDIA_BYTES, actual_size=info.file_size)
            with LimitedMediaWriter(path.open("wb", buffering=0)) as output:
                await self.bot.download_file(info.file_path, destination=output, seek=False)
            self.cache_file(key, path, directory)
            return path
        except TelegramRetryAfter as error:
            raise web.HTTPServiceUnavailable(headers={"Retry-After": str(error.retry_after)})
        except TelegramBadRequest as error:
            if key[0] == "catalog" and invalid_audio(error):
                db.mark_unavailable(key[1], file_id)
            raise web.HTTPNotFound(text="Этот файл недоступен для загрузки через Telegram")
        except Exception as error:
            if isinstance(error, web.HTTPException):
                raise
            log.warning("Не удалось получить аудио из каталога (%s)", type(error).__name__)
            raise web.HTTPBadGateway(text="Не удалось загрузить файл из Telegram")
        finally:
            self.pending.pop(key, None)
            if key not in self.files:
                shutil.rmtree(directory, ignore_errors=True)

    async def wave_audio(self, request):
        track_id = int(request.match_info["track_id"])
        row = db.get(track_id)
        if not row:
            raise web.HTTPNotFound()
        file_id, _ = row
        return await self.catalog_file(("catalog", track_id, file_id), file_id)

    async def catalog_file(self, key, file_id, reserved_cover_slot=False):
        cached = self.files.get(key)
        if cached:
            if reserved_cover_slot:
                self.cover_slots.release()
            path, directory, _, size = cached
            self.files[key] = (path, directory, monotonic() + FILE_TTL, size)
        else:
            task = self.pending.get(key)
            if task is None:
                if key[0] != "cover" and self.audio_slots_full():
                    raise web.HTTPServiceUnavailable(headers={"Retry-After": "5"})
                task = asyncio.create_task(self.download_catalog_file(key, file_id))
                self.pending[key] = task
                task.add_done_callback(self.observe_download)
                if reserved_cover_slot:
                    task.add_done_callback(lambda _: self.cover_slots.release())
            elif reserved_cover_slot:
                self.cover_slots.release()
            path = await asyncio.shield(task)
        mime_type = "image/jpeg" if key[0] == "cover" else (
            mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        )
        response = self.media_response(path, mime_type)
        if key[0] == "cover":
            response.headers["Cache-Control"] = "private, max-age=300"
            response.headers["Vary"] = "Cookie"
        return response

    async def cleanup(self):
        while True:
            await asyncio.sleep(30)
            self.evict_expired_files()

    async def close(self):
        await asyncio.gather(*self.pending.values(), return_exceptions=True)
        await asyncio.gather(*self.uploads.values(), return_exceptions=True)
        for _, directory, _, _ in self.files.values():
            shutil.rmtree(directory, ignore_errors=True)


def build_audio_app(service):
    @web.middleware
    async def access(request, handler):
        try:
            service.allow_request("global", 1800)
            if request.path.startswith("/api/wave/") and request.path != "/api/wave/favorites":
                user = session_user(service.bot.token, request.cookies.get(SESSION_COOKIE, ""))
                if not user or request.headers.get("Sec-Fetch-Site") == "cross-site":
                    raise web.HTTPUnauthorized(text="Откройте loadF через Telegram заново")
                service.allow_request(("miniapp", user), 360)
            elif request.path in {"/api/profile", "/api/wave/favorites"}:
                service.allow_request("session-endpoints", 600)
            elif request.path.startswith("/tracks/"):
                service.allow_request("inline-audio", 240)
            response = await handler(request)
        except web.HTTPException as error:
            response = error
        response.headers.setdefault("Cache-Control", "private, no-store")
        response.headers["X-Content-Type-Options"] = "nosniff"
        if request.path.startswith("/api/wave/"):
            response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        return response

    app = web.Application(client_max_size=128 * 1024, middlewares=[access])
    app.router.add_get("/tracks/{uid}.mp3", service.audio)
    app.router.add_post("/api/profile", service.profile)
    app.router.add_post("/api/wave/favorites", service.wave_favorites)
    app.router.add_get("/api/wave/next", service.wave_next)
    app.router.add_get(r"/api/wave/audio/{track_id:[0-9]{1,18}}", service.wave_audio)
    app.router.add_get("/api/wave/search", service.wave_search)
    app.router.add_get("/api/wave/artists", service.wave_artists)
    app.router.add_get("/api/wave/starter", service.wave_starter)
    app.router.add_get("/api/wave/queue", service.wave_queue)
    app.router.add_get(r"/api/wave/cover/{track_id:[0-9]{1,18}}", service.wave_cover)
    return app


@asynccontextmanager
async def serve_audio(bot):
    if not AUDIO_BASE_URL:
        yield
        return

    service = AudioServer(bot)
    runner = web.AppRunner(build_audio_app(service), access_log=None)
    await runner.setup()
    cleanup = asyncio.create_task(service.cleanup())
    try:
        await web.TCPSite(runner, "127.0.0.1", AUDIO_PORT).start()
        yield
    finally:
        await runner.cleanup()
        cleanup.cancel()
        await asyncio.gather(cleanup, return_exceptions=True)
        await service.close()

"""Разметка каталога loadF по данным iTunes и LRCLIB."""
import argparse
import json
import re
import sqlite3
import sys
import time
import unicodedata
from contextlib import closing
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SCHEMA = """
CREATE TABLE IF NOT EXISTS track_metadata (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    genre TEXT,
    language TEXT CHECK (language IN ('ru', 'en')),
    styles TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)
"""
ITUNES_URL = "https://itunes.apple.com/search"
LRCLIB_URL = "https://lrclib.net/api/search"
MAX_RESPONSE = 2 * 1024 * 1024
ITUNES_INTERVAL = 3.2
ENGLISH_WORDS = set("the and you your this that with what when where have will would don't can't from me my our".split())
RUSSIAN_WORDS = set("и в не на что это как мы тебя меня тебе мне мой моя твой для когда она они только чтобы".split())

EDITION_STYLES = {
    "live": r"(?:live(?: version)?|live (?:at|from|in) .+|концерт|концертная запись)",
    "acoustic": r"(?:acoustic(?: version)?|акустика|акустическая версия)",
    "instrumental": r"(?:instrumental(?: version)?|инструментал|инструментальная версия)",
}


def normalize(value):
    normalized = unicodedata.normalize("NFKC", value or "").casefold().replace("ё", "е")
    return " ".join(re.findall(r"[^\W_]+", normalized))


def exact_matches(results, title, artist):
    wanted = normalize(title), normalize(artist)
    return [row for row in results
            if (normalize(row.get("trackName")), normalize(row.get("artistName"))) == wanted]


def lookup_json(url, params):
    request = Request(f"{url}?{urlencode(params)}", headers={
        "Accept": "application/json",
        "User-Agent": "loadF-catalog-tags/1.0",
    })
    with urlopen(request, timeout=12) as response:
        payload = response.read(MAX_RESPONSE + 1)
    if len(payload) > MAX_RESPONSE:
        raise ValueError("слишком большой ответ сервиса")
    return json.loads(payload)


def detect_language(lyrics):
    text = (lyrics or "").casefold().replace("ё", "е").replace("’", "'")
    tokens = re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)?", text)
    if not tokens:
        return None
    distinct = set(tokens)
    cyrillic = sum(bool(re.fullmatch(r"[а-я]+", token)) for token in tokens)
    latin = sum(bool(re.fullmatch(r"[a-z']+", token)) for token in tokens)
    if cyrillic / len(tokens) >= .8 and len(distinct & RUSSIAN_WORDS) >= 4:
        return "ru"
    if latin / len(tokens) >= .8 and len(distinct & ENGLISH_WORDS) >= 4:
        return "en"
    return None


def recording_styles(titles, genre, instrumental):
    styles = set()
    for title in titles:
        suffixes = re.findall(r"\(([^()]*)\)|\[([^\[\]]*)\]|\s[-–—]\s(.+)$", title)
        for suffix in suffixes:
            edition = normalize(next((part for part in suffix if part), ""))
            for style, pattern in EDITION_STYLES.items():
                if re.fullmatch(pattern, edition):
                    styles.add(style)
    if re.search(r"\b(?:electronic|electronica|edm|techno|trance|house|dubstep|ambient)\b", normalize(genre)):
        styles.add("electronic")
    if instrumental:
        styles.add("instrumental")
    return sorted(styles)


def lookup_metadata(title, artist, country):
    if not normalize(title) or not normalize(artist):
        return None, None, []

    itunes = lookup_json(ITUNES_URL, {
        "term": f"{artist} {title}", "entity": "song", "limit": 20, "country": country,
    })
    recordings = exact_matches(itunes["results"], title, artist)
    genres = {row["primaryGenreName"].strip() for row in recordings
              if normalize(row.get("primaryGenreName")) not in {"", "music"}}
    genre = genres.pop() if len(genres) == 1 else None

    lyrics_matches = exact_matches(lookup_json(LRCLIB_URL, {
        "track_name": title, "artist_name": artist,
    }), title, artist)
    instrumental = bool(lyrics_matches) and all(row.get("instrumental") is True for row in lyrics_matches)
    languages = {detect_language(row.get("plainLyrics") or row.get("syncedLyrics"))
                 for row in lyrics_matches if not row.get("instrumental")}
    languages.discard(None)
    language = languages.pop() if len(languages) == 1 and not instrumental else None

    styles = recording_styles([title, *(row["trackName"] for row in recordings)], genre, instrumental)
    return genre, language, styles


def main():
    parser = argparse.ArgumentParser(description="Собрать жанр, язык и тип записи для каталога loadF")
    parser.add_argument("--db", type=Path, default=Path(__file__).resolve().with_name("tracks.db"))
    batch = parser.add_mutually_exclusive_group()
    batch.add_argument("--limit", type=int, default=100, help="сколько ещё не размеченных треков проверить")
    batch.add_argument("--all", action="store_true", help="проверить все оставшиеся треки")
    parser.add_argument("--country", default="US", help="двухбуквенный код магазина iTunes")
    parser.add_argument("--apply", action="store_true", help="записать результат в tracks.db")
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit должен быть больше нуля")
    if not re.fullmatch(r"[A-Za-z]{2}", args.country):
        parser.error("--country должен быть двухбуквенным кодом")
    if not args.db.is_file():
        parser.error(f"База данных не найдена: {args.db}")

    mode = "rw" if args.apply else "ro"
    uri = f"{args.db.resolve().as_uri()}?mode={mode}"
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tracks'").fetchone():
            parser.error("В указанной базе нет таблицы tracks")
        if args.apply:
            with db:
                db.execute(SCHEMA)
        has_metadata = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='track_metadata'"
        ).fetchone()
        missing = ("WHERE NOT EXISTS (SELECT 1 FROM track_metadata m WHERE m.track_id = t.id)"
                   if has_metadata else "")
        rows = db.execute(
            f"SELECT t.id, t.title, t.performer FROM tracks t {missing} ORDER BY t.id LIMIT ?",
            (-1 if args.all else args.limit,),
        ).fetchall()

        processed = 0
        next_lookup = 0.0
        for track_id, title, artist in rows:
            try:
                if normalize(title) and normalize(artist):
                    time.sleep(max(0, next_lookup - time.monotonic()))
                    next_lookup = time.monotonic() + ITUNES_INTERVAL
                genre, language, styles = lookup_metadata(title, artist, args.country.upper())
                if args.apply:
                    with db:
                        db.execute("""
                            INSERT OR IGNORE INTO track_metadata(track_id, genre, language, styles)
                            SELECT id, ?, ?, ? FROM tracks
                            WHERE id = ? AND title IS ? AND performer IS ?
                        """, (genre, language, json.dumps(styles), track_id, title, artist))
            except (OSError, sqlite3.Error, ValueError, KeyError) as error:
                print(f"Остановлено на треке {track_id}: {error}. Обработано до ошибки: {processed}.",
                      file=sys.stderr)
                return 1
            print(f"{track_id}: {artist or '—'} — {title or '—'} | "
                  f"{genre or 'жанр неизвестен'} | {language or 'язык неизвестен'} | "
                  f"{', '.join(styles) or 'тип неизвестен'}", flush=True)
            processed += 1
        print(f"{'Обработано' if args.apply else 'Проверено без записи'}: {processed}. База: {args.db}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

import hashlib
import os
import re
import sqlite3

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tracks.db")

con = sqlite3.connect(DB_PATH, check_same_thread=False)
con.create_function("casefold", 1, str.casefold, deterministic=True)
con.execute("PRAGMA journal_mode=WAL")
con.executescript("""
CREATE TABLE IF NOT EXISTS tracks(
    id        INTEGER PRIMARY KEY,
    uid       TEXT UNIQUE,      
    norm      TEXT UNIQUE,      
    file_id   TEXT NOT NULL,
    msg_id    INTEGER,          
    title     TEXT,
    performer TEXT,
    source    TEXT,
    cover     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS miniapp_users(
    telegram_id INTEGER PRIMARY KEY,
    registered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS miniapp_wave_reset(
    telegram_id INTEGER PRIMARY KEY REFERENCES miniapp_users(telegram_id),
    revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS miniapp_favorites(
    telegram_id INTEGER NOT NULL REFERENCES miniapp_users(telegram_id),
    track_id INTEGER NOT NULL REFERENCES tracks(id),
    liked INTEGER NOT NULL CHECK (liked IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%d %H:%M:%f', 'now')),
    PRIMARY KEY (telegram_id, track_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
    title, performer,
    content='tracks', content_rowid='id',
    tokenize='unicode61', prefix='2 3'
);
DROP TRIGGER IF EXISTS tracks_ai;
DROP TRIGGER IF EXISTS tracks_ad;
DROP TRIGGER IF EXISTS tracks_au;
CREATE TABLE IF NOT EXISTS unavailable_audio(
    track_id INTEGER PRIMARY KEY,
    file_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audio_thumbnails(
    audio_file_id TEXT PRIMARY KEY,
    thumbnail_id TEXT
);
CREATE TABLE IF NOT EXISTS seed_cover_assets(
    sha256 TEXT PRIMARY KEY,
    jpeg BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS seed_track_covers(
    audio_file_id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL REFERENCES seed_cover_assets(sha256)
);
CREATE TABLE IF NOT EXISTS inline_candidates(
    uid TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    performer TEXT NOT NULL,
    url TEXT NOT NULL,
    source TEXT NOT NULL
);
""")

if not any(row[1] == "cover" for row in con.execute("PRAGMA table_info(tracks)")):
    with con:
        try:
            con.execute("ALTER TABLE tracks ADD COLUMN cover INTEGER NOT NULL DEFAULT 0")
        except sqlite3.OperationalError as error:
            # При одновременном запуске другой процесс мог уже добавить колонку.
            if "duplicate column name" not in str(error).lower():
                raise

TLD = r"(?:net|ru|com|org|me|su|ua|fm|cc|info|biz)"
JUNK = [
    re.compile(rf"\s*[\[(][^\])]*\.{TLD}[^\])]*[\])]", re.I),   
    re.compile(rf"\s*\b[\w-]+\.{TLD}\s*$", re.I),                
    re.compile(r"\s*[\[(]\s*без рекламы\s*[\])]", re.I),         
    re.compile(r"<unknown>", re.I),
]


def clean(s):
    s = s or ""
    for p in JUNK:
        s = p.sub("", s)
    return re.sub(r"\s+", " ", s).strip(" -–—_")


def prepare(title, performer):
    title, performer = clean(title), clean(performer)
    if not performer and " - " in title:
        performer, title = [x.strip() for x in title.split(" - ", 1)]
    norm = re.sub(r"[\W_]+", "", f"{performer}{title}".lower())
    return title, performer, norm


def remember_thumbnail(file_id, audio):
    """NULL means the Telegram message was inspected and had no thumbnail."""
    thumbnail_id = audio.thumbnail.file_id if audio.thumbnail else None
    con.execute("INSERT OR REPLACE INTO audio_thumbnails VALUES (?, ?)", (file_id, thumbnail_id))


def remember_seed_cover(file_id, jpeg, state):
    """Сохраняет обложку рядом с записью о треке в одной транзакции."""
    con.execute("UPDATE tracks SET cover=? WHERE file_id=?", (state, file_id))
    if jpeg:
        digest = hashlib.sha256(jpeg).hexdigest()
        con.execute("INSERT OR IGNORE INTO seed_cover_assets VALUES (?, ?)", (digest, jpeg))
        con.execute("INSERT OR REPLACE INTO seed_track_covers VALUES (?, ?)", (file_id, digest))


def seed_cover(track_id):
    return con.execute("""
        SELECT a.jpeg FROM tracks t
        JOIN seed_track_covers c ON c.audio_file_id = t.file_id
        JOIN seed_cover_assets a ON a.sha256 = c.sha256
        WHERE t.id = ?
    """, (track_id,)).fetchone()


def add(uid, file_id, msg_id, title, performer, source="telegram_channel"):
    """Добавляет трек или обновляет отклонённый файл. Вызывающий код делает commit."""
    title, performer, norm = prepare(title, performer)
    if not norm:
        return False
    cur = con.execute(
        "INSERT OR IGNORE INTO tracks(uid,norm,file_id,msg_id,title,performer,source)"
        " VALUES(?,?,?,?,?,?,?)",
        (uid, norm, file_id, msg_id, title, performer, source))
    if cur.rowcount != 1:
        # При замене файла заголовок и rowid сохраняются, поэтому FTS обновлять не нужно.
        repaired = con.execute(
            "UPDATE tracks SET file_id=?, msg_id=?, source=? "
            "WHERE id=(SELECT t.id FROM tracks t JOIN unavailable_audio b "
            "ON b.track_id=t.id AND b.file_id=t.file_id "
            "WHERE (t.uid=? OR t.norm=?) AND t.file_id<>? ORDER BY t.uid=? DESC LIMIT 1)",
            (file_id, msg_id, source, uid, norm, file_id, uid),
        )
        return repaired.rowcount == 1
    con.execute("INSERT INTO tracks_fts(rowid, title, performer) VALUES (?,?,?)",
                (cur.lastrowid, title, performer))
    return True


def find(uid, title, performer):
    """Есть ли такой трек в базе (по id источника ИЛИ по «исполнитель+название»)."""
    _, _, norm = prepare(title, performer)
    return con.execute(
        f"SELECT t.id, t.file_id, t.msg_id FROM tracks t "
        f"WHERE (t.uid=? OR t.norm=?) AND {AVAILABLE} ORDER BY t.uid=? DESC LIMIT 1",
        (uid, norm, uid),
    ).fetchone()


AVAILABLE = ("NOT EXISTS (SELECT 1 FROM unavailable_audio b "
             "WHERE b.track_id=t.id AND b.file_id=t.file_id)")


def mark_unavailable(track_id, file_id):
    """Помечает конкретный file_id, если он по-прежнему привязан к записи."""
    with con:
        con.execute(
            "INSERT OR REPLACE INTO unavailable_audio(track_id, file_id) "
            "SELECT id, file_id FROM tracks WHERE id=? AND file_id=?",
            (track_id, file_id),
        )


def save_candidates(tracks):
    """Сохраняет ссылки источников отдельно от треков, уже загруженных в канал."""
    with con:
        con.executemany(
            "INSERT INTO inline_candidates(uid,title,performer,url,source) "
            "VALUES(:uid,:title,:performer,:url,:source) ON CONFLICT(uid) DO UPDATE SET "
            "title=excluded.title, performer=excluded.performer, url=excluded.url",
            tracks,
        )


def get_candidate(uid):
    return con.execute(
        "SELECT title, performer, url, source FROM inline_candidates WHERE uid=?",
        (uid,),
    ).fetchone()


def search_candidates(query, limit=12):
    """Ищет среди ранее найденных ссылок, в том числе по кириллице."""
    tokens = re.findall(r"[^\W_]+", query.casefold())
    if not tokens:
        return []
    criteria = " AND ".join(
        "instr(casefold(title || ' ' || performer), ?) > 0" for _ in tokens
    )
    columns = ("uid", "title", "performer", "url", "source")
    rows = con.execute(
        f"SELECT uid, title, performer, url, source FROM inline_candidates "
        f"WHERE {criteria} ORDER BY rowid DESC LIMIT ?",
        (*tokens, limit),
    )
    return [dict(zip(columns, row)) for row in rows]


def count():
    return con.execute("SELECT COUNT(*) FROM tracks").fetchone()[0]


def search(q, limit=30):
    """Сначала быстрый FTS5-поиск по началу слов; если пусто, поиск по подстроке."""
    toks = re.findall(r"\w+", q.lower())
    if not toks:
        return []
    fts = " ".join(f'"{t}"*' for t in toks)
    rows = con.execute(
        "SELECT t.id, t.file_id, t.title, t.performer FROM tracks_fts "
        "JOIN tracks t ON t.id = tracks_fts.rowid "
        f"WHERE tracks_fts MATCH ? AND {AVAILABLE} ORDER BY bm25(tracks_fts) LIMIT ?",
        (fts, limit)).fetchall()
    if rows:
        return rows
    where = " AND ".join("norm LIKE ?" for _ in toks)
    return con.execute(
        f"SELECT id, file_id, title, performer FROM tracks t WHERE {where} AND {AVAILABLE} LIMIT ?",
        [f"%{t}%" for t in toks] + [limit]).fetchall()


def get(track_id):
    return con.execute("SELECT file_id, msg_id FROM tracks WHERE id=?",
                       (track_id,)).fetchone()


def commit():
    con.commit()


def next_wave_track(previous=0, shuffle=False):
    """Начать со случайного трека; затем идти по порядку либо перемешивать."""
    select = f"SELECT t.id, t.title, t.performer FROM tracks t WHERE {AVAILABLE}"
    if shuffle or not previous:
        row = con.execute(
            select + " AND t.id != ? ORDER BY random() LIMIT 1", (previous,)
        ).fetchone()
    else:
        row = con.execute(
            select + " AND t.id > ? ORDER BY t.id LIMIT 1", (previous,)
        ).fetchone()
    if row is None:
        row = con.execute(select + " ORDER BY t.id LIMIT 1").fetchone()
    return row

def wave_queue(after, excluded, shuffled, limit):
    params = list(excluded)
    sql = f"SELECT t.id, t.title, t.performer FROM tracks t WHERE {AVAILABLE}"
    if excluded:
        placeholders = ",".join("?" for _ in excluded)
        sql += f" AND t.id NOT IN ({placeholders})"
    if shuffled:
        sql += " ORDER BY random()"
    else:
        sql += " ORDER BY (t.id <= ?), t.id"
        params.append(after)
    return con.execute(sql + " LIMIT ?", (*params, limit)).fetchall()

def wave_artists(query):
    folded = query.strip().casefold()
    if not folded:
        return []
    matches = con.execute(
        f"""SELECT DISTINCT t.performer, casefold(trim(t.performer)) AS name
            FROM tracks t WHERE {AVAILABLE}
            AND length(t.performer) BETWEEN 1 AND 120
            AND instr(name, ?) > 0
            ORDER BY name <> ?, instr(name, ?), t.performer LIMIT 12""",
        (folded, folded, folded),
    ).fetchall()
    if matches and matches[0][1] == folded:
        return [matches[0][0]]
    return [performer for performer, _ in matches]


def wave_starter(performers):
    if not performers:
        return []
    placeholders = ",".join("?" for _ in performers)
    return con.execute(
        f"""SELECT id, title, performer FROM (
                SELECT t.id, t.title, t.performer,
                       row_number() OVER (PARTITION BY t.performer ORDER BY random()) AS turn
                FROM tracks t WHERE {AVAILABLE} AND t.performer IN ({placeholders})
            ) ORDER BY turn, random() LIMIT 5""",
        performers,
    ).fetchall()


def wave_candidates(excluded, performers, limit):
    preferred = []
    if performers:
        artists = ",".join("?" for _ in performers)
        excluded_ids = ",".join("?" for _ in excluded)
        preferred = con.execute(
            f"""SELECT t.id, t.title, t.performer FROM tracks t WHERE {AVAILABLE}
                AND t.performer IN ({artists}) AND t.id NOT IN ({excluded_ids})
                ORDER BY random() LIMIT ?""",
            (*performers, *excluded, limit // 2),
        ).fetchall()
    blocked = [*excluded, *(row[0] for row in preferred)]
    return preferred + wave_queue(0, blocked, True, limit - len(preferred))


def sync_miniapp_favorites(telegram_id, legacy_ids, changes, revision=0, reset=False):
    with con:
        con.execute("INSERT OR IGNORE INTO miniapp_users(telegram_id) VALUES (?)", (telegram_id,))
        row = con.execute(
            "SELECT revision FROM miniapp_wave_reset WHERE telegram_id = ?", (telegram_id,)
        ).fetchone()
        current_revision = row[0] if row else 0
        if reset and revision == current_revision:
            current_revision += 1
            con.execute(
                """INSERT INTO miniapp_wave_reset VALUES (?, ?)
                   ON CONFLICT(telegram_id) DO UPDATE SET revision = excluded.revision""",
                (telegram_id, current_revision),
            )
            con.execute("DELETE FROM miniapp_favorites WHERE telegram_id = ?", (telegram_id,))
        elif not reset and revision == current_revision:
            # Keep removed rows so a later import from another device cannot restore them.
            con.executemany(
                """INSERT OR IGNORE INTO miniapp_favorites(telegram_id, track_id, liked)
                   SELECT ?, id, 1 FROM tracks WHERE id = ?""",
                ((telegram_id, track_id) for track_id in legacy_ids),
            )
            con.executemany(
                """INSERT INTO miniapp_favorites(telegram_id, liked, track_id)
                   SELECT ?, ?, id FROM tracks WHERE id = ?
                   ON CONFLICT(telegram_id, track_id) DO UPDATE SET
                     liked = excluded.liked, updated_at = excluded.updated_at
                   WHERE miniapp_favorites.liked <> excluded.liked""",
                ((telegram_id, liked, track_id) for track_id, liked in changes),
            )
        rows = con.execute(
            """SELECT t.id, t.title, t.performer
               FROM miniapp_favorites AS f JOIN tracks AS t ON t.id = f.track_id
               WHERE f.telegram_id = ? AND f.liked = 1
               ORDER BY f.updated_at, t.id""",
            (telegram_id,),
        ).fetchall()
        return rows, current_revision

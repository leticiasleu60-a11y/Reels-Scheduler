import { DatabaseSync } from 'node:sqlite'; // SQLite embutido no Node (22.13+): nada para compilar
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// O volume persistente do Railway está montado em /app/data.
// Banco, vídeos, capas e miniaturas devem ficar dentro dele.
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const raw = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
raw.exec('PRAGMA journal_mode = WAL');
raw.exec('PRAGMA foreign_keys = ON');

export const db = {
  prepare: (sql) => raw.prepare(sql),
  exec: (sql) => raw.exec(sql),
  /** db.transaction(fn)(...args): tudo ou nada. */
  transaction: (fn) => (...args) => {
    raw.exec('BEGIN');
    try {
      const result = fn(...args);
      raw.exec('COMMIT');
      return result;
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }
  },
};

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

db.exec(`
  CREATE TABLE IF NOT EXISTS google_connections (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_enc TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    connected_at TEXT NOT NULL DEFAULT (${NOW})
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ig_user_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    picture_url TEXT NOT NULL DEFAULT '',
    token_enc TEXT NOT NULL,
    token_expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    UNIQUE (user_id, ig_user_id)
  );

  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );

  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
    video_name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'REELS',
    caption TEXT NOT NULL DEFAULT '',
    share_to_feed INTEGER NOT NULL DEFAULT 1,
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled',
    container_id TEXT,
    media_id TEXT,
    permalink TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    metrics_json TEXT,
    metrics_at TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    updated_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX IF NOT EXISTS idx_posts_due ON posts (status, scheduled_at);
  CREATE INDEX IF NOT EXISTS idx_posts_user ON posts (user_id, status);
`);

/* ---------- Migrações leves (bancos criados por versões anteriores) ---------- */
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('videos', 'caption', `TEXT NOT NULL DEFAULT ''`);
ensureColumn('videos', 'duration_s', 'REAL');
ensureColumn('videos', 'width', 'INTEGER');
ensureColumn('videos', 'height', 'INTEGER');
ensureColumn('videos', 'cover_offset_ms', 'INTEGER');
ensureColumn('videos', 'cover_file', 'TEXT');
ensureColumn('posts', 'cover_offset_ms', 'INTEGER');
ensureColumn('posts', 'cover_file', 'TEXT');

db.exec(`
  CREATE TABLE IF NOT EXISTS slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    hhmm TEXT NOT NULL,
    UNIQUE (account_id, hhmm)
  );
  CREATE TABLE IF NOT EXISTS captions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL
  );
`);

ensureColumn('videos', 'thumb_file', 'TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    UNIQUE (user_id, name)
  );
  CREATE TABLE IF NOT EXISTS video_folders (
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    PRIMARY KEY (folder_id, video_id)
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS prep_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    step_pro INTEGER NOT NULL DEFAULT 0,
    step_page INTEGER NOT NULL DEFAULT 0,
    step_check INTEGER NOT NULL DEFAULT 0,
    imported INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, username)
  );
`);

// Limpeza na partida: sessoes vencidas e publicacoes interrompidas por queda do processo.
db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(new Date().toISOString());
db.prepare(`UPDATE posts SET status='scheduled' WHERE status='processing'`).run();

export function updatePost(id, fields) {
  const set = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE posts SET ${set}, updated_at = ${NOW} WHERE id = @id`).run({ ...fields, id });
}

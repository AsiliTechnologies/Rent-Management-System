'use strict';

const session = require('express-session');

/**
 * Minimal MySQL session store on top of the app's promise-based mysql2 pool.
 * Avoids a second database driver and keeps sessions alive across restarts and
 * redeploys on Hostinger.
 */
class MySQLSessionStore extends session.Store {
  constructor(pool, { ttlMs = 7 * 24 * 60 * 60 * 1000, cleanupIntervalMs = 15 * 60 * 1000 } = {}) {
    super();
    this.pool = pool;
    this.ttlMs = ttlMs;
    this.cleanupTimer = setInterval(() => {
      this.clearExpired().catch((error) => console.error('[session] Cleanup failed:', error.message));
    }, cleanupIntervalMs);
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
  }

  async ensureTable() {
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS app_sessions (
         session_id VARCHAR(128) NOT NULL PRIMARY KEY,
         expires BIGINT UNSIGNED NOT NULL,
         data LONGTEXT NOT NULL,
         INDEX idx_app_sessions_expires (expires)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
  }

  expiryFor(sess) {
    const cookieExpires = sess && sess.cookie && sess.cookie.expires;
    if (cookieExpires) {
      const time = new Date(cookieExpires).getTime();
      if (Number.isFinite(time)) return time;
    }
    return Date.now() + this.ttlMs;
  }

  get(sid, callback) {
    this.pool.query('SELECT data, expires FROM app_sessions WHERE session_id = ? LIMIT 1', [sid])
      .then(([rows]) => {
        const row = rows[0];
        if (!row || Number(row.expires) <= Date.now()) return callback(null, null);
        let data;
        try {
          data = JSON.parse(row.data);
        } catch {
          return callback(null, null);
        }
        return callback(null, data);
      })
      .catch((error) => callback(error));
  }

  set(sid, sess, callback) {
    const expires = this.expiryFor(sess);
    let data;
    try {
      data = JSON.stringify(sess);
    } catch (error) {
      return callback(error);
    }
    this.pool.query(
      `INSERT INTO app_sessions (session_id, expires, data) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE expires = ?, data = ?`,
      [sid, expires, data, expires, data]
    ).then(() => callback(null)).catch((error) => callback(error));
    return undefined;
  }

  touch(sid, sess, callback) {
    this.pool.query('UPDATE app_sessions SET expires = ? WHERE session_id = ?', [this.expiryFor(sess), sid])
      .then(() => callback(null)).catch((error) => callback(error));
  }

  destroy(sid, callback) {
    this.pool.query('DELETE FROM app_sessions WHERE session_id = ?', [sid])
      .then(() => callback(null)).catch((error) => callback(error));
  }

  async clearExpired() {
    await this.pool.query('DELETE FROM app_sessions WHERE expires < ?', [Date.now()]);
  }

  /** Remove every session for a user, keeping the one given (optional). */
  async destroyUserSessions(userId, keepSessionId = null) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return 0;
    const sql = "DELETE FROM app_sessions WHERE JSON_EXTRACT(data, '$.userId') = ?";
    const [result] = keepSessionId
      ? await this.pool.query(`${sql} AND session_id <> ?`, [id, keepSessionId])
      : await this.pool.query(sql, [id]);
    return Number(result.affectedRows) || 0;
  }

  close() {
    clearInterval(this.cleanupTimer);
  }
}

module.exports = { MySQLSessionStore };

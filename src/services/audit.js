'use strict';

const { pool } = require('../db');
const { truncate } = require('../utils');

// Logs older than this are removed automatically. No separate worker is needed.
const RETENTION_DAYS = 365;
let lastPruneAt = 0;

async function pruneOldLogs() {
  const now = Date.now();
  if (now - lastPruneAt < 24 * 60 * 60 * 1000) return;
  lastPruneAt = now;
  try {
    await pool.query('DELETE FROM audit_logs WHERE created_at < (NOW() - INTERVAL ? DAY)', [RETENTION_DAYS]);
  } catch (error) {
    console.error('[audit] Could not prune old audit logs:', error.message);
  }
}

/**
 * Write an audit record. Logging must never break the user's action, so errors
 * are only printed to the runtime log.
 */
async function logAudit(req, action, entityType = null, entityId = null, details = '') {
  try {
    const actor = req.currentUser;
    const actorName = actor ? actor.name : 'System';
    const userId = actor ? actor.id : null;
    const ip = truncate(req.ip || '', 60);
    await pool.query(
      `INSERT INTO audit_logs (user_id, actor_name, action, entity_type, entity_id, details, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [userId, actorName, truncate(action, 80), truncate(entityType || '', 40) || null, entityId || null, truncate(details, 1000), ip]
    );
    await pruneOldLogs();
  } catch (error) {
    console.error('[audit] Could not write audit log:', error.message);
  }
}

module.exports = { logAudit };

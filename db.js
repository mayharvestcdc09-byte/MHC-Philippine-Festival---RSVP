const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = process.env.RSVP_DATA_FILE
  ? path.resolve(process.env.RSVP_DATA_FILE)
  : path.join(DATA_DIR, 'rsvp-data.json');

const DEFAULT_EVENT = {
  title: 'May Harvest Corporation Christmas Party 2026',
  subtitle: 'Philippine Festival — Sama-sama sa Masayang Paskuhan! 🎊',
  eventDate: '2026-12-12',
  eventTime: '17:00',
  venueName: 'May Harvest Corporation',
  venueAddress: 'Brgy. Caysio, Santa Maria, Bulacan',
  dressCode: 'Makulay na festival attire / Filipiniana / Barong',
  rsvpDeadline: 'December 5, 2026',
  adminPin: process.env.ADMIN_PIN || '2026'
};

let pool = null;
let storageMode = 'json-fallback';
let initError = null;
let initPromise = null;

function ensureDataDir() {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getEventConfig() {
  return {
    ...DEFAULT_EVENT,
    adminPin: process.env.ADMIN_PIN || DEFAULT_EVENT.adminPin
  };
}

function getPublicEventConfig() {
  const cfg = getEventConfig();
  delete cfg.adminPin;
  return cfg;
}

function normalizeConnectionString(rawUrl) {
  let clean = String(rawUrl || '').trim();
  if (/^psql\s+/i.test(clean)) {
    clean = clean.replace(/^psql\s+/i, '').trim();
  }
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean;
}

function getConfiguredConnectionString() {
  return normalizeConnectionString(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || '');
}

function loadJsonFallback() {
  try {
    ensureDataDir();
    if (!fs.existsSync(DATA_FILE)) {
      const initial = {
        event: getEventConfig(),
        guests: [],
        auditLogs: [],
        lastUpdated: new Date().toISOString()
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
      return initial;
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      event: {
        ...getEventConfig(),
        ...(parsed.event || {}),
        adminPin: process.env.ADMIN_PIN || (parsed.event && parsed.event.adminPin) || '2026'
      },
      guests: Array.isArray(parsed.guests) ? parsed.guests : [],
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
      lastUpdated: parsed.lastUpdated || new Date().toISOString()
    };
  } catch (err) {
    console.error('[MHC Festival DB] Error reading JSON fallback:', err.message);
    return { event: getEventConfig(), guests: [], auditLogs: [], lastUpdated: new Date().toISOString() };
  }
}

function saveJsonFallback(data) {
  try {
    ensureDataDir();
    data.lastUpdated = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[MHC Festival DB] Error writing JSON fallback:', err.message);
    return false;
  }
}

function rowToGuest(row) {
  return {
    id: row.id,
    ticketCode: row.ticket_code,
    name: row.name,
    company: row.company || '',
    guestList: row.guest_list || '',
    department: row.department || '',
    contact: row.contact || '',
    status: row.status || 'Attending',
    seats: Number.isFinite(Number(row.seats)) ? parseInt(row.seats, 10) : 1,
    wishes: row.wishes || '',
    tableNumber: row.table_number || '',
    checkedIn: Boolean(row.checked_in),
    checkedInAt: row.checked_in_at ? new Date(row.checked_in_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectPostgresOnce(connectionString) {
  const isLocal = /localhost|127\.0\.0\.1/i.test(connectionString);
  const nextPool = new Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 20000
  });

  // Prevent unhandled pool errors (e.g. Neon idle scale-to-zero disconnects) from crashing the server
  nextPool.on('error', (err) => {
    console.error('[MHC Festival DB] Unexpected idle PostgreSQL client error:', err.message);
  });

  try {
    await nextPool.query(`
      CREATE TABLE IF NOT EXISTS rsvp_guests (
        id TEXT PRIMARY KEY,
        ticket_code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        company TEXT NOT NULL DEFAULT '',
        guest_list TEXT NOT NULL DEFAULT '',
        department TEXT NOT NULL DEFAULT '',
        contact TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Attending',
        seats INTEGER NOT NULL DEFAULT 1,
        wishes TEXT NOT NULL DEFAULT '',
        table_number TEXT NOT NULL DEFAULT '',
        checked_in BOOLEAN NOT NULL DEFAULT FALSE,
        checked_in_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ NULL
      );
    `);

    // Backward-compatible schema upgrade: add soft-delete and company columns if table already existed
    await nextPool.query(`
      ALTER TABLE rsvp_guests
      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;
    `);

    await nextPool.query(`
      ALTER TABLE rsvp_guests
      ADD COLUMN IF NOT EXISTS company TEXT NOT NULL DEFAULT '';
    `);

    await nextPool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_guests_created_at
      ON rsvp_guests (created_at DESC);
    `);

    await nextPool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_guests_ticket_code_upper
      ON rsvp_guests (UPPER(ticket_code));
    `);

    await nextPool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_guests_deleted_at
      ON rsvp_guests (deleted_at);
    `);

    await nextPool.query(`
      CREATE TABLE IF NOT EXISTS rsvp_audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        guest_id TEXT NOT NULL DEFAULT '',
        guest_name TEXT NOT NULL DEFAULT '',
        ticket_code TEXT NOT NULL DEFAULT '',
        ip_address TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await nextPool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_audit_logs_created_at
      ON rsvp_audit_logs (created_at DESC);
    `);

    // Auto-migrate any existing guests from local JSON if the DB table is currently empty
    const countRes = await nextPool.query('SELECT COUNT(*)::int AS total FROM rsvp_guests');
    if (countRes.rows[0] && countRes.rows[0].total === 0 && fs.existsSync(DATA_FILE)) {
      const local = loadJsonFallback();
      if (local.guests.length > 0) {
        console.log(`[MHC Festival DB] Migrating ${local.guests.length} existing guests from local JSON to PostgreSQL...`);
        for (const g of local.guests) {
          await nextPool.query(
            `INSERT INTO rsvp_guests
              (id, ticket_code, name, company, guest_list, department, contact, status, seats, wishes, table_number, checked_in, checked_in_at, created_at, deleted_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO NOTHING`,
            [
              g.id,
              g.ticketCode,
              g.name || 'MHC Employee',
              g.company || '',
              g.guestList || '',
              g.department || '',
              g.contact || '',
              g.status || 'Attending',
              parseInt(g.seats, 10) || 0,
              g.wishes || '',
              g.tableNumber || '',
              Boolean(g.checkedIn),
              g.checkedInAt || null,
              g.createdAt || new Date().toISOString(),
              g.deletedAt || null
            ]
          );
        }
      }
    }

    if (pool && pool !== nextPool) {
      try { await pool.end(); } catch (_) {}
    }
    pool = nextPool;
    storageMode = 'postgres';
    initError = null;
    console.log('[MHC Festival DB] ✅ Connected to Neon PostgreSQL (persistent cloud storage + soft-delete protection active).');
    return { mode: storageMode, persistent: true };
  } catch (err) {
    try { await nextPool.end(); } catch (_) {}
    throw err;
  }
}

async function initDb(maxAttempts = 4) {
  const connectionString = getConfiguredConnectionString();

  if (!connectionString) {
    storageMode = 'json-fallback';
    initError = 'DATABASE_URL is not configured';
    console.warn('[MHC Festival DB] ⚠️ DATABASE_URL is not set. Running in temporary local JSON mode.');
    console.warn('[MHC Festival DB] Set DATABASE_URL (Neon PostgreSQL) in Render Environment Variables to persist registrations.');
    return { mode: storageMode, persistent: false };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await connectPostgresOnce(connectionString);
    } catch (err) {
      lastErr = err;
      initError = err.message;
      console.error(`[MHC Festival DB] ❌ PostgreSQL connect attempt ${attempt}/${maxAttempts} failed:`, err.message);
      if (attempt < maxAttempts) {
        const delayMs = attempt * 2000;
        console.log(`[MHC Festival DB] Retrying Neon connection in ${delayMs}ms...`);
        await sleep(delayMs);
      }
    }
  }

  storageMode = 'json-fallback';
  console.warn('[MHC Festival DB] Could not reach Neon PostgreSQL after retries. Will auto-retry on next request.');
  return { mode: storageMode, persistent: false, error: lastErr ? lastErr.message : 'Unknown error' };
}

/**
 * Ensures PostgreSQL is connected before any query when DATABASE_URL is configured.
 * Prevents getting permanently stuck in temporary json-fallback after a cold-start hiccup.
 */
async function ensurePersistentConnection() {
  if (storageMode === 'postgres' && pool) {
    return true;
  }

  const connectionString = getConfiguredConnectionString();
  if (!connectionString) {
    return false;
  }

  if (!initPromise) {
    initPromise = initDb(2).finally(() => {
      initPromise = null;
    });
  }
  const result = await initPromise;
  if (!result.persistent) {
    throw new Error('Hindi makakonekta sa Neon Cloud Database ngayon. Pakisubukan muli pagkalipas ng ilang segundo.');
  }
  return true;
}

function getStorageStatus() {
  const hasUrl = Boolean(getConfiguredConnectionString());
  return {
    mode: storageMode,
    persistent: storageMode === 'postgres',
    databaseUrlConfigured: hasUrl,
    softDeleteEnabled: true,
    provider: storageMode === 'postgres' ? 'Neon PostgreSQL' : 'Local JSON (Temporary)',
    error: initError
  };
}

function isTransientPgError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  const transientCodes = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', '57P01', '57P02', '57P03', '08006', '08003', '08000'];
  if (transientCodes.includes(code)) return true;
  return (
    msg.includes('connection terminated') ||
    msg.includes('client has encountered a connection error') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('connection ended unexpectedly')
  );
}

async function queryWithRetry(sql, params = []) {
  await ensurePersistentConnection();
  if (storageMode !== 'postgres' || !pool) {
    return null;
  }
  try {
    return await pool.query(sql, params);
  } catch (err) {
    if (!isTransientPgError(err)) {
      throw err;
    }
    console.warn('[MHC Festival DB] Transient PostgreSQL error, reconnecting and retrying once:', err.message);
    try { await pool.end(); } catch (_) {}
    pool = null;
    storageMode = 'json-fallback';
    await ensurePersistentConnection();
    return await pool.query(sql, params);
  }
}

async function getAllGuests(options = {}) {
  const includeDeleted = Boolean(options.includeDeleted);
  const onlyDeleted = Boolean(options.onlyDeleted);

  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    let whereClause = 'WHERE deleted_at IS NULL';
    if (onlyDeleted) {
      whereClause = 'WHERE deleted_at IS NOT NULL';
    } else if (includeDeleted) {
      whereClause = '';
    }
    const orderCol = onlyDeleted ? 'deleted_at DESC' : 'created_at DESC';
    const res = await queryWithRetry(`SELECT * FROM rsvp_guests ${whereClause} ORDER BY ${orderCol}`);
    return res.rows.map(rowToGuest);
  }

  const all = loadJsonFallback().guests;
  if (onlyDeleted) return all.filter((g) => Boolean(g.deletedAt));
  if (includeDeleted) return all;
  return all.filter((g) => !g.deletedAt);
}

async function createGuest(guest) {
  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const res = await queryWithRetry(
      `INSERT INTO rsvp_guests
        (id, ticket_code, name, company, guest_list, department, contact, status, seats, wishes, table_number, checked_in, checked_in_at, created_at, deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL)
       RETURNING *`,
      [
        guest.id,
        guest.ticketCode,
        guest.name,
        guest.company || '',
        guest.guestList || '',
        guest.department || '',
        guest.contact || '',
        guest.status,
        guest.seats,
        guest.wishes || '',
        guest.tableNumber || '',
        Boolean(guest.checkedIn),
        guest.checkedInAt || null,
        guest.createdAt || new Date().toISOString()
      ]
    );
    return rowToGuest(res.rows[0]);
  }

  const data = loadJsonFallback();
  const saved = { ...guest, company: guest.company || '', deletedAt: null };
  data.guests.unshift(saved);
  saveJsonFallback(data);
  return saved;
}

async function findGuestByQuery(query) {
  const upper = String(query || '').trim().toUpperCase();
  if (!upper) return null;

  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const res = await queryWithRetry(
      'SELECT * FROM rsvp_guests WHERE deleted_at IS NULL AND (UPPER(ticket_code) = $1 OR UPPER(id) = $1) LIMIT 1',
      [upper]
    );
    return res.rows[0] ? rowToGuest(res.rows[0]) : null;
  }

  const data = loadJsonFallback();
  return data.guests.find(
    (g) =>
      !g.deletedAt && (
        (g.ticketCode && g.ticketCode.toUpperCase() === upper) ||
        (g.id && g.id.toUpperCase() === upper)
      )
  ) || null;
}

async function updateGuest(id, updates) {
  const allowedMap = {
    name: 'name',
    company: 'company',
    guestList: 'guest_list',
    department: 'department',
    contact: 'contact',
    status: 'status',
    seats: 'seats',
    wishes: 'wishes',
    tableNumber: 'table_number',
    checkedIn: 'checked_in',
    checkedInAt: 'checked_in_at'
  };

  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const setClauses = [];
    const values = [];
    let idx = 1;

    for (const [jsKey, colName] of Object.entries(allowedMap)) {
      if (Object.prototype.hasOwnProperty.call(updates, jsKey)) {
        let val = updates[jsKey];
        if (jsKey === 'seats') val = parseInt(val, 10) || 0;
        if (jsKey === 'checkedIn') val = Boolean(val);
        if (jsKey === 'checkedInAt') val = val ? new Date(val).toISOString() : null;
        setClauses.push(`${colName} = $${idx}`);
        values.push(val);
        idx++;
      }
    }

    if (setClauses.length === 0) {
      const existing = await queryWithRetry('SELECT * FROM rsvp_guests WHERE id = $1 AND deleted_at IS NULL LIMIT 1', [id]);
      return existing.rows[0] ? rowToGuest(existing.rows[0]) : null;
    }

    values.push(id);
    const res = await queryWithRetry(
      `UPDATE rsvp_guests SET ${setClauses.join(', ')} WHERE id = $${idx} AND deleted_at IS NULL RETURNING *`,
      values
    );
    return res.rows[0] ? rowToGuest(res.rows[0]) : null;
  }

  const data = loadJsonFallback();
  const guestIdx = data.guests.findIndex((g) => g.id === id && !g.deletedAt);
  if (guestIdx === -1) return null;

  const filtered = {};
  for (const jsKey of Object.keys(allowedMap)) {
    if (Object.prototype.hasOwnProperty.call(updates, jsKey)) {
      filtered[jsKey] = updates[jsKey];
    }
  }
  data.guests[guestIdx] = { ...data.guests[guestIdx], ...filtered };
  saveJsonFallback(data);
  return data.guests[guestIdx];
}

/**
 * Soft-deletes a guest by default (moves to Trash so it can be restored).
 * Permanent deletion only occurs when options.permanent === true.
 */
async function deleteGuest(id, options = {}) {
  const permanent = Boolean(options.permanent);
  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    if (permanent) {
      const res = await queryWithRetry('DELETE FROM rsvp_guests WHERE id = $1 RETURNING *', [id]);
      return {
        deleted: res.rowCount > 0,
        permanent: true,
        guest: res.rows[0] ? rowToGuest(res.rows[0]) : null
      };
    }
    const res = await queryWithRetry(
      'UPDATE rsvp_guests SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING *',
      [id]
    );
    return { deleted: res.rowCount > 0, permanent: false, guest: res.rows[0] ? rowToGuest(res.rows[0]) : null };
  }

  const data = loadJsonFallback();
  const idx = data.guests.findIndex((g) => g.id === id);
  if (idx === -1) return { deleted: false, permanent };

  if (permanent) {
    const removed = data.guests[idx];
    data.guests.splice(idx, 1);
    saveJsonFallback(data);
    return { deleted: true, permanent: true, guest: removed };
  }

  if (data.guests[idx].deletedAt) {
    return { deleted: false, permanent: false };
  }
  data.guests[idx].deletedAt = new Date().toISOString();
  saveJsonFallback(data);
  return { deleted: true, permanent: false, guest: data.guests[idx] };
}

async function restoreGuest(id) {
  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const res = await queryWithRetry(
      'UPDATE rsvp_guests SET deleted_at = NULL WHERE id = $1 AND deleted_at IS NOT NULL RETURNING *',
      [id]
    );
    return res.rows[0] ? rowToGuest(res.rows[0]) : null;
  }

  const data = loadJsonFallback();
  const idx = data.guests.findIndex((g) => g.id === id && Boolean(g.deletedAt));
  if (idx === -1) return null;
  data.guests[idx].deletedAt = null;
  saveJsonFallback(data);
  return data.guests[idx];
}

async function restoreAllGuests() {
  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const res = await queryWithRetry(
      'UPDATE rsvp_guests SET deleted_at = NULL WHERE deleted_at IS NOT NULL RETURNING *'
    );
    return {
      restoredCount: res.rowCount,
      guests: res.rows.map(rowToGuest)
    };
  }

  const data = loadJsonFallback();
  const restored = [];
  for (const g of data.guests) {
    if (g.deletedAt) {
      g.deletedAt = null;
      restored.push(g);
    }
  }
  if (restored.length > 0) {
    saveJsonFallback(data);
  }
  return {
    restoredCount: restored.length,
    guests: restored
  };
}

async function recordAuditLog({ action, guestId = '', guestName = '', ticketCode = '', ipAddress = '', userAgent = '', details = '' }) {
  try {
    const id = 'log_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const createdAt = new Date().toISOString();
    await ensurePersistentConnection();

    if (storageMode === 'postgres' && pool) {
      await queryWithRetry(
        `INSERT INTO rsvp_audit_logs
          (id, action, guest_id, guest_name, ticket_code, ip_address, user_agent, details, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          String(action || ''),
          String(guestId || ''),
          String(guestName || ''),
          String(ticketCode || ''),
          String(ipAddress || ''),
          String(userAgent || ''),
          String(details || ''),
          createdAt
        ]
      );
      return;
    }

    const data = loadJsonFallback();
    if (!Array.isArray(data.auditLogs)) data.auditLogs = [];
    data.auditLogs.unshift({
      id,
      action: String(action || ''),
      guestId: String(guestId || ''),
      guestName: String(guestName || ''),
      ticketCode: String(ticketCode || ''),
      ipAddress: String(ipAddress || ''),
      userAgent: String(userAgent || ''),
      details: String(details || ''),
      createdAt
    });
    if (data.auditLogs.length > 500) {
      data.auditLogs = data.auditLogs.slice(0, 500);
    }
    saveJsonFallback(data);
  } catch (err) {
    console.error('[MHC Festival DB] Audit log error:', err.message);
  }
}

async function getAuditLogs(limit = 100) {
  const safeLimit = Math.max(1, Math.min(500, parseInt(limit, 10) || 100));
  await ensurePersistentConnection();

  if (storageMode === 'postgres' && pool) {
    const res = await queryWithRetry(
      `SELECT id, action, guest_id, guest_name, ticket_code, ip_address, user_agent, details, created_at
       FROM rsvp_audit_logs
       ORDER BY created_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map(row => ({
      id: row.id,
      action: row.action,
      guestId: row.guest_id || '',
      guestName: row.guest_name || '',
      ticketCode: row.ticket_code || '',
      ipAddress: row.ip_address || '',
      userAgent: row.user_agent || '',
      details: row.details || '',
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
    }));
  }

  const data = loadJsonFallback();
  return (Array.isArray(data.auditLogs) ? data.auditLogs : []).slice(0, safeLimit);
}

async function closeDb() {
  if (pool) {
    try { await pool.end(); } catch (_) {}
    pool = null;
  }
}

module.exports = {
  initDb,
  closeDb,
  getEventConfig,
  getPublicEventConfig,
  getStorageStatus,
  getAllGuests,
  createGuest,
  findGuestByQuery,
  updateGuest,
  deleteGuest,
  restoreGuest,
  restoreAllGuests,
  recordAuditLog,
  getAuditLogs
};

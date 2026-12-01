const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rsvp-data.json');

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

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getEventConfig() {
  return {
    ...DEFAULT_EVENT,
    adminPin: process.env.ADMIN_PIN || DEFAULT_EVENT.adminPin
  };
}

function loadJsonFallback() {
  try {
    ensureDataDir();
    if (!fs.existsSync(DATA_FILE)) {
      const initial = {
        event: getEventConfig(),
        guests: [],
        lastUpdated: new Date().toISOString()
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
      return initial;
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      event: { ...getEventConfig(), ...(parsed.event || {}), adminPin: process.env.ADMIN_PIN || (parsed.event && parsed.event.adminPin) || '2026' },
      guests: Array.isArray(parsed.guests) ? parsed.guests : [],
      lastUpdated: parsed.lastUpdated || new Date().toISOString()
    };
  } catch (err) {
    console.error('[MHC Festival DB] Error reading JSON fallback:', err.message);
    return { event: getEventConfig(), guests: [], lastUpdated: new Date().toISOString() };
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
    guestList: row.guest_list || '',
    department: row.department || '',
    contact: row.contact || '',
    status: row.status || 'Attending',
    seats: Number.isFinite(Number(row.seats)) ? parseInt(row.seats, 10) : 1,
    wishes: row.wishes || '',
    tableNumber: row.table_number || '',
    checkedIn: Boolean(row.checked_in),
    checkedInAt: row.checked_in_at ? new Date(row.checked_in_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
  };
}

function normalizeConnectionString(rawUrl) {
  let clean = String(rawUrl || '').trim();
  // Strip accidental `psql ` prefix if copied from Neon's psql snippet
  if (/^psql\s+/i.test(clean)) {
    clean = clean.replace(/^psql\s+/i, '').trim();
  }
  // Remove surrounding quotes if user accidentally pasted them into Render env var
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean;
}

async function initDb() {
  const rawUrl = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || '';
  const connectionString = normalizeConnectionString(rawUrl);

  if (!connectionString) {
    storageMode = 'json-fallback';
    console.warn('[MHC Festival DB] ⚠️ DATABASE_URL is not set. Running in temporary local JSON mode.');
    console.warn('[MHC Festival DB] Set DATABASE_URL (Neon PostgreSQL) in Render Environment Variables to persist registrations.');
    return { mode: storageMode, persistent: false };
  }

  try {
    const isLocal = /localhost|127\.0\.0\.1/i.test(connectionString);
    pool = new Pool({
      connectionString,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000
    });

    // Prevent unhandled pool errors (e.g. Neon idle scale-to-zero disconnects) from crashing the server
    pool.on('error', (err) => {
      console.error('[MHC Festival DB] Unexpected idle PostgreSQL client error:', err.message);
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS rsvp_guests (
        id TEXT PRIMARY KEY,
        ticket_code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        guest_list TEXT NOT NULL DEFAULT '',
        department TEXT NOT NULL DEFAULT '',
        contact TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Attending',
        seats INTEGER NOT NULL DEFAULT 1,
        wishes TEXT NOT NULL DEFAULT '',
        table_number TEXT NOT NULL DEFAULT '',
        checked_in BOOLEAN NOT NULL DEFAULT FALSE,
        checked_in_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_guests_created_at
      ON rsvp_guests (created_at DESC);
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_rsvp_guests_ticket_code_upper
      ON rsvp_guests (UPPER(ticket_code));
    `);

    // Auto-migrate any existing guests from local JSON if the DB table is currently empty
    const countRes = await pool.query('SELECT COUNT(*)::int AS total FROM rsvp_guests');
    if (countRes.rows[0] && countRes.rows[0].total === 0 && fs.existsSync(DATA_FILE)) {
      const local = loadJsonFallback();
      if (local.guests.length > 0) {
        console.log(`[MHC Festival DB] Migrating ${local.guests.length} existing guests from local JSON to PostgreSQL...`);
        for (const g of local.guests) {
          await pool.query(
            `INSERT INTO rsvp_guests
              (id, ticket_code, name, guest_list, department, contact, status, seats, wishes, table_number, checked_in, checked_in_at, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT (id) DO NOTHING`,
            [
              g.id,
              g.ticketCode,
              g.name || 'MHC Employee',
              g.guestList || '',
              g.department || '',
              g.contact || '',
              g.status || 'Attending',
              parseInt(g.seats, 10) || 0,
              g.wishes || '',
              g.tableNumber || '',
              Boolean(g.checkedIn),
              g.checkedInAt || null,
              g.createdAt || new Date().toISOString()
            ]
          );
        }
      }
    }

    storageMode = 'postgres';
    initError = null;
    console.log('[MHC Festival DB] ✅ Connected to Neon PostgreSQL (persistent cloud storage active).');
    return { mode: storageMode, persistent: true };
  } catch (err) {
    initError = err.message;
    storageMode = 'json-fallback';
    console.error('[MHC Festival DB] ❌ Failed to connect to PostgreSQL:', err.message);
    console.warn('[MHC Festival DB] Falling back to local JSON mode until DATABASE_URL is reachable.');
    if (pool) {
      try { await pool.end(); } catch (_) {}
      pool = null;
    }
    return { mode: storageMode, persistent: false, error: err.message };
  }
}

function getStorageStatus() {
  return {
    mode: storageMode,
    persistent: storageMode === 'postgres',
    provider: storageMode === 'postgres' ? 'Neon PostgreSQL' : 'Local JSON (Temporary)',
    error: initError
  };
}

async function getAllGuests() {
  if (storageMode === 'postgres' && pool) {
    const res = await pool.query('SELECT * FROM rsvp_guests ORDER BY created_at DESC');
    return res.rows.map(rowToGuest);
  }
  return loadJsonFallback().guests;
}

async function createGuest(guest) {
  if (storageMode === 'postgres' && pool) {
    const res = await pool.query(
      `INSERT INTO rsvp_guests
        (id, ticket_code, name, guest_list, department, contact, status, seats, wishes, table_number, checked_in, checked_in_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        guest.id,
        guest.ticketCode,
        guest.name,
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
  data.guests.unshift(guest);
  saveJsonFallback(data);
  return guest;
}

async function findGuestByQuery(query) {
  const upper = String(query || '').trim().toUpperCase();
  if (!upper) return null;

  if (storageMode === 'postgres' && pool) {
    const res = await pool.query(
      'SELECT * FROM rsvp_guests WHERE UPPER(ticket_code) = $1 OR UPPER(id) = $1 LIMIT 1',
      [upper]
    );
    return res.rows[0] ? rowToGuest(res.rows[0]) : null;
  }

  const data = loadJsonFallback();
  return data.guests.find(
    (g) =>
      (g.ticketCode && g.ticketCode.toUpperCase() === upper) ||
      (g.id && g.id.toUpperCase() === upper)
  ) || null;
}

async function updateGuest(id, updates) {
  const allowedMap = {
    name: 'name',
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
      const existing = await pool.query('SELECT * FROM rsvp_guests WHERE id = $1 LIMIT 1', [id]);
      return existing.rows[0] ? rowToGuest(existing.rows[0]) : null;
    }

    values.push(id);
    const res = await pool.query(
      `UPDATE rsvp_guests SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );
    return res.rows[0] ? rowToGuest(res.rows[0]) : null;
  }

  const data = loadJsonFallback();
  const guestIdx = data.guests.findIndex((g) => g.id === id);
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

async function deleteGuest(id) {
  if (storageMode === 'postgres' && pool) {
    const res = await pool.query('DELETE FROM rsvp_guests WHERE id = $1 RETURNING id', [id]);
    return res.rowCount > 0;
  }

  const data = loadJsonFallback();
  const initialLen = data.guests.length;
  data.guests = data.guests.filter((g) => g.id !== id);
  if (data.guests.length === initialLen) return false;
  saveJsonFallback(data);
  return true;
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
  getStorageStatus,
  getAllGuests,
  createGuest,
  findGuestByQuery,
  updateGuest,
  deleteGuest
};

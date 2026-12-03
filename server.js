try {
  require('dotenv').config();
} catch (_) {
  // dotenv is optional in production where Render injects env vars directly
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const db = require('./db');

const PORT = process.env.PORT || 3001;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Pin',
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  });
  res.end(JSON.stringify(data));
}

const LOGIN_ATTEMPTS = new Map();
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return String(forwarded[0]).trim();
  }
  return (req.socket && req.socket.remoteAddress) ? String(req.socket.remoteAddress) : '';
}

function getUserAgent(req) {
  return String(req.headers['user-agent'] || '').slice(0, 200);
}

function timingSafeEqualStr(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (!strA || !strB) return false;
  const bufA = Buffer.from(strA, 'utf8');
  const bufB = Buffer.from(strB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoginRateLimited(ip) {
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (!rec) return false;
  if (now - rec.firstFailAt > LOGIN_WINDOW_MS) {
    LOGIN_ATTEMPTS.delete(ip);
    return false;
  }
  return rec.count >= LOGIN_MAX_FAILS;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (!rec || (now - rec.firstFailAt > LOGIN_WINDOW_MS)) {
    LOGIN_ATTEMPTS.set(ip, { count: 1, firstFailAt: now });
    return;
  }
  rec.count += 1;
}

function clearLoginFailures(ip) {
  LOGIN_ATTEMPTS.delete(ip);
}

function isAuthorizedAdmin(req, parsedUrl) {
  const event = db.getEventConfig();
  const validPin = String(event.adminPin || '2026').trim();
  const headerPin = String(req.headers['x-admin-pin'] || '').trim();
  const queryPin = String((parsedUrl && parsedUrl.query && parsedUrl.query.pin) || '').trim();
  return timingSafeEqualStr(headerPin, validPin) || timingSafeEqualStr(queryPin, validPin);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Request payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function generateTicketCode() {
  return 'MHC-' + Math.floor(100000 + Math.random() * 900000);
}

function generateGuestId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Pin'
    });
    return res.end();
  }

  // Health check for Render
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('OK');
  }

  // Detailed API Health & Storage status
  if (pathname === '/api/health' && req.method === 'GET') {
    try {
      const guests = await db.getAllGuests();
      return sendJson(res, 200, {
        ok: true,
        storage: db.getStorageStatus(),
        guestCount: guests.length,
        timestamp: new Date().toISOString()
      });
    } catch (e) {
      return sendJson(res, 500, {
        ok: false,
        storage: db.getStorageStatus(),
        error: e.message
      });
    }
  }

  // API: Admin PIN Verification (with rate limit + timing-safe comparison)
  if (pathname === '/api/admin/verify' && req.method === 'POST') {
    const ip = getClientIp(req);
    const userAgent = getUserAgent(req);
    if (isLoginRateLimited(ip)) {
      return sendJson(res, 429, {
        success: false,
        valid: false,
        error: 'Masyadong maraming maling pagtatangka. Maghintay ng 15 minuto bago sumubok muli.'
      });
    }
    try {
      const body = await parseBody(req);
      const event = db.getEventConfig();
      const validPin = String(event.adminPin || '2026').trim();
      const inputPin = String(body.pin || '').trim();
      if (timingSafeEqualStr(inputPin, validPin)) {
        clearLoginFailures(ip);
        return sendJson(res, 200, { success: true, valid: true });
      }
      recordLoginFailure(ip);
      await db.recordAuditLog({
        action: 'ADMIN_LOGIN_FAIL',
        ipAddress: ip,
        userAgent,
        details: 'Maling Admin PIN attempt'
      });
      return sendJson(res, 401, { success: false, valid: false, error: 'Maling Admin PIN.' });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // API: Get Guest Manifest & Stats (Admin PIN protected, never exposes adminPin)
  if (pathname === '/api/guests' && req.method === 'GET') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN.' });
    }
    try {
      const guests = await db.getAllGuests();
      const event = db.getPublicEventConfig();
      const attendingGuests = guests.filter(g => g.status === 'Attending');
      const declinedGuests = guests.filter(g => g.status === 'Declined');
      const checkedInGuests = guests.filter(g => g.checkedIn);

      const totalSeats = attendingGuests.reduce((acc, g) => acc + (parseInt(g.seats, 10) || 1), 0);
      const checkedInSeats = checkedInGuests.reduce((acc, g) => acc + (parseInt(g.seats, 10) || 1), 0);

      return sendJson(res, 200, {
        success: true,
        storage: db.getStorageStatus(),
        event,
        stats: {
          totalGuests: guests.length,
          attendingCount: attendingGuests.length,
          declinedCount: declinedGuests.length,
          totalSeats,
          checkedInCount: checkedInGuests.length,
          checkedInSeats
        },
        guests
      });
    } catch (e) {
      console.error('[MHC Festival] Error loading guests:', e.message);
      return sendJson(res, 500, { success: false, error: 'Hindi ma-load ang listahan ng bisita.' });
    }
  }

  // API: RSVP Submission
  if (pathname === '/api/rsvp' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      let mainName = String(body.name || '').trim();
      const guestList = Array.isArray(body.guests) ? body.guests : [];

      if (!mainName && guestList.length > 0) {
        mainName = typeof guestList[0] === 'string' ? guestList[0] : (guestList[0].name || '');
      }

      if (!mainName && body.status !== 'Declined') {
        return sendJson(res, 400, { error: 'Kailangan ilagay ang iyong pangalan.' });
      }

      const isDeclined = body.status === 'Declined';
      const seatsCount = isDeclined
        ? 0
        : (guestList.length > 0 ? guestList.length : Math.max(1, parseInt(body.seats || body.count, 10) || 1));

      const guestDetails = guestList.length > 0
        ? guestList.map(g => typeof g === 'string' ? g : `${g.name || 'Kasama'} (${g.type || 'Employee'})`).join(', ')
        : '';

      let savedGuest = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const guest = {
          id: generateGuestId(),
          ticketCode: generateTicketCode(),
          name: mainName || 'MHC Employee',
          company: String(body.company || '').trim(),
          guestList: guestDetails,
          department: String(body.department || '').trim(),
          contact: String(body.contact || '').trim(),
          status: isDeclined ? 'Declined' : 'Attending',
          seats: seatsCount,
          wishes: String(body.wishes || body.message || '').trim(),
          tableNumber: '',
          checkedIn: false,
          checkedInAt: null,
          createdAt: new Date().toISOString()
        };

        try {
          savedGuest = await db.createGuest(guest);
          break;
        } catch (err) {
          lastErr = err;
          // Retry on unique ticket_code collision (PostgreSQL error code 23505)
          if (err && err.code === '23505') continue;
          throw err;
        }
      }

      if (!savedGuest) {
        throw lastErr || new Error('Hindi naisave ang RSVP.');
      }

      await db.recordAuditLog({
        action: 'RSVP_CREATE',
        guestId: savedGuest.id,
        guestName: savedGuest.name,
        ticketCode: savedGuest.ticketCode,
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: `status=${savedGuest.status}, seats=${savedGuest.seats}${savedGuest.company ? `, company=${savedGuest.company}` : ''}`
      });

      return sendJson(res, 201, {
        success: true,
        message: isDeclined ? 'Naitala ang iyong sagot.' : 'Maligayang pagdating sa MHC Philippine Festival!',
        guest: savedGuest
      });
    } catch (e) {
      console.error('[MHC Festival] RSVP Error:', e.message);
      return sendJson(res, 500, { success: false, error: 'Nagkaroon ng error sa pag-save ng RSVP. Pakisubukan muli.' });
    }
  }

  // API: Check-in via QR Scanner or Manual Query
  if (pathname === '/api/check-in' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const query = String(body.query || body.ticketCode || '').trim().toUpperCase();

      if (!query) {
        return sendJson(res, 400, { error: 'Ilagay ang Ticket Code o i-scan ang QR code.' });
      }

      const guest = await db.findGuestByQuery(query);

      if (!guest) {
        return sendJson(res, 404, { success: false, error: 'Hindi natagpuan ang Ticket Code sa talaan.' });
      }

      if (guest.status === 'Declined') {
        return sendJson(res, 400, { success: false, error: 'Ang ticket na ito ay minarkahang hindi dadalo.' });
      }

      if (guest.checkedIn) {
        return sendJson(res, 200, {
          success: true,
          alreadyCheckedIn: true,
          message: `Naka-check in na noong ${new Date(guest.checkedInAt).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' })}`,
          guest
        });
      }

      const updated = await db.updateGuest(guest.id, {
        checkedIn: true,
        checkedInAt: new Date().toISOString()
      });

      await db.recordAuditLog({
        action: 'CHECK_IN',
        guestId: guest.id,
        guestName: guest.name,
        ticketCode: guest.ticketCode,
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: `table=${guest.tableNumber || 'Open Seating'}`
      });

      return sendJson(res, 200, {
        success: true,
        alreadyCheckedIn: false,
        message: 'Matagumpay na na-check in!',
        guest: updated || guest
      });
    } catch (e) {
      console.error('[MHC Festival] Check-in Error:', e.message);
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // API: Update Guest (Admin PIN protected - Table Assignment, Status, Check-in)
  if (pathname.startsWith('/api/guests/') && req.method === 'PUT') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para mag-update ng bisita.' });
    }
    try {
      const id = decodeURIComponent(pathname.replace('/api/guests/', ''));
      const body = await parseBody(req);
      const updated = await db.updateGuest(id, body);

      if (!updated) {
        return sendJson(res, 404, { error: 'Hindi natagpuan ang bisita.' });
      }

      const changedDetails = Object.keys(body || {})
        .filter(k => ['name', 'company', 'guestList', 'department', 'contact', 'status', 'seats', 'wishes', 'tableNumber', 'checkedIn'].includes(k))
        .map(k => `${k}=${body[k]}`)
        .join(', ');

      await db.recordAuditLog({
        action: 'GUEST_UPDATE',
        guestId: updated.id,
        guestName: updated.name,
        ticketCode: updated.ticketCode,
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: changedDetails || 'Updated guest record'
      });

      return sendJson(res, 200, { success: true, guest: updated });
    } catch (e) {
      console.error('[MHC Festival] Update Error:', e.message);
      return sendJson(res, 500, { error: e.message });
    }
  }

  // API: Get Trash / Soft-Deleted Guests (Admin PIN protected)
  if (pathname === '/api/guests/trash' && req.method === 'GET') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN.' });
    }
    try {
      const deletedGuests = await db.getAllGuests({ onlyDeleted: true });
      return sendJson(res, 200, {
        success: true,
        count: deletedGuests.length,
        guests: deletedGuests
      });
    } catch (e) {
      console.error('[MHC Festival] Trash Load Error:', e.message);
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // API: Restore ALL Soft-Deleted Guests from Trash (Admin PIN protected)
  if (pathname === '/api/guests/restore-all' && req.method === 'POST') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para ibalik lahat.' });
    }
    try {
      const result = await db.restoreAllGuests();
      await db.recordAuditLog({
        action: 'RESTORE_ALL',
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: `restoredCount=${result.restoredCount}`
      });
      return sendJson(res, 200, {
        success: true,
        restoredCount: result.restoredCount,
        guests: result.guests
      });
    } catch (e) {
      console.error('[MHC Festival] Restore All Error:', e.message);
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // API: Restore Soft-Deleted Guest from Trash (Admin PIN protected)
  if (pathname.startsWith('/api/guests/') && pathname.endsWith('/restore') && req.method === 'POST') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para mag-restore.' });
    }
    try {
      const rawId = pathname.slice('/api/guests/'.length, -'/restore'.length);
      const id = decodeURIComponent(rawId);
      const restored = await db.restoreGuest(id);

      if (!restored) {
        return sendJson(res, 404, { success: false, error: 'Hindi natagpuan ang bisita sa Trash.' });
      }

      await db.recordAuditLog({
        action: 'RESTORE',
        guestId: restored.id,
        guestName: restored.name,
        ticketCode: restored.ticketCode,
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: 'Restored from Trash'
      });

      return sendJson(res, 200, { success: true, guest: restored });
    } catch (e) {
      console.error('[MHC Festival] Restore Error:', e.message);
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // API: Delete Guest (Admin PIN protected; soft-delete by default, permanent only if ?permanent=true)
  if (pathname.startsWith('/api/guests/') && req.method === 'DELETE') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para magbura ng bisita.' });
    }
    try {
      const id = decodeURIComponent(pathname.replace('/api/guests/', ''));
      const permanent = String(parsedUrl.query.permanent || '').toLowerCase() === 'true';
      const result = await db.deleteGuest(id, { permanent });

      if (!result || !result.deleted) {
        return sendJson(res, 404, { error: 'Hindi natagpuan ang bisita.' });
      }

      const targetGuest = result.guest || {};
      await db.recordAuditLog({
        action: result.permanent ? 'PERMANENT_DELETE' : 'SOFT_DELETE',
        guestId: targetGuest.id || id,
        guestName: targetGuest.name || '',
        ticketCode: targetGuest.ticketCode || '',
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
        details: result.permanent ? 'Permanently deleted from database' : 'Moved to Trash'
      });

      return sendJson(res, 200, {
        success: true,
        permanent: result.permanent,
        message: result.permanent
          ? 'Tuluyang binura ang talaan.'
          : 'Inilipat sa Trash (maaari pang i-restore).'
      });
    } catch (e) {
      console.error('[MHC Festival] Delete Error:', e.message);
      return sendJson(res, 500, { error: e.message });
    }
  }

  // API: Full JSON Backup Snapshot (Admin PIN protected)
  if (pathname === '/api/backup' && req.method === 'GET') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para mag-download ng backup.' });
    }
    try {
      const activeGuests = await db.getAllGuests();
      const deletedGuests = await db.getAllGuests({ onlyDeleted: true });
      const payload = {
        exportedAt: new Date().toISOString(),
        storage: db.getStorageStatus(),
        event: db.getPublicEventConfig(),
        activeCount: activeGuests.length,
        deletedCount: deletedGuests.length,
        activeGuests,
        deletedGuests
      };
      const stamp = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="MHC_RSVP_Backup_${stamp}.json"`,
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      return res.end(JSON.stringify(payload, null, 2));
    } catch (e) {
      console.error('[MHC Festival] Backup Error:', e.message);
      return sendJson(res, 500, { success: false, error: 'Hindi makagawa ng JSON backup.' });
    }
  }

  // API: Get Recent Audit Logs (Admin PIN protected)
  if (pathname === '/api/audit-logs' && req.method === 'GET') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN.' });
    }
    try {
      const logs = await db.getAuditLogs(100);
      return sendJson(res, 200, { success: true, logs });
    } catch (e) {
      console.error('[MHC Festival] Audit Logs Error:', e.message);
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // API: Export CSV Masterlist (Admin PIN protected, Excel BOM compatible)
  if (pathname === '/api/export' && req.method === 'GET') {
    if (!isAuthorizedAdmin(req, parsedUrl)) {
      return sendJson(res, 401, { success: false, error: 'Kailangan ng valid Admin PIN para mag-export ng CSV.' });
    }
    try {
      const guests = await db.getAllGuests();

      const headers = ['Ticket Code', 'Pangalan', 'Kumpanya / Company', 'Status', 'Bilang ng Upuan / Tao', 'Nakasamang Bisita', 'Mesa / Table #', 'Checked-in', 'Oras ng Check-in', 'Mensahe', 'Petsa ng RSVP'];
      const rows = guests.map(g => [
        `"${g.ticketCode || ''}"`,
        `"${(g.name || '').replace(/"/g, '""')}"`,
        `"${(g.company || '').replace(/"/g, '""')}"`,
        `"${g.status || ''}"`,
        g.seats || 0,
        `"${(g.guestList || '').replace(/"/g, '""')}"`,
        `"${(g.tableNumber || '').replace(/"/g, '""')}"`,
        g.checkedIn ? 'YES' : 'NO',
        `"${g.checkedInAt ? new Date(g.checkedInAt).toLocaleString('en-PH') : ''}"`,
        `"${(g.wishes || '').replace(/"/g, '""')}"`,
        `"${g.createdAt ? new Date(g.createdAt).toLocaleString('en-PH') : ''}"`
      ]);

      const csvContent = '\uFEFF' + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');

      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="MHC_Christmas_Party_2026_Masterlist.csv"',
        'Cache-Control': 'no-cache'
      });
      return res.end(csvContent);
    } catch (e) {
      console.error('[MHC Festival] Export Error:', e.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Failed to export CSV.');
    }
  }

  // Static File Serving
  let relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  try {
    relativePath = decodeURIComponent(relativePath);
  } catch (e) {}

  let filePath = path.join(__dirname, relativePath);

  if (pathname === '/admin' || pathname === '/dashboard') {
    filePath = path.join(__dirname, 'admin.html');
  } else if (pathname === '/scanner' || pathname === '/checkin') {
    filePath = path.join(__dirname, 'scanner.html');
  } else if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(__dirname, 'index.html');
  }

  // Prevent serving server secrets or backend files directly
  const basename = path.basename(filePath).toLowerCase();
  if (basename === '.env' || basename === 'server.js' || basename === 'db.js' || basename === 'rsvp-data.json') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
    res.on('close', () => stream.destroy());
    return stream.pipe(res);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found - May Harvest Corporation Philippine Festival RSVP');
});

process.on('uncaughtException', (err) => {
  console.error('[Server Error Guard] Uncaught Exception:', err && err.message ? err.message : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Server Error Guard] Unhandled Rejection:', reason);
});

async function startServer() {
  await db.initDb();
  server.listen(PORT, () => {
    const st = db.getStorageStatus();
    console.log(`[MHC Philippine Festival] Server running on port ${PORT} | Storage: ${st.provider}`);
    console.log(`[MHC Philippine Festival] Local URL: http://localhost:${PORT}`);
  });
}

startServer();

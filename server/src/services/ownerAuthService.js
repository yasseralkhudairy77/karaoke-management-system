const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'hs_monitor_session';
const SESSION_TTL_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000; // 30 hari
const SESSION_TTL_EPHEMERAL_MS = 24 * 60 * 60 * 1000; // 24 jam
const LOGIN_MAX_FAILURES = 12;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

const loginAttemptsByIp = new Map();

function getSessionSecret() {
  return process.env.OWNER_SESSION_SECRET
    || process.env.OWNER_MIRROR_TOKEN
    || 'HS-OWNER-MONITOR-SESSION-SECRET-2026';
}

function getMonitorRoleConfigs() {
  return {
    owner: {
      role: 'owner',
      label: 'Owner',
      description: 'Akses Penuh (Semua Menu & Analisa)',
      password: process.env.OWNER_MONITOR_PASSWORD || 'Happy31072026',
      default_tab: 'overview',
      allowed_tabs: ['overview', 'analytics', 'rooms', 'transactions', 'inventory', 'fnb', 'lc', 'closing']
    },
    mamih: {
      role: 'mamih',
      label: 'Mamih (Koordinator LC)',
      description: 'Menu Room & LC Performance',
      password: process.env.MAMIH_MONITOR_PASSWORD || 'Mamih31072026',
      default_tab: 'rooms',
      allowed_tabs: ['rooms', 'lc']
    }
  };
}

function getPublicAccounts() {
  const configs = getMonitorRoleConfigs();
  return ['owner', 'mamih'].map((key) => {
    const cfg = configs[key];
    return {
      role: cfg.role,
      label: cfg.label,
      description: cfg.description,
      default_tab: cfg.default_tab,
      allowed_tabs: [...cfg.allowed_tabs]
    };
  });
}

function getPublicRoleInfo(role) {
  const cfg = getMonitorRoleConfigs()[role];
  if (!cfg) return null;
  return {
    role: cfg.role,
    label: cfg.label,
    description: cfg.description,
    default_tab: cfg.default_tab,
    allowed_tabs: [...cfg.allowed_tabs]
  };
}

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
}

function verifyAccountPassword(role, passwordInput) {
  const cfg = getMonitorRoleConfigs()[String(role || '').trim().toLowerCase()];
  if (!cfg || !passwordInput) return false;
  const provided = sha256Buffer(String(passwordInput));
  const expected = sha256Buffer(String(cfg.password));
  return crypto.timingSafeEqual(provided, expected);
}

function toBase64Url(input) {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function signTokenPayload(encodedPayload) {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');
}

function createSessionToken(role, { rememberMe = true } = {}) {
  const normalizedRole = String(role || '').trim().toLowerCase();
  if (!getMonitorRoleConfigs()[normalizedRole]) {
    throw new Error('Role monitor tidak valid.');
  }
  const now = Date.now();
  const ttlMs = rememberMe ? SESSION_TTL_REMEMBER_MS : SESSION_TTL_EPHEMERAL_MS;
  const payloadObj = {
    role: normalizedRole,
    iat: now,
    exp: now + ttlMs,
    rm: Boolean(rememberMe)
  };
  const encoded = toBase64Url(JSON.stringify(payloadObj));
  const signature = signTokenPayload(encoded);
  return {
    token: `${encoded}.${signature}`,
    expiresAt: payloadObj.exp,
    rememberMe: Boolean(rememberMe)
  };
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;

  const expectedSig = signTokenPayload(encoded);
  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object') return null;
    if (!getMonitorRoleConfigs()[decoded.role]) return null;
    if (!Number.isFinite(decoded.exp) || decoded.exp <= Date.now()) return null;
    return decoded;
  } catch (err) {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch (err) {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function getRequestBearerToken(req) {
  const authHeader = (typeof req?.get === 'function' ? req.get('authorization') : req?.headers?.authorization) || '';
  const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function resolveMonitorAuth(req, payload = {}) {
  const expectedMirrorToken = process.env.OWNER_MIRROR_TOKEN;
  const providedMirrorToken = getRequestBearerToken(req)
    || payload?.owner_mirror_token
    || req?.query?.owner_mirror_token;

  if (expectedMirrorToken && providedMirrorToken) {
    const a = sha256Buffer(String(providedMirrorToken));
    const b = sha256Buffer(String(expectedMirrorToken));
    if (crypto.timingSafeEqual(a, b)) {
      return {
        authenticated: true,
        role: 'owner',
        auth_type: 'mirror_token',
        user: getPublicRoleInfo('owner')
      };
    }
  }

  const cookies = parseCookies(req?.headers?.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  const session = verifySessionToken(rawToken);
  if (session) {
    return {
      authenticated: true,
      role: session.role,
      auth_type: 'cookie',
      remember_me: Boolean(session.rm),
      user: getPublicRoleInfo(session.role)
    };
  }

  return {
    authenticated: false,
    role: null,
    auth_type: null,
    user: null
  };
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const xfProto = typeof req.get === 'function' ? req.get('x-forwarded-proto') : req.headers?.['x-forwarded-proto'];
  return String(xfProto || '').toLowerCase().split(',')[0].trim() === 'https';
}

function buildSessionCookieHeader(req, token, rememberMe = true) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (rememberMe) {
    parts.push(`Max-Age=${Math.floor(SESSION_TTL_REMEMBER_MS / 1000)}`);
  }
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function buildClearSessionCookieHeader(req) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT'
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function sanitizeSnapshotForRole(snapshot, role) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  if (role === 'owner') {
    return {
      ...snapshot,
      access_role: 'owner'
    };
  }

  if (role === 'mamih') {
    const rawTransactions = Array.isArray(snapshot.transactions) ? snapshot.transactions : [];
    const baseSummary = snapshot.summary && typeof snapshot.summary === 'object' ? { ...snapshot.summary } : {};
    if (baseSummary.room_sessions_count === undefined) {
      baseSummary.room_sessions_count = rawTransactions.filter(t => Number(t.room_total || 0) > 0).length;
    }
    if (baseSummary.fnb_sold_qty === undefined) {
      baseSummary.fnb_sold_qty = Number(snapshot.fnb_sold_summary?.total_qty || 0);
    }

    const sanitized = {
      mirror_version: snapshot.mirror_version,
      generated_at: snapshot.generated_at,
      generated_at_wib: snapshot.generated_at_wib,
      mode: snapshot.mode,
      source_id: snapshot.source_id,
      has_snapshot: snapshot.has_snapshot,
      is_fallback: snapshot.is_fallback,
      period: snapshot.period,
      snapshot_period: snapshot.snapshot_period,
      period_relabelled: snapshot.period_relabelled,
      operational_date_start: snapshot.operational_date_start,
      operational_date_end: snapshot.operational_date_end,
      cloud_snapshot_id: snapshot.cloud_snapshot_id,
      cloud_received_at: snapshot.cloud_received_at,
      cloud_received_at_wib: snapshot.cloud_received_at_wib,
      message: snapshot.message,
      access_role: 'mamih',
      summary: baseSummary,
      rooms: Array.isArray(snapshot.rooms) ? snapshot.rooms : [],
      lc_performance: snapshot.lc_performance || {
        active_lc_count: 0,
        total_sessions: 0,
        total_duration_minutes: 0,
        total_fee: 0,
        items: []
      },
      transactions: [],
      cashier_closings: []
    };

    if (Array.isArray(snapshot.lc_performance_items)) {
      sanitized.lc_performance_items = snapshot.lc_performance_items;
    }

    return sanitized;
  }

  throw new Error('Role akses Management Monitor tidak dikenal.');
}

function getClientKey(req) {
  const xfFor = typeof req?.get === 'function' ? req.get('x-forwarded-for') : req?.headers?.['x-forwarded-for'];
  const rawIp = xfFor ? String(xfFor).split(',')[0].trim() : (req?.ip || req?.socket?.remoteAddress || 'unknown');
  return rawIp || 'unknown';
}

function checkLoginRateLimit(req) {
  const key = getClientKey(req);
  const now = Date.now();
  const entry = loginAttemptsByIp.get(key);
  if (!entry) return { allowed: true };
  if (now - entry.firstAttemptAt > LOGIN_WINDOW_MS) {
    loginAttemptsByIp.delete(key);
    return { allowed: true };
  }
  if (entry.count >= LOGIN_MAX_FAILURES) {
    const retryMinutes = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - entry.firstAttemptAt)) / 60000));
    return { allowed: false, retryMinutes };
  }
  return { allowed: true };
}

function recordLoginFailure(req) {
  const key = getClientKey(req);
  const now = Date.now();
  const entry = loginAttemptsByIp.get(key);
  if (!entry || now - entry.firstAttemptAt > LOGIN_WINDOW_MS) {
    loginAttemptsByIp.set(key, { count: 1, firstAttemptAt: now });
  } else {
    entry.count += 1;
  }
}

function clearLoginFailures(req) {
  loginAttemptsByIp.delete(getClientKey(req));
}

module.exports = {
  SESSION_COOKIE_NAME,
  getPublicAccounts,
  getPublicRoleInfo,
  verifyAccountPassword,
  createSessionToken,
  verifySessionToken,
  resolveMonitorAuth,
  buildSessionCookieHeader,
  buildClearSessionCookieHeader,
  sanitizeSnapshotForRole,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures
};

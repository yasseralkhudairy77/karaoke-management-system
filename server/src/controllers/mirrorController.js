const { successResponse, errorResponse } = require('../utils/response');
const {
  buildOwnerMirrorSnapshot,
  saveOwnerMirrorSnapshot,
  getLatestOwnerMirrorSnapshot
} = require('../services/ownerMirrorService');
const {
  getPublicAccounts,
  verifyAccountPassword,
  createSessionToken,
  resolveMonitorAuth,
  buildSessionCookieHeader,
  buildClearSessionCookieHeader,
  sanitizeSnapshotForRole,
  getPublicRoleInfo,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures
} = require('../services/ownerAuthService');

function getBearerToken(req) {
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function assertMirrorToken(req, payload = {}) {
  const expectedToken = process.env.OWNER_MIRROR_TOKEN;
  if (!expectedToken) {
    throw new Error('OWNER_MIRROR_TOKEN belum dikonfigurasi di server cloud.');
  }

  const providedToken = getBearerToken(req) || payload.owner_mirror_token || req.query.owner_mirror_token;
  if (providedToken !== expectedToken) {
    const err = new Error('Token owner mirror tidak valid.');
    err.code = 'UNAUTHORIZED';
    throw err;
  }
}

async function getOwnerMonitorSession(req, res) {
  try {
    const auth = resolveMonitorAuth(req, req.query || {});
    if (auth.authenticated) {
      return successResponse(res, {
        authenticated: true,
        user: auth.user,
        accounts: getPublicAccounts()
      });
    }
    return successResponse(res, {
      authenticated: false,
      user: null,
      accounts: getPublicAccounts()
    });
  } catch (err) {
    return errorResponse(res, err.message, 'ERROR', 500);
  }
}

async function loginOwnerMonitor(req, res, payload = {}) {
  try {
    const rate = checkLoginRateLimit(req);
    if (!rate.allowed) {
      return errorResponse(
        res,
        `Terlalu banyak percobaan login gagal. Silakan coba lagi dalam ${rate.retryMinutes} menit.`,
        'RATE_LIMITED',
        429
      );
    }

    const role = String(payload.role || '').trim().toLowerCase();
    const password = String(payload.password || '');
    const rememberMe = payload.remember_me !== false && payload.remember_me !== 'false';

    if (!role || !getPublicRoleInfo(role)) {
      return errorResponse(res, 'Silakan pilih akun Owner atau Mamih.', 'INVALID_ROLE', 400);
    }
    if (!password) {
      return errorResponse(res, 'Password wajib diisi.', 'PASSWORD_REQUIRED', 400);
    }

    if (!verifyAccountPassword(role, password)) {
      recordLoginFailure(req);
      return errorResponse(res, 'Password tidak sesuai untuk akun yang dipilih.', 'INVALID_CREDENTIALS', 401);
    }

    clearLoginFailures(req);
    const session = createSessionToken(role, { rememberMe });
    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.token, session.rememberMe));

    return successResponse(res, {
      authenticated: true,
      user: getPublicRoleInfo(role),
      expires_at: session.expiresAt
    });
  } catch (err) {
    return errorResponse(res, err.message, 'ERROR', 500);
  }
}

async function logoutOwnerMonitor(req, res) {
  try {
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(req));
    return successResponse(res, {
      authenticated: false,
      user: null
    });
  } catch (err) {
    return errorResponse(res, err.message, 'ERROR', 500);
  }
}

async function getOwnerMirrorSnapshot(req, res) {
  try {
    const auth = resolveMonitorAuth(req, req.query || {});
    if (!auth.authenticated) {
      return errorResponse(
        res,
        'Silakan login terlebih dahulu untuk mengakses Management Monitor.',
        'MONITOR_AUTH_REQUIRED',
        401
      );
    }

    const sourceId = req.query.source_id || process.env.OWNER_MIRROR_SOURCE_ID || 'happy-song-local';
    const snapshot = process.env.OWNER_MIRROR_MODE === 'cloud'
      ? await getLatestOwnerMirrorSnapshot(sourceId, req.query || {})
      : await buildOwnerMirrorSnapshot(req.query || {});

    const filteredSnapshot = sanitizeSnapshotForRole(snapshot, auth.role);
    return successResponse(res, filteredSnapshot);
  } catch (err) {
    return errorResponse(res, err.message);
  }
}

async function pushOwnerMirrorSnapshot(req, res, payload) {
  try {
    assertMirrorToken(req, payload);
    const sourceId = payload.source_id || process.env.OWNER_MIRROR_SOURCE_ID || 'happy-song-local';
    const snapshot = payload.snapshot || payload;
    const saved = await saveOwnerMirrorSnapshot(snapshot, sourceId);
    return successResponse(res, {
      message: 'Snapshot owner mirror diterima cloud.',
      ...saved
    });
  } catch (err) {
    const code = err.code === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'ERROR';
    const statusCode = err.code === 'UNAUTHORIZED' ? 401 : 200;
    return errorResponse(res, err.message, code, statusCode);
  }
}

module.exports = {
  getOwnerMonitorSession,
  loginOwnerMonitor,
  logoutOwnerMonitor,
  getOwnerMirrorSnapshot,
  pushOwnerMirrorSnapshot
};

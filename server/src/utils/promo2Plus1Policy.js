const db = require('../db');
const { getJakartaComponents } = require('./operationalDate');

const PROMO_2PLUS1_SETTINGS_KEY = 'promo_2plus1_settings';

const DEFAULT_PROMO_2PLUS1_SETTINGS = {
  lock_after_midnight: true,
  lock_start_hour: 0,
  lock_end_hour: 10,
  updated_by: 'Sistem (Default)',
  updated_at: ''
};

function normalizePromo2Plus1Settings(raw = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    lock_after_midnight: obj.lock_after_midnight !== false,
    lock_start_hour: 0,
    lock_end_hour: 10,
    updated_by: String(obj.updated_by || DEFAULT_PROMO_2PLUS1_SETTINGS.updated_by),
    updated_at: String(obj.updated_at || '')
  };
}

function isPromo2Plus1WindowLocked(settings, refDate = new Date()) {
  const normalized = normalizePromo2Plus1Settings(settings);
  if (!normalized.lock_after_midnight) {
    return false;
  }
  const { hours } = getJakartaComponents(refDate);
  // Jam terkunci: 00:00 (24:00 tengah malam) s/d 09:59 pagi WIB (sebelum cut-off 10:00 WIB)
  return hours >= normalized.lock_start_hour && hours < normalized.lock_end_hour;
}

function isPromo2Plus1Payload(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.package_id) return false;

  const promoNote = String(payload.promo_note || '').toUpperCase();
  if (promoNote.includes('2+1') || promoNote.includes('2 + 1')) {
    return true;
  }

  if (payload.billable_minutes !== undefined && payload.billable_minutes !== null) {
    const duration = Number(payload.duration_minutes || 0);
    const billable = Number(payload.billable_minutes);
    if (Number.isFinite(duration) && Number.isFinite(billable) && duration > billable) {
      return true;
    }
  }

  return false;
}

async function readPromo2Plus1Settings(queryable = db, refDate = new Date()) {
  let stored = { ...DEFAULT_PROMO_2PLUS1_SETTINGS };
  try {
    if (queryable && typeof queryable.query === 'function') {
      const res = await queryable.query(
        'SELECT value, updated_at FROM settings WHERE key = $1 LIMIT 1',
        [PROMO_2PLUS1_SETTINGS_KEY]
      );
      if (res && Array.isArray(res.rows) && res.rows.length > 0) {
        let parsed = {};
        try {
          parsed = typeof res.rows[0].value === 'string'
            ? JSON.parse(res.rows[0].value)
            : (res.rows[0].value || {});
        } catch {
          parsed = {};
        }
        stored = normalizePromo2Plus1Settings({
          ...parsed,
          updated_at: parsed.updated_at || (res.rows[0].updated_at ? new Date(res.rows[0].updated_at).toISOString() : '')
        });
      }
    }
  } catch (err) {
    console.warn('Gagal membaca promo_2plus1_settings, memakai default:', err.message);
  }

  const comp = getJakartaComponents(refDate);
  const currentlyLocked = isPromo2Plus1WindowLocked(stored, refDate);

  return {
    ...stored,
    is_currently_locked: currentlyLocked,
    server_time_iso: refDate.toISOString(),
    server_hour_wib: comp.hours
  };
}

async function assertPromo2Plus1Allowed(payload, queryable = db, refDate = new Date()) {
  if (!isPromo2Plus1Payload(payload)) {
    return;
  }

  const settings = await readPromo2Plus1Settings(queryable, refDate);
  if (settings.is_currently_locked) {
    throw new Error('Promo Room 2+1 tidak berlaku pada pukul 00:00 – 10:00 WIB (sedang dikunci otomatis).');
  }
}

module.exports = {
  PROMO_2PLUS1_SETTINGS_KEY,
  DEFAULT_PROMO_2PLUS1_SETTINGS,
  normalizePromo2Plus1Settings,
  isPromo2Plus1WindowLocked,
  isPromo2Plus1Payload,
  readPromo2Plus1Settings,
  assertPromo2Plus1Allowed
};

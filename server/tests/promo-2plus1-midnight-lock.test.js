const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('../src/db');
const { hashPin } = require('../src/middleware/auth');
const {
  isPromo2Plus1WindowLocked,
  isPromo2Plus1Payload
} = require('../src/utils/promo2Plus1Policy');
const { prepareRoomSession, startSession } = require('../src/controllers/roomsController');
const { savePromo2Plus1Settings, validateAdminPin } = require('../src/controllers/masterDataController');

async function runPromo2Plus1MidnightLockTests() {
  console.log('🧪 Running Promo 2+1 Midnight Lock (00:00 - 10:00 WIB) & Owner PIN Tests...');

  // 1. Uji kalkulasi jam WIB (aktif 10:00-23:59, terkunci 00:00-09:59)
  const defaultPolicy = { lock_after_midnight: true };
  assert.strictEqual(
    isPromo2Plus1WindowLocked(defaultPolicy, new Date('2026-12-03T23:59:59+07:00')),
    false,
    'Jam 23:59 WIB harus masih TERBUKA'
  );
  assert.strictEqual(
    isPromo2Plus1WindowLocked(defaultPolicy, new Date('2026-12-04T00:00:00+07:00')),
    true,
    'Tepat jam 00:00 WIB harus langsung TERKUNCI'
  );
  assert.strictEqual(
    isPromo2Plus1WindowLocked(defaultPolicy, new Date('2026-12-04T02:30:00+07:00')),
    true,
    'Jam 02:30 dini hari WIB harus TERKUNCI'
  );
  assert.strictEqual(
    isPromo2Plus1WindowLocked(defaultPolicy, new Date('2026-12-04T09:59:59+07:00')),
    true,
    'Jam 09:59 WIB sebelum cut-off harus masih TERKUNCI'
  );
  assert.strictEqual(
    isPromo2Plus1WindowLocked(defaultPolicy, new Date('2026-12-04T10:00:00+07:00')),
    false,
    'Tepat jam cut-off 10:00 WIB harus kembali TERBUKA'
  );
  assert.strictEqual(
    isPromo2Plus1WindowLocked({ lock_after_midnight: false }, new Date('2026-12-04T02:30:00+07:00')),
    false,
    'Jika sakelar dimatikan Owner (lock_after_midnight: false), jam 02:30 WIB harus TERBUKA'
  );
  console.log('  ✓ Kalkulasi jendela waktu kunci 00:00 – 10:00 WIB & sakelar nonaktif terverifikasi');

  // 2. Uji deteksi payload anti-akal-akalan
  assert.strictEqual(
    isPromo2Plus1Payload({ duration_minutes: 180, billable_minutes: 120, promo_note: 'PROMO 2+1' }),
    true,
    'Payload standar Promo 2+1 wajib terdeteksi'
  );
  assert.strictEqual(
    isPromo2Plus1Payload({ duration_minutes: 180, billable_minutes: 120, promo_note: '' }),
    true,
    'Payload manipulasi tanpa promo_note tapi meminta durasi gratis wajib tetap terdeteksi'
  );
  assert.strictEqual(
    isPromo2Plus1Payload({ duration_minutes: 120, billable_minutes: 120 }),
    false,
    'Sesi reguler 2 jam tidak boleh dianggap Promo 2+1'
  );
  assert.strictEqual(
    isPromo2Plus1Payload({ duration_minutes: 180, billable_minutes: 0, package_id: 'PKG-VIP-01' }),
    false,
    'Sesi paket bundel resmi tidak boleh diblokir oleh aturan Promo 2+1'
  );
  console.log('  ✓ Deteksi payload Promo 2+1 (termasuk proteksi manipulasi parameter) terverifikasi');

  // 3. Uji penolakan server di prepareRoomSession & startSession pada jam 01:15 WIB
  const originalConnect = db.pool.connect;
  let mockLockEnabled = true;

  db.pool.connect = async () => ({
    query: async (sql) => {
      const text = String(sql);
      if (text.includes('FROM settings WHERE key')) {
        return {
          rows: [{ value: JSON.stringify({ lock_after_midnight: mockLockEnabled }) }],
          rowCount: 1
        };
      }
      if (text.includes('SELECT * FROM rooms WHERE room_id = $1 FOR UPDATE')) {
        return {
          rows: [{ room_id: 'ROOM-01', room_name: 'VIP 1', status: 'available', rate_per_hour: 120000 }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => {}
  });

  try {
    const makeRes = () => {
      const out = { body: null, statusCode: 200 };
      return {
        out,
        res: {
          status(c) { out.statusCode = c; return this; },
          json(b) { out.body = b; return b; }
        }
      };
    };

    // 3a. prepareRoomSession Promo 2+1 pada jam 01:15 WIB saat kunci AKTIF -> DITOLAK
    {
      const { out, res } = makeRes();
      await prepareRoomSession({}, res, {
        room_id: 'ROOM-01',
        duration_minutes: 180,
        billable_minutes: 120,
        promo_note: 'PROMO 2+1 (Bayar 2 Jam Gratis 1 Jam)',
        _ref_time: new Date('2026-12-04T01:15:00+07:00')
      });
      assert.strictEqual(out.body.ok, false, 'prepareRoomSession wajib menolak Promo 2+1 pada jam 01:15 WIB');
      assert(out.body.message.includes('00:00 – 10:00 WIB'), 'Pesan penolakan wajib menyebut jam 00:00 – 10:00 WIB');
    }

    // 3b. startSession mencoba akal-akalan kirim start_time "23:30" pada jam server 01:15 WIB -> TETAP DITOLAK
    {
      const { out, res } = makeRes();
      await startSession({ query: {} }, res, {
        room_id: 'ROOM-01',
        duration_minutes: 180,
        billable_minutes: 120,
        promo_note: 'PROMO 2+1',
        start_time: '23:30',
        _ref_time: new Date('2026-12-04T01:15:00+07:00')
      });
      assert.strictEqual(out.body.ok, false, 'startSession wajib menolak manipulasi start_time pada jam 01:15 WIB');
    }

    // 3c. Sesi reguler 2 jam pada jam 01:15 WIB -> DIIZINKAN
    {
      const { out, res } = makeRes();
      await prepareRoomSession({}, res, {
        room_id: 'ROOM-01',
        duration_minutes: 120,
        billable_minutes: 120,
        _ref_time: new Date('2026-12-04T01:15:00+07:00')
      });
      assert.strictEqual(out.body.ok, true, 'Sesi reguler 2 jam pada dini hari tetap wajib diizinkan');
    }

    // 3d. Saat sakelar dimatikan Owner (mockLockEnabled = false), jam 01:15 WIB -> DIIZINKAN
    mockLockEnabled = false;
    {
      const { out, res } = makeRes();
      await prepareRoomSession({}, res, {
        room_id: 'ROOM-01',
        duration_minutes: 180,
        billable_minutes: 120,
        promo_note: 'PROMO 2+1 (Bayar 2 Jam Gratis 1 Jam)',
        _ref_time: new Date('2026-12-04T01:15:00+07:00')
      });
      assert.strictEqual(out.body.ok, true, 'Saat sakelar dimatikan Owner, Promo 2+1 wajib bisa digunakan lewat tengah malam');
    }
    console.log('  ✓ Proteksi server (prepareRoomSession, startSession, anti-spoofing, dan mode bebas 24 jam) terverifikasi');
  } finally {
    db.pool.connect = originalConnect;
  }

  // 4. Uji otorisasi PIN khusus Owner (Opsi 1) di savePromo2Plus1Settings & validateAdminPin
  const originalQuery = db.query;
  const ownerPinHash = hashPin('998877');
  const managerPinHash = hashPin('112233');
  let savedSettingsJson = null;
  let masterAuditRecorded = false;

  db.query = async (sql, params = []) => {
    const text = String(sql);
    if (text.includes("WHERE role = 'owner' AND is_active = TRUE")) {
      return {
        rows: [{ employee_id: 'EMP-OWN-1', employee_name: 'Bapak Owner', role: 'owner', pin: '', pin_hash: ownerPinHash }],
        rowCount: 1
      };
    }
    if (text.includes('WHERE role = ANY($1::text[])')) {
      const roles = params[0] || [];
      const allEmps = [
        { employee_id: 'EMP-OWN-1', employee_name: 'Bapak Owner', role: 'owner', pin: '', pin_hash: ownerPinHash },
        { employee_id: 'EMP-MGR-1', employee_name: 'Manager Ops', role: 'manager', pin: '', pin_hash: managerPinHash }
      ];
      const filtered = allEmps.filter(e => roles.includes(e.role));
      return { rows: filtered, rowCount: filtered.length };
    }
    if (text.includes('INSERT INTO settings')) {
      savedSettingsJson = JSON.parse(params[1]);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM settings WHERE key')) {
      return savedSettingsJson
        ? { rows: [{ value: JSON.stringify(savedSettingsJson), updated_at: new Date() }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (text.includes('INSERT INTO master_data_audit_logs')) {
      masterAuditRecorded = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  try {
    const callEndpoint = async (fn, payload) => {
      let resp = null;
      let status = 200;
      const res = {
        status(c) { status = c; return this; },
        json(b) { resp = b; return b; }
      };
      await fn({}, res, payload);
      return { status, resp };
    };

    // 4a. Tanpa PIN -> ditolak 403
    const noPin = await callEndpoint(savePromo2Plus1Settings, { lock_after_midnight: false });
    assert.strictEqual(noPin.resp.ok, false);
    assert.strictEqual(noPin.resp.code, 'OWNER_PIN_REQUIRED');

    // 4b. Pakai PIN Manager ('112233') -> ditolak 403!
    const mgrTry = await callEndpoint(savePromo2Plus1Settings, { lock_after_midnight: false, owner_pin: '112233' });
    assert.strictEqual(mgrTry.resp.ok, false, 'PIN Manager wajib ditolak saat mengubah sakelar kunci Promo 2+1');
    assert.strictEqual(mgrTry.resp.code, 'INVALID_OWNER_PIN');

    // 4c. Pakai PIN Gudang ('654321') pada validateAdminPin dengan required_role: 'owner' -> wajib ditolak!
    const gudangTry = await callEndpoint(validateAdminPin, { pin: '654321', required_role: 'owner' });
    assert.strictEqual(gudangTry.resp.ok, false, 'PIN Gudang tidak boleh lolos validasi required_role=owner');

    // 4d. Pakai PIN Owner asli ('998877') -> BERHASIL disimpan & tercatat di audit!
    const ownerOk = await callEndpoint(savePromo2Plus1Settings, { lock_after_midnight: false, owner_pin: '998877' });
    assert.strictEqual(ownerOk.resp.ok, true, 'PIN Owner asli wajib berhasil menyimpan pengaturan');
    assert.strictEqual(savedSettingsJson.lock_after_midnight, false);
    assert.strictEqual(savedSettingsJson.updated_by, 'Bapak Owner');
    assert.strictEqual(masterAuditRecorded, true, 'Perubahan sakelar wajib tercatat di master_data_audit_logs');
    console.log('  ✓ Otorisasi eksklusif PIN Owner (tolak Manager/Gudang + rekam Audit Log) terverifikasi');
  } finally {
    db.query = originalQuery;
  }

  // 5. Uji integritas UI POS (js/app.js & css/style.css)
  const appJs = fs.readFileSync(path.join(__dirname, '../../js/app.js'), 'utf8');
  const styleCss = fs.readFileSync(path.join(__dirname, '../../css/style.css'), 'utf8');

  assert(appJs.includes('function isPromo2Plus1CurrentlyLocked()'), 'js/app.js wajib memiliki helper isPromo2Plus1CurrentlyLocked');
  assert(appJs.includes('serverClockOffsetMs'), 'js/app.js wajib menyinkronkan offset jam server agar kebal manipulasi jam Windows');
  assert(appJs.includes('PROMO 2+1 Terkunci'), 'js/app.js wajib menampilkan label terkunci yang jelas di tombol Promo 2+1');
  assert(appJs.includes('toggle-promo-2plus1-midnight-lock'), 'js/app.js wajib memiliki aksi sakelar di Pengaturan -> Ruangan');
  assert(
    /promptTogglePromo2Plus1MidnightLock[\s\S]*requiredRole:\s*"owner"[\s\S]*forcePrompt:\s*true/.test(appJs),
    'Sakelar di js/app.js wajib memakai requiredRole: "owner" dan forcePrompt: true'
  );
  assert(styleCss.includes('.promo-2plus1-policy-card') && styleCss.includes('.duration-promo-2plus1.is-locked'),
    'css/style.css wajib memuat styling kartu kebijakan dan tombol terkunci');
  console.log('  ✓ Komponen UI POS (tombol terkunci, sakelar Pengaturan Ruangan, forcePrompt PIN Owner) terverifikasi');

  console.log('✅ SELURUH PENGUJIAN KUNCI PROMO 2+1 & SAKELAR PIN OWNER LULUS!\n');
}

runPromo2Plus1MidnightLockTests().catch(err => {
  console.error('❌ Pengujian gagal:', err);
  process.exit(1);
});

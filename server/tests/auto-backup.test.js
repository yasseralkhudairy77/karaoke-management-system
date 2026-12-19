const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const {
  getAutoBackupConfig,
  decideScheduledRun,
  getLatestScheduledSlot,
  buildFileName,
  applyRotation,
  runAutoBackup,
  resetAutoBackupStateForTests
} = require('../src/services/autoBackupService');
const { restoreDatabaseFromGzip } = require('../src/controllers/backupController');

// Waktu WIB -> Date UTC
function wib(isoLocal) {
  return new Date(`${isoLocal}+07:00`);
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hs-auto-backup-test-'));
}

function makeConfig(dir, overrides = {}) {
  return {
    enabled: true,
    dir,
    dailyTime: { hour: 5, minute: 0 },
    dailyTimeLabel: '05:00',
    keepDaily: 14,
    keepWeekly: 8,
    ...overrides
  };
}

function fakePayload() {
  return {
    app: 'Happy Song Karaoke Management System',
    schema_version: '1.0',
    backup_type: 'full_database_snapshot',
    created_at: new Date().toISOString(),
    total_tables: 2,
    total_records: 3,
    table_counts: { settings: 1, transactions: 2 },
    data: {
      settings: [{ key: 'a', value: '1' }],
      transactions: [{ transaction_id: 'TRX-1' }, { transaction_id: 'TRX-2' }]
    }
  };
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

async function run() {
  console.log('Running Auto Backup Tests...\n');

  console.log('Test 1: Konfigurasi default & mode cloud');
  const local = getAutoBackupConfig({});
  assert.strictEqual(local.enabled, true, 'Default aktif di PC kasir');
  assert.strictEqual(local.dailyTimeLabel, '05:00');
  assert.strictEqual(local.keepDaily, 14);
  assert.strictEqual(local.keepWeekly, 8);
  assert.strictEqual(getAutoBackupConfig({ OWNER_MIRROR_MODE: 'cloud' }).enabled, false, 'Mati di cloud');
  assert.strictEqual(getAutoBackupConfig({ RAILWAY_ENVIRONMENT: 'production' }).enabled, false, 'Mati di Railway');
  assert.strictEqual(getAutoBackupConfig({ AUTO_BACKUP_ENABLED: '0' }).enabled, false, 'Bisa dimatikan paksa');
  const custom = getAutoBackupConfig({ AUTO_BACKUP_DAILY_TIME: '03:30', AUTO_BACKUP_DIR: 'D:\\Cadangan', AUTO_BACKUP_KEEP_DAILY: '7' });
  assert.deepStrictEqual(custom.dailyTime, { hour: 3, minute: 30 });
  assert.strictEqual(custom.dir, 'D:\\Cadangan');
  assert.strictEqual(custom.keepDaily, 7);
  console.log('  ✓ PASS');

  console.log('Test 2: Slot jadwal 05:00 WIB');
  const fiveAm = { hour: 5, minute: 0 };
  assert.strictEqual(getLatestScheduledSlot(wib('2026-12-20T05:00:00'), fiveAm).toISOString(), wib('2026-12-20T05:00:00').toISOString());
  assert.strictEqual(getLatestScheduledSlot(wib('2026-12-20T04:59:00'), fiveAm).toISOString(), wib('2026-12-19T05:00:00').toISOString());
  assert.strictEqual(getLatestScheduledSlot(wib('2026-12-20T23:00:00'), fiveAm).toISOString(), wib('2026-12-20T05:00:00').toISOString());
  console.log('  ✓ PASS');

  console.log('Test 3: Keputusan jadwal / susulan / lewati');
  // Tepat jam 05:01, backup terakhir kemarin -> jadwal
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T05:01:00'), dailyTime: fiveAm, lastSuccessAt: wib('2026-12-19T05:00:30') }), 'jadwal');
  // Closing 04:50 -> jadwal 05:00 dilewati
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T05:00:00'), dailyTime: fiveAm, lastSuccessAt: wib('2026-12-20T04:50:00') }), null);
  // Closing 03:30 (lebih dari 60 menit sebelum jadwal) -> tetap backup jam 05:00
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T05:00:00'), dailyTime: fiveAm, lastSuccessAt: wib('2026-12-20T03:30:00') }), 'jadwal');
  // Server baru menyala jam 14:00, jadwal pagi terlewat -> susulan
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T14:00:00'), dailyTime: fiveAm, lastSuccessAt: wib('2026-12-19T05:00:00') }), 'susulan');
  // Belum pernah backup -> susulan
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T14:00:00'), dailyTime: fiveAm, lastSuccessAt: null }), 'susulan');
  // Sudah backup hari ini -> tidak perlu
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T14:00:00'), dailyTime: fiveAm, lastSuccessAt: wib('2026-12-20T05:00:20') }), null);
  // Baru gagal 5 menit lalu -> tunggu dulu; setelah 20 menit -> coba lagi
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T05:10:00'), dailyTime: fiveAm, lastSuccessAt: null, lastFailureAt: wib('2026-12-20T05:05:00') }), null);
  assert.strictEqual(decideScheduledRun({ now: wib('2026-12-20T05:25:00'), dailyTime: fiveAm, lastSuccessAt: null, lastFailureAt: wib('2026-12-20T05:05:00') }), 'susulan');
  console.log('  ✓ PASS');

  console.log('Test 4: Nama file memakai waktu WIB');
  assert.strictEqual(buildFileName(wib('2026-12-20T05:00:07')), 'happy_song_2026-12-20_050007.json.gz');
  assert.strictEqual(buildFileName(new Date('2026-12-31T22:30:00Z')), 'happy_song_2027-01-01_053000.json.gz');
  console.log('  ✓ PASS');

  console.log('Test 5: Backup ditulis, terverifikasi, dan status tersimpan');
  const dir = makeTempDir();
  try {
    resetAutoBackupStateForTests();
    const config = makeConfig(dir);
    const result = await runAutoBackup('manual', { config, buildPayload: async () => fakePayload() });
    assert.strictEqual(result.ok, true, result.error);
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.total_records, 3);
    assert.ok(fs.existsSync(result.file_path), 'File harian harus ada');
    assert.ok(!fs.existsSync(`${result.file_path}.partial`), 'File .partial tidak boleh tertinggal');
    const restored = JSON.parse(zlib.gunzipSync(fs.readFileSync(result.file_path)).toString('utf8'));
    assert.strictEqual(restored.data.transactions.length, 2, 'Isi file harus bisa dibaca ulang');
    assert.ok(result.copied_to.includes('bulanan'), 'Backup pertama di bulan ini disalin ke bulanan');
    assert.strictEqual(fs.readdirSync(path.join(dir, 'bulanan')).length, 1);
    const status = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.strictEqual(status.last_success.file_name, result.file_name);
    assert.strictEqual(status.history.length, 1);
    console.log('  ✓ PASS');

    console.log('Test 6: Backup gagal tercatat tanpa menghapus status sukses');
    const failed = await runAutoBackup('jadwal', { config, buildPayload: async () => { throw new Error('DB mati'); } });
    assert.strictEqual(failed.ok, false);
    const statusAfterFail = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.strictEqual(statusAfterFail.last_error.error, 'DB mati');
    assert.strictEqual(statusAfterFail.last_success.file_name, result.file_name, 'Status sukses terakhir tetap ada');
    console.log('  ✓ PASS');
  } finally {
    resetAutoBackupStateForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('Test 7: Rotasi harian/mingguan/bulanan');
  const rotDir = makeTempDir();
  try {
    const config = makeConfig(rotDir, { keepDaily: 3, keepWeekly: 2 });
    const dailyDir = path.join(rotDir, 'harian');
    const weeklyDir = path.join(rotDir, 'mingguan');
    const monthlyDir = path.join(rotDir, 'bulanan');
    fs.mkdirSync(dailyDir, { recursive: true });
    fs.mkdirSync(weeklyDir, { recursive: true });
    fs.mkdirSync(monthlyDir, { recursive: true });
    for (const day of ['15', '16', '17', '18', '19']) {
      fs.writeFileSync(path.join(dailyDir, `happy_song_2026-12-${day}_050000.json.gz`), 'x');
    }
    fs.writeFileSync(path.join(weeklyDir, 'happy_song_2026-11-29_050000.json.gz'), 'x');
    fs.writeFileSync(path.join(weeklyDir, 'happy_song_2026-12-06_050000.json.gz'), 'x');
    fs.writeFileSync(path.join(weeklyDir, 'happy_song_2026-12-13_050000.json.gz'), 'x');
    fs.writeFileSync(path.join(monthlyDir, 'happy_song_2026-12-01_050000.json.gz'), 'x');
    fs.writeFileSync(path.join(monthlyDir, 'happy_song_2025-01-01_050000.json.gz'), 'x');
    fs.writeFileSync(path.join(rotDir, 'status.json'), '{}');

    // 20 Des 2026 = hari Minggu
    const sundayFile = path.join(dailyDir, 'happy_song_2026-12-20_050000.json.gz');
    fs.writeFileSync(sundayFile, 'x');
    const rotation = applyRotation(config, sundayFile, wib('2026-12-20T05:00:00'));

    assert.deepStrictEqual(rotation.copies, ['mingguan'], 'Minggu disalin ke mingguan; bulanan Desember sudah ada');
    assert.deepStrictEqual(fs.readdirSync(dailyDir).sort(), [
      'happy_song_2026-12-18_050000.json.gz',
      'happy_song_2026-12-19_050000.json.gz',
      'happy_song_2026-12-20_050000.json.gz'
    ], 'Harian tersisa 3 terbaru');
    assert.deepStrictEqual(fs.readdirSync(weeklyDir).sort(), [
      'happy_song_2026-12-13_050000.json.gz',
      'happy_song_2026-12-20_050000.json.gz'
    ], 'Mingguan tersisa 2 terbaru');
    assert.strictEqual(fs.readdirSync(monthlyDir).length, 2, 'Bulanan tidak pernah dihapus');
    assert.ok(fs.existsSync(path.join(rotDir, 'status.json')), 'File lain di folder tidak disentuh');

    // Hari biasa di bulan baru -> salin ke bulanan saja
    const janFile = path.join(dailyDir, 'happy_song_2027-01-01_050000.json.gz');
    fs.writeFileSync(janFile, 'x');
    const janRotation = applyRotation(config, janFile, wib('2027-01-01T05:00:00'));
    assert.deepStrictEqual(janRotation.copies, ['bulanan']);
    assert.strictEqual(fs.readdirSync(monthlyDir).length, 3);
    console.log('  ✓ PASS');
  } finally {
    fs.rmSync(rotDir, { recursive: true, force: true });
  }

  console.log('Test 8: Restore gzip menolak body rusak dan meneruskan ke validasi PIN');
  const badRes = mockRes();
  await restoreDatabaseFromGzip({ body: Buffer.from('bukan gzip') }, badRes);
  assert.strictEqual(badRes.statusCode, 400);
  assert.strictEqual(badRes.body.code, 'INVALID_BACKUP_FORMAT');

  const emptyRes = mockRes();
  await restoreDatabaseFromGzip({ body: {} }, emptyRes);
  assert.strictEqual(emptyRes.statusCode, 400);

  const pinRes = mockRes();
  const gzBody = zlib.gzipSync(Buffer.from(JSON.stringify({ confirmation_text: 'PULIHKAN', backup: fakePayload() })));
  await restoreDatabaseFromGzip({ body: gzBody, headers: {} }, pinRes);
  assert.strictEqual(pinRes.statusCode, 403);
  assert.strictEqual(pinRes.body.code, 'ADMIN_PIN_REQUIRED');
  console.log('  ✓ PASS');

  console.log('\nAll Auto Backup Tests Passed Successfully! 🎉\n');
}

run().catch((err) => {
  console.error('Test Failed:', err);
  process.exit(1);
});

/*
  Auto-backup database ke folder lokal (default C:\HappySongBackup) yang disinkron Google Drive for Desktop.

  Pemicu:
    1. Jadwal harian (default 05:00 WIB, AUTO_BACKUP_DAILY_TIME).
    2. Setelah tutup kasir (closing) berhasil.
    3. Susulan: bila jadwal terakhir terlewat (PC mati / server belum jalan), backup dibuat
       begitu server menyala. Jadwal dilewati bila sudah ada backup sukses <60 menit sebelum jam jadwal.
    4. Manual dari halaman Pengaturan -> Backup & Restore.

  Setiap backup: snapshot read-only seluruh tabel -> JSON ringkas -> gzip -> ditulis sebagai .partial
  lalu di-rename (Drive tidak mengunggah file setengah jadi) -> dibaca ulang & diverifikasi jumlah barisnya.

  Rotasi (GFS):
    harian/   simpan AUTO_BACKUP_KEEP_DAILY terakhir (default 14)
    mingguan/ salinan backup hari Minggu, simpan AUTO_BACKUP_KEEP_WEEKLY terakhir (default 8)
    bulanan/  salinan backup pertama tiap bulan, TIDAK PERNAH dihapus (retensi 10 tahun UU KUP)
*/

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
const SKIP_IF_SUCCESS_WITHIN_MS = 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 15 * 60 * 1000;
const STALE_AFTER_MS = 26 * 60 * 60 * 1000;
const FILE_PREFIX = 'happy_song_';
const FILE_SUFFIX = '.json.gz';
const STATUS_FILE = 'status.json';
const HISTORY_LIMIT = 20;

let tickHandle = null;
let runningPromise = null;
let lastFailureAt = null;
let state = null; // cache isi status.json

function parseDailyTime(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: 5, minute: 0 };
  const hour = Math.min(23, parseInt(match[1], 10));
  const minute = Math.min(59, parseInt(match[2], 10));
  return { hour, minute };
}

function parsePositiveInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getAutoBackupConfig(env = process.env) {
  const isCloud = env.OWNER_MIRROR_MODE === 'cloud' || Boolean(env.RAILWAY_ENVIRONMENT);
  const explicit = String(env.AUTO_BACKUP_ENABLED || '').trim();
  // Default aktif di PC kasir, mati di server cloud (Railway). AUTO_BACKUP_ENABLED=0 mematikan paksa.
  const enabled = explicit === '' ? !isCloud : explicit === '1' || explicit.toLowerCase() === 'true';
  const defaultDir = process.platform === 'win32' ? 'C:\\HappySongBackup' : path.join(require('os').homedir(), 'HappySongBackup');
  const dailyTime = parseDailyTime(env.AUTO_BACKUP_DAILY_TIME || '05:00');

  return {
    enabled,
    dir: String(env.AUTO_BACKUP_DIR || '').trim() || defaultDir,
    dailyTime,
    dailyTimeLabel: `${String(dailyTime.hour).padStart(2, '0')}:${String(dailyTime.minute).padStart(2, '0')}`,
    keepDaily: parsePositiveInt(env.AUTO_BACKUP_KEEP_DAILY, 14),
    keepWeekly: parsePositiveInt(env.AUTO_BACKUP_KEEP_WEEKLY, 8)
  };
}

// Komponen tanggal/jam WIB dari sebuah Date (tanpa bergantung zona waktu OS).
function jakartaParts(date) {
  const shifted = new Date(date.getTime() + JAKARTA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay() // 0 = Minggu
  };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function buildFileName(date) {
  const p = jakartaParts(date);
  return `${FILE_PREFIX}${p.year}-${pad(p.month)}-${pad(p.day)}_${pad(p.hour)}${pad(p.minute)}${pad(p.second)}${FILE_SUFFIX}`;
}

// Jam jadwal terakhir (<= now) dalam bentuk Date UTC.
function getLatestScheduledSlot(now, dailyTime) {
  const p = jakartaParts(now);
  let slotMs = Date.UTC(p.year, p.month - 1, p.day, dailyTime.hour, dailyTime.minute) - JAKARTA_OFFSET_MS;
  if (slotMs > now.getTime()) slotMs -= 24 * 60 * 60 * 1000;
  return new Date(slotMs);
}

function getNextScheduledSlot(now, dailyTime) {
  return new Date(getLatestScheduledSlot(now, dailyTime).getTime() + 24 * 60 * 60 * 1000);
}

/*
  Menentukan apakah backup terjadwal/susulan perlu dijalankan sekarang.
  Mengembalikan null bila tidak perlu, atau 'jadwal' / 'susulan'.
*/
function decideScheduledRun({ now, dailyTime, lastSuccessAt, lastFailureAt: failureAt }) {
  const slot = getLatestScheduledSlot(now, dailyTime);
  const lastSuccessMs = lastSuccessAt ? new Date(lastSuccessAt).getTime() : 0;

  // Sudah ada backup sukses sejak (jam jadwal - 60 menit): jadwal ini dianggap terpenuhi.
  if (lastSuccessMs >= slot.getTime() - SKIP_IF_SUCCESS_WITHIN_MS) return null;

  // Baru saja gagal: tunggu sebelum mencoba lagi.
  if (failureAt && now.getTime() - new Date(failureAt).getTime() < RETRY_AFTER_FAILURE_MS) return null;

  const minutesLate = (now.getTime() - slot.getTime()) / 60000;
  return minutesLate <= 10 ? 'jadwal' : 'susulan';
}

function getStatusPath(config) {
  return path.join(config.dir, STATUS_FILE);
}

function loadState(config) {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(getStatusPath(config), 'utf8'));
  } catch (_) {
    state = { last_success: null, last_error: null, history: [] };
  }
  if (!Array.isArray(state.history)) state.history = [];
  return state;
}

function saveState(config) {
  try {
    fs.mkdirSync(config.dir, { recursive: true });
    const statusPath = getStatusPath(config);
    fs.writeFileSync(`${statusPath}.partial`, JSON.stringify(state, null, 2));
    fs.renameSync(`${statusPath}.partial`, statusPath);
  } catch (err) {
    console.warn('[AUTO-BACKUP] Gagal menyimpan status.json:', err.message);
  }
}

function listBackupFiles(folderPath) {
  try {
    return fs.readdirSync(folderPath)
      .filter(name => name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX))
      .sort(); // nama mengandung timestamp, urut naik = urut waktu
  } catch (_) {
    return [];
  }
}

// Hapus file terlama di folder sampai tersisa `keep` file. Mengembalikan nama file yang dihapus.
function pruneFolder(folderPath, keep) {
  const files = listBackupFiles(folderPath);
  const removed = [];
  for (const name of files.slice(0, Math.max(0, files.length - keep))) {
    try {
      fs.unlinkSync(path.join(folderPath, name));
      removed.push(name);
    } catch (err) {
      console.warn(`[AUTO-BACKUP] Gagal menghapus ${name}:`, err.message);
    }
  }
  return removed;
}

/*
  Menyalin backup harian ke mingguan (hari Minggu WIB) dan bulanan (pertama di bulan itu),
  lalu memangkas harian & mingguan. Bulanan tidak pernah dipangkas.
*/
function applyRotation(config, dailyFilePath, createdAt) {
  const p = jakartaParts(createdAt);
  const fileName = path.basename(dailyFilePath);
  const weeklyDir = path.join(config.dir, 'mingguan');
  const monthlyDir = path.join(config.dir, 'bulanan');
  const copies = [];

  const datePrefix = `${FILE_PREFIX}${p.year}-${pad(p.month)}-${pad(p.day)}`;
  if (p.weekday === 0 && !listBackupFiles(weeklyDir).some(name => name.startsWith(datePrefix))) {
    fs.mkdirSync(weeklyDir, { recursive: true });
    fs.copyFileSync(dailyFilePath, path.join(weeklyDir, fileName));
    copies.push('mingguan');
  }

  const monthPrefix = `${FILE_PREFIX}${p.year}-${pad(p.month)}-`;
  if (!listBackupFiles(monthlyDir).some(name => name.startsWith(monthPrefix))) {
    fs.mkdirSync(monthlyDir, { recursive: true });
    fs.copyFileSync(dailyFilePath, path.join(monthlyDir, fileName));
    copies.push('bulanan');
  }

  const removed = [
    ...pruneFolder(path.join(config.dir, 'harian'), config.keepDaily),
    ...pruneFolder(weeklyDir, config.keepWeekly)
  ];

  return { copies, removed };
}

// Baca ulang file, dekompres, dan cocokkan jumlah baris per tabel dengan payload asli.
async function verifyBackupFile(filePath, expected) {
  const raw = await fs.promises.readFile(filePath);
  const parsed = JSON.parse((await gunzip(raw)).toString('utf8'));
  if (!parsed || typeof parsed.data !== 'object') {
    throw new Error('Verifikasi gagal: objek data tidak ditemukan di file backup.');
  }
  for (const [tableName, count] of Object.entries(expected.table_counts || {})) {
    const rows = parsed.data[tableName];
    const actual = Array.isArray(rows) ? rows.length : -1;
    if (actual !== count) {
      throw new Error(`Verifikasi gagal: tabel ${tableName} berisi ${actual} baris, seharusnya ${count}.`);
    }
  }
  if (parsed.total_records !== expected.total_records) {
    throw new Error('Verifikasi gagal: total baris tidak cocok.');
  }
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// Pesan error yang bisa dibaca kasir. Koneksi PostgreSQL yang ditolak dilempar node-pg sebagai
// AggregateError dengan message kosong, jadi kodenya diperiksa juga.
function describeBackupError(err) {
  const codes = [err?.code, ...(Array.isArray(err?.errors) ? err.errors.map(e => e?.code) : [])];
  if (codes.includes('ECONNREFUSED') || String(err?.message || '').includes('ECONNREFUSED')) {
    return 'Database PostgreSQL tidak dapat dihubungi. Pastikan PostgreSQL di PC kasir menyala.';
  }
  return err?.message || err?.code || String(err) || 'Kesalahan tidak diketahui.';
}

async function performBackup(reason, deps = {}) {
  const config = deps.config || getAutoBackupConfig();
  const buildPayload = deps.buildPayload || require('../controllers/backupController').buildBackupPayload;
  const startedAt = new Date();
  loadState(config);

  try {
    const payload = await buildPayload();
    const compressed = await gzip(Buffer.from(JSON.stringify(payload), 'utf8'));

    const dailyDir = path.join(config.dir, 'harian');
    await fs.promises.mkdir(dailyDir, { recursive: true });
    const filePath = path.join(dailyDir, buildFileName(startedAt));
    const partialPath = `${filePath}.partial`;
    await fs.promises.writeFile(partialPath, compressed);
    await fs.promises.rename(partialPath, filePath);

    const sha256 = await verifyBackupFile(filePath, payload);
    const rotation = applyRotation(config, filePath, startedAt);

    const entry = {
      ok: true,
      reason,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - startedAt.getTime(),
      file_name: path.basename(filePath),
      file_path: filePath,
      size_bytes: compressed.length,
      total_tables: payload.total_tables,
      total_records: payload.total_records,
      sha256,
      verified: true,
      copied_to: rotation.copies,
      pruned: rotation.removed
    };

    state.last_success = entry;
    state.last_error = null;
    state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
    lastFailureAt = null;
    saveState(config);

    console.log(`[AUTO-BACKUP] Sukses (${reason}): ${entry.file_name} ${(entry.size_bytes / 1024 / 1024).toFixed(2)} MB, ${entry.total_records} baris, terverifikasi.`);
    return entry;
  } catch (err) {
    const entry = {
      ok: false,
      reason,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      error: describeBackupError(err)
    };
    state.last_error = entry;
    state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
    lastFailureAt = new Date();
    saveState(config);

    console.error(`[AUTO-BACKUP] Gagal (${reason}):`, entry.error);
    return entry;
  }
}

// Satu backup dalam satu waktu: pemicu yang datang saat backup berjalan memakai hasil yang sama.
function runAutoBackup(reason = 'manual', deps = {}) {
  if (runningPromise) return runningPromise;
  runningPromise = performBackup(reason, deps).finally(() => {
    runningPromise = null;
  });
  return runningPromise;
}

function triggerAutoBackupAfterClosing() {
  const config = getAutoBackupConfig();
  if (!config.enabled) return;
  runAutoBackup('closing').catch(err => console.error('[AUTO-BACKUP] Error pemicu closing:', err.message));
}

async function tick() {
  const config = getAutoBackupConfig();
  if (!config.enabled || runningPromise) return;
  const current = loadState(config);
  const reason = decideScheduledRun({
    now: new Date(),
    dailyTime: config.dailyTime,
    lastSuccessAt: current.last_success?.finished_at || null,
    lastFailureAt
  });
  if (reason) await runAutoBackup(reason);
}

function startAutoBackupWorker(intervalMs = 60000) {
  if (tickHandle) clearInterval(tickHandle);
  const config = getAutoBackupConfig();
  if (!config.enabled) {
    console.log('Auto Backup Worker disabled (AUTO_BACKUP_ENABLED=0 atau berjalan di cloud).');
    return;
  }
  console.log(`Auto Backup Worker started: jadwal harian ${config.dailyTimeLabel} WIB -> ${config.dir}`);
  // Jeda singkat setelah start agar koneksi database siap, lalu cek susulan.
  setTimeout(() => tick().catch(() => {}), 15000);
  tickHandle = setInterval(() => tick().catch(() => {}), intervalMs);
}

function stopAutoBackupWorker() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

function getRecentFiles(config, limit = 10) {
  const files = [];
  for (const folder of ['harian', 'mingguan', 'bulanan']) {
    const folderPath = path.join(config.dir, folder);
    for (const name of listBackupFiles(folderPath)) {
      try {
        const stat = fs.statSync(path.join(folderPath, name));
        files.push({ folder, name, size_bytes: stat.size, modified_at: stat.mtime.toISOString() });
      } catch (_) {}
    }
  }
  return files.sort((a, b) => b.modified_at.localeCompare(a.modified_at)).slice(0, limit);
}

function getAutoBackupStatus(now = new Date()) {
  const config = getAutoBackupConfig();
  const current = loadState(config);
  const lastSuccessAt = current.last_success?.finished_at || null;
  const stale = !lastSuccessAt || now.getTime() - new Date(lastSuccessAt).getTime() > STALE_AFTER_MS;

  return {
    enabled: config.enabled,
    dir: config.dir,
    daily_time: config.dailyTimeLabel,
    keep_daily: config.keepDaily,
    keep_weekly: config.keepWeekly,
    running: Boolean(runningPromise),
    last_success: current.last_success,
    last_error: current.last_error,
    stale,
    next_scheduled_at: getNextScheduledSlot(now, config.dailyTime).toISOString(),
    recent_files: config.enabled ? getRecentFiles(config) : []
  };
}

// Untuk tes: kosongkan cache status.
function resetAutoBackupStateForTests() {
  state = null;
  lastFailureAt = null;
  runningPromise = null;
}

module.exports = {
  getAutoBackupConfig,
  decideScheduledRun,
  getLatestScheduledSlot,
  getNextScheduledSlot,
  buildFileName,
  applyRotation,
  runAutoBackup,
  triggerAutoBackupAfterClosing,
  startAutoBackupWorker,
  stopAutoBackupWorker,
  getAutoBackupStatus,
  resetAutoBackupStateForTests
};

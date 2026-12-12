const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  getOperationalDateRange
} = require('../src/utils/operationalDate');
const {
  getLastNMonthsWindow,
  aggregateCloudMonthlyHistoryFromRows,
  computeMonthlyComparison
} = require('../src/services/ownerMirrorService');

function runMonthlyComparisonTests() {
  console.log('🧪 Running Owner Multi-Month History & Previous Month Comparison Tests...');

  // 1. Uji jendela 6 bulan termasuk lintas tahun (Januari 2026 -> Agu 2025 s/d Jan 2026)
  const winCrossYear = getLastNMonthsWindow('2026-01-15', 6);
  assert.deepStrictEqual(
    winCrossYear.months,
    ['2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01'],
    'Jendela 6 bulan lintas tahun harus akurat'
  );
  assert.strictEqual(winCrossYear.anchorYm, '2026-01');
  assert.strictEqual(winCrossYear.prevYm, '2025-12');
  assert.strictEqual(winCrossYear.windowStart, '2025-08-01');
  assert.strictEqual(winCrossYear.windowEnd, '2026-01-31');
  console.log('  ✓ Jendela 6 bulan lintas tahun (year rollover) terverifikasi');

  // 2. Uji agregasi cloud: gabung snapshot harian Okt + snapshot bulanan Nov + abaikan last7days lintas bulan
  const mockCloudRows = [
    // Snapshot lintas bulan (harus diabaikan agar tidak double-counting)
    {
      snapshot_id: 99,
      period: 'last7days',
      operational_date_start: '2026-10-28',
      operational_date_end: '2026-11-03',
      summary_json: { paid_revenue: 999999999, paid_transactions: 999 }
    },
    // Snapshot harian Oktober (termasuk duplikat tanggal yang harus dideduplikasi, row terbaru menang)
    {
      snapshot_id: 50,
      period: 'today',
      operational_date_start: '2026-10-01',
      operational_date_end: '2026-10-01',
      summary_json: { paid_revenue: 15000000, paid_transactions: 12 }
    },
    {
      snapshot_id: 49,
      period: 'today',
      operational_date_start: '2026-10-01',
      operational_date_end: '2026-10-01',
      summary_json: { paid_revenue: 10000000, paid_transactions: 8 }
    },
    {
      snapshot_id: 51,
      period: 'today',
      operational_date_start: '2026-10-02',
      operational_date_end: '2026-10-02',
      summary_json: { paid_revenue: 20000000, paid_transactions: 15 }
    },
    // Snapshot bulanan November
    {
      snapshot_id: 80,
      period: 'thismonth',
      operational_date_start: '2026-11-01',
      operational_date_end: '2026-11-30',
      summary_json: { paid_revenue: 700431592, paid_transactions: 463 },
      kpi_occ_json: { currentRoomHours: 1156.1 }
    }
  ];

  const activeNovPayload = {
    operational_date_start: '2026-11-01',
    operational_date_end: '2026-11-30',
    summary: { paid_revenue: 700431592, paid_transactions: 463 },
    analytics: {
      kpi: {
        totalRevenue: {
          current: 700431592,
          compare: 452161087,
          deltaPercent: 54.9,
          trxCount: 463,
          compareTrxCount: 381
        },
        roomOccupancyRate: { currentRoomHours: 1156.1 }
      },
      filters: {
        durationDays: 30,
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        compareStartDate: '2026-10-02',
        compareEndDate: '2026-10-31'
      }
    }
  };

  const cloudResult = aggregateCloudMonthlyHistoryFromRows(
    mockCloudRows,
    '2026-11-30',
    activeNovPayload,
    'thismonth',
    6
  );

  assert.strictEqual(cloudResult.monthly_history.length, 2, 'Harus menghasilkan 2 bulan (Okt & Nov)');
  assert.strictEqual(cloudResult.monthly_history[0].ym, '2026-10');
  assert.strictEqual(cloudResult.monthly_history[0].revenue, 35000000, 'Duplikat tgl 1 Okt wajib dideduplikasi (15jt + 20jt = 35jt)');
  assert.strictEqual(cloudResult.monthly_history[0].is_previous_month, true);
  assert.strictEqual(cloudResult.monthly_history[1].ym, '2026-11');
  assert.strictEqual(cloudResult.monthly_history[1].revenue, 700431592);
  assert.strictEqual(cloudResult.monthly_history[1].is_current_month, true);
  assert.strictEqual(cloudResult.monthly_history[1].is_partial, false);

  assert(cloudResult.monthly_comparison, 'monthly_comparison wajib tersedia');
  assert.strictEqual(cloudResult.monthly_comparison.delta_percent, 54.9);
  assert.strictEqual(cloudResult.monthly_comparison.mode, 'apple_to_apple');
  assert.strictEqual(cloudResult.monthly_comparison.duration_days, 30);
  console.log('  ✓ Agregasi cloud multi-bulan, deduplikasi harian, dan pembanding Apple-to-Apple terverifikasi');

  // 3. Uji kondisi tengah bulan (misal tgl 10 Des 2026): Des harus bertanda is_partial & dibandingkan apple-to-apple 10 hari Nov
  const midMonthRows = [
    // 1..10 Nov harian (total 100jt) + 11..30 Nov (total 200jt) -> total Nov 300jt
    ...Array.from({ length: 10 }, (_, idx) => ({
      snapshot_id: 200 + idx,
      period: 'today',
      operational_date_start: `2026-11-${String(idx + 1).padStart(2, '0')}`,
      operational_date_end: `2026-11-${String(idx + 1).padStart(2, '0')}`,
      summary_json: { paid_revenue: 10000000, paid_transactions: 10 }
    })),
    ...Array.from({ length: 20 }, (_, idx) => ({
      snapshot_id: 300 + idx,
      period: 'today',
      operational_date_start: `2026-11-${String(idx + 11).padStart(2, '0')}`,
      operational_date_end: `2026-11-${String(idx + 11).padStart(2, '0')}`,
      summary_json: { paid_revenue: 10000000, paid_transactions: 10 }
    })),
    // 1..10 Des berjalan (total 120jt -> naik +20% vs 100jt 10 hari pertama Nov)
    {
      snapshot_id: 400,
      period: 'thismonth',
      operational_date_start: '2026-12-01',
      operational_date_end: '2026-12-10',
      summary_json: { paid_revenue: 120000000, paid_transactions: 110 }
    }
  ];

  const midResult = aggregateCloudMonthlyHistoryFromRows(
    midMonthRows,
    '2026-12-10',
    null,
    'today',
    6
  );

  assert.strictEqual(midResult.monthly_history.length, 2);
  const decItem = midResult.monthly_history.find(m => m.ym === '2026-12');
  assert.strictEqual(decItem.is_partial, true, 'Desember tgl 10 wajib bertanda is_partial: true');
  assert.strictEqual(midResult.monthly_comparison.mode, 'apple_to_apple', 'Tengah bulan wajib otomatis hitung Apple-to-Apple');
  assert.strictEqual(midResult.monthly_comparison.duration_days, 10);
  assert.strictEqual(midResult.monthly_comparison.compare, 100000000, 'Pembanding harus 10 hari pertama Nov (100jt), bukan 300jt');
  assert.strictEqual(midResult.monthly_comparison.delta_percent, 20, '120jt vs 100jt harus +20%');
  console.log('  ✓ Logika tengah bulan (is_partial & Apple-to-Apple 10 hari vs 10 hari) terverifikasi');

  // 4. Uji jendela 12 bulan default & pembatasan maksimal 12 bulan (14 bulan -> 12 bulan terakhir)
  const win12 = getLastNMonthsWindow('2026-12-12');
  assert.strictEqual(win12.months.length, 12, 'Default jendela getLastNMonthsWindow wajib 12 bulan');
  assert.strictEqual(win12.months[0], '2026-01');
  assert.strictEqual(win12.months[11], '2026-12');

  const fourteenMonthsRows = [
    '2025-10', '2025-11', '2025-12',
    '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
    '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'
  ].map((ym, idx) => ({
    snapshot_id: 500 + idx,
    period: 'thismonth',
    operational_date_start: `${ym}-01`,
    operational_date_end: `${ym}-28`,
    summary_json: { paid_revenue: (idx + 1) * 50000000, paid_transactions: 50 }
  }));

  const cappedResult = aggregateCloudMonthlyHistoryFromRows(fourteenMonthsRows, '2026-11-30', null, 'thismonth');
  assert.strictEqual(cappedResult.monthly_history.length, 12, 'Riwayat bulanan wajib dibatasi maksimal 12 bulan terakhir');
  assert.strictEqual(cappedResult.monthly_history[0].ym, '2025-12');
  assert.strictEqual(cappedResult.monthly_history[11].ym, '2026-11');

  // Uji pewarisan monthly_history dari snapshot kasir lokal saat baris bulan lama tidak ada di cloud
  const inheritedResult = aggregateCloudMonthlyHistoryFromRows(
    [fourteenMonthsRows[13]],
    '2026-11-30',
    {
      summary: { paid_revenue: 700000000, paid_transactions: 400 },
      monthly_history: [
        { ym: '2026-08', revenue: 300000000, transactions: 250, room_hours: 600 },
        { ym: '2026-09', revenue: 350000000, transactions: 280, room_hours: 650 }
      ]
    },
    'thismonth'
  );
  assert.strictEqual(inheritedResult.monthly_history.length, 3, 'Bulan lama dari payload lokal wajib ikut tergabung');
  assert.strictEqual(inheritedResult.monthly_history[0].ym, '2026-08');
  console.log('  ✓ Pembatasan rolling 12 bulan terakhir, pewarisan data lokal, dan perlindungan retensi terverifikasi');

  // 4b. Uji perlindungan retensi period='thismonth'/'lastmonth' di ownerMirrorService.js
  const serviceSrc = fs.readFileSync(path.join(__dirname, '../src/services/ownerMirrorService.js'), 'utf8');
  assert(
    serviceSrc.includes("OWNER_MIRROR_MONTHLY_RETENTION_DAYS") &&
    serviceSrc.includes("COALESCE(period, '') NOT IN ('thismonth', 'lastmonth')") &&
    serviceSrc.includes('old_monthly_ranked'),
    'saveOwnerMirrorSnapshot wajib melindungi snapshot period=thismonth/lastmonth dari pembersihan 45 hari'
  );

  // 4c. Uji rentang tanggal operasional periode Bulan Lalu (lastmonth)
  const rangeNov = getOperationalDateRange('lastmonth', '', '', new Date('2026-12-12T19:00:00+07:00'));
  assert.deepStrictEqual(rangeNov, { startDate: '2026-11-01', endDate: '2026-11-30' }, 'Desember -> Bulan Lalu harus 1 s/d 30 Nov');
  const rangeDecPrevYear = getOperationalDateRange('lastmonth', '', '', new Date('2026-01-15T14:00:00+07:00'));
  assert.deepStrictEqual(rangeDecPrevYear, { startDate: '2025-12-01', endDate: '2025-12-31' }, 'Januari -> Bulan Lalu harus 1 s/d 31 Des tahun lalu');
  const rangeLeapFeb = getOperationalDateRange('last_month', '', '', new Date('2024-03-05T14:00:00+07:00'));
  assert.deepStrictEqual(rangeLeapFeb, { startDate: '2024-02-01', endDate: '2024-02-29' }, 'Maret 2024 -> Bulan Lalu harus 1 s/d 29 Feb (kabisat)');
  console.log('  ✓ Perhitungan rentang tanggal periode Bulan Lalu (rollover tahun & kabisat) terverifikasi');

  // 5. Uji UI di owner.html
  const ownerHtml = fs.readFileSync(path.join(__dirname, '../../owner.html'), 'utf8');
  assert(ownerHtml.includes('function formatMonthLabel'), 'owner.html wajib memiliki helper formatMonthLabel');
  assert(ownerHtml.includes('snapshot.monthly_history'), 'owner.html wajib membaca snapshot.monthly_history');
  assert(ownerHtml.includes('snapshot.monthly_comparison'), 'owner.html wajib membaca snapshot.monthly_comparison');
  assert(ownerHtml.includes('slice(-12)') && ownerHtml.includes('maks. 12 bulan'), 'owner.html wajib mendukung hingga 12 bulan terakhir');
  assert(ownerHtml.includes('monthly-many') && ownerHtml.includes('data-auto-scroll-end'), 'owner.html wajib mengaktifkan mode geser & auto-scroll akhir saat > 6 bulan di HP');
  assert(ownerHtml.includes('{ key: "lastmonth", label: "Bulan Lalu" }') && ownerHtml.includes('data-preset="lastmonth"'),
    'owner.html wajib memiliki tombol periode Bulan Lalu & pintasan custom Bulan Lalu');
  assert(ownerHtml.includes('overview-compare-badge'), 'owner.html wajib memuat styling & elemen .overview-compare-badge');
  assert(ownerHtml.includes("const compareTargetLabel") && ownerHtml.includes("vs ${safe(compareTargetLabel)}"),
    'owner.html wajib menampilkan label pembanding bulan secara dinamis (Bulan Lalu / bulan sebelumnya)');
  assert(ownerHtml.includes('month-current') && ownerHtml.includes('month-prev') && ownerHtml.includes('month-older'),
    'owner.html wajib memiliki hirarki warna batang bulanan (month-current, month-prev, month-older)');
  assert(ownerHtml.includes('overview-chart-legend'), 'owner.html wajib memuat legenda grafik bulanan');
  assert(!ownerHtml.includes('monthName.slice(0, 7)'), 'Bug pemotongan label 01-Nov- tidak boleh ada lagi');
  console.log('  ✓ Komponen UI grafik 12-bulan, tombol Bulan Lalu, scroll HP, & badge pembanding di owner.html terverifikasi');

  console.log('✅ SELURUH PENGUJIAN MULTI-BULAN & PEMBANDING BULAN LALU LULUS!\n');
}

runMonthlyComparisonTests();

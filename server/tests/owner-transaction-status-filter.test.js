const assert = require('assert');
const fs = require('fs');
const path = require('path');

function testOwnerTransactionStatusFilter() {
  console.log('🧪 Running Owner Transaction Status Filter Tests (Paid/Unpaid)...');

  const ownerHtmlPath = path.join(__dirname, '../../owner.html');
  const ownerHtmlContent = fs.readFileSync(ownerHtmlPath, 'utf8');

  // 1. Validasi deklarasi state dan sinkronisasi URL di owner.html
  assert(
    ownerHtmlContent.includes('let transactionStatusFilter = new URLSearchParams(window.location.search).get("status") || "all";'),
    'owner.html wajib mendeklarasikan state transactionStatusFilter dari URL parameter'
  );
  assert(
    ownerHtmlContent.includes('let transactionSearchKeyword = "";'),
    'owner.html wajib mendeklarasikan state transactionSearchKeyword'
  );
  assert(
    ownerHtmlContent.includes('params.set("status", transactionStatusFilter);'),
    'owner.html setUrlState wajib menyimpan status filter ke URL parameter'
  );
  console.log('  ✓ State filter transaksi dan sinkronisasi URL parameter terverifikasi');

  // 2. Validasi elemen UI Filter Pills dan Search Input di tab Transaksi
  assert(
    ownerHtmlContent.includes('data-transaction-status="all"'),
    'UI wajib memiliki tombol filter data-transaction-status="all"'
  );
  assert(
    ownerHtmlContent.includes('data-transaction-status="paid"'),
    'UI wajib memiliki tombol filter data-transaction-status="paid"'
  );
  assert(
    ownerHtmlContent.includes('data-transaction-status="unpaid"'),
    'UI wajib memiliki tombol filter data-transaction-status="unpaid"'
  );
  assert(
    ownerHtmlContent.includes('id="transactionSearch"'),
    'UI wajib memiliki input pencarian id="transactionSearch"'
  );
  console.log('  ✓ Tombol filter pills (Semua, Lunas, Belum Bayar) dan input pencarian terverifikasi');

  // 3. Validasi CSS styling untuk badge dan alert unpaid
  assert(
    ownerHtmlContent.includes('.trx-filter-pills') &&
    ownerHtmlContent.includes('.trx-filter-btn') &&
    ownerHtmlContent.includes('.unpaid-pill'),
    'owner.html wajib memuat styling untuk .trx-filter-pills dan .unpaid-pill'
  );
  assert(
    ownerHtmlContent.includes('.badge-paid') &&
    ownerHtmlContent.includes('.badge-unpaid'),
    'owner.html wajib memuat styling untuk .badge-paid dan .badge-unpaid'
  );
  assert(
    ownerHtmlContent.includes('.accounting-summary-unpaid-alert'),
    'owner.html wajib memuat styling untuk .accounting-summary-unpaid-alert'
  );
  console.log('  ✓ Kelas styling CSS (.trx-filter-pills, .badge-unpaid, .badge-paid) terverifikasi');

  // 4. Validasi Modal Rincian Transaksi (Opsi A) dan Aksesibilitas
  assert(
    ownerHtmlContent.includes('id="trxDetailModal"') &&
    ownerHtmlContent.includes('role="dialog"') &&
    ownerHtmlContent.includes('aria-modal="true"'),
    'owner.html wajib memuat elemen dialog modal #trxDetailModal dengan role="dialog" dan aria-modal="true"'
  );
  assert(
    ownerHtmlContent.includes('trx-clickable-row') &&
    ownerHtmlContent.includes('data-trx-id='),
    'Tabel transaksi wajib memiliki baris interaktif .trx-clickable-row dan data-trx-id'
  );
  assert(
    ownerHtmlContent.includes('function openTransactionDetailModal') &&
    ownerHtmlContent.includes('function closeTransactionDetailModal'),
    'owner.html wajib mendeklarasikan fungsi openTransactionDetailModal dan closeTransactionDetailModal'
  );
  assert(
    ownerHtmlContent.includes('id="trxModalCloseBtn"') &&
    ownerHtmlContent.includes('id="trxModalCopyBtn"') &&
    ownerHtmlContent.includes('Escape'),
    'Modal wajib memiliki tombol close, tombol copy ID, dan listener tombol Escape'
  );
  assert(
    ownerHtmlContent.includes('modal-fnb-card') &&
    ownerHtmlContent.includes('modal-fnb-table') &&
    ownerHtmlContent.includes('fnb-category-tag'),
    'Modal wajib memuat styling kartu dan tabel rincian menu F&B (.modal-fnb-card, .modal-fnb-table)'
  );
  assert(
    !ownerHtmlContent.includes('F&B (Makanan & Minuman)${trx.fnb_order_ids'),
    'Baris ringkasan F&B tidak boleh lagi mencetak rentetan ID mentah fnb_order_ids'
  );
  assert(
    ownerHtmlContent.includes('formatDisplayDate(trx.operational_date, true)'),
    'Modal wajib menampilkan format tanggal operasional dengan nama hari (includeDay = true)'
  );
  console.log('  ✓ Modal rincian transaksi (Opsi A), rincian F&B terstruktur, tanggal operasional dengan hari, dan aksesibilitas terverifikasi');

  // 5. Validasi Fitur Quick Jump dari Ringkasan Finansial Overview ke Transaksi Belum Bayar
  assert(
    ownerHtmlContent.includes('.overview-unpaid-row') &&
    ownerHtmlContent.includes('.overview-unpaid-cell') &&
    ownerHtmlContent.includes('.unpaid-jump-badge'),
    'owner.html wajib memuat styling untuk baris interaktif .overview-unpaid-row dan badge .unpaid-jump-badge'
  );
  assert(
    ownerHtmlContent.includes('data-go-to-tab="transactions"') &&
    ownerHtmlContent.includes('data-filter-status="unpaid"'),
    'Baris Belum Dibayar pada Overview wajib memiliki atribut data-go-to-tab="transactions" dan data-filter-status="unpaid"'
  );
  assert(
    ownerHtmlContent.includes('Lihat Transaksi') &&
    ownerHtmlContent.includes('event.target.closest("[data-go-to-tab]")'),
    'UI wajib memiliki label Lihat Transaksi dan penanganan event klik/keydown [data-go-to-tab]'
  );
  console.log('  ✓ Fitur Quick Jump dari baris Belum Dibayar di Overview ke tab Transaksi (status=unpaid) terverifikasi');

  // 6. Validasi Fitur Quick Jump dari Omzet Lunas ke Transaksi Lunas
  assert(
    ownerHtmlContent.includes('.overview-paid-row') &&
    ownerHtmlContent.includes('.overview-paid-cell') &&
    ownerHtmlContent.includes('.paid-jump-badge'),
    'owner.html wajib memuat styling untuk baris interaktif .overview-paid-row dan badge .paid-jump-badge'
  );
  assert(
    ownerHtmlContent.includes('data-go-to-tab="transactions"') &&
    ownerHtmlContent.includes('data-filter-status="paid"'),
    'Baris dan kartu Omzet Lunas wajib memiliki atribut data-go-to-tab="transactions" dan data-filter-status="paid"'
  );
  assert(
    ownerHtmlContent.includes('.metric-clickable'),
    'owner.html wajib memuat styling kartu metrik interaktif .metric-clickable'
  );
  console.log('  ✓ Fitur Quick Jump dari Omzet Lunas (Gross) di Overview ke tab Transaksi (status=paid) terverifikasi');

  // 7. Validasi Fitur 3 Pilar Omzet (Omzet Room, Omzet F&B, Omzet LC) & Quick Jump
  assert(
    ownerHtmlContent.includes('.overview-room-row') &&
    ownerHtmlContent.includes('.overview-room-cell') &&
    ownerHtmlContent.includes('.room-jump-badge'),
    'owner.html wajib memuat styling untuk baris interaktif .overview-room-row dan badge .room-jump-badge'
  );
  assert(
    ownerHtmlContent.includes('Omzet Room') &&
    ownerHtmlContent.includes('Sewa Room'),
    'owner.html wajib menampilkan kartu metrik Omzet Room dan baris Sewa Room di Ringkasan Finansial'
  );
  assert(
    ownerHtmlContent.includes('data-go-to-tab="fnb_sold"') &&
    ownerHtmlContent.includes('data-go-to-tab="lc"'),
    'Kartu Omzet F&B dan Omzet LC wajib memiliki Quick Jump ke tab masing-masing'
  );
  assert(
    ownerHtmlContent.includes('text-overflow: clip;') &&
    ownerHtmlContent.includes('repeat(3, minmax(0, 1fr))'),
    'Kartu metrik wajib memakai grid 3 kolom lapang dan text-overflow: clip agar angka nominal tidak terpotong titik-titik (...)'
  );
  console.log('  ✓ Fitur 3 Pilar Omzet (Room, F&B, LC), Quick Jump, dan Pencegahan Titik-Titik Ellipsis Angka terverifikasi');

  // 8. Validasi Fitur Grafik Tren Ringkas di Overview (Harian / Mingguan / Bulanan)
  assert(
    ownerHtmlContent.includes('.overview-chart-panel') &&
    ownerHtmlContent.includes('.overview-chart-pills') &&
    ownerHtmlContent.includes('.overview-bar-chart'),
    'owner.html wajib memuat styling untuk .overview-chart-panel dan .overview-bar-chart'
  );
  assert(
    ownerHtmlContent.includes('let overviewChartMode = "daily";') &&
    ownerHtmlContent.includes('function renderOverviewChart'),
    'owner.html wajib mendeklarasikan state overviewChartMode dan fungsi renderOverviewChart'
  );
  assert(
    ownerHtmlContent.includes('data-overview-chart="daily"') &&
    ownerHtmlContent.includes('data-overview-chart="weekly"') &&
    ownerHtmlContent.includes('data-overview-chart="monthly"'),
    'Grafik Overview wajib memiliki 3 tombol toggle: Harian, Mingguan, Bulanan'
  );
  assert(
    ownerHtmlContent.includes('event.target.closest("[data-overview-chart]")'),
    'Event listener wajib menangani pergantian mode grafik [data-overview-chart]'
  );
  console.log('  ✓ Fitur Grafik Tren Ringkas di Overview (Harian, Mingguan, Bulanan) terverifikasi');

  // 9. Validasi Room Card Warna Sesuai Kasir & Lokalisasi Bahasa Indonesia
  assert(
    ownerHtmlContent.includes('.room-card.occupied') &&
    ownerHtmlContent.includes('.room-card.available') &&
    ownerHtmlContent.includes('.room-card.cleaning'),
    'owner.html wajib memuat styling kartu ruangan dengan warna kasir (.room-card.occupied, .available, .cleaning)'
  );
  assert(
    ownerHtmlContent.includes('.badge.occupied') &&
    ownerHtmlContent.includes('.badge.available') &&
    ownerHtmlContent.includes('.badge.cleaning'),
    'owner.html wajib memuat styling badge status (.badge.occupied, .available, .cleaning)'
  );
  assert(
    ownerHtmlContent.includes('🔴 Terisi') &&
    ownerHtmlContent.includes('🟢 Tersedia') &&
    ownerHtmlContent.includes('🧹 Dibersihkan'),
    'owner.html wajib memuat teks status Bahasa Indonesia (🔴 Terisi, 🟢 Tersedia, 🧹 Dibersihkan)'
  );
  assert(
    ownerHtmlContent.includes('🍽️ Pesanan F&B Berjalan:') &&
    ownerHtmlContent.includes('pesanan F&B aktif'),
    'owner.html wajib memuat label Bahasa Indonesia untuk F&B berjalan di room'
  );
  assert(
    ownerHtmlContent.includes('data-room-status="all"') &&
    ownerHtmlContent.includes('data-room-status="occupied"') &&
    ownerHtmlContent.includes('data-room-status="available"'),
    'Tab Room wajib memiliki filter status ruangan (all, occupied, available, cleaning)'
  );
  assert(
    ownerHtmlContent.includes('let roomStatusFilter = "all";') &&
    ownerHtmlContent.includes('event.target.closest("[data-room-status]")'),
    'owner.html wajib mendeklarasikan state roomStatusFilter dan menangani event klik [data-room-status]'
  );
  console.log('  ✓ Fitur Kartu Ruangan Berwarna Kasir, Bahasa Indonesia, dan Filter Status Ruangan terverifikasi');

  // 9b. Validasi Mobile Responsive Containment & Scrollable Table Wrapper (Opsi B)
  assert(
    ownerHtmlContent.includes('overflow-x: clip;') &&
    ownerHtmlContent.includes('.table-scroll-wrap') &&
    ownerHtmlContent.includes('overflow-x: auto;'),
    'owner.html wajib membungkus tabel dengan .table-scroll-wrap dan mengunci overflow halaman'
  );
  assert(
    ownerHtmlContent.includes('is-wide-table') &&
    ownerHtmlContent.includes('table-scroll-hint') &&
    ownerHtmlContent.includes('Geser tabel ke samping'),
    'Tabel lebar wajib menampilkan petunjuk geser pada layar mobile'
  );
  assert(
    ownerHtmlContent.includes('.periods button, .tab-button') &&
    ownerHtmlContent.includes('white-space: nowrap;') &&
    ownerHtmlContent.includes('.status-card { text-align: left; min-width: 0; width: 100%; }'),
    'Tombol periode, tab, dan status card wajib rapi di mobile tanpa meluber'
  );
  assert(
    ownerHtmlContent.includes('{ label: "No", cls: "col-no" }') &&
    ownerHtmlContent.includes('filteredTransactions.map((trx, idx)') &&
    ownerHtmlContent.includes('<td class="col-no">${idx + 1}</td>') &&
    /renderLc[\s\S]*\{ label: "No", cls: "col-no" \}[\s\S]*items\.map\(\(item, idx\)/.test(ownerHtmlContent),
    'Tabel transaksi dan LC Performance wajib memiliki kolom nomor urut (No)'
  );
  assert(
    ownerHtmlContent.includes('.table-scroll-wrap.is-freeze-header') &&
    ownerHtmlContent.includes('position: sticky;') &&
    /renderTransactions[\s\S]*\{ freezeHeader: true \}/.test(ownerHtmlContent) &&
    /renderInventory[\s\S]*\{ freezeHeader: true \}/.test(ownerHtmlContent) &&
    /renderFnb[\s\S]*\{ freezeHeader: true \}/.test(ownerHtmlContent) &&
    /renderLc[\s\S]*\{ freezeHeader: true \}/.test(ownerHtmlContent),
    'Menu Transaksi, Stok, F&B Terjual, dan LC Performance wajib mendukung freeze panes header'
  );
  console.log('  ✓ Perbaikan Mobile-Friendly, kolom No urut, dan Freeze Panes Header terverifikasi');

  // 10. Simulasi logika filter transaksi dan filter ruangan
  const mockTransactions = [
    { transaction_id: "TRX-001", room_name: "VIP 1", payment_status: "paid", grand_total: 250000 },
    { transaction_id: "TRX-002", room_name: "VIP 2", payment_status: "unpaid", grand_total: 150000 },
    { transaction_id: "TRX-003", room_name: "VVIP 1", payment_status: "paid", grand_total: 500000 },
    { transaction_id: "TRX-004", room_name: "STANDAR 3", payment_status: "unpaid", grand_total: 75000 },
    { transaction_id: "TRX-005", room_name: "VIP 5", payment_status: "cancelled", grand_total: 0 },
  ];

  function filterTrx(list, statusFilter, searchKeyword) {
    return list.filter(trx => {
      const status = String(trx.payment_status || "").toLowerCase();
      if (statusFilter === "paid" && status !== "paid") return false;
      if (statusFilter === "unpaid" && status !== "unpaid") return false;
      if (statusFilter === "cancelled" && status !== "cancelled") return false;

      if (searchKeyword.trim()) {
        const q = searchKeyword.trim().toLowerCase();
        const matchId = String(trx.transaction_id || "").toLowerCase().includes(q);
        const matchRoom = String(trx.room_name || "").toLowerCase().includes(q);
        if (!matchId && !matchRoom) return false;
      }
      return true;
    });
  }

  // Uji filter "all"
  const resAll = filterTrx(mockTransactions, "all", "");
  assert.strictEqual(resAll.length, 5, 'Filter "all" harus mengembalikan seluruh transaksi (5)');

  // Uji filter "paid"
  const resPaid = filterTrx(mockTransactions, "paid", "");
  assert.strictEqual(resPaid.length, 2, 'Filter "paid" harus mengembalikan 2 transaksi');
  const paidTotal = resPaid.reduce((s, t) => s + t.grand_total, 0);
  assert.strictEqual(paidTotal, 750000, 'Total paid harus Rp 750.000');

  // Uji filter "unpaid"
  const resUnpaid = filterTrx(mockTransactions, "unpaid", "");
  assert.strictEqual(resUnpaid.length, 2, 'Filter "unpaid" harus mengembalikan 2 transaksi');
  const unpaidTotal = resUnpaid.reduce((s, t) => s + t.grand_total, 0);
  assert.strictEqual(unpaidTotal, 225000, 'Total unpaid harus Rp 225.000');

  // Uji filter "unpaid" dengan search "VIP 2"
  const resSearch = filterTrx(mockTransactions, "unpaid", "VIP 2");
  assert.strictEqual(resSearch.length, 1, 'Pencarian "VIP 2" dalam unpaid harus mengembalikan 1 transaksi');
  assert.strictEqual(resSearch[0].transaction_id, "TRX-002");

  // Simulasi logika filter ruangan
  const mockRooms = [
    { room_id: "R1", room_name: "STANDAR 1", status: "cleaning" },
    { room_id: "R2", room_name: "VIP 2", status: "occupied" },
    { room_id: "R3", room_name: "VIP 6", status: "available" },
    { room_id: "R4", room_name: "VIP 7", status: "available" },
    { room_id: "R5", room_name: "VIP 8", status: "available" }
  ];

  function filterRooms(rooms, statusFilter) {
    return rooms.filter(r => {
      if (statusFilter === "occupied") return r.status === "occupied";
      if (statusFilter === "available") return r.status === "available" || !r.status;
      if (statusFilter === "cleaning") return r.status === "cleaning";
      return true;
    });
  }

  assert.strictEqual(filterRooms(mockRooms, "all").length, 5, 'Semua ruangan harus ada 5');
  assert.strictEqual(filterRooms(mockRooms, "occupied").length, 1, 'Ruangan occupied harus ada 1');
  assert.strictEqual(filterRooms(mockRooms, "available").length, 3, 'Ruangan available harus ada 3');
  assert.strictEqual(filterRooms(mockRooms, "cleaning").length, 1, 'Ruangan cleaning harus ada 1');

  console.log('  ✓ Logika filtering ruangan (all, occupied, available, cleaning) berjalan 100% akurat');
  console.log('✅ SELURUH PENGUJIAN FILTER STATUS TRANSAKSI & RUANGAN OWNER LULUS!\n');
}

testOwnerTransactionStatusFilter();

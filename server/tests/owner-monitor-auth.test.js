const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

process.env.OWNER_MIRROR_MODE = 'cloud';
process.env.OWNER_MIRROR_TOKEN = 'TEST-MIRROR-TOKEN-2026';

const db = require('../src/db');
const apiRoutes = require('../src/routes/api');

async function requestJson(baseUrl, pathname, { method = 'GET', headers = {}, body = null } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON from ${pathname} (${res.status}): ${text}`);
  }
  const setCookie = res.headers.get('set-cookie') || '';
  return { status: res.status, json, setCookie };
}

function extractCookiePair(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0].trim();
}

async function runTests() {
  console.log('🧪 Running Owner Monitor Auth & Role Filtering Tests...');

  const originalQuery = db.query;

  const samplePayload = {
    mirror_version: 'owner-mirror-snapshot-v1',
    period: 'today',
    operational_date_start: '2026-12-14',
    operational_date_end: '2026-12-14',
    summary: {
      paid_revenue: 1500000,
      paid_transactions: 2,
      total_room_revenue: 500000,
      total_fnb_revenue: 400000,
      total_lc_revenue: 600000,
      total_sales_commission: 0,
      net_paid_revenue: 1500000,
      occupied_rooms: 1,
      available_rooms: 8,
      cleaning_rooms: 0
    },
    rooms: [
      { room_id: 'VIP-2', room_name: 'VIP 2', status: 'occupied', rate_per_hour: 120000, open_fnb_total: 150000, open_fnb_count: 1 }
    ],
    transactions: [
      { transaction_id: 'TRX-001', room_name: 'VIP 2', room_total: 300000, fnb_total: 400000, lc_total: 600000, grand_total: 1300000, payment_status: 'paid' },
      { transaction_id: 'TRX-002', room_name: 'VIP 3', room_total: 200000, fnb_total: 0, lc_total: 0, grand_total: 200000, payment_status: 'paid' }
    ],
    cashier_closings: [
      { closing_id: 'CLS-001', cashier_name: 'Kasir Malam', paid_revenue: 1500000 }
    ],
    fnb_sold_summary: {
      total_qty: 5,
      total_revenue: 400000,
      items: [{ menu_id: 'M-1', menu_name: 'Beer Bintang', quantity: 5, subtotal: 400000 }]
    },
    fnb_sold_items: [{ menu_id: 'M-1', menu_name: 'Beer Bintang', quantity: 5, subtotal: 400000 }],
    fnb_physical_consumption: [{ stock_id: 'INV-1', item_name: 'Beer Bintang', total_qty: 5 }],
    inventory_summary: { total_items: 1, safe_items: 1, low_items: 0, negative_items: 0, categories: ['Beer'] },
    inventory_items: [{ stock_id: 'INV-1', item_name: 'Beer Bintang', stock_qty: 24, unit: 'botol', selling_price: 80000 }],
    lc_performance: {
      active_lc_count: 2,
      total_sessions: 2,
      total_duration_minutes: 180,
      total_fee: 600000,
      items: [{ lc_id: 'LC-1', lc_name: 'Risa', rooms: ['VIP 2'], session_count: 2, total_duration_minutes: 180, total_fee: 600000 }]
    },
    analytics: {
      kpi: { totalRevenue: 1500000 },
      dailyTrend: [{ date: '2026-12-14', currentRevenue: 1500000 }]
    }
  };

  db.query = async (sql) => {
    const text = String(sql);
    if (text.includes('FROM owner_mirror_snapshots') && text.includes('CASE WHEN period = $2')) {
      return {
        rowCount: 1,
        rows: [{
          snapshot_id: 1001,
          source_id: 'happy-song-local',
          period: 'today',
          operational_date_start: '2026-12-14',
          operational_date_end: '2026-12-14',
          received_at: new Date('2026-12-14T06:00:00Z'),
          payload_json: JSON.parse(JSON.stringify(samplePayload))
        }]
      };
    }
    if (text.includes('FROM rooms')) {
      return { rowCount: 1, rows: [{ room_id: 'VIP-2', room_name: 'VIP 2', rate_per_hour: 120000 }] };
    }
    if (text.includes('FROM transactions')) {
      return {
        rowCount: 1,
        rows: [{
          trx_count: 2,
          total_revenue: 1500000,
          room_revenue: 500000,
          fnb_revenue: 400000,
          lc_revenue: 600000,
          total_room_minutes: 180,
          total_discounts: 0,
          total_cash: 1500000,
          total_transfer: 0,
          extended_sessions_count: 0,
          lc_sessions_count: 2
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  };

  const app = express();
  app.use(express.json());
  app.use('/', apiRoutes);

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Session check while logged out
    const sessOut = await requestJson(baseUrl, '/exec?action=getOwnerMonitorSession');
    assert.strictEqual(sessOut.status, 200);
    assert.strictEqual(sessOut.json.authenticated, false);
    assert.strictEqual(sessOut.json.user, null);
    assert.ok(!JSON.stringify(sessOut.json).includes('Happy31072026'), 'Password Owner tidak boleh bocor ke publik');
    assert.ok(!JSON.stringify(sessOut.json).includes('Mamih31072026'), 'Password Mamih tidak boleh bocor ke publik');
    console.log('  ✓ Sesi awal belum login aman & tidak membocorkan password');

    // 2. Snapshot & analytics blocked without login
    const unauthSnap = await requestJson(baseUrl, '/exec?action=getOwnerMirrorSnapshot&period=today');
    assert.strictEqual(unauthSnap.status, 401);
    assert.strictEqual(unauthSnap.json.code, 'MONITOR_AUTH_REQUIRED');

    const unauthAnalytics = await requestJson(baseUrl, '/exec?action=getOperationalAnalytics&period=today&monitor_auth=1');
    assert.strictEqual(unauthAnalytics.status, 401);
    assert.strictEqual(unauthAnalytics.json.code, 'MONITOR_AUTH_REQUIRED');
    console.log('  ✓ Endpoint snapshot & analisa menolak akses tanpa login (401)');

    // 3. Cross-role / wrong password rejected
    const wrongPass = await requestJson(baseUrl, '/exec', {
      method: 'POST',
      body: { action: 'loginOwnerMonitor', role: 'mamih', password: 'Happy31072026' }
    });
    assert.strictEqual(wrongPass.status, 401);
    assert.strictEqual(wrongPass.json.code, 'INVALID_CREDENTIALS');
    console.log('  ✓ Password silang antar akun ditolak (401)');

    // 4. Mamih login succeeds and receives HttpOnly cookie
    const mamihLogin = await requestJson(baseUrl, '/exec', {
      method: 'POST',
      body: { action: 'loginOwnerMonitor', role: 'mamih', password: 'Mamih31072026', remember_me: true }
    });
    assert.strictEqual(mamihLogin.status, 200);
    assert.strictEqual(mamihLogin.json.authenticated, true);
    assert.strictEqual(mamihLogin.json.user.role, 'mamih');
    assert.strictEqual(mamihLogin.json.user.default_tab, 'rooms');
    assert.deepStrictEqual(mamihLogin.json.user.allowed_tabs, ['rooms', 'lc']);
    assert.ok(mamihLogin.setCookie.includes('hs_monitor_session='), 'Cookie sesi wajib diset');
    assert.ok(mamihLogin.setCookie.includes('HttpOnly'), 'Cookie sesi wajib HttpOnly');
    const mamihCookie = extractCookiePair(mamihLogin.setCookie);
    console.log('  ✓ Login Mamih berhasil & menerbitkan HttpOnly session cookie');

    // 5. Mamih snapshot is strictly scoped (no transactions/closings/inventory/analytics/fnb lists)
    const mamihSnap = await requestJson(baseUrl, '/exec?action=getOwnerMirrorSnapshot&period=today', {
      headers: { Cookie: mamihCookie }
    });
    assert.strictEqual(mamihSnap.status, 200);
    assert.strictEqual(mamihSnap.json.access_role, 'mamih');
    assert.strictEqual(mamihSnap.json.rooms.length, 1);
    assert.strictEqual(mamihSnap.json.lc_performance.total_fee, 600000);
    assert.strictEqual(mamihSnap.json.summary.paid_revenue, 1500000, 'Kartu omzet tetap dikirim untuk Mamih');
    assert.strictEqual(mamihSnap.json.summary.room_sessions_count, 2, 'Ringkasan jumlah sesi room tetap akurat');
    assert.strictEqual(mamihSnap.json.summary.fnb_sold_qty, 5, 'Ringkasan qty F&B tetap akurat');
    assert.strictEqual(mamihSnap.json.transactions.length, 0, 'Daftar transaksi wajib kosong untuk Mamih');
    assert.strictEqual(mamihSnap.json.cashier_closings.length, 0, 'Closing kasir wajib kosong untuk Mamih');
    assert.strictEqual(mamihSnap.json.inventory_items, undefined, 'Stok inventori wajib disaring untuk Mamih');
    assert.strictEqual(mamihSnap.json.fnb_sold_items, undefined, 'Detail F&B terjual wajib disaring untuk Mamih');
    assert.strictEqual(mamihSnap.json.analytics, undefined, 'Data analisa wajib disaring untuk Mamih');

    // 6. Mamih blocked from getOperationalAnalytics (403)
    const mamihAnalytics = await requestJson(baseUrl, '/exec?action=getOperationalAnalytics&period=today&monitor_auth=1', {
      headers: { Cookie: mamihCookie }
    });
    assert.strictEqual(mamihAnalytics.status, 403);
    assert.strictEqual(mamihAnalytics.json.code, 'MONITOR_FORBIDDEN');
    console.log('  ✓ Akses Mamih tersaring di API: hanya Room, LC Performance & ringkasan omzet; Analisa/Transaksi/Stok/Closing diblokir');

    // 7. Logout clears session
    const logoutRes = await requestJson(baseUrl, '/exec', {
      method: 'POST',
      headers: { Cookie: mamihCookie },
      body: { action: 'logoutOwnerMonitor' }
    });
    assert.strictEqual(logoutRes.status, 200);
    assert.strictEqual(logoutRes.json.authenticated, false);
    assert.ok(logoutRes.setCookie.includes('Max-Age=0'), 'Logout wajib menghapus cookie');
    console.log('  ✓ Logout membersihkan cookie sesi');

    // 8. Owner login grants full snapshot & analytics access
    const ownerLogin = await requestJson(baseUrl, '/exec', {
      method: 'POST',
      body: { action: 'loginOwnerMonitor', role: 'owner', password: 'Happy31072026' }
    });
    assert.strictEqual(ownerLogin.status, 200);
    assert.strictEqual(ownerLogin.json.user.role, 'owner');
    assert.strictEqual(ownerLogin.json.user.default_tab, 'overview');
    assert.strictEqual(ownerLogin.json.user.allowed_tabs.length, 8);
    const ownerCookie = extractCookiePair(ownerLogin.setCookie);

    const ownerSnap = await requestJson(baseUrl, '/exec?action=getOwnerMirrorSnapshot&period=today', {
      headers: { Cookie: ownerCookie }
    });
    assert.strictEqual(ownerSnap.status, 200);
    assert.strictEqual(ownerSnap.json.access_role, 'owner');
    assert.strictEqual(ownerSnap.json.transactions.length, 2);
    assert.strictEqual(ownerSnap.json.cashier_closings.length, 1);
    assert.strictEqual(ownerSnap.json.inventory_items.length, 1);
    assert.ok(ownerSnap.json.analytics);

    const ownerAnalytics = await requestJson(baseUrl, '/exec?action=getOperationalAnalytics&period=today&monitor_auth=1', {
      headers: { Cookie: ownerCookie }
    });
    assert.strictEqual(ownerAnalytics.status, 200);
    assert.strictEqual(ownerAnalytics.json.ok, true);
    console.log('  ✓ Login Owner mendapat akses penuh seluruh 8 tab, transaksi, stok, closing & analisa');

    // 9. Machine Bearer token bypass for sync scripts
    const bearerSnap = await requestJson(baseUrl, '/exec?action=getOwnerMirrorSnapshot&period=today', {
      headers: { Authorization: 'Bearer TEST-MIRROR-TOKEN-2026' }
    });
    assert.strictEqual(bearerSnap.status, 200);
    assert.strictEqual(bearerSnap.json.access_role, 'owner');
    console.log('  ✓ Token sinkronisasi server (Bearer OWNER_MIRROR_TOKEN) tetap berfungsi');

    // 10. UI & antislop HTML assertions on owner.html
    const html = fs.readFileSync(path.join(__dirname, '../../owner.html'), 'utf8');
    assert.ok(html.includes('id="loginRoleSelect"'), 'Dropdown pilihan akun wajib ada');
    assert.ok(html.includes('<option value="owner">Owner (Akses Penuh)</option>'));
    assert.ok(html.includes('<option value="mamih">Mamih (Koordinator LC)</option>'));
    assert.ok(html.includes('id="loginPasswordInput"') && html.includes('autocomplete="current-password"'));
    assert.ok(html.includes('id="togglePasswordBtn"'));
    assert.ok(html.includes('id="logoutButton"'));
    assert.ok(!html.includes('—'), 'owner.html bebas dari karakter em dash (R-02)');
    console.log('  ✓ Struktur login UI, dropdown Owner/Mamih, aksesibilitas & bebas em-dash terverifikasi');

    console.log('✅ ALL Owner Monitor Auth & Role Tests PASSED!');
  } finally {
    db.query = originalQuery;
    await new Promise(resolve => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

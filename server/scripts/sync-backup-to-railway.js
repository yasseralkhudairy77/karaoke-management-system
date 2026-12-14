/**
 * sync-backup-to-railway.js
 * Membaca data riil dari berkas backup JSON kasir dan meng-enrich snapshot di Railway cloud.
 */

const fs = require('fs');
const path = require('path');

const BACKUP_FILE = path.join(process.env.USERPROFILE, 'Downloads', 'happy_song_backup_2026-11-28T15-18-30.json');
const CLOUD_URL = 'https://karaoke-management-system-production.up.railway.app/exec';
const OWNER_TOKEN = 'HS-MIRROR-2026-RAHASIA';
const SOURCE_ID = 'happy-song-local';

async function main() {
  console.log('🚀 Memulai pengayaan data dari berkas backup kasir ke Railway cloud...');
  
  if (!fs.existsSync(BACKUP_FILE)) {
    throw new Error(`Berkas backup tidak ditemukan di: ${BACKUP_FILE}`);
  }

  console.log('📦 Membaca berkas backup kasir (~32MB)...');
  const backupRaw = fs.readFileSync(BACKUP_FILE, 'utf8');
  const backup = JSON.parse(backupRaw);
  console.log(`✓ Berkas backup dimuat. Total records: ${backup.total_records}`);

  const backupTrxList = backup.data.transactions || [];
  const backupFnbItems = backup.data.fnb_order_items || [];
  const backupLcLogs = backup.data.lc_work_logs || [];

  // Buat index fnb_order_items berdasarkan order_id
  const fnbItemsByOrderId = new Map();
  for (const item of backupFnbItems) {
    if (!item.order_id) continue;
    if (!fnbItemsByOrderId.has(item.order_id)) {
      fnbItemsByOrderId.set(item.order_id, []);
    }
    fnbItemsByOrderId.get(item.order_id).push(item);
  }
  console.log(`✓ Terindeks ${fnbItemsByOrderId.size} order F&B`);

  // Buat index lc_work_logs berdasarkan closed_transaction_id dan session_id
  const lcLogsByTrxId = new Map();
  const lcLogsBySessionId = new Map();
  for (const log of backupLcLogs) {
    if (log.closed_transaction_id) {
      if (!lcLogsByTrxId.has(log.closed_transaction_id)) {
        lcLogsByTrxId.set(log.closed_transaction_id, []);
      }
      lcLogsByTrxId.get(log.closed_transaction_id).push(log);
    }
    if (log.session_id) {
      if (!lcLogsBySessionId.has(log.session_id)) {
        lcLogsBySessionId.set(log.session_id, []);
      }
      lcLogsBySessionId.get(log.session_id).push(log);
    }
  }
  console.log(`✓ Terindeks log kerja LC`);

  // Periode yang akan diperkaya di cloud: thismonth, today, yesterday, 7days
  const periodsToSync = ['thismonth', 'today', 'yesterday', '7days'];

  for (const period of periodsToSync) {
    console.log(`\n--------------------------------------------------`);
    console.log(`🔍 Mengambil snapshot cloud aktif untuk period="${period}"...`);
    const getRes = await fetch(`${CLOUD_URL}?action=getOwnerMirrorSnapshot&period=${period}`, {
      headers: {
        'Authorization': `Bearer ${OWNER_TOKEN}`
      }
    });
    if (!getRes.ok) {
      console.warn(`Gagal mengambil snapshot untuk period=${period}: HTTP ${getRes.status}`);
      continue;
    }
    const getData = await getRes.json();
    if (!getData.ok) {
      console.warn(`Snapshot API error untuk period=${period}:`, getData.error);
      continue;
    }

    const snapshot = getData.snapshot || getData.data || getData;
    if (!snapshot || !Array.isArray(snapshot.transactions)) {
      console.warn(`Snapshot tidak memiliki array transactions untuk period=${period}`);
      continue;
    }

    console.log(`  Ditemukan ${snapshot.transactions.length} transaksi di cloud snapshot.`);

    let enrichedFnbCount = 0;
    let enrichedLcCount = 0;

    for (const trx of snapshot.transactions) {
      const trxId = trx.transaction_id;
      if (!trxId) continue;

      // 1. Ekstrak F&B items
      const rawOrderIds = (trx.fnb_order_ids || '').split(',').map(s => s.trim()).filter(Boolean);
      if (rawOrderIds.length > 0) {
        const consolidated = new Map();
        for (const orderId of rawOrderIds) {
          const items = fnbItemsByOrderId.get(orderId) || [];
          for (const it of items) {
            const key = it.menu_id || it.menu_name;
            const existing = consolidated.get(key);
            const qty = Number(it.quantity || it.qty || 1);
            const subtotal = Number(it.subtotal || (Number(it.price || 0) * qty));
            if (existing) {
              existing.quantity += qty;
              existing.subtotal += subtotal;
            } else {
              consolidated.set(key, {
                menu_id: it.menu_id || '',
                menu_name: it.menu_name || it.item_name || '',
                category: it.category || 'General',
                quantity: qty,
                price: Number(it.price || 0),
                subtotal: subtotal
              });
            }
          }
        }

        if (consolidated.size > 0) {
          trx.fnb_items = Array.from(consolidated.values()).sort((a, b) => b.subtotal - a.subtotal);
          enrichedFnbCount++;
        }
      }

      // 2. Ekstrak LC details
      let foundLc = lcLogsByTrxId.get(trxId) || [];
      if (foundLc.length === 0 && Array.isArray(trx.room_journey_json)) {
        for (const segment of trx.room_journey_json) {
          if (segment.session_id && lcLogsBySessionId.has(segment.session_id)) {
            const sLogs = lcLogsBySessionId.get(segment.session_id);
            for (const l of sLogs) {
              if (!foundLc.some(x => x.log_id === l.log_id)) {
                foundLc.push(l);
              }
            }
          }
        }
      }

      if (foundLc.length > 0) {
        trx.lc_details = foundLc.map(l => ({
          lc_id: l.lc_id || '',
          lc_name: l.lc_name || '',
          duration_minutes: Number(l.duration_minutes || 0),
          fee: Number(l.rate || l.total_fee || 0),
          rate_per_hour: Number(l.rate_per_hour || 0)
        }));
        enrichedLcCount++;
      }
    }

    console.log(`  ✓ Berhasil memperkaya: ${enrichedFnbCount} transaksi dengan rincian F&B, ${enrichedLcCount} transaksi dengan rincian LC`);

    // Kirim kembali snapshot yang sudah diperkaya ke Railway cloud
    console.log(`  📤 Mengirim snapshot ter-enrich ke Railway cloud...`);
    const pushEndpoint = `${CLOUD_URL}?action=pushOwnerMirrorSnapshot`;
    const pushRes = await fetch(pushEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_TOKEN}`
      },
      body: JSON.stringify({
        action: 'pushOwnerMirrorSnapshot',
        source_id: SOURCE_ID,
        snapshot: snapshot
      })
    });

    const pushResult = await pushRes.json().catch(() => null);
    if (!pushRes.ok || !pushResult?.ok) {
      console.error(`  ❌ Gagal push snapshot period=${period}:`, pushResult);
    } else {
      console.log(`  ✅ Berhasil push snapshot period=${period} ke Railway! (${pushResult.message || 'OK'})`);
    }
  }

  console.log('\n🎉 PROSES PENGAYAAN SNAPSHOT SELESAI DENGAN SUKSES!');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});

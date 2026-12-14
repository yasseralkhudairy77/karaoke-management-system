const assert = require('assert');
const db = require('../src/db');
const { voidOpenFnbOrderItem, restoreStockForFnbOrders } = require('../src/controllers/fnbController');
const { resolveOrderItemComponentQuantities } = require('../src/utils/packageStockResolver');

async function runTests() {
  console.log('🧪 Running Partial Void Bundle Stock Regression Tests...');

  const originalConnect = db.pool.connect;
  const originalQuery = db.query;

  // Simulasi persis kasus FNB-1796493831902:
  // Order 3x BEER HOLIC BALIHAI (3 Balihai + 1 French Fries per paket -> -9 Balihai, -3 French Fries)
  // Balihai awal 27 -> setelah order = 18. French Fries awal 26 -> setelah order = 23.
  const inventory = {
    'MENU-018': { stock_item_id: 'MENU-018', stock_item_name: 'Balihai', stock_qty: 18 },
    'MENU-001': { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', stock_qty: 23 }
  };

  let orderState = {
    order_id: 'FNB-TEST-BALIHAI',
    order_status: 'open',
    order_total: 600000,
    room_id: 'ROOM-002',
    room_name: 'VIP 2'
  };

  let orderItems = [
    {
      order_item_id: 'ITEM-BALIHAI-1',
      order_id: 'FNB-TEST-BALIHAI',
      menu_id: 'MENU-1787491411762',
      menu_name: 'BEER HOLIC BALIHAI',
      category: 'BEER',
      price: 200000,
      quantity: 3,
      subtotal: 600000,
      is_voided: false,
      stock_deducted: true,
      menu_type_snapshot: 'fnb_bundle',
      stock_tracking: 'no',
      stock_item_id: null,
      stock_qty_per_unit: 1,
      order_status: 'open',
      room_id: 'ROOM-002',
      room_name: 'VIP 2'
    }
  ];

  let componentSnapshots = [
    {
      order_item_id: 'ITEM-BALIHAI-1',
      order_id: 'FNB-TEST-BALIHAI',
      menu_id: 'MENU-1787491411762',
      item_id: 'MENU-018',
      component_name: 'Balihai',
      qty_per_menu: 3,
      order_quantity: 3,
      total_qty: 9,
      component_mode: 'included'
    },
    {
      order_item_id: 'ITEM-BALIHAI-1',
      order_id: 'FNB-TEST-BALIHAI',
      menu_id: 'MENU-1787491411762',
      item_id: 'MENU-001',
      component_name: 'French Fries',
      qty_per_menu: 1,
      order_quantity: 3,
      total_qty: 3,
      component_mode: 'bonus'
    }
  ];

  const movements = [];

  const mockClient = {
    query: async (sql, params = []) => {
      const text = String(sql).trim();
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        if (text.includes('INSERT INTO operational_audit_events') || text.includes('INSERT INTO audit_logs')) {
        return { rows: [{ event_id: 1 }], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
      }

      if (text.includes('FROM fnb_order_items foi') && text.includes('WHERE foi.order_item_id = ANY($1)')) {
        const ids = params[0] || [];
        const rows = orderItems.filter(it => ids.includes(it.order_item_id)).map(it => ({ ...it }));
        return { rows, rowCount: rows.length };
      }

      if (text.includes('FROM fnb_order_items foi') && text.includes('WHERE foi.order_id = ANY($1)')) {
        const ids = params[0] || [];
        const rows = orderItems.filter(it => ids.includes(it.order_id) && it.stock_deducted && !it.is_voided).map(it => ({ ...it }));
        return { rows, rowCount: rows.length };
      }

      if (text.includes('FROM fnb_order_item_components')) {
        const itemId = params[0];
        const rows = componentSnapshots.filter(c => c.order_item_id === itemId).map(c => ({ ...c }));
        return { rows, rowCount: rows.length };
      }

      if (text.includes('SELECT * FROM inventory WHERE stock_item_id = $1 FOR UPDATE')) {
        const inv = inventory[params[0]];
        return inv ? { rows: [{ ...inv }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (text.includes('UPDATE inventory SET stock_qty = $1')) {
        const [qty, id] = params;
        if (inventory[id]) inventory[id].stock_qty = qty;
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('INSERT INTO stock_movements')) {
        movements.push({
          movement_id: params[0],
          stock_item_id: params[1],
          qty_change: Number(params[4]),
          stock_before: Number(params[5]),
          stock_after: Number(params[6])
        });
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('UPDATE fnb_order_items') && text.includes('SET quantity = $1, subtotal = $2')) {
        const [qty, sub, id] = params;
        const target = orderItems.find(it => it.order_item_id === id);
        if (target) {
          target.quantity = qty;
          target.subtotal = sub;
        }
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('UPDATE fnb_order_item_components')) {
        const [remQty, id] = params;
        componentSnapshots.forEach(comp => {
          if (comp.order_item_id === id) {
            comp.order_quantity = remQty;
            comp.total_qty = comp.qty_per_menu > 0 ? comp.qty_per_menu * remQty : comp.total_qty;
          }
        });
        return { rows: [], rowCount: 2 };
      }

      if (text.includes('INSERT INTO fnb_order_items')) {
        orderItems.push({
          order_item_id: `VOID-${orderItems.length + 1}`,
          order_id: params[0],
          menu_id: params[1],
          menu_name: params[2],
          category: params[3],
          price: params[4],
          quantity: params[5],
          subtotal: params[6],
          is_voided: true,
          void_reason: params[7],
          voided_by: params[8],
          stock_deducted: false,
          menu_type_snapshot: params[11]
        });
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('UPDATE fnb_order_items') && text.includes('SET is_voided = TRUE')) {
        const id = params[2];
        const target = orderItems.find(it => it.order_item_id === id);
        if (target) {
          target.is_voided = true;
          target.stock_deducted = false;
        }
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('UPDATE fnb_order_items SET stock_deducted = FALSE')) {
        const ids = params[0] || [];
        orderItems.forEach(it => {
          if (ids.includes(it.order_id)) it.stock_deducted = false;
        });
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('remaining_total') && text.includes('active_count')) {
        const active = orderItems.filter(it => it.order_id === params[0] && !it.is_voided);
        return {
          rows: [{
            remaining_total: active.reduce((s, it) => s + Number(it.subtotal), 0),
            active_count: active.length
          }],
          rowCount: 1
        };
      }

      if (text.includes('UPDATE fnb_orders') && text.includes("SET order_status = 'cancelled'")) {
        orderState.order_status = 'cancelled';
        orderState.order_total = 0;
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('UPDATE fnb_orders') && text.includes('SET order_total = $1')) {
        orderState.order_total = params[0];
        return { rows: [], rowCount: 1 };
      }

      if (text.includes('INSERT INTO operational_audit_events') || text.includes('INSERT INTO audit_logs')) {
        return { rows: [{ event_id: 1 }], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  db.pool.connect = async () => mockClient;
  db.query = async (sql, params) => mockClient.query(sql, params);

  let resp = null;
  const res = {
    json: (d) => { resp = d; return d; },
    status: () => res
  };

  try {
    // 1. Tolak qty_to_void desimal (misal 0.5 atau 1.5)
    resp = null;
    await voidOpenFnbOrderItem({}, res, {
      order_item_ids: ['ITEM-BALIHAI-1'],
      qty_to_void: 1.5,
      reason: 'Uji input desimal',
      voided_by: 'Admin 1'
    });
    assert.strictEqual(resp.ok, false, 'qty_to_void desimal wajib ditolak');
    console.log('  ✓ Input qty_to_void pecahan (1.5) ditolak');

    // 2. Partial void #1 (void 1 dari 3 paket)
    resp = null;
    await voidOpenFnbOrderItem({}, res, {
      order_item_ids: ['ITEM-BALIHAI-1'],
      qty_to_void: 1,
      reason: 'salah input',
      voided_by: 'Admin 1'
    });
    assert.strictEqual(resp.ok, true, JSON.stringify(resp));
    assert.strictEqual(inventory['MENU-018'].stock_qty, 21, 'Void 1 harus kembalikan tepat 3 botol (18 -> 21)');
    assert.strictEqual(inventory['MENU-001'].stock_qty, 24, 'Void 1 harus kembalikan tepat 1 pack (23 -> 24)');
    assert.strictEqual(componentSnapshots[0].order_quantity, 2, 'order_quantity komponen wajib ikut turun ke 2');
    assert.strictEqual(componentSnapshots[0].total_qty, 6, 'total_qty Balihai wajib ikut turun ke 6');
    assert.strictEqual(componentSnapshots[1].total_qty, 2, 'total_qty French Fries wajib ikut turun ke 2');
    assert.strictEqual(orderItems[1].menu_type_snapshot, 'fnb_bundle', 'Split void row tetap menjaga menu_type_snapshot');
    console.log('  ✓ Partial void #1 mengembalikan tepat +3 Balihai & +1 Fries serta menyinkronkan total_qty ke 6 & 2');

    // 3. Partial void #2 (void 1 dari sisa 2 paket) -> dulu di sini jadi +4.5 Balihai & +1.5 Fries!
    resp = null;
    await voidOpenFnbOrderItem({}, res, {
      order_item_ids: ['ITEM-BALIHAI-1'],
      qty_to_void: 1,
      reason: 'salah kuality',
      voided_by: 'Admin 1'
    });
    assert.strictEqual(resp.ok, true);
    assert.strictEqual(inventory['MENU-018'].stock_qty, 24, 'Void #2 wajib kembalikan tepat +3 Balihai (21 -> 24, BUKAN 25.5!)');
    assert.strictEqual(inventory['MENU-001'].stock_qty, 25, 'Void #2 wajib kembalikan tepat +1 Fries (24 -> 25, BUKAN 25.5!)');
    assert.strictEqual(componentSnapshots[0].order_quantity, 1, 'order_quantity komponen wajib ikut turun ke 1');
    assert.strictEqual(componentSnapshots[0].total_qty, 3, 'total_qty Balihai wajib ikut turun ke 3');
    assert.strictEqual(componentSnapshots[1].total_qty, 1, 'total_qty French Fries wajib ikut turun ke 1');
    console.log('  ✓ Partial void #2 mengembalikan tepat +3 Balihai & +1 Fries (tidak muncul 25.5!)');

    // 4. Batalkan sisa 1 paket -> kembali tepat ke saldo awal (27 Balihai & 26 Fries)
    await restoreStockForFnbOrders(mockClient, ['FNB-TEST-BALIHAI'], 'Admin 1', 'Batal sisa order');
    assert.strictEqual(inventory['MENU-018'].stock_qty, 27, 'Pembatalan sisa 1 paket mengembalikan Balihai tepat ke 27');
    assert.strictEqual(inventory['MENU-001'].stock_qty, 26, 'Pembatalan sisa 1 paket mengembalikan Fries tepat ke 26');
    console.log('  ✓ Pembatalan sisa order mengembalikan saldo awal tepat 27 Balihai & 26 Fries');

    // 5. Uji pertahanan ekstra terhadap data legacy yang total_qty-nya terlanjur basi
    const legacyResolved = await resolveOrderItemComponentQuantities(mockClient, {
      order_item_id: 'ITEM-LEGACY-STALE',
      quantity: 1
    }, 1);
    assert.strictEqual(legacyResolved.length, 0);

    const prevFilter = mockClient.query;
    const staleMockClient = {
      query: async (sql, params) => {
        if (String(sql).includes('FROM fnb_order_item_components')) {
          return {
            rowCount: 1,
            rows: [{ item_id: 'MENU-018', component_name: 'Balihai', qty_per_menu: 3, order_quantity: 3, total_qty: 9, component_mode: 'included' }]
          };
        }
        return prevFilter(sql, params);
      }
    };
    const resolvedFromStale = await resolveOrderItemComponentQuantities(staleMockClient, {
      order_item_id: 'ITEM-STALE',
      quantity: 2
    }, 1);
    assert.strictEqual(resolvedFromStale[0].qty, 3, 'Meski snapshot lama masih menyimpan total_qty 9, void 1 paket tetap memakai qty_per_menu = 3');
    console.log('  ✓ Perlindungan terhadap snapshot legacy dengan total_qty usang terverifikasi');

    console.log('✅ ALL Partial Void Bundle Stock Regression Tests PASSED!');
  } finally {
    db.pool.connect = originalConnect;
    db.query = originalQuery;
  }
}

runTests().catch(err => {
  console.error('❌ Regression test failed:', err);
  process.exit(1);
});

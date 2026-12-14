const db = require('../db');
const { getOperationalDateRange, toJakartaIsoString, getJakartaComponents } = require('../utils/operationalDate');
const { getSyncStatus } = require('./railwaySyncWorker');
const { computeOperationalAnalytics } = require('../controllers/analyticsController');
const { resolvePackageComponentStockItemSync } = require('../utils/packageStockResolver');

const BASELINE_BUNDLE_BOMS = {
  'beer holic draft': [
    { stock_item_id: 'MENU-019', stock_item_name: 'Draft beer', qty_used: 3, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', qty_used: 1, unit: 'pack', component_mode: 'bonus' }
  ],
  'beer holic bintang': [
    { stock_item_id: 'MENU-017', stock_item_name: 'Bintang', qty_used: 3, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', qty_used: 1, unit: 'pack', component_mode: 'bonus' }
  ],
  'beer holic balihai': [
    { stock_item_id: 'MENU-018', stock_item_name: 'Balihai', qty_used: 3, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', qty_used: 1, unit: 'pack', component_mode: 'bonus' }
  ],
  'beer holic angker': [
    { stock_item_id: 'MENU-016', stock_item_name: 'Angker', qty_used: 3, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', qty_used: 1, unit: 'pack', component_mode: 'bonus' }
  ],
  'beer holic singaraja': [
    { stock_item_id: 'MENU-020', stock_item_name: 'Singaraja', qty_used: 3, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-001', stock_item_name: 'French Fries', qty_used: 1, unit: 'pack', component_mode: 'bonus' }
  ],
  'abidin-draft beer': [
    { stock_item_id: 'MENU-035', stock_item_name: 'Anggur Merah', qty_used: 1, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-019', stock_item_name: 'Draft beer', qty_used: 1, unit: 'botol', component_mode: 'included' }
  ],
  'pink lady sprite': [
    { stock_item_id: 'MENU-041', stock_item_name: 'Pink Lady', qty_used: 1, unit: 'botol', component_mode: 'included' },
    { stock_item_id: 'MENU-099', stock_item_name: 'Sprite', qty_used: 1, unit: 'botol', component_mode: 'included' }
  ]
};

async function getActiveBundleRecipes() {
  try {
    const [recipeRes, pkgRes] = await Promise.all([
      db.query(`
        SELECT r.menu_id, m.menu_name, r.item_id, i.stock_item_name, r.qty_used, r.unit, r.component_mode
        FROM recipe r
        LEFT JOIN menu m ON m.menu_id = r.menu_id
        LEFT JOIN inventory i ON i.stock_item_id = r.item_id
        WHERE m.menu_type = 'fnb_bundle' OR m.menu_type IS NULL
      `).catch(() => ({ rows: [] })),
      db.query(`
        SELECT pd.package_id, p.package_name, pd.component_ref_id AS item_id, pd.component_name AS stock_item_name, pd.qty AS qty_used, pd.unit, 'included' AS component_mode
        FROM package_details pd
        LEFT JOIN packages p ON p.package_id = pd.package_id
        WHERE pd.component_ref_id IS NOT NULL AND pd.component_ref_id <> ''
      `).catch(() => ({ rows: [] }))
    ]);

    return [
      ...(recipeRes.rows || []),
      ...(pkgRes.rows || [])
    ].map(row => {
      let resolvedItemId = row.item_id || '';
      if (!row.menu_id && row.package_id) {
        resolvedItemId = resolvePackageComponentStockItemSync(
          { component_ref_id: row.item_id, component_name: row.stock_item_name },
          row.package_id,
          row.package_name
        ) || row.item_id;
      }
      return {
        menu_id: row.menu_id || row.package_id || '',
        menu_name: row.menu_name || row.package_name || '',
        item_id: resolvedItemId,
        stock_item_name: row.stock_item_name || '',
        qty_used: Number(row.qty_used || 1),
        unit: row.unit || 'pcs',
        component_mode: row.component_mode || 'included'
      };
    });
  } catch (err) {
    console.warn('Gagal membaca active bundle recipes:', err.message);
    return [];
  }
}

function getJakartaHour(dateInput) {
  if (!dateInput) return null;
  if (typeof dateInput === 'string') {
    const matchWib = dateInput.match(/T(\d{2}):\d{2}/);
    if (matchWib && dateInput.includes('+07:00')) {
      return parseInt(matchWib[1], 10);
    }
  }
  try {
    const comp = getJakartaComponents(dateInput);
    return comp.hours;
  } catch (err) {
    const dt = new Date(dateInput);
    if (Number.isNaN(dt.getTime())) return null;
    return (dt.getUTCHours() + 7) % 24;
  }
}

function iso(value) {
  return value ? new Date(value).toISOString() : '';
}

function formatOperationalDateKey(dateInput) {
  if (!dateInput) return '';
  if (dateInput instanceof Date) {
    const y = dateInput.getFullYear();
    const m = String(dateInput.getMonth() + 1).padStart(2, '0');
    const d = String(dateInput.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(dateInput).trim();
  const match = str.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (match) return match[1];
  return str.split('T')[0];
}

function money(value) {
  return Number(value || 0);
}

function getPaymentBreakdown(row) {
  const paymentStatus = String(row?.payment_status || '').toLowerCase();
  const paymentMethod = String(row?.payment_method || '').toLowerCase();
  const grandTotal = money(row?.grand_total || 0);
  const cashAmount = money(row?.cash_amount || 0);
  const transferAmount = money(row?.transfer_amount || 0);

  if (paymentStatus !== 'paid') return { cash_amount: 0, transfer_amount: 0 };
  if (paymentMethod === 'split') {
    if (cashAmount + transferAmount === grandTotal) {
      return { cash_amount: cashAmount, transfer_amount: transferAmount };
    }
    const safeCash = Math.min(grandTotal, Math.max(0, cashAmount));
    const safeTransfer = Math.max(0, money(grandTotal - safeCash));
    return { cash_amount: safeCash, transfer_amount: safeTransfer };
  }
  if (paymentMethod === 'cash') return { cash_amount: grandTotal, transfer_amount: 0 };
  if (paymentMethod === 'transfer' || paymentMethod === 'qris') return { cash_amount: 0, transfer_amount: grandTotal };
  return { cash_amount: 0, transfer_amount: 0 };
}

async function getOpenFnbOrders() {
  const ordersRes = await db.query(`
    SELECT *
    FROM fnb_orders
    WHERE order_status = 'open'
    ORDER BY created_at ASC
  `);

  const orders = [];
  for (const order of ordersRes.rows) {
    const itemsRes = await db.query(`
      SELECT *
      FROM fnb_order_items
      WHERE order_id = $1 AND (is_voided IS FALSE OR is_voided IS NULL)
      ORDER BY created_at ASC
    `, [order.order_id]);

    orders.push({
      order_id: order.order_id,
      room_id: order.room_id,
      room_name: order.room_name,
      room_start_time: iso(order.room_start_time),
      order_status: order.order_status,
      order_total: money(order.order_total),
      cashier_name: order.cashier_name || '',
      note: order.note || '',
      customer_name: order.customer_name || '',
      general_bill_id: order.general_bill_id || '',
      created_at: iso(order.created_at),
      updated_at: iso(order.updated_at),
      items: itemsRes.rows.map(item => ({
        order_item_id: item.order_item_id,
        order_id: item.order_id,
        menu_id: item.menu_id,
        menu_name: item.menu_name,
        category: item.category,
        price: money(item.price),
        quantity: Number(item.quantity || 0),
        subtotal: money(item.subtotal),
        created_at: iso(item.created_at)
      }))
    });
  }

  return orders;
}

function parseFnbOrderIds(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

async function buildFnbSoldSummary(transactions) {
  const orderIds = Array.from(new Set(
    transactions.flatMap(transaction => parseFnbOrderIds(transaction.fnb_order_ids))
  ));

  if (orderIds.length === 0) {
    return {
      total_qty: 0,
      total_revenue: 0,
      unique_items: 0,
      order_count: 0,
      items: []
    };
  }

  const itemsRes = await db.query(`
    SELECT
      order_id,
      menu_id,
      menu_name,
      category,
      SUM(quantity) AS quantity,
      SUM(subtotal) AS revenue,
      COUNT(*) AS line_count
    FROM fnb_order_items
    WHERE order_id = ANY($1::text[]) AND (is_voided IS FALSE OR is_voided IS NULL)
    GROUP BY order_id, menu_id, menu_name, category
    ORDER BY revenue DESC, quantity DESC, menu_name ASC
  `, [orderIds]);

  const grouped = new Map();
  for (const row of itemsRes.rows) {
    const key = row.menu_id || row.menu_name;
    const current = grouped.get(key) || {
      menu_id: row.menu_id || '',
      menu_name: row.menu_name || '',
      category: row.category || '',
      quantity: 0,
      revenue: 0,
      order_count: 0,
      line_count: 0
    };

    current.quantity += Number(row.quantity || 0);
    current.revenue += money(row.revenue);
    current.order_count += 1;
    current.line_count += Number(row.line_count || 0);
    grouped.set(key, current);
  }

  const items = Array.from(grouped.values())
    .map(item => ({
      ...item,
      unit_price: item.quantity > 0 ? Math.round(item.revenue / item.quantity) : 0
    }))
    .sort((a, b) => (b.revenue - a.revenue) || (b.quantity - a.quantity) || a.menu_name.localeCompare(b.menu_name));

  return {
    total_qty: items.reduce((total, item) => total + Number(item.quantity || 0), 0),
    total_revenue: items.reduce((total, item) => total + money(item.revenue), 0),
    unique_items: items.length,
    order_count: orderIds.length,
    items
  };
}

async function buildFnbPhysicalConsumption(transactions) {
  try {
    const orderIds = Array.from(new Set(
      (transactions || []).flatMap(transaction => parseFnbOrderIds(transaction.fnb_order_ids))
    ));

    const invRes = await db.query(`
      SELECT stock_item_id, stock_item_name, category, unit, stock_qty, min_stock
      FROM inventory
      WHERE (status = 'active' OR status IS NULL OR status = '')
      ORDER BY category ASC, stock_item_name ASC
    `);

    if (!invRes.rows || invRes.rows.length === 0) {
      return [];
    }

    const consumptionMap = new Map();
    for (const inv of invRes.rows) {
      consumptionMap.set(inv.stock_item_id, {
        stock_item_id: inv.stock_item_id,
        stock_item_name: inv.stock_item_name,
        category: inv.category || 'General',
        unit: inv.unit || 'pcs',
        current_stock: Number(inv.stock_qty || 0),
        ala_carte_qty: 0,
        package_qty: 0,
        total_consumed: 0
      });
    }

    if (orderIds.length > 0) {
      const [menuMasterRes, orderItemsRes, bundleComponentsRes] = await Promise.all([
        db.query(`SELECT menu_id, stock_tracking, stock_item_id, stock_qty_per_unit, menu_type FROM menu`).catch(() => ({ rows: [] })),
        db.query(`
          SELECT menu_id, menu_type_snapshot, quantity
          FROM fnb_order_items
          WHERE order_id = ANY($1::text[]) AND (is_voided IS FALSE OR is_voided IS NULL)
        `, [orderIds]).catch(() => ({ rows: [] })),
        db.query(`
          SELECT foic.item_id,
                 SUM(CASE
                   WHEN COALESCE(foic.qty_per_menu, 0) > 0 THEN foic.qty_per_menu * foi.quantity
                   ELSE foic.total_qty
                 END) AS total_qty
          FROM fnb_order_item_components foic
          JOIN fnb_order_items foi ON foic.order_item_id = foi.order_item_id
          WHERE foic.order_id = ANY($1::text[])
            AND COALESCE(foi.is_voided, FALSE) = FALSE
          GROUP BY foic.item_id
        `, [orderIds]).catch(() => ({ rows: [] }))
      ]);

      const menuMap = new Map((menuMasterRes.rows || []).map(m => [m.menu_id, m]));

      for (const row of (orderItemsRes.rows || [])) {
        if (row.menu_type_snapshot !== 'fnb_bundle') {
          const mInfo = menuMap.get(row.menu_id);
          if (mInfo && mInfo.stock_tracking === 'yes' && mInfo.stock_item_id && consumptionMap.has(mInfo.stock_item_id)) {
            const entry = consumptionMap.get(mInfo.stock_item_id);
            const consumed = Number(row.quantity || 0) * Number(mInfo.stock_qty_per_unit || 1);
            entry.ala_carte_qty += consumed;
            entry.total_consumed += consumed;
          }
        }
      }

      for (const comp of (bundleComponentsRes.rows || [])) {
        if (comp.item_id && consumptionMap.has(comp.item_id)) {
          const entry = consumptionMap.get(comp.item_id);
          const consumed = Number(comp.total_qty || 0);
          entry.package_qty += consumed;
          entry.total_consumed += consumed;
        }
      }

      // Fallback dinamis jika ada order fnb_bundle yang belum tersimpan di foic
      const bundleOrderItems = (orderItemsRes.rows || []).filter(r => (
        r.menu_type_snapshot === 'fnb_bundle' || menuMap.get(r.menu_id)?.menu_type === 'fnb_bundle'
      ));
      if (bundleOrderItems.length > 0 && (!bundleComponentsRes.rows || bundleComponentsRes.rows.length === 0)) {
        const bundleMenuIds = Array.from(new Set(bundleOrderItems.map(r => r.menu_id)));
        const recipeRes = await db.query(`
          SELECT menu_id, item_id, qty_used FROM recipe WHERE menu_id = ANY($1::text[])
        `, [bundleMenuIds]).catch(() => ({ rows: [] }));

        const recipeMap = new Map();
        for (const r of (recipeRes.rows || [])) {
          if (!recipeMap.has(r.menu_id)) recipeMap.set(r.menu_id, []);
          recipeMap.get(r.menu_id).push(r);
        }

        for (const bItem of bundleOrderItems) {
          const comps = recipeMap.get(bItem.menu_id) || [];
          const bQty = Number(bItem.quantity || 1);
          for (const c of comps) {
            if (consumptionMap.has(c.item_id)) {
              const entry = consumptionMap.get(c.item_id);
              const consumed = bQty * Number(c.qty_used || 1);
              entry.package_qty += consumed;
              entry.total_consumed += consumed;
            }
          }
        }
      }
    }

    const roomPackageTransactions = (transactions || []).filter(t => (
      t.package_id && String(t.package_id).trim() !== '' && t.payment_status !== 'cancelled'
    ));

    if (roomPackageTransactions.length > 0) {
      const packageDetailsRes = await db.query(`
        SELECT package_id, component_ref_id, component_name, qty, unit
        FROM package_details
        WHERE component_ref_id IS NOT NULL AND component_ref_id <> ''
      `).catch(() => ({ rows: [] }));

      const pkgDetailsMap = (packageDetailsRes.rows || []).reduce((map, row) => {
        if (!map[row.package_id]) map[row.package_id] = [];
        map[row.package_id].push(row);
        return map;
      }, {});

      for (const trx of roomPackageTransactions) {
        const components = pkgDetailsMap[trx.package_id] || [];
        for (const comp of components) {
          const refId = resolvePackageComponentStockItemSync(comp, trx.package_id, trx.package_name, consumptionMap);
          if (refId && consumptionMap.has(refId)) {
            const entry = consumptionMap.get(refId);
            const consumed = Number(comp.qty || 1);
            entry.package_qty += consumed;
            entry.total_consumed += consumed;
          }
        }
      }
    }

    return Array.from(consumptionMap.values())
      .filter(item => item.total_consumed > 0)
      .sort((a, b) => (b.total_consumed - a.total_consumed) || a.stock_item_name.localeCompare(b.stock_item_name));
  } catch (err) {
    console.warn('Gagal menghitung fnb physical consumption snapshot:', err.message);
    return [];
  }
}

async function buildLcPerformanceSummary(startDate, endDate) {
  const logsRes = await db.query(`
    SELECT
      lc_id,
      lc_name,
      room_id,
      room_name,
      duration_minutes,
      rate_per_hour,
      rate,
      status,
      created_at,
      closed_at
    FROM lc_work_logs
    WHERE status <> 'cancelled'
      AND (((created_at AT TIME ZONE 'Asia/Jakarta') - INTERVAL '10 hours')::date) >= $1::date
      AND (((created_at AT TIME ZONE 'Asia/Jakarta') - INTERVAL '10 hours')::date) <= $2::date
    ORDER BY created_at DESC
  `, [startDate, endDate]);

  const grouped = new Map();
  for (const row of logsRes.rows) {
    const key = row.lc_id || row.lc_name;
    const current = grouped.get(key) || {
      lc_id: row.lc_id || '',
      lc_name: row.lc_name || '',
      session_count: 0,
      total_duration_minutes: 0,
      total_fee: 0,
      rooms: [],
      latest_at: ''
    };

    current.session_count += 1;
    current.total_duration_minutes += Number(row.duration_minutes || 0);
    current.total_fee += money(row.rate);
    if (row.room_name && !current.rooms.includes(row.room_name)) {
      current.rooms.push(row.room_name);
    }
    if (!current.latest_at || new Date(row.created_at).getTime() > new Date(current.latest_at).getTime()) {
      current.latest_at = iso(row.created_at);
    }
    grouped.set(key, current);
  }

  const items = Array.from(grouped.values())
    .sort((a, b) => (b.total_fee - a.total_fee) || (b.total_duration_minutes - a.total_duration_minutes) || a.lc_name.localeCompare(b.lc_name));

  return {
    active_lc_count: items.length,
    total_sessions: items.reduce((total, item) => total + Number(item.session_count || 0), 0),
    total_duration_minutes: items.reduce((total, item) => total + Number(item.total_duration_minutes || 0), 0),
    total_fee: items.reduce((total, item) => total + money(item.total_fee), 0),
    items
  };
}

function getInventoryStockStatus(stockQty, minStock) {
  if (stockQty < 0) return 'negative';
  if (stockQty <= minStock) return 'low';
  return 'safe';
}

async function buildInventorySnapshot() {
  const result = await db.query(`
    SELECT i.stock_item_id, i.stock_item_name, i.category, i.unit, i.stock_qty, i.min_stock, i.status, i.updated_at,
           m.menu_id, m.price AS selling_price
    FROM inventory i
    LEFT JOIN LATERAL (
      SELECT menu_id, price
      FROM menu
      WHERE (stock_item_id = i.stock_item_id OR menu_id = i.stock_item_id)
        AND (status = 'active' OR status IS NULL OR status = '')
      ORDER BY CASE WHEN stock_item_id = i.stock_item_id THEN 0 ELSE 1 END, updated_at DESC NULLS LAST
      LIMIT 1
    ) m ON true
    WHERE (i.status = 'active' OR i.status IS NULL OR i.status = '')
    ORDER BY i.stock_item_name ASC, i.category ASC
  `);

  const items = result.rows.map(row => {
    const stockQty = Number(row.stock_qty || 0);
    const minStock = Number(row.min_stock || 0);
    const category = String(row.category || 'General').trim() || 'General';
    const hasPrice = row.selling_price !== null && row.selling_price !== undefined;
    return {
      stock_item_id: row.stock_item_id,
      stock_item_name: row.stock_item_name,
      category,
      unit: row.unit || 'pcs',
      stock_qty: stockQty,
      min_stock: minStock,
      menu_id: row.menu_id || '',
      selling_price: hasPrice ? Number(row.selling_price) : null,
      status: row.status || 'active',
      stock_status: getInventoryStockStatus(stockQty, minStock),
      updated_at: iso(row.updated_at)
    };
  });

  const categories = Array.from(new Set(items.map(i => i.category).filter(Boolean))).sort();

  const summary = {
    total_items: items.length,
    safe_items: items.filter(i => i.stock_status === 'safe').length,
    low_items: items.filter(i => i.stock_status === 'low').length,
    negative_items: items.filter(i => i.stock_status === 'negative').length,
    categories
  };

  return {
    summary,
    items
  };
}

async function buildOwnerMirrorSnapshot(options = {}) {
  const period = options.period || 'today';
  const { startDate, endDate } = getOperationalDateRange(period, options.start_date, options.end_date);

  const [roomsRes, transactionsRes, closingsRes, outboxStatus, openFnbOrders, lcPerformance, inventoryData, salesCommissionsRes, analyticsData] = await Promise.all([
    db.query(`
      SELECT room_id, room_name, status, start_time, booked_duration_minutes,
             scheduled_end_time, rate_per_hour, tv_device_id, updated_at
      FROM rooms
      WHERE room_id <> 'FNB-GENERAL'
      ORDER BY room_id ASC
    `),
    db.query(`
      SELECT *
      FROM transactions
      WHERE operational_date >= $1 AND operational_date <= $2
        AND payment_status <> 'cancelled'
      ORDER BY created_at DESC
    `, [startDate, endDate]),
    db.query(`
      SELECT *
      FROM cashier_closings
      WHERE closing_date >= $1 AND closing_date <= $2
      ORDER BY created_at DESC
    `, [startDate, endDate]),
    getSyncStatus().catch(err => ({ error: err.message })),
    getOpenFnbOrders(),
    buildLcPerformanceSummary(startDate, endDate),
    buildInventorySnapshot().catch(err => ({
      summary: { total_items: 0, safe_items: 0, low_items: 0, negative_items: 0, categories: [] },
      items: [],
      error: err.message
    })),
    db.query(`
      SELECT commission_id, transaction_id, operational_date, basis_type, basis_amount,
             commission_percent, commission_amount, recipient_name, cashier_name, note, created_at
      FROM sales_commission_logs
      WHERE operational_date >= $1 AND operational_date <= $2
      ORDER BY created_at DESC
    `, [startDate, endDate]).catch(() => ({ rows: [] })),
    computeOperationalAnalytics({
      period,
      customStart: options.start_date,
      customEnd: options.end_date,
      compareTo: options.compare_to || 'previous_period',
      roomFilter: 'all'
    }).catch(err => {
      console.warn('Mirror analytics computation fallback error:', err.message);
      return null;
    })
  ]);

  const commissionsByTransactionId = new Map(
    (salesCommissionsRes?.rows || []).map(row => [row.transaction_id, row])
  );

  const allOrderIds = Array.from(new Set(
    (transactionsRes.rows || []).flatMap(transaction => parseFnbOrderIds(transaction.fnb_order_ids))
  ));
  let fnbItemsByOrderId = new Map();
  if (allOrderIds.length > 0) {
    const itemsRes = await db.query(`
      SELECT
        order_id,
        menu_id,
        menu_name,
        category,
        SUM(quantity) AS quantity,
        SUM(subtotal) AS subtotal
      FROM fnb_order_items
      WHERE order_id = ANY($1::text[]) AND (is_voided IS FALSE OR is_voided IS NULL)
      GROUP BY order_id, menu_id, menu_name, category
      ORDER BY subtotal DESC, quantity DESC, menu_name ASC
    `, [allOrderIds]).catch(() => ({ rows: [] }));

    for (const row of (itemsRes.rows || [])) {
      const list = fnbItemsByOrderId.get(row.order_id) || [];
      list.push({
        menu_id: row.menu_id || '',
        menu_name: row.menu_name || '',
        category: row.category || '',
        quantity: Number(row.quantity || 0),
        subtotal: money(row.subtotal)
      });
      fnbItemsByOrderId.set(row.order_id, list);
    }
  }

  const allTrxIds = (transactionsRes.rows || []).map(t => t.transaction_id).filter(Boolean);
  let lcDetailsByTrxId = new Map();
  if (allTrxIds.length > 0) {
    const lcLogsRes = await db.query(`
      SELECT
        closed_transaction_id,
        lc_id,
        lc_name,
        duration_minutes,
        rate_per_hour,
        rate
      FROM lc_work_logs
      WHERE status <> 'cancelled'
        AND closed_transaction_id = ANY($1::text[])
      ORDER BY created_at ASC
    `, [allTrxIds]).catch(() => ({ rows: [] }));

    for (const row of (lcLogsRes.rows || [])) {
      const list = lcDetailsByTrxId.get(row.closed_transaction_id) || [];
      const rate = Number(row.rate_per_hour || row.rate || 0);
      const durHours = (Number(row.duration_minutes || 0) / 60);
      list.push({
        lc_id: row.lc_id || '',
        lc_name: row.lc_name || '',
        duration_minutes: Number(row.duration_minutes || 0),
        rate_per_hour: rate,
        fee: Math.round(durHours * rate)
      });
      lcDetailsByTrxId.set(row.closed_transaction_id, list);
    }
  }

  const rooms = roomsRes.rows.map(room => {
    const roomOpenFnbOrders = openFnbOrders.filter(order => {
      if (order.room_id && order.room_id === room.room_id) return true;
      return Boolean(order.room_name && room.room_name && order.room_name === room.room_name);
    });

    return {
      room_id: room.room_id,
      room_name: room.room_name,
      status: room.status,
      start_time: iso(room.start_time),
      start_time_wib: room.start_time ? toJakartaIsoString(room.start_time) : '',
      booked_duration_minutes: Number(room.booked_duration_minutes || 0),
      scheduled_end_time: iso(room.scheduled_end_time),
      scheduled_end_time_wib: room.scheduled_end_time ? toJakartaIsoString(room.scheduled_end_time) : '',
      rate_per_hour: money(room.rate_per_hour),
      tv_device_id: room.tv_device_id || '',
      updated_at: iso(room.updated_at),
      open_fnb_total: roomOpenFnbOrders.reduce((total, order) => total + money(order.order_total), 0),
      open_fnb_orders: roomOpenFnbOrders
    };
  });

  const transactions = transactionsRes.rows.map(transaction => {
    const paymentBreakdown = getPaymentBreakdown(transaction);
    const commission = commissionsByTransactionId.get(transaction.transaction_id);
    const commissionAmount = commission ? money(commission.commission_amount) : 0;
    const commissionPercent = commission ? Number(commission.commission_percent || 0) : 0;
    const recipientName = commission ? String(commission.recipient_name || '').trim() : '';
    const cashierName = commission ? String(commission.cashier_name || '').trim() : '';
    const note = commission ? String(commission.note || '').trim() : '';
    const basisType = commission ? String(commission.basis_type || 'grand_total').trim() : '';
    const basisAmount = commission ? money(commission.basis_amount) : 0;

    const promoDiscount = money(transaction.promo_discount);
    const manualDiscount = money(transaction.manual_discount) || (money(transaction.manual_discount_room) + money(transaction.manual_discount_fnb));
    const totalDeductions = commissionAmount + promoDiscount + manualDiscount;
    const grandTotal = money(transaction.grand_total);
    const netTotal = Math.max(0, grandTotal - commissionAmount);

    const trxOrderIds = parseFnbOrderIds(transaction.fnb_order_ids);
    const consolidatedFnb = new Map();
    for (const oId of trxOrderIds) {
      const orderItems = fnbItemsByOrderId.get(oId) || [];
      for (const item of orderItems) {
        const key = item.menu_id || item.menu_name;
        const existing = consolidatedFnb.get(key);
        if (existing) {
          existing.quantity += item.quantity;
          existing.subtotal += item.subtotal;
        } else {
          consolidatedFnb.set(key, { ...item });
        }
      }
    }
    const trxFnbItems = Array.from(consolidatedFnb.values()).sort((a, b) => b.subtotal - a.subtotal);
    const trxLcDetails = lcDetailsByTrxId.get(transaction.transaction_id) || [];

    return {
      transaction_id: transaction.transaction_id,
      room_id: transaction.room_id,
      room_name: transaction.room_name,
      start_time: iso(transaction.start_time),
      start_time_wib: transaction.start_time ? toJakartaIsoString(transaction.start_time) : '',
      end_time: iso(transaction.end_time),
      end_time_wib: transaction.end_time ? toJakartaIsoString(transaction.end_time) : '',
      duration_minutes: Number(transaction.duration_minutes || 0),
      room_total: money(transaction.room_total),
      fnb_total: money(transaction.fnb_total),
      lc_total: money(transaction.lc_total),
      grand_total: grandTotal,
      fnb_items: trxFnbItems,
      lc_details: trxLcDetails,
      sales_commission: commission ? {
        commission_id: commission.commission_id,
        transaction_id: commission.transaction_id,
        operational_date: commission.operational_date ? (commission.operational_date.toISOString ? commission.operational_date.toISOString().split('T')[0] : String(commission.operational_date)) : '',
        basis_type: basisType,
        basis_amount: basisAmount,
        commission_percent: commissionPercent,
        commission_amount: commissionAmount,
        recipient_name: recipientName,
        cashier_name: cashierName,
        note: note,
        created_at: iso(commission.created_at)
      } : null,
      sales_commission_amount: commissionAmount,
      sales_commission_percent: commissionPercent,
      sales_commission_recipient: recipientName,
      sales_commission_basis: basisType,
      promo_discount: promoDiscount,
      manual_discount: manualDiscount,
      total_deductions: totalDeductions,
      net_total: netTotal,
      fnb_order_ids: transaction.fnb_order_ids || '',
      payment_method: transaction.payment_method || '',
      payment_status: transaction.payment_status || '',
      cash_amount: paymentBreakdown.cash_amount,
      transfer_amount: paymentBreakdown.transfer_amount,
      cashier_name: transaction.cashier_name || '',
      booking_mode: transaction.booking_mode || '',
      package_id: transaction.package_id || '',
      package_name: transaction.package_name || '',
      package_total: money(transaction.package_total),
      promo_code: transaction.promo_code || '',
      manual_discount_room: money(transaction.manual_discount_room),
      manual_discount_fnb: money(transaction.manual_discount_fnb),
      manual_discount_reason: transaction.manual_discount_reason || '',
      manual_discount_by: transaction.manual_discount_by || '',
      manual_discount_at: iso(transaction.manual_discount_at),
      manual_discount_at_wib: transaction.manual_discount_at ? toJakartaIsoString(transaction.manual_discount_at) : '',
      corrected_at: iso(transaction.corrected_at),
      corrected_at_wib: transaction.corrected_at ? toJakartaIsoString(transaction.corrected_at) : '',
      corrected_by: transaction.corrected_by || '',
      correction_note: transaction.correction_note || '',
      billable_room_minutes: transaction.billable_room_minutes === null || transaction.billable_room_minutes === undefined ? null : Number(transaction.billable_room_minutes || 0),
      free_room_minutes: Number(transaction.free_room_minutes || 0),
      room_discount_amount: money(transaction.room_discount_amount),
      room_upgrade_total: money(transaction.room_upgrade_total),
      room_journey: Array.isArray(transaction.room_journey_json)
        ? transaction.room_journey_json
        : [],
      operational_date: transaction.operational_date ? (transaction.operational_date.toISOString ? transaction.operational_date.toISOString().split('T')[0] : String(transaction.operational_date)) : '',
      created_at: iso(transaction.created_at)
    };
  });

  const fnbSoldSummary = await buildFnbSoldSummary(transactionsRes.rows);
  const fnbPhysicalConsumption = await buildFnbPhysicalConsumption(transactionsRes.rows);
  const bundleRecipes = await getActiveBundleRecipes();

  const summary = transactions.reduce((acc, transaction) => {
    const grandTotal = money(transaction.grand_total);
    const commAmount = money(transaction.sales_commission_amount);
    const promoDisc = money(transaction.promo_discount);
    const manualDisc = money(transaction.manual_discount);
    const totalDeductions = commAmount + promoDisc + manualDisc;

    acc.total_transactions += 1;
    acc.total_revenue_all += grandTotal;
    acc.total_room_revenue += money(transaction.room_total);
    acc.total_fnb_revenue += money(transaction.fnb_total);
    acc.total_lc_revenue += money(transaction.lc_total);
    acc.total_sales_commission += commAmount;
    acc.total_promo_discount += promoDisc;
    acc.total_manual_discount += manualDisc;
    acc.total_deductions += totalDeductions;
    acc.net_revenue_all += Math.max(0, grandTotal - commAmount);
    if (commAmount > 0) acc.transactions_with_commission += 1;
    if (totalDeductions > 0) acc.transactions_with_deductions += 1;

    if (transaction.payment_status === 'paid') {
      acc.paid_transactions += 1;
      acc.paid_revenue += grandTotal;
      acc.paid_sales_commission += commAmount;
      acc.net_paid_revenue += Math.max(0, grandTotal - commAmount);
      if (transaction.cash_amount > 0) acc.cash_revenue += money(transaction.cash_amount);
      if (transaction.transfer_amount > 0) acc.transfer_revenue += money(transaction.transfer_amount);
    } else {
      acc.unpaid_transactions += 1;
      acc.unpaid_revenue += grandTotal;
    }

    return acc;
  }, {
    total_transactions: 0,
    paid_transactions: 0,
    unpaid_transactions: 0,
    paid_revenue: 0,
    unpaid_revenue: 0,
    cash_revenue: 0,
    transfer_revenue: 0,
    total_revenue_all: 0,
    net_revenue_all: 0,
    total_room_revenue: 0,
    total_fnb_revenue: 0,
    total_lc_revenue: 0,
    total_sales_commission: 0,
    paid_sales_commission: 0,
    net_paid_revenue: 0,
    total_promo_discount: 0,
    total_manual_discount: 0,
    total_deductions: 0,
    transactions_with_commission: 0,
    transactions_with_deductions: 0,
    open_fnb_revenue: openFnbOrders.reduce((total, order) => total + money(order.order_total), 0),
    occupied_rooms: rooms.filter(room => room.status === 'occupied').length,
    available_rooms: rooms.filter(room => room.status === 'available').length,
    cleaning_rooms: rooms.filter(room => room.status === 'cleaning').length
  });

  const closings = closingsRes.rows.map(closing => ({
    ...closing,
    paid_revenue: money(closing.paid_revenue),
    unpaid_revenue: money(closing.unpaid_revenue),
    total_revenue: money(closing.total_revenue),
    cash_expected: money(closing.cash_expected),
    cash_actual: money(closing.cash_actual),
    cash_difference: money(closing.cash_difference),
    sales_commission_total: money(closing.sales_commission_total),
    net_revenue_after_commission: money(closing.net_revenue_after_commission),
    operational_expense_total: money(closing.operational_expense_total),
    created_at: iso(closing.created_at),
    updated_at: iso(closing.updated_at)
  }));

  const localMonthly = await getLocalMonthlyHistory(endDate, analyticsData, period, 12);

  return {
    mirror_version: 'owner-mirror-snapshot-v1',
    generated_at: new Date().toISOString(),
    generated_at_wib: toJakartaIsoString(new Date()),
    mode: 'local_read_only_snapshot',
    period,
    operational_date_start: startDate,
    operational_date_end: endDate,
    summary,
    fnb_sold_summary: fnbSoldSummary,
    fnb_sold_items: fnbSoldSummary.items,
    fnb_physical_consumption: fnbPhysicalConsumption,
    bundle_recipes: bundleRecipes,
    lc_performance: lcPerformance,
    lc_performance_items: lcPerformance.items,
    rooms,
    open_fnb_orders: openFnbOrders,
    transactions,
    sales_commissions: (salesCommissionsRes?.rows || []).map(row => ({
      commission_id: row.commission_id,
      transaction_id: row.transaction_id,
      operational_date: row.operational_date ? (row.operational_date.toISOString ? row.operational_date.toISOString().split('T')[0] : String(row.operational_date)) : '',
      basis_type: row.basis_type || 'grand_total',
      basis_amount: money(row.basis_amount),
      commission_percent: Number(row.commission_percent || 0),
      commission_amount: money(row.commission_amount),
      recipient_name: row.recipient_name || '',
      cashier_name: row.cashier_name || '',
      note: row.note || '',
      created_at: iso(row.created_at)
    })),
    cashier_closings: closings,
    inventory_summary: inventoryData?.summary || { total_items: 0, safe_items: 0, low_items: 0, negative_items: 0, categories: [] },
    inventory_items: inventoryData?.items || [],
    analytics: analyticsData,
    monthly_history: localMonthly.monthly_history,
    monthly_comparison: localMonthly.monthly_comparison,
    sync_status: outboxStatus
  };
}

async function saveOwnerMirrorSnapshot(snapshot, sourceId = 'happy-song-local') {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Payload snapshot mirror tidak valid.');
  }

  const period = snapshot.period || '';
  const operationalDateStart = snapshot.operational_date_start || null;
  const operationalDateEnd = snapshot.operational_date_end || null;
  const payloadJson = JSON.stringify(snapshot);
  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${sourceId}|${period}|${operationalDateStart || ''}|${operationalDateEnd || ''}`
    ]);

    const existing = await client.query(`
      SELECT snapshot_id
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND COALESCE(period, '') = COALESCE($2, '')
        AND COALESCE(operational_date_start, DATE '1900-01-01') = COALESCE($3::date, DATE '1900-01-01')
        AND COALESCE(operational_date_end, DATE '1900-01-01') = COALESCE($4::date, DATE '1900-01-01')
      ORDER BY received_at DESC, snapshot_id DESC
      LIMIT 1
      FOR UPDATE
    `, [sourceId, period, operationalDateStart, operationalDateEnd]);

    const result = existing.rowCount > 0
      ? await client.query(`
          UPDATE owner_mirror_snapshots
          SET mirror_version = $2,
              generated_at = $3,
              generated_at_wib = $4,
              period = $5,
              operational_date_start = $6,
              operational_date_end = $7,
              payload_json = $8,
              received_at = CURRENT_TIMESTAMP
          WHERE snapshot_id = $1
          RETURNING snapshot_id, source_id, received_at
        `, [
          existing.rows[0].snapshot_id,
          snapshot.mirror_version || '',
          snapshot.generated_at || null,
          snapshot.generated_at_wib || '',
          period,
          operationalDateStart,
          operationalDateEnd,
          payloadJson
        ])
      : await client.query(`
          INSERT INTO owner_mirror_snapshots (
            source_id, mirror_version, generated_at, generated_at_wib, period,
            operational_date_start, operational_date_end, payload_json
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING snapshot_id, source_id, received_at
        `, [
          sourceId,
          snapshot.mirror_version || '',
          snapshot.generated_at || null,
          snapshot.generated_at_wib || '',
          period,
          operationalDateStart,
          operationalDateEnd,
          payloadJson
        ]);

    const dedupe = await client.query(`
      WITH ranked AS (
        SELECT
          snapshot_id,
          ROW_NUMBER() OVER (
            PARTITION BY source_id, COALESCE(period, ''), operational_date_start, operational_date_end
            ORDER BY received_at DESC, snapshot_id DESC
          ) AS row_number
        FROM owner_mirror_snapshots
        WHERE source_id = $1
      )
      DELETE FROM owner_mirror_snapshots target
      USING ranked
      WHERE target.snapshot_id = ranked.snapshot_id
        AND ranked.row_number > 1
    `, [sourceId]);

    const retentionDays = Math.max(7, parseInt(process.env.OWNER_MIRROR_RETENTION_DAYS || '45', 10) || 45);
    const monthlyRetentionDays = Math.max(366, parseInt(process.env.OWNER_MIRROR_MONTHLY_RETENTION_DAYS || '430', 10) || 430);
    const retention = await client.query(`
      DELETE FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND (
          (
            COALESCE(period, '') NOT IN ('thismonth', 'lastmonth')
            AND received_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day')
          )
          OR (
            COALESCE(period, '') IN ('thismonth', 'lastmonth')
            AND COALESCE(operational_date_end, received_at::date) < (CURRENT_DATE - ($3::int * INTERVAL '1 day'))
          )
        )
    `, [sourceId, retentionDays, monthlyRetentionDays]);

    // Untuk snapshot rekap bulanan (thismonth/lastmonth) yang usianya lewat retentionDays, simpan 1 snapshot terbaru per bulan kalender
    await client.query(`
      WITH old_monthly_ranked AS (
        SELECT
          snapshot_id,
          ROW_NUMBER() OVER (
            PARTITION BY source_id, TO_CHAR(COALESCE(operational_date_start, received_at::date), 'YYYY-MM')
            ORDER BY operational_date_end DESC NULLS LAST, received_at DESC, snapshot_id DESC
          ) AS month_rank
        FROM owner_mirror_snapshots
        WHERE source_id = $1
          AND period IN ('thismonth', 'lastmonth')
          AND received_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day')
      )
      DELETE FROM owner_mirror_snapshots target
      USING old_monthly_ranked r
      WHERE target.snapshot_id = r.snapshot_id
        AND r.month_rank > 1
    `, [sourceId, retentionDays]);

    await client.query('COMMIT');

    return {
      snapshot_id: result.rows[0].snapshot_id,
      source_id: result.rows[0].source_id,
      received_at: iso(result.rows[0].received_at),
      deduped_snapshots: dedupe.rowCount || 0,
      retention_deleted_snapshots: retention.rowCount || 0,
      retention_days: retentionDays
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function deriveAnalyticsFromSnapshotPayload(payload = {}, period = 'today') {
  const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
  const paidTrx = transactions.filter(t => t.payment_status === 'paid');
  const summary = payload.summary || {};
  const rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
  const totalRoomsCount = Math.max(1, rooms.length || 1);
  const operationalHoursPerDay = 18;
  const durationDays = payload.operational_date_start && payload.operational_date_end
    ? Math.max(1, Math.round((new Date(payload.operational_date_end) - new Date(payload.operational_date_start)) / 86400000) + 1)
    : 1;
  const availableRoomHours = totalRoomsCount * operationalHoursPerDay * durationDays;

  const totalRevenue = money(summary.paid_revenue !== undefined ? summary.paid_revenue : paidTrx.reduce((s, t) => s + money(t.grand_total), 0));
  const roomRevenue = money(summary.total_room_revenue !== undefined ? summary.total_room_revenue : paidTrx.reduce((s, t) => s + money(t.room_total), 0));
  const fnbRevenue = money(summary.total_fnb_revenue !== undefined ? summary.total_fnb_revenue : paidTrx.reduce((s, t) => s + money(t.fnb_total), 0));
  const lcRevenue = money(summary.total_lc_revenue !== undefined ? summary.total_lc_revenue : paidTrx.reduce((s, t) => s + money(t.lc_total), 0));
  const discounts = money(summary.total_promo_discount || 0) + money(summary.total_manual_discount || 0);

  const curRevPah = availableRoomHours > 0 ? Math.round(roomRevenue / availableRoomHours) : 0;
  const curAov = paidTrx.length > 0 ? Math.round(totalRevenue / paidTrx.length) : 0;
  const extCount = paidTrx.filter(t => Number(t.duration_minutes || 0) > 120).length;
  const lcCount = paidTrx.filter(t => money(t.lc_total) > 0).length;
  const fnbHpp = Math.round(fnbRevenue * 0.4);
  const fnbGrossProfit = Math.max(0, fnbRevenue - fnbHpp);
  const fnbMarginPercent = fnbRevenue > 0 ? Math.round((fnbGrossProfit / fnbRevenue) * 1000) / 10 : 0;

  // 24 Hour sequence (10:00 to 09:00 next day)
  const hourlySequence = [];
  for (let i = 0; i < 24; i++) {
    const h = (10 + i) % 24;
    const inHour = paidTrx.filter(t => {
      const dtStr = t.start_time_wib || t.start_time || '';
      if (!dtStr) return false;
      const hrs = getJakartaHour(dtStr);
      return hrs === h;
    });
    const rev = inHour.reduce((s, t) => s + money(t.grand_total), 0);
    const hours = Math.round(inHour.reduce((s, t) => s + Number(t.duration_minutes || 0), 0) / 60 * 10) / 10;
    const sessions = inHour.length;

    hourlySequence.push({
      hour: h,
      hourLabel: `${String(h).padStart(2, '0')}:00`,
      currentRevenue: rev,
      compareRevenue: 0,
      currentRoomHours: hours,
      compareRoomHours: 0,
      currentSessions: sessions,
      compareSessions: 0,
      hour_wib: h,
      session_count: sessions,
      hourly_revenue: rev,
      hourly_room_hours: hours
    });
  }

  // Daily sequence
  const dailyMap = new Map();
  for (const t of paidTrx) {
    const d = t.operational_date || (t.start_time_wib ? String(t.start_time_wib).split('T')[0] : '2026-09-20');
    if (!dailyMap.has(d)) {
      dailyMap.set(d, {
        date: d,
        currentRevenue: 0,
        currentRoomHours: 0,
        currentSessions: 0,
        operational_date: d,
        trx_count: 0,
        daily_revenue: 0,
        daily_room_hours: 0
      });
    }
    const item = dailyMap.get(d);
    item.trx_count += 1;
    item.currentSessions += 1;
    item.daily_revenue += money(t.grand_total);
    item.currentRevenue += money(t.grand_total);
    const addedHours = Math.round(Number(t.duration_minutes || 0) / 60 * 10) / 10;
    item.daily_room_hours += addedHours;
    item.currentRoomHours += addedHours;
  }
  const dailySequence = Array.from(dailyMap.values()).sort((a, b) => (a.date || a.operational_date).localeCompare(b.date || b.operational_date));

  // Day of week pattern
  const dayNamesId = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
  const dowList = dayNamesId.map(name => ({
    dayName: name,
    day_name: name,
    totalSessions: 0,
    total_sessions: 0,
    totalRevenue: 0,
    total_revenue: 0,
    totalRoomHours: 0,
    total_room_hours: 0
  }));
  for (const t of paidTrx) {
    const dStr = t.operational_date || '';
    if (dStr) {
      const [y, m, d] = dStr.split('-').map(Number);
      if (y && m && d) {
        const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
        const gt = money(t.grand_total);
        const rmHours = Math.round(Number(t.duration_minutes || 0) / 60 * 10) / 10;
        dowList[dow].totalSessions += 1;
        dowList[dow].total_sessions += 1;
        dowList[dow].totalRevenue += gt;
        dowList[dow].total_revenue += gt;
        dowList[dow].totalRoomHours += rmHours;
        dowList[dow].total_room_hours += rmHours;
      }
    }
  }

  // Room Leaderboard
  const roomMap = new Map();
  for (const t of paidTrx) {
    const rName = t.room_name || t.room_id || 'Room';
    if (!roomMap.has(rName)) {
      roomMap.set(rName, {
        room_id: t.room_id,
        room_name: rName,
        total_sessions: 0,
        session_count: 0,
        total_revenue: 0,
        total_grand_revenue: 0,
        total_hours: 0,
        total_room_hours: 0
      });
    }
    const rm = roomMap.get(rName);
    rm.session_count += 1;
    rm.total_sessions += 1;
    rm.total_revenue += money(t.grand_total);
    rm.total_grand_revenue += money(t.grand_total);
    const rmHours = Math.round(Number(t.duration_minutes || 0) / 60 * 10) / 10;
    rm.total_room_hours += rmHours;
    rm.total_hours += rmHours;
  }
  const roomLeaderboard = Array.from(roomMap.values()).sort((a, b) => b.total_revenue - a.total_revenue);

  // FnB Leaderboard
  const fnbSold = Array.isArray(payload.fnb_sold_items) ? payload.fnb_sold_items : (payload.fnb_sold_summary?.items || []);
  const fnbLeaderboard = fnbSold.slice(0, 10).map(f => ({
    item_id: f.menu_id || '',
    item_name: f.menu_name || '',
    menu_id: f.menu_id || '',
    menu_name: f.menu_name || '',
    category: f.category || 'F&B',
    qty_sold: Number(f.quantity || 0),
    total_quantity: Number(f.quantity || 0),
    total_sales: money(f.revenue || 0),
    total_revenue: money(f.revenue || 0)
  }));

  return {
    filters: {
      period,
      startDate: payload.operational_date_start,
      endDate: payload.operational_date_end,
      durationDays,
      totalRoomsCount,
      availableRoomHours,
      operationalHoursPerDay
    },
    kpi: {
      totalRevenue: {
        current: totalRevenue,
        compare: 0,
        deltaPercent: 0,
        trxCount: paidTrx.length
      },
      revPah: {
        current: curRevPah,
        compare: 0,
        deltaPercent: 0,
        availableHours: availableRoomHours
      },
      avgSpendPerRoom: {
        current: curAov,
        compare: 0,
        deltaPercent: 0
      },
      roomOccupancyRate: {
        currentPercent: availableRoomHours > 0 ? Math.round(((paidTrx.reduce((s, t) => s + Number(t.duration_minutes || 0), 0) / 60) / availableRoomHours) * 1000) / 10 : 0,
        comparePercent: 0,
        deltaPercent: 0,
        availableHours: availableRoomHours
      },
      fnbGrossMargin: {
        grossSales: fnbRevenue,
        currentPercent: fnbMarginPercent,
        grossProfit: fnbGrossProfit,
        totalHpp: fnbHpp
      },
      roomExtensionRate: {
        currentPercent: paidTrx.length > 0 ? Math.round((extCount / paidTrx.length) * 1000) / 10 : 0,
        comparePercent: 0,
        deltaPercent: 0,
        extendedSessions: extCount,
        totalSessions: paidTrx.length
      },
      lcAttachmentRate: {
        currentPercent: paidTrx.length > 0 ? Math.round((lcCount / paidTrx.length) * 1000) / 10 : 0,
        comparePercent: 0,
        deltaPercent: 0,
        lcSessions: lcCount,
        totalSessions: paidTrx.length
      },
      discountLeakage: {
        current: discounts,
        compare: 0,
        deltaPercent: 0
      }
    },
    revenueComposition: {
      roomTotal: roomRevenue,
      fnbTotal: fnbRevenue,
      lcTotal: lcRevenue,
      discounts,
      netRevenue: totalRevenue
    },
    paymentBreakdown: {
      cash: money(summary.cash_revenue),
      transfer: money(summary.transfer_revenue)
    },
    hourlyTraffic: hourlySequence,
    dailyTrend: dailySequence.length ? dailySequence : [{ operational_date: payload.operational_date_start || '2026-09-20', trx_count: paidTrx.length, daily_revenue: totalRevenue, daily_room_hours: 15 }],
    dayOfWeekPattern: {
      days: dowList,
      peakDay: "Minggu",
      slowestDay: "Senin"
    },
    roomLeaderboard,
    fnbLeaderboard
  };
}

function deriveFnbPhysicalConsumptionFromSnapshotPayload(payload) {
  const invItems = Array.isArray(payload.inventory_items) ? payload.inventory_items : (payload.inventory?.items || []);
  const fnbSold = Array.isArray(payload.fnb_sold_items) ? payload.fnb_sold_items : (payload.fnb_sold_summary?.items || []);

  if (invItems.length === 0) return [];

  const consumptionMap = new Map();
  for (const inv of invItems) {
    const key = inv.stock_item_id || inv.stock_item_name;
    consumptionMap.set(key, {
      stock_item_id: inv.stock_item_id || '',
      stock_item_name: inv.stock_item_name || '',
      category: inv.category || 'General',
      unit: inv.unit || 'pcs',
      current_stock: Number(inv.stock_qty || 0),
      ala_carte_qty: 0,
      package_qty: 0,
      total_consumed: 0
    });
  }

  // Bangun kamus resep bundle dinamis (gabungan BASELINE_BUNDLE_BOMS dan payload.bundle_recipes jika ada)
  const bundleRecipesMap = new Map();
  for (const [bundleKey, comps] of Object.entries(BASELINE_BUNDLE_BOMS)) {
    bundleRecipesMap.set(bundleKey.toLowerCase().trim(), comps);
  }

  const payloadRecipes = Array.isArray(payload.bundle_recipes) ? payload.bundle_recipes : [];
  for (const r of payloadRecipes) {
    const keyName = (r.menu_name || r.package_name || '').toLowerCase().trim();
    const keyId = (r.menu_id || r.package_id || '').toLowerCase().trim();
    const compObj = {
      stock_item_id: r.item_id || r.stock_item_id || r.component_ref_id || '',
      stock_item_name: r.stock_item_name || r.component_name || '',
      qty_used: Number(r.qty_used || r.qty || 1),
      unit: r.unit || 'pcs',
      component_mode: r.component_mode || 'included'
    };
    if (keyName) {
      if (!bundleRecipesMap.has(keyName)) bundleRecipesMap.set(keyName, []);
      bundleRecipesMap.get(keyName).push(compObj);
    }
    if (keyId) {
      if (!bundleRecipesMap.has(keyId)) bundleRecipesMap.set(keyId, []);
      bundleRecipesMap.get(keyId).push(compObj);
    }
  }

  function findInvEntry(refId, refName) {
    if (refId && consumptionMap.has(refId)) return consumptionMap.get(refId);
    if (refName) {
      const target = refName.toLowerCase().trim();
      for (const val of consumptionMap.values()) {
        if (val.stock_item_name && val.stock_item_name.toLowerCase().trim() === target) {
          return val;
        }
      }
    }
    return null;
  }

  for (const sold of fnbSold) {
    const q = Number(sold.quantity || sold.quantity_sold || 0);
    if (q <= 0) continue;

    const soldName = (sold.menu_name || '').toLowerCase().trim();
    const soldId = (sold.menu_id || '').toLowerCase().trim();

    // Cek apakah menu ini adalah paket/bundle
    const bundleComps = bundleRecipesMap.get(soldName) || bundleRecipesMap.get(soldId);
    if (bundleComps && bundleComps.length > 0) {
      for (const comp of bundleComps) {
        let entry = findInvEntry(comp.stock_item_id, comp.stock_item_name);
        const needed = q * Number(comp.qty_used || 1);
        if (entry) {
          entry.package_qty += needed;
          entry.total_consumed += needed;
        } else if (comp.stock_item_id || comp.stock_item_name) {
          const newEntry = {
            stock_item_id: comp.stock_item_id || '',
            stock_item_name: comp.stock_item_name || '',
            category: 'Paket F&B',
            unit: comp.unit || 'pcs',
            current_stock: 0,
            ala_carte_qty: 0,
            package_qty: needed,
            total_consumed: needed
          };
          consumptionMap.set(newEntry.stock_item_id || newEntry.stock_item_name, newEntry);
        }
      }
    } else {
      let entry = findInvEntry(sold.menu_id || sold.stock_item_id, sold.menu_name);
      if (entry) {
        entry.ala_carte_qty += q;
        entry.total_consumed += q;
      }
    }
  }

  return Array.from(consumptionMap.values())
    .filter(item => item.total_consumed > 0)
    .sort((a, b) => (b.total_consumed - a.total_consumed) || a.stock_item_name.localeCompare(b.stock_item_name));
}

function mergeOwnerMirrorPayloads(payloads, range) {
  const allTrx = [];
  const trxSeen = new Set();
  const allClosings = [];
  const closingSeen = new Set();
  const fnbItemsMap = new Map();
  const lcItemsMap = new Map();
  const physicalItemsMap = new Map();

  let totalRev = 0;
  let paidRev = 0;
  let unpaidRev = 0;
  let cashRev = 0;
  let transferRev = 0;
  let roomRev = 0;
  let fnbRev = 0;
  let lcRev = 0;
  let salesComm = 0;
  let paidSalesComm = 0;
  let paidTrxCount = 0;
  let unpaidTrxCount = 0;

  const allBundleRecipes = [];
  const bundleRecipesSeen = new Set();

  for (const p of payloads) {
    const trxs = Array.isArray(p.transactions) ? p.transactions : [];
    for (const t of trxs) {
      if (!trxSeen.has(t.transaction_id)) {
        trxSeen.add(t.transaction_id);
        allTrx.push(t);

        const gt = money(t.grand_total);
        const comm = money(t.sales_commission_amount || t.sales_commission?.commission_amount || 0);
        totalRev += gt;
        roomRev += money(t.room_total);
        fnbRev += money(t.fnb_total);
        lcRev += money(t.lc_total);
        salesComm += comm;

        if (t.payment_status === 'paid') {
          paidTrxCount++;
          paidRev += gt;
          paidSalesComm += comm;
          cashRev += money(t.cash_amount);
          transferRev += money(t.transfer_amount);
        } else {
          unpaidTrxCount++;
          unpaidRev += gt;
        }
      }
    }

    const closings = Array.isArray(p.cashier_closings) ? p.cashier_closings : [];
    for (const c of closings) {
      const cKey = c.closing_id || `${c.closing_date}_${c.cashier_name}`;
      if (!closingSeen.has(cKey)) {
        closingSeen.add(cKey);
        allClosings.push(c);
      }
    }

    const fnbItems = Array.isArray(p.fnb_sold_items) ? p.fnb_sold_items : (p.fnb_sold_summary?.items || []);
    for (const it of fnbItems) {
      const key = it.menu_id || it.menu_name;
      if (!fnbItemsMap.has(key)) {
        fnbItemsMap.set(key, { ...it, quantity: Number(it.quantity || 0), revenue: money(it.revenue) });
      } else {
        const existing = fnbItemsMap.get(key);
        existing.quantity += Number(it.quantity || 0);
        existing.revenue += money(it.revenue);
      }
    }

    const lcItems = Array.isArray(p.lc_performance?.items) ? p.lc_performance.items : (p.lc_performance_items || []);
    for (const it of lcItems) {
      const key = it.lc_id || it.lc_name;
      if (!lcItemsMap.has(key)) {
        lcItemsMap.set(key, {
          ...it,
          session_count: Number(it.session_count || 0),
          total_duration_minutes: Number(it.total_duration_minutes || 0),
          total_fee: money(it.total_fee)
        });
      } else {
        const existing = lcItemsMap.get(key);
        existing.session_count += Number(it.session_count || 0);
        existing.total_duration_minutes += Number(it.total_duration_minutes || 0);
        existing.total_fee += money(it.total_fee);
      }
    }

    let physicalItems = Array.isArray(p.fnb_physical_consumption) && p.fnb_physical_consumption.length > 0
      ? p.fnb_physical_consumption
      : deriveFnbPhysicalConsumptionFromSnapshotPayload(p);

    for (const it of physicalItems) {
      const key = it.stock_item_id || it.stock_item_name;
      if (!physicalItemsMap.has(key)) {
        physicalItemsMap.set(key, {
          stock_item_id: it.stock_item_id || '',
          stock_item_name: it.stock_item_name || '',
          category: it.category || 'General',
          unit: it.unit || 'pcs',
          ala_carte_qty: Number(it.ala_carte_qty || 0),
          package_qty: Number(it.package_qty || 0),
          total_consumed: Number(it.total_consumed || 0),
          current_stock: Number(it.current_stock || 0)
        });
      } else {
        const existing = physicalItemsMap.get(key);
        existing.ala_carte_qty += Number(it.ala_carte_qty || 0);
        existing.package_qty += Number(it.package_qty || 0);
        existing.total_consumed += Number(it.total_consumed || 0);
        if (it.current_stock !== undefined && it.current_stock !== null) {
          existing.current_stock = Number(it.current_stock || 0);
        }
      }
    }

    const pRecipes = Array.isArray(p.bundle_recipes) ? p.bundle_recipes : [];
    for (const br of pRecipes) {
      const k = `${br.menu_id || br.menu_name}:${br.item_id || br.stock_item_name}`;
      if (!bundleRecipesSeen.has(k)) {
        bundleRecipesSeen.add(k);
        allBundleRecipes.push(br);
      }
    }
  }

  const fnbMergedItems = Array.from(fnbItemsMap.values()).sort((a, b) => b.revenue - a.revenue);
  const lcMergedItems = Array.from(lcItemsMap.values()).sort((a, b) => b.total_fee - a.total_fee);
  const physicalMergedItems = Array.from(physicalItemsMap.values())
    .sort((a, b) => (b.total_consumed - a.total_consumed) || a.stock_item_name.localeCompare(b.stock_item_name));
  const base = payloads[0] || {};

  const merged = {
    ...base,
    period: 'custom',
    operational_date_start: range.startDate,
    operational_date_end: range.endDate,
    transactions: allTrx,
    cashier_closings: allClosings,
    summary: {
      ...(base.summary || {}),
      total_transactions: allTrx.length,
      paid_transactions: paidTrxCount,
      unpaid_transactions: unpaidTrxCount,
      total_revenue_all: totalRev,
      paid_revenue: paidRev,
      unpaid_revenue: unpaidRev,
      cash_revenue: cashRev,
      transfer_revenue: transferRev,
      total_room_revenue: roomRev,
      total_fnb_revenue: fnbRev,
      total_lc_revenue: lcRev,
      total_sales_commission: salesComm,
      paid_sales_commission: paidSalesComm,
      net_paid_revenue: Math.max(0, paidRev - paidSalesComm),
      transactions_with_commission: allTrx.filter(t => money(t.sales_commission_amount || t.sales_commission?.commission_amount || 0) > 0).length
    },
    fnb_sold_summary: {
      total_qty: fnbMergedItems.reduce((s, it) => s + it.quantity, 0),
      total_revenue: fnbMergedItems.reduce((s, it) => s + it.revenue, 0),
      unique_items: fnbMergedItems.length,
      order_count: allTrx.filter(t => money(t.fnb_total) > 0).length,
      items: fnbMergedItems
    },
    fnb_sold_items: fnbMergedItems,
    fnb_physical_consumption: physicalMergedItems,
    bundle_recipes: allBundleRecipes,
    lc_performance: {
      active_lc_count: lcMergedItems.length,
      total_sessions: lcMergedItems.reduce((s, it) => s + it.session_count, 0),
      total_duration_minutes: lcMergedItems.reduce((s, it) => s + it.total_duration_minutes, 0),
      total_fee: lcMergedItems.reduce((s, it) => s + it.total_fee, 0),
      items: lcMergedItems
    }
  };

  merged.analytics = deriveAnalyticsFromSnapshotPayload(merged, 'custom');
  return merged;
}

function filterOwnerMirrorPayloadByDateRange(payload, range) {
  const allTrx = [];
  const allClosings = [];

  let totalRev = 0;
  let paidRev = 0;
  let unpaidRev = 0;
  let cashRev = 0;
  let transferRev = 0;
  let roomRev = 0;
  let fnbRev = 0;
  let lcRev = 0;
  let salesComm = 0;
  let paidSalesComm = 0;
  let paidTrxCount = 0;
  let unpaidTrxCount = 0;

  for (const t of (payload.transactions || [])) {
    const d = t.operational_date || (t.start_time_wib ? String(t.start_time_wib).split('T')[0] : '');
    if (d && d >= range.startDate && d <= range.endDate) {
      allTrx.push(t);
      const gt = money(t.grand_total);
      const comm = money(t.sales_commission_amount || t.sales_commission?.commission_amount || 0);
      totalRev += gt;
      roomRev += money(t.room_total);
      fnbRev += money(t.fnb_total);
      lcRev += money(t.lc_total);
      salesComm += comm;

      if (t.payment_status === 'paid') {
        paidTrxCount++;
        paidRev += gt;
        paidSalesComm += comm;
        cashRev += money(t.cash_amount);
        transferRev += money(t.transfer_amount);
      } else {
        unpaidTrxCount++;
        unpaidRev += gt;
      }
    }
  }

  for (const c of (payload.cashier_closings || [])) {
    const cd = formatOperationalDateKey(c.closing_date);
    if (cd && cd >= range.startDate && cd <= range.endDate) {
      allClosings.push(c);
    }
  }

  const fnbSold = Array.isArray(payload.fnb_sold_items) ? payload.fnb_sold_items : (payload.fnb_sold_summary?.items || []);
  const lcItems = Array.isArray(payload.lc_performance?.items) ? payload.lc_performance.items : (payload.lc_performance_items || []);
  const physicalItems = Array.isArray(payload.fnb_physical_consumption) && payload.fnb_physical_consumption.length > 0
    ? payload.fnb_physical_consumption
    : deriveFnbPhysicalConsumptionFromSnapshotPayload(payload);

  const filtered = {
    ...payload,
    period: 'custom',
    operational_date_start: range.startDate,
    operational_date_end: range.endDate,
    transactions: allTrx,
    cashier_closings: allClosings,
    summary: {
      ...(payload.summary || {}),
      total_transactions: allTrx.length,
      paid_transactions: paidTrxCount,
      unpaid_transactions: unpaidTrxCount,
      total_revenue_all: totalRev,
      paid_revenue: paidRev,
      unpaid_revenue: unpaidRev,
      cash_revenue: cashRev,
      transfer_revenue: transferRev,
      total_room_revenue: roomRev,
      total_fnb_revenue: fnbRev,
      total_lc_revenue: lcRev,
      total_sales_commission: salesComm,
      paid_sales_commission: paidSalesComm,
      net_paid_revenue: Math.max(0, paidRev - paidSalesComm),
      transactions_with_commission: allTrx.filter(t => money(t.sales_commission_amount || t.sales_commission?.commission_amount || 0) > 0).length
    },
    fnb_sold_summary: payload.fnb_sold_summary || { items: fnbSold },
    lc_performance: payload.lc_performance || { items: lcItems },
    fnb_physical_consumption: physicalItems,
    bundle_recipes: Array.isArray(payload.bundle_recipes) ? payload.bundle_recipes : []
  };

  filtered.analytics = deriveAnalyticsFromSnapshotPayload(filtered, 'custom');
  return filtered;
}

function getDaysInCalendarMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function getInclusiveSpanDays(startStr, endStr) {
  if (!startStr || !endStr) return 0;
  const s = new Date(`${startStr}T00:00:00Z`).getTime();
  const e = new Date(`${endStr}T00:00:00Z`).getTime();
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return 0;
  return Math.floor((e - s) / 86400000) + 1;
}

function getLastNMonthsWindow(anchorDateStr, maxMonths = 12) {
  const cleanAnchor = formatOperationalDateKey(anchorDateStr) || formatOperationalDateKey(new Date());
  const parts = cleanAnchor.split('-').map(Number);
  const anchorYear = parts[0] || new Date().getUTCFullYear();
  const anchorMonth = parts[1] || (new Date().getUTCMonth() + 1);
  const anchorDay = parts[2] || 1;
  const count = Math.max(1, Number(maxMonths) || 12);

  const months = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    const d = new Date(Date.UTC(anchorYear, anchorMonth - 1 - offset, 1));
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    months.push(`${y}-${m}`);
  }

  const anchorYm = months[months.length - 1];
  const prevDate = new Date(Date.UTC(anchorYear, anchorMonth - 2, 1));
  const prevYm = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const daysInAnchorMonth = getDaysInCalendarMonth(anchorYear, anchorMonth);

  return {
    months,
    anchorYm,
    prevYm,
    anchorDay,
    daysInAnchorMonth,
    windowStart: `${months[0]}-01`,
    windowEnd: `${anchorYm}-${String(daysInAnchorMonth).padStart(2, '0')}`
  };
}

function computeMonthlyComparison(monthlyHistory, activeAnalytics, activePeriod, anchorDateStr, prevMonthDailyMap = null) {
  const win = getLastNMonthsWindow(anchorDateStr, 12);
  const kpiRev = activeAnalytics?.kpi?.totalRevenue;
  const kpiFilters = activeAnalytics?.filters || {};

  if (activePeriod === 'thismonth' && kpiRev && Number(kpiRev.compare || 0) > 0) {
    const current = money(kpiRev.current);
    const compare = money(kpiRev.compare);
    const diff = current - compare;
    const deltaPercent = kpiRev.deltaPercent !== undefined && kpiRev.deltaPercent !== null
      ? Number(kpiRev.deltaPercent)
      : (compare > 0 ? Math.round(((current - compare) / compare) * 1000) / 10 : null);

    return {
      current_ym: win.anchorYm,
      compare_ym: win.prevYm,
      current,
      compare,
      diff,
      delta_percent: deltaPercent,
      duration_days: Number(kpiFilters.durationDays || win.anchorDay || 0),
      current_start: kpiFilters.startDate || '',
      current_end: kpiFilters.endDate || '',
      compare_start: kpiFilters.compareStartDate || '',
      compare_end: kpiFilters.compareEndDate || '',
      mode: 'apple_to_apple'
    };
  }

  const list = Array.isArray(monthlyHistory) ? monthlyHistory : [];
  const curItem = list.find(m => m.ym === win.anchorYm) || (list.length ? list[list.length - 1] : null);
  const prevItem = list.find(m => m.ym === win.prevYm) || null;
  if (!curItem || !prevItem) return null;

  const current = money(curItem.revenue);
  let compare = money(prevItem.revenue);
  let mode = 'month_to_month';
  let durationDays = Number(curItem.days_covered || 0);

  if (curItem.is_partial && prevMonthDailyMap && prevMonthDailyMap.size > 0) {
    const endDayPart = curItem.end_date ? Number(String(curItem.end_date).split('-')[2]) : win.anchorDay;
    const dayLimit = Math.max(1, endDayPart || win.anchorDay || 1);
    let partialPrevSum = 0;
    let matchedDays = 0;
    for (const [dateKey, dayStat] of prevMonthDailyMap.entries()) {
      const dayNum = Number(String(dateKey).split('-')[2] || 0);
      if (dayNum >= 1 && dayNum <= dayLimit) {
        partialPrevSum += money(dayStat.revenue);
        matchedDays += 1;
      }
    }
    if (matchedDays > 0 && partialPrevSum > 0) {
      compare = partialPrevSum;
      mode = 'apple_to_apple';
      durationDays = dayLimit;
    }
  }

  if (compare <= 0) return null;

  const diff = current - compare;
  const deltaPercent = Math.round(((current - compare) / compare) * 1000) / 10;

  return {
    current_ym: curItem.ym,
    compare_ym: prevItem.ym,
    current,
    compare,
    diff,
    delta_percent: deltaPercent,
    duration_days: durationDays,
    current_start: curItem.start_date || '',
    current_end: curItem.end_date || '',
    compare_start: prevItem.start_date || '',
    compare_end: prevItem.end_date || '',
    mode
  };
}

function aggregateCloudMonthlyHistoryFromRows(rows, anchorDateStr, currentSnapshotPayload = null, activePeriod = '', maxMonths = 12) {
  const win = getLastNMonthsWindow(anchorDateStr, maxMonths);
  const allowedMonths = new Set(win.months);
  const dailyByMonth = new Map();
  const rangeByMonth = new Map();

  for (const row of (rows || [])) {
    const startStr = formatOperationalDateKey(row.operational_date_start);
    const endStr = formatOperationalDateKey(row.operational_date_end);
    if (!startStr || !endStr) continue;

    const startYm = startStr.slice(0, 7);
    const endYm = endStr.slice(0, 7);
    // Abaikan snapshot yang melintasi batas dua bulan (mis. last7days akhir-awal bulan) agar tidak double-counting
    if (startYm !== endYm || !allowedMonths.has(startYm)) continue;

    const summary = row.summary_json || row.payload_json?.summary || {};
    const kpiRev = row.kpi_rev_json || row.payload_json?.analytics?.kpi?.totalRevenue || {};
    const kpiOcc = row.kpi_occ_json || row.payload_json?.analytics?.kpi?.roomOccupancyRate || {};

    const rev = summary.paid_revenue !== undefined
      ? money(summary.paid_revenue)
      : (kpiRev.current !== undefined ? money(kpiRev.current) : money(summary.total_revenue_all));
    const trx = summary.paid_transactions !== undefined
      ? Number(summary.paid_transactions || 0)
      : Number(summary.total_transactions || kpiRev.trxCount || 0);
    const hours = Number(kpiOcc.currentRoomHours || 0);

    if (startStr === endStr) {
      if (!dailyByMonth.has(startYm)) dailyByMonth.set(startYm, new Map());
      const mMap = dailyByMonth.get(startYm);
      if (!mMap.has(startStr)) {
        mMap.set(startStr, { date: startStr, revenue: rev, transactions: trx, room_hours: hours });
      }
    } else {
      const spanDays = getInclusiveSpanDays(startStr, endStr);
      const existingRange = rangeByMonth.get(startYm);
      const isPreferredPeriod = row.period === 'thismonth';
      const existingIsPreferred = existingRange?.period === 'thismonth';

      if (
        !existingRange ||
        (isPreferredPeriod && !existingIsPreferred && spanDays >= existingRange.spanDays) ||
        spanDays > existingRange.spanDays ||
        (spanDays === existingRange.spanDays && rev > existingRange.revenue)
      ) {
        rangeByMonth.set(startYm, {
          period: row.period || '',
          start_date: startStr,
          end_date: endStr,
          spanDays,
          revenue: rev,
          transactions: trx,
          room_hours: hours
        });
      }
    }
  }

  const history = [];
  for (const ym of win.months) {
    const [yNum, mNum] = ym.split('-').map(Number);
    const daysInMonth = getDaysInCalendarMonth(yNum, mNum);
    const dailyMap = dailyByMonth.get(ym);
    const rangeRow = rangeByMonth.get(ym);

    let dailyDays = 0;
    let dailyRev = 0;
    let dailyTrx = 0;
    let dailyHours = 0;
    let dailyMinDate = '';
    let dailyMaxDate = '';

    if (dailyMap && dailyMap.size > 0) {
      const dates = Array.from(dailyMap.keys()).sort();
      dailyDays = dates.length;
      dailyMinDate = dates[0];
      dailyMaxDate = dates[dates.length - 1];
      for (const stat of dailyMap.values()) {
        dailyRev += money(stat.revenue);
        dailyTrx += Number(stat.transactions || 0);
        dailyHours += Number(stat.room_hours || 0);
      }
    }

    let chosen = null;
    if (rangeRow && (rangeRow.spanDays >= dailyDays || rangeRow.revenue >= dailyRev)) {
      chosen = {
        ym,
        revenue: rangeRow.revenue,
        transactions: rangeRow.transactions,
        room_hours: Math.round(rangeRow.room_hours * 10) / 10,
        start_date: rangeRow.start_date,
        end_date: rangeRow.end_date,
        days_covered: rangeRow.spanDays
      };
    } else if (dailyDays > 0) {
      chosen = {
        ym,
        revenue: dailyRev,
        transactions: dailyTrx,
        room_hours: Math.round(dailyHours * 10) / 10,
        start_date: dailyMinDate,
        end_date: dailyMaxDate,
        days_covered: dailyDays
      };
    }

    if (activePeriod === 'thismonth' && ym === win.anchorYm && currentSnapshotPayload?.summary) {
      const activePaidRev = currentSnapshotPayload.summary.paid_revenue !== undefined
        ? money(currentSnapshotPayload.summary.paid_revenue)
        : money(currentSnapshotPayload.summary.total_revenue_all);
      const activePaidTrx = currentSnapshotPayload.summary.paid_transactions !== undefined
        ? Number(currentSnapshotPayload.summary.paid_transactions || 0)
        : Number(currentSnapshotPayload.summary.total_transactions || 0);
      const activeStart = formatOperationalDateKey(currentSnapshotPayload.operational_date_start) || `${ym}-01`;
      const activeEnd = formatOperationalDateKey(currentSnapshotPayload.operational_date_end) || anchorDateStr;
      const activeHours = Number(currentSnapshotPayload.analytics?.kpi?.roomOccupancyRate?.currentRoomHours || chosen?.room_hours || 0);

      if (activePaidRev > 0 || activePaidTrx > 0 || chosen) {
        chosen = {
          ym,
          revenue: activePaidRev,
          transactions: activePaidTrx,
          room_hours: Math.round(activeHours * 10) / 10,
          start_date: activeStart,
          end_date: activeEnd,
          days_covered: getInclusiveSpanDays(activeStart, activeEnd) || chosen?.days_covered || 1
        };
      }
    }

    if (!chosen || (chosen.revenue <= 0 && chosen.transactions <= 0)) continue;

    const endDayNum = Number(String(chosen.end_date || '').split('-')[2] || 0);
    const isPartial = ym === win.anchorYm && endDayNum > 0 && endDayNum < daysInMonth;

    history.push({
      ...chosen,
      is_partial: isPartial,
      is_current_month: ym === win.anchorYm,
      is_previous_month: ym === win.prevYm
    });
  }

  // Wariskan bulan lama yang belum ada di tabel snapshot dari monthly_history bawaan kasir lokal
  const payloadMonthly = Array.isArray(currentSnapshotPayload?.monthly_history)
    ? currentSnapshotPayload.monthly_history
    : [];
  if (payloadMonthly.length > 0) {
    const existingYms = new Set(history.map(h => h.ym));
    for (const pm of payloadMonthly) {
      const ym = String(pm?.ym || '').trim();
      if (!ym || !allowedMonths.has(ym) || existingYms.has(ym)) continue;
      const rev = money(pm.revenue);
      const trx = Number(pm.transactions || 0);
      if (rev <= 0 && trx <= 0) continue;
      history.push({
        ym,
        revenue: rev,
        transactions: trx,
        room_hours: Math.round(Number(pm.room_hours || 0) * 10) / 10,
        start_date: pm.start_date || `${ym}-01`,
        end_date: pm.end_date || `${ym}-28`,
        days_covered: Number(pm.days_covered || 0),
        is_partial: ym === win.anchorYm ? Boolean(pm.is_partial) : false,
        is_current_month: ym === win.anchorYm,
        is_previous_month: ym === win.prevYm
      });
      existingYms.add(ym);
    }
    history.sort((a, b) => a.ym.localeCompare(b.ym));
  }

  // Fallback jika bulan lalu belum punya baris snapshot sendiri tapi tersedia dari analytics.kpi.totalRevenue.compare
  const hasPrev = history.some(h => h.ym === win.prevYm);
  const kpiRev = currentSnapshotPayload?.analytics?.kpi?.totalRevenue;
  if (!hasPrev && kpiRev && Number(kpiRev.compare || 0) > 0) {
    history.unshift({
      ym: win.prevYm,
      revenue: money(kpiRev.compare),
      transactions: Number(kpiRev.compareTrxCount || 0),
      room_hours: 0,
      start_date: currentSnapshotPayload?.analytics?.filters?.compareStartDate || `${win.prevYm}-01`,
      end_date: currentSnapshotPayload?.analytics?.filters?.compareEndDate || `${win.prevYm}-28`,
      days_covered: Number(currentSnapshotPayload?.analytics?.filters?.durationDays || 0),
      is_partial: false,
      is_current_month: false,
      is_previous_month: true
    });
    history.sort((a, b) => a.ym.localeCompare(b.ym));
  }

  const trimmedHistory = history.slice(-maxMonths);
  const prevDailyMap = dailyByMonth.get(win.prevYm) || null;
  const comparison = computeMonthlyComparison(
    trimmedHistory,
    currentSnapshotPayload?.analytics,
    activePeriod,
    anchorDateStr,
    prevDailyMap
  );

  return {
    monthly_history: trimmedHistory,
    monthly_comparison: comparison
  };
}

async function getCloudMonthlyHistory(sourceId, anchorDateStr, currentSnapshotPayload = null, activePeriod = '', maxMonths = 12) {
  try {
    const win = getLastNMonthsWindow(anchorDateStr, maxMonths);
    const rowsRes = await db.query(`
      SELECT
        snapshot_id,
        period,
        operational_date_start,
        operational_date_end,
        received_at,
        payload_json->'summary' AS summary_json,
        payload_json->'analytics'->'kpi'->'totalRevenue' AS kpi_rev_json,
        payload_json->'analytics'->'kpi'->'roomOccupancyRate' AS kpi_occ_json
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND operational_date_start IS NOT NULL
        AND operational_date_end IS NOT NULL
        AND operational_date_end >= $2::date
        AND operational_date_start <= $3::date
      ORDER BY received_at DESC, snapshot_id DESC
    `, [sourceId, win.windowStart, win.windowEnd]);

    return aggregateCloudMonthlyHistoryFromRows(
      rowsRes.rows || [],
      anchorDateStr,
      currentSnapshotPayload,
      activePeriod,
      maxMonths
    );
  } catch (err) {
    console.warn('Gagal menyusun monthly_history cloud:', err.message);
    return { monthly_history: [], monthly_comparison: null };
  }
}

async function getLocalMonthlyHistory(anchorDateStr, activeAnalytics = null, activePeriod = '', maxMonths = 12) {
  try {
    const win = getLastNMonthsWindow(anchorDateStr, maxMonths);
    const res = await db.query(`
      SELECT
        TO_CHAR(operational_date, 'YYYY-MM') AS ym,
        COUNT(*) FILTER (WHERE payment_status = 'paid') AS paid_transactions,
        COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN grand_total ELSE 0 END), 0) AS paid_revenue,
        COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN duration_minutes ELSE 0 END), 0) / 60.0 AS room_hours,
        MIN(operational_date) AS first_date,
        MAX(operational_date) AS last_date,
        COUNT(DISTINCT operational_date) AS days_covered
      FROM transactions
      WHERE payment_status <> 'cancelled'
        AND operational_date >= $1::date
        AND operational_date <= $2::date
      GROUP BY TO_CHAR(operational_date, 'YYYY-MM')
      ORDER BY ym ASC
    `, [win.windowStart, win.windowEnd]);

    const history = (res.rows || [])
      .map(r => {
        const ym = r.ym;
        const [yNum, mNum] = ym.split('-').map(Number);
        const daysInMonth = getDaysInCalendarMonth(yNum, mNum);
        const startStr = formatOperationalDateKey(r.first_date) || `${ym}-01`;
        const endStr = formatOperationalDateKey(r.last_date) || anchorDateStr;
        const endDayNum = Number(endStr.split('-')[2] || 0);
        const isPartial = ym === win.anchorYm && endDayNum > 0 && endDayNum < daysInMonth;

        return {
          ym,
          revenue: money(r.paid_revenue),
          transactions: Number(r.paid_transactions || 0),
          room_hours: Math.round(Number(r.room_hours || 0) * 10) / 10,
          start_date: startStr,
          end_date: endStr,
          days_covered: Number(r.days_covered || 0),
          is_partial: isPartial,
          is_current_month: ym === win.anchorYm,
          is_previous_month: ym === win.prevYm
        };
      })
      .filter(m => m.revenue > 0 || m.transactions > 0)
      .slice(-maxMonths);

    let prevDailyMap = null;
    const curItem = history.find(m => m.ym === win.anchorYm);
    if (curItem && curItem.is_partial && activePeriod !== 'thismonth') {
      const prevDailyRes = await db.query(`
        SELECT
          operational_date,
          COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN grand_total ELSE 0 END), 0) AS paid_revenue
        FROM transactions
        WHERE payment_status <> 'cancelled'
          AND TO_CHAR(operational_date, 'YYYY-MM') = $1
        GROUP BY operational_date
      `, [win.prevYm]);
      prevDailyMap = new Map();
      for (const row of (prevDailyRes.rows || [])) {
        const dk = formatOperationalDateKey(row.operational_date);
        if (dk) prevDailyMap.set(dk, { revenue: money(row.paid_revenue) });
      }
    }

    const comparison = computeMonthlyComparison(history, activeAnalytics, activePeriod, anchorDateStr, prevDailyMap);
    return { monthly_history: history, monthly_comparison: comparison };
  } catch (err) {
    console.warn('Gagal menyusun monthly_history lokal:', err.message);
    return { monthly_history: [], monthly_comparison: null };
  }
}

async function enrichSnapshotPricesForCloud(payload = {}, sourceId = 'happy-song-local') {
  const fnbSummary = payload.fnb_sold_summary && typeof payload.fnb_sold_summary === 'object'
    ? { ...payload.fnb_sold_summary }
    : { total_qty: 0, total_revenue: 0, unique_items: 0, order_count: 0, items: [] };
  const rawFnbItems = Array.isArray(fnbSummary.items)
    ? fnbSummary.items
    : (Array.isArray(payload.fnb_sold_items) ? payload.fnb_sold_items : []);

  const enrichedFnbItems = rawFnbItems.map(item => {
    const qty = Number(item?.quantity || item?.quantity_sold || 0);
    const rev = Number(item?.revenue || 0);
    const explicitUnit = Number(item?.unit_price);
    const unitPrice = Number.isFinite(explicitUnit) && explicitUnit > 0
      ? explicitUnit
      : (qty > 0 ? Math.round(rev / qty) : 0);
    return { ...item, unit_price: unitPrice };
  });
  fnbSummary.items = enrichedFnbItems;

  const rawInvItems = Array.isArray(payload.inventory_items) ? payload.inventory_items : [];
  if (rawInvItems.length === 0) {
    return {
      fnb_sold_summary: fnbSummary,
      fnb_sold_items: enrichedFnbItems,
      inventory_items: rawInvItems
    };
  }

  const missingAnyPrice = rawInvItems.some(i => i?.selling_price === undefined || i?.selling_price === null);
  if (!missingAnyPrice) {
    return {
      fnb_sold_summary: fnbSummary,
      fnb_sold_items: enrichedFnbItems,
      inventory_items: rawInvItems
    };
  }

  const priceById = new Map();
  const priceByName = new Map();
  const registerPrice = (id, name, price) => {
    const numPrice = Number(price);
    if (!Number.isFinite(numPrice) || numPrice <= 0) return;
    const cleanId = String(id || '').trim().toLowerCase();
    const cleanName = String(name || '').trim().toLowerCase();
    if (cleanId && !priceById.has(cleanId)) priceById.set(cleanId, numPrice);
    if (cleanName && !priceByName.has(cleanName)) priceByName.set(cleanName, numPrice);
  };

  for (const item of enrichedFnbItems) {
    registerPrice(item.menu_id, item.menu_name, item.unit_price);
  }
  for (const trx of (Array.isArray(payload.transactions) ? payload.transactions : [])) {
    for (const fi of (Array.isArray(trx.fnb_items) ? trx.fnb_items : [])) {
      const p = Number(fi.unit_price || fi.price || (Number(fi.quantity) > 0 ? Math.round(Number(fi.subtotal || 0) / Number(fi.quantity)) : 0));
      registerPrice(fi.menu_id, fi.menu_name, p);
    }
  }

  try {
    const [menuRowsRes, recentFnbRes] = await Promise.all([
      db.query(`SELECT menu_id, stock_item_id, menu_name, price FROM menu WHERE price > 0`).catch(() => ({ rows: [] })),
      db.query(`
        SELECT payload_json->'fnb_sold_summary'->'items' AS fnb_items_json
        FROM owner_mirror_snapshots
        WHERE source_id = $1
          AND period IN ('thismonth', 'lastmonth')
          AND payload_json->'fnb_sold_summary'->'items' IS NOT NULL
        ORDER BY received_at DESC, snapshot_id DESC
        LIMIT 3
      `, [sourceId]).catch(() => ({ rows: [] }))
    ]);

    for (const m of (menuRowsRes?.rows || [])) {
      registerPrice(m.stock_item_id, m.menu_name, m.price);
      registerPrice(m.menu_id, m.menu_name, m.price);
    }
    for (const r of (recentFnbRes?.rows || [])) {
      const list = Array.isArray(r.fnb_items_json) ? r.fnb_items_json : [];
      for (const item of list) {
        const qty = Number(item?.quantity || 0);
        const rev = Number(item?.revenue || 0);
        const p = Number(item?.unit_price || (qty > 0 ? Math.round(rev / qty) : 0));
        registerPrice(item?.menu_id, item?.menu_name, p);
      }
    }
  } catch (_err) {
    // Abaikan error lookup tambahan agar tidak mengganggu snapshot utama
  }

  const enrichedInventory = rawInvItems.map(item => {
    if (item?.selling_price !== undefined && item?.selling_price !== null) {
      return item;
    }
    const idKey = String(item?.stock_item_id || '').trim().toLowerCase();
    const menuIdKey = String(item?.menu_id || '').trim().toLowerCase();
    const nameKey = String(item?.stock_item_name || '').trim().toLowerCase();
    const foundPrice = priceById.get(idKey) ?? priceById.get(menuIdKey) ?? priceByName.get(nameKey) ?? null;
    return {
      ...item,
      selling_price: foundPrice
    };
  });

  return {
    fnb_sold_summary: fnbSummary,
    fnb_sold_items: enrichedFnbItems,
    inventory_items: enrichedInventory
  };
}

async function getLatestOwnerMirrorSnapshot(sourceId = 'happy-song-local', options = {}) {
  const period = options.period || '';
  const hasPeriodFilter = Boolean(period || options.start_date || options.end_date);
  const range = hasPeriodFilter
    ? getOperationalDateRange(period || 'today', options.start_date, options.end_date)
    : null;

  let result = hasPeriodFilter
    ? await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND operational_date_start = $3::date
        AND operational_date_end = $4::date
      ORDER BY
        CASE WHEN period = $2 THEN 0 ELSE 1 END,
        received_at DESC
      LIMIT 1
    `, [sourceId, period || 'today', range.startDate, range.endDate])
    : await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
      ORDER BY received_at DESC
      LIMIT 1
    `, [sourceId]);

  let isFallback = false;

  // Fallback hanya berlaku untuk periode akumulasi/rentang (seperti 'last7days', 'thismonth')
  // saat PC kasir offline sehingga data tanggal operasional hari ini belum terkirim.
  // Untuk 'today' atau 'activeshift', TIDAK BOLEH fallback ke snapshot hari kemarin/sebelumnya
  // agar aturan cut-off 10:00 WIB ditaati (hari operasional baru otomatis reset / kosong sampai kasir buka).
  const allowCumulativeFallback = hasPeriodFilter && (period === 'last7days' || period === 'thismonth');

  if (result.rowCount === 0 && allowCumulativeFallback) {
    const periodFallback = await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND period = $2
      ORDER BY received_at DESC, snapshot_id DESC
      LIMIT 1
    `, [sourceId, period]);

    if (periodFallback.rowCount > 0) {
      result = periodFallback;
      isFallback = true;
    }
  }

  // Dukungan cerdas Bulan Lalu ('lastmonth'): jika tanggal akhir bulan lalu persis belum terkirim
  // (misal kasir offline di tanggal terakhir bulan tsb), cari snapshot bulanan paling akhir di bulan lalu.
  if (result.rowCount === 0 && (period === 'lastmonth' || period === 'last_month')) {
    const partialLastMonth = await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND period IN ('lastmonth', 'thismonth')
        AND operational_date_start >= $2::date
        AND operational_date_end <= $3::date
      ORDER BY operational_date_end DESC, received_at DESC, snapshot_id DESC
      LIMIT 1
    `, [sourceId, range.startDate, range.endDate]);

    if (partialLastMonth.rowCount > 0) {
      result = partialLastMonth;
      isFallback = true;
    }
  }

  // Dukungan cerdas Custom Date Range & Fallback Bulan Lalu dari gabungan snapshot harian:
  // Jika snapshot tanggal eksak belum ada, cari kumpulan snapshot harian dalam rentang tersebut dan gabungkan (merge)
  // PENTING: Hanya ambil snapshot harian murni (operational_date_start = operational_date_end)
  // agar TIDAK terjadi tumpang-tindih (double counting) dengan snapshot kumulatif seperti last7days / thismonth.
  if (result.rowCount === 0 && (period === 'custom' || period === 'lastmonth' || period === 'last_month')) {
    const targetPeriodLabel = (period === 'lastmonth' || period === 'last_month') ? 'lastmonth' : 'custom';
    const multiSnapshots = await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND operational_date_start = operational_date_end
        AND operational_date_start >= $2::date
        AND operational_date_end <= $3::date
      ORDER BY operational_date_start ASC, received_at DESC
    `, [sourceId, range.startDate, range.endDate]);

    if (multiSnapshots.rowCount > 0) {
      const dateMap = new Map();
      for (const row of multiSnapshots.rows) {
        const dKey = formatOperationalDateKey(row.operational_date_start) || String(row.snapshot_id);
        if (!dateMap.has(dKey)) {
          dateMap.set(dKey, row);
        }
      }

      const rowsToMerge = Array.from(dateMap.values());
      if (rowsToMerge.length === 1) {
        result = { rowCount: 1, rows: rowsToMerge };
      } else {
        const mergedPayload = mergeOwnerMirrorPayloads(rowsToMerge.map(r => r.payload_json || {}), range);
        const cloudMonthlyMerged = await getCloudMonthlyHistory(sourceId, range.endDate, mergedPayload, targetPeriodLabel, 12);
        return {
          ...mergedPayload,
          monthly_history: cloudMonthlyMerged.monthly_history,
          monthly_comparison: cloudMonthlyMerged.monthly_comparison,
          mode: 'cloud_latest_snapshot',
          source_id: sourceId,
          has_snapshot: true,
          is_fallback: targetPeriodLabel === 'lastmonth',
          period: targetPeriodLabel,
          snapshot_period: targetPeriodLabel === 'lastmonth' ? 'merged_lastmonth' : 'merged_custom',
          cloud_snapshot_id: rowsToMerge[0].snapshot_id,
          cloud_received_at: iso(rowsToMerge[0].received_at),
          cloud_received_at_wib: toJakartaIsoString(rowsToMerge[0].received_at)
        };
      }
    }

    // Fallback kedua: Jika ada snapshot kumulatif (misal last7days / thismonth) yang melingkupi rentang ini
    const enclosingSnapshots = await db.query(`
      SELECT *
      FROM owner_mirror_snapshots
      WHERE source_id = $1
        AND operational_date_start <= $2::date
        AND operational_date_end >= $3::date
      ORDER BY received_at DESC
      LIMIT 1
    `, [sourceId, range.startDate, range.endDate]);

    if (enclosingSnapshots.rowCount > 0) {
      const row = enclosingSnapshots.rows[0];
      const payload = row.payload_json || {};
      const filteredPayload = filterOwnerMirrorPayloadByDateRange(payload, range);
      const cloudMonthlyFiltered = await getCloudMonthlyHistory(sourceId, range.endDate, filteredPayload, targetPeriodLabel, 12);
      return {
        ...filteredPayload,
        monthly_history: cloudMonthlyFiltered.monthly_history,
        monthly_comparison: cloudMonthlyFiltered.monthly_comparison,
        mode: 'cloud_latest_snapshot',
        source_id: sourceId,
        has_snapshot: true,
        is_fallback: true,
        period: targetPeriodLabel,
        snapshot_period: row.period || targetPeriodLabel,
        cloud_snapshot_id: row.snapshot_id,
        cloud_received_at: iso(row.received_at),
        cloud_received_at_wib: toJakartaIsoString(row.received_at)
      };
    }
  }

  if (result.rowCount === 0) {
    const emptyAnchorDate = range?.endDate || formatOperationalDateKey(new Date());
    const cloudMonthlyEmpty = await getCloudMonthlyHistory(sourceId, emptyAnchorDate, null, period || 'latest', 12);
    return {
      mirror_version: 'owner-mirror-cloud-empty-v1',
      mode: 'cloud_latest_snapshot',
      source_id: sourceId,
      has_snapshot: false,
      is_fallback: false,
      period: period || 'latest',
      operational_date_start: range?.startDate || '',
      operational_date_end: range?.endDate || '',
      summary: {
        total_revenue_all: 0,
        paid_revenue: 0,
        unpaid_revenue: 0,
        paid_transactions: 0,
        unpaid_transactions: 0,
        total_transactions: 0,
        cash_revenue: 0,
        transfer_revenue: 0,
        total_fnb_revenue: 0,
        total_lc_revenue: 0,
        occupied_rooms: 0,
        cleaning_rooms: 0,
        available_rooms: 0,
        open_fnb_revenue: 0,
        total_sales_commission: 0,
        paid_sales_commission: 0,
        net_paid_revenue: 0,
        transactions_with_commission: 0
      },
      rooms: [],
      transactions: [],
      cashier_closings: [],
      fnb_sold_summary: { total_qty: 0, total_revenue: 0, unique_items: 0, order_count: 0, items: [] },
      lc_performance: { active_lc_count: 0, total_sessions: 0, total_duration_minutes: 0, total_fee: 0, items: [] },
      monthly_history: cloudMonthlyEmpty.monthly_history,
      monthly_comparison: cloudMonthlyEmpty.monthly_comparison,
      message: (period === 'today' || period === 'activeshift')
        ? 'Belum ada transaksi di hari operasional ini (Cut-off jam 10:00 WIB).'
        : (period === 'custom'
            ? `Belum ada snapshot dari PC kasir untuk rentang ${range?.startDate || ''} s/d ${range?.endDate || ''}.`
            : 'Belum ada snapshot dari PC kasir untuk periode ini.')
    };
  }

  const row = result.rows[0];
  const storedPeriod = row.period || row.payload_json?.period || '';
  const payload = row.payload_json || {};
  let analytics = payload.analytics;
  if (!analytics || !analytics.kpi) {
    analytics = deriveAnalyticsFromSnapshotPayload(payload, period || storedPeriod);
  }

  let physicalConsumption = payload.fnb_physical_consumption;
  const fnbSoldList = Array.isArray(payload.fnb_sold_items) ? payload.fnb_sold_items : (payload.fnb_sold_summary?.items || []);
  const hasBundleSold = fnbSoldList.some(item => {
    const name = (item.menu_name || '').toLowerCase();
    const id = (item.menu_id || '').toLowerCase();
    return name.includes('paket') || name.includes('bundle') || name.includes('holic') || name.includes('abidin') || Boolean(BASELINE_BUNDLE_BOMS[name]) || Boolean(BASELINE_BUNDLE_BOMS[id]);
  });
  const hasPackageConsumption = Array.isArray(physicalConsumption) && physicalConsumption.some(i => Number(i.package_qty || 0) > 0);

  if (!Array.isArray(physicalConsumption) || physicalConsumption.length === 0 || (hasBundleSold && !hasPackageConsumption)) {
    physicalConsumption = deriveFnbPhysicalConsumptionFromSnapshotPayload(payload);
  }

  const resolvedPeriod = period || storedPeriod || 'latest';
  const anchorDateStr = formatOperationalDateKey(payload.operational_date_end || row.operational_date_end || range?.endDate) || formatOperationalDateKey(new Date());
  const [cloudMonthly, cloudPricing] = await Promise.all([
    getCloudMonthlyHistory(
      sourceId,
      anchorDateStr,
      { ...payload, analytics },
      resolvedPeriod,
      12
    ),
    enrichSnapshotPricesForCloud(payload, sourceId)
  ]);

  return {
    ...payload,
    fnb_sold_summary: cloudPricing.fnb_sold_summary,
    fnb_sold_items: cloudPricing.fnb_sold_items,
    inventory_items: cloudPricing.inventory_items,
    fnb_physical_consumption: physicalConsumption,
    analytics,
    monthly_history: cloudMonthly.monthly_history,
    monthly_comparison: cloudMonthly.monthly_comparison,
    mode: 'cloud_latest_snapshot',
    source_id: row.source_id,
    has_snapshot: true,
    is_fallback: isFallback,
    period: resolvedPeriod,
    snapshot_period: storedPeriod,
    period_relabelled: Boolean(period && storedPeriod && period !== storedPeriod),
    cloud_snapshot_id: row.snapshot_id,
    cloud_received_at: iso(row.received_at),
    cloud_received_at_wib: toJakartaIsoString(row.received_at)
  };
}

module.exports = {
  buildOwnerMirrorSnapshot,
  saveOwnerMirrorSnapshot,
  getLatestOwnerMirrorSnapshot,
  deriveAnalyticsFromSnapshotPayload,
  deriveFnbPhysicalConsumptionFromSnapshotPayload,
  mergeOwnerMirrorPayloads,
  filterOwnerMirrorPayloadByDateRange,
  getLastNMonthsWindow,
  computeMonthlyComparison,
  aggregateCloudMonthlyHistoryFromRows,
  enrichSnapshotPricesForCloud,
  BASELINE_BUNDLE_BOMS,
  getActiveBundleRecipes
};

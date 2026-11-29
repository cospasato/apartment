// api/subscriptions.js — subscription plans + billing management
const { getDb, setCors, dbError, verifyToken } = require('./_db.js');

module.exports = async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  let sql;
  try { sql = getDb(); } catch (err) { return res.status(500).json({ error: err.message }); }

  const { id, store_id, action } = req.query;

  try {
    // ── PUBLIC: Get all active plans ──
    if (req.method === 'GET' && action === 'plans') {
      const rows = await sql`SELECT * FROM subscription_plans WHERE is_active = true ORDER BY sort_order ASC`;
      return res.status(200).json(rows);
    }

    // ── SUPER ADMIN: Manage plans ──
    if (req.method === 'POST' && action === 'plans') {
      const token = verifyToken(req);
      if (!token || token.type !== 'super') return res.status(401).json({ error: 'Super admin required' });
      const { name, price_monthly, price_yearly, max_locations, max_rooms, max_staff, features } = req.body || {};
      if (!name) return res.status(400).json({ error: 'name required' });
      const rows = await sql`
        INSERT INTO subscription_plans (name, price_monthly, price_yearly, max_locations, max_rooms, max_staff, features)
        VALUES (${name}, ${price_monthly || 0}, ${price_yearly || 0}, ${max_locations || 1},
                ${max_rooms || 10}, ${max_staff || 2}, ${features || []})
        RETURNING *
      `;
      return res.status(201).json(rows[0]);
    }

    if (req.method === 'PUT' && action === 'plans') {
      const token = verifyToken(req);
      if (!token || token.type !== 'super') return res.status(401).json({ error: 'Super admin required' });
      if (!id) return res.status(400).json({ error: 'id required' });
      const { name, price_monthly, price_yearly, max_locations, max_rooms, max_staff, features, is_active } = req.body || {};
      const rows = await sql`
        UPDATE subscription_plans SET
          name          = COALESCE(${name          ?? null}, name),
          price_monthly = COALESCE(${price_monthly ?? null}, price_monthly),
          price_yearly  = COALESCE(${price_yearly  ?? null}, price_yearly),
          max_locations = COALESCE(${max_locations ?? null}, max_locations),
          max_rooms     = COALESCE(${max_rooms     ?? null}, max_rooms),
          max_staff     = COALESCE(${max_staff     ?? null}, max_staff),
          features      = COALESCE(${features      ?? null}, features),
          is_active     = COALESCE(${is_active     ?? null}, is_active)
        WHERE id = ${id} RETURNING *
      `;
      if (!rows.length) return res.status(404).json({ error: 'Plan not found' });
      return res.status(200).json(rows[0]);
    }

    // ── SUPER ADMIN: Record subscription payment ──
    if (req.method === 'POST' && action === 'payment') {
      const token = verifyToken(req);
      if (!token || token.type !== 'super') return res.status(401).json({ error: 'Super admin required' });
      const { store_id: sid, amount, method, reference, notes, plan_id, billing_cycle } = req.body || {};
      if (!sid || !amount) return res.status(400).json({ error: 'store_id and amount required' });

      // Upsert subscription record: extend from the later of today or the current end date
      const cycle = billing_cycle === 'yearly' ? 'yearly' : 'monthly';
      const addDays = cycle === 'yearly' ? 365 : 30;
      const existing = await sql`SELECT id, current_period_end FROM subscriptions WHERE store_id = ${sid} AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1`;
      let base = new Date(); base.setHours(0,0,0,0);
      if (existing.length && existing[0].current_period_end) {
        const cur = new Date(String(existing[0].current_period_end).slice(0,10) + 'T00:00:00');
        if (cur > base) base = cur;
      }
      const endD = new Date(base.getTime() + addDays*24*60*60*1000);
      const end_date = endD.getFullYear() + '-' + String(endD.getMonth()+1).padStart(2,'0') + '-' + String(endD.getDate()).padStart(2,'0');
      let subId;
      if (existing.length) {
        await sql`
          UPDATE subscriptions SET status = 'active', billing_cycle = ${cycle}, amount = ${amount},
            plan_id = COALESCE(${plan_id || null}, plan_id), current_period_end = ${end_date}
          WHERE id = ${existing[0].id}
        `;
        subId = existing[0].id;
      } else {
        const newSub = await sql`
          INSERT INTO subscriptions (store_id, plan_id, billing_cycle, amount, status, current_period_end)
          VALUES (${sid}, ${plan_id}, ${cycle}, ${amount}, 'active', ${end_date})
          RETURNING id
        `;
        subId = newSub[0].id;
      }

      // Record payment
      const payment = await sql`
        INSERT INTO subscription_payments (store_id, subscription_id, amount, method, reference, notes, recorded_by)
        VALUES (${sid}, ${subId}, ${amount}, ${method || 'Manual'}, ${reference || null}, ${notes || null}, ${token.id})
        RETURNING *
      `;

      // Activate store
      if (plan_id) {
        await sql`UPDATE stores SET status = 'active', plan_id = ${plan_id} WHERE id = ${sid}`;
      } else {
        await sql`UPDATE stores SET status = 'active' WHERE id = ${sid}`;
      }

      return res.status(201).json(payment[0]);
    }

    // ── SUPER ADMIN: Billing overview for every store ──
    if (req.method === 'GET' && action === 'overview') {
      const token = verifyToken(req);
      if (!token || token.type !== 'super') return res.status(401).json({ error: 'Super admin required' });
      const rows = await sql`
        SELECT s.id AS store_id, s.name AS store_name, s.status, s.trial_ends, s.created_at,
               s.plan_id AS store_plan_id, sp.name AS store_plan_name,
               sub.id AS sub_id, sub.status AS sub_status, sub.billing_cycle, sub.amount AS sub_amount,
               sub.current_period_start, sub.current_period_end, sub.plan_id AS sub_plan_id,
               pl.name AS plan_name, pl.price_monthly, pl.price_yearly,
               COALESCE(pay.total_paid, 0)::bigint AS total_paid,
               COALESCE(pay.pay_count, 0)::int AS pay_count,
               pay.last_paid_at, pay.last_amount, pay.last_method, pay.last_reference
        FROM stores s
        LEFT JOIN subscription_plans sp ON sp.id = s.plan_id
        LEFT JOIN LATERAL (
          SELECT * FROM subscriptions x WHERE x.store_id = s.id AND x.status != 'cancelled'
          ORDER BY x.created_at DESC LIMIT 1
        ) sub ON true
        LEFT JOIN subscription_plans pl ON pl.id = COALESCE(sub.plan_id, s.plan_id)
        LEFT JOIN LATERAL (
          SELECT SUM(p.amount) AS total_paid, COUNT(*) AS pay_count,
                 (ARRAY_AGG(p.paid_at ORDER BY p.paid_at DESC))[1] AS last_paid_at,
                 (ARRAY_AGG(p.amount ORDER BY p.paid_at DESC))[1] AS last_amount,
                 (ARRAY_AGG(p.method ORDER BY p.paid_at DESC))[1] AS last_method,
                 (ARRAY_AGG(p.reference ORDER BY p.paid_at DESC))[1] AS last_reference
          FROM subscription_payments p WHERE p.store_id = s.id
        ) pay ON true
        ORDER BY s.created_at DESC
      `;
      const today = new Date(); today.setHours(0,0,0,0);
      const day = d => (d ? new Date(String(d).slice(0,10) + 'T00:00:00') : null);
      const out = rows.map(r => {
        const cycle = r.billing_cycle || 'monthly';
        const price = cycle === 'yearly'
          ? Number(r.price_yearly || (Number(r.price_monthly || 0) * 12))
          : Number(r.price_monthly || 0);
        const pe = day(r.current_period_end), te = day(r.trial_ends);
        let state, nextDate = null;
        if (r.status === 'terminated') state = 'terminated';
        else if (r.sub_id && pe) { nextDate = pe; state = pe < today ? 'overdue' : 'active'; }
        else if (r.status === 'trial') { nextDate = te; state = te && te < today ? 'trial_expired' : 'trial'; }
        else state = r.status === 'suspended' ? 'suspended' : 'no_subscription';
        const daysLeft = nextDate ? Math.round((nextDate - today) / 86400000) : null;
        const iso = d => (d ? d.toISOString().slice(0,10) : null);
        return {
          store_id: r.store_id, store_name: r.store_name, store_status: r.status,
          billing_state: state, plan_name: r.plan_name || r.store_plan_name || null,
          billing_cycle: r.sub_id ? cycle : null, plan_price: price,
          sub_status: r.sub_status || null,
          period_start: r.current_period_start ? String(r.current_period_start).slice(0,10) : null,
          next_billing_date: nextDate ? String(nextDate.getFullYear()) + '-' + String(nextDate.getMonth()+1).padStart(2,'0') + '-' + String(nextDate.getDate()).padStart(2,'0') : null,
          days_left: daysLeft, trial_ends: r.trial_ends ? String(r.trial_ends).slice(0,10) : null,
          amount_due: (state === 'overdue' || state === 'trial_expired' || state === 'suspended' || (daysLeft !== null && daysLeft <= 7)) ? price : 0,
          total_paid: Number(r.total_paid), pay_count: r.pay_count,
          last_paid_at: r.last_paid_at, last_amount: r.last_amount != null ? Number(r.last_amount) : null,
          last_method: r.last_method, last_reference: r.last_reference,
          joined: r.created_at
        };
      });
      return res.status(200).json(out);
    }

    // ── SUPER ADMIN or OWNER: Get payments for a store ──
    if (req.method === 'GET' && store_id) {
      const token = verifyToken(req);
      // Allow super admin OR the store owner for their own store
      if (!token) return res.status(401).json({ error: 'Authentication required' });
      if (token.type !== 'super' && !(token.type === 'owner' && token.storeId === store_id))
        return res.status(403).json({ error: 'Access denied' });
      const payments = await sql`
        SELECT sp.*, s.name AS store_name, p.name AS plan_name
        FROM subscription_payments sp
        JOIN stores s ON s.id = sp.store_id
        LEFT JOIN subscriptions sub ON sub.id = sp.subscription_id
        LEFT JOIN subscription_plans p ON p.id = sub.plan_id
        WHERE sp.store_id = ${store_id}
        ORDER BY sp.paid_at DESC
      `;
      return res.status(200).json(payments);
    }

    // ── SUPER ADMIN: Get all payments ──
    if (req.method === 'GET') {
      const token = verifyToken(req);
      if (!token || token.type !== 'super') return res.status(401).json({ error: 'Super admin required' });
      const payments = await sql`
        SELECT sp.*, s.name AS store_name
        FROM subscription_payments sp
        JOIN stores s ON s.id = sp.store_id
        ORDER BY sp.paid_at DESC LIMIT 200
      `;
      return res.status(200).json(payments);
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('subscriptions error:', err.message);
    return res.status(500).json({ error: dbError(err) });
  }
};

// Reference numbers that tie everything about one family together.
//
//  * Every registration has one plain reference number, e.g. 1042. It is shown on the booking page,
//    emails, WhatsApp messages, the QR pass, the My Sangam app and every admin page, and admins can
//    search by it. Numbers start at 1001 and are never reused, even across events.
//  * Food orders carry the same number (order_code = the family's number), so the guest, the stall
//    and the admins all use one number for everything. Pradeep wanted no prefixes or suffixes.
//    (order_no still counts a family's orders internally.)
//  * Orders that can't be tied to a registration (very old ones) have no number; pages show #<order id>.
const REF_PREFIX = "";

const refOf = r => (r && (r.ref_code || (r.ref_no ? REF_PREFIX + r.ref_no : null))) || (r && r.id != null ? String(r.id) : "");

// Runs on every start, after events.ensureTables() (orders.event_id must exist). Safe to run again.
async function ensureRefs(pool) {
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS registration_ref_seq START 1001`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS ref_no INTEGER NULL`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS food_order_seq INTEGER NOT NULL DEFAULT 0`);
  // Existing registrations: numbered in the order they were made.
  await pool.query(`UPDATE event_registrations r SET ref_no = n.ref_no
    FROM (SELECT id, (SELECT GREATEST(COALESCE(MAX(ref_no), 1000), 1000) FROM event_registrations) + ROW_NUMBER() OVER (ORDER BY id) AS ref_no
          FROM event_registrations WHERE ref_no IS NULL) n
    WHERE r.id = n.id`);
  await pool.query(`SELECT setval('registration_ref_seq', GREATEST((SELECT COALESCE(MAX(ref_no), 1000) FROM event_registrations), 1000), true)`);
  await pool.query(`ALTER TABLE event_registrations ALTER COLUMN ref_no SET DEFAULT nextval('registration_ref_seq')`);
  await pool.query(`ALTER SEQUENCE registration_ref_seq OWNED BY event_registrations.ref_no`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS event_registrations_ref_no ON event_registrations(ref_no)`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS ref_code VARCHAR(20) GENERATED ALWAYS AS (ref_no::text) STORED`);

  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS registration_id INTEGER NULL REFERENCES event_registrations(id) ON DELETE SET NULL`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_no INTEGER NULL`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_code VARCHAR(30) NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS orders_registration_idx ON orders(registration_id)`);

  // Existing orders: find the registration by the guest's phone (same event), the way food eligibility does.
  // Food orders store Swedish numbers as 07..., registrations as +46...
  await pool.query(`UPDATE orders o SET registration_id = (
      SELECT r.id FROM event_registrations r, customers c
      WHERE c.id = o.customer_id AND r.event_id = o.event_id
        AND (r.phone = c.phone OR (c.phone ~ '^0[0-9]{9}$' AND r.phone = '+46' || substr(c.phone, 2)))
      ORDER BY (r.registration_status <> 'CANCELLED') DESC, (r.payment_status = 'PAID') DESC, r.id LIMIT 1)
    WHERE o.registration_id IS NULL AND o.order_code IS NULL`);
  await pool.query(`UPDATE orders o SET order_no = n.order_no
    FROM (SELECT o2.id, r.food_order_seq + ROW_NUMBER() OVER (PARTITION BY o2.registration_id ORDER BY o2.id) AS order_no
          FROM orders o2 JOIN event_registrations r ON r.id = o2.registration_id WHERE o2.order_no IS NULL) n
    WHERE o.id = n.id`);
  await pool.query(`UPDATE event_registrations r SET food_order_seq = m.max_no
    FROM (SELECT registration_id, MAX(order_no) AS max_no FROM orders WHERE registration_id IS NOT NULL GROUP BY registration_id) m
    WHERE r.id = m.registration_id AND r.food_order_seq < m.max_no`);
  await pool.query(`UPDATE orders o SET order_code = r.ref_code
    FROM event_registrations r WHERE r.id = o.registration_id AND o.order_code IS NULL AND o.order_no IS NOT NULL`);

  // Vendors tick each item as handed over. Items of parts already delivered count as delivered.
  const added = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'order_items' AND column_name = 'delivered' AND table_schema = current_schema()`);
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS delivered BOOLEAN NOT NULL DEFAULT FALSE`);
  if (!added.rows.length) {
    await pool.query(`UPDATE order_items oi SET delivered = TRUE FROM orders o, menu_items m
      WHERE o.id = oi.order_id AND m.id = oi.menu_item_id
        AND (o.delivery_status = 'Delivered' OR (CASE WHEN m.category = 'SNACKS' THEN o.snacks_delivery ELSE o.food_delivery END) = 'Delivered')`);
  }
}

// Gives a new order the family's next number. `db` may be a pool or a client inside a transaction.
async function nextOrderCode(db, registrationId) {
  if (!registrationId) return null;
  const q = await db.query(`UPDATE event_registrations SET food_order_seq = food_order_seq + 1 WHERE id = $1
    RETURNING food_order_seq, ref_code`, [registrationId]);
  const r = q.rows[0];
  return r ? { orderNo: r.food_order_seq, orderCode: r.ref_code } : null;
}

// "1042" (spaces or a leading # allowed) -> registration id (or null).
async function registrationIdFromRef(db, text) {
  const m = String(text || "").trim().match(/^#?\s*(\d{3,9})$/);
  if (!m) return null;
  return (await db.query("SELECT id FROM event_registrations WHERE ref_no = $1", [Number(m[1])])).rows[0]?.id || null;
}

module.exports = { REF_PREFIX, refOf, ensureRefs, nextOrderCode, registrationIdFromRef };

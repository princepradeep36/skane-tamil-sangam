// Export and clear one event's data (Admin Home → Settings → Export & clear event data).
// Full admins only. The admin downloads one Excel file with every registration, food order and
// feedback answer of the event, then may delete exactly that data. There is no off-server backup,
// so deleting needs: a fresh download of this event (the server checks nothing changed since),
// the event's full name typed in, and an event that is over (or not the current event).
// Never touched: other events, the event itself (texts, banner, prices), vendors, stalls, menus,
// Swish numbers, staff and vendor logins, and the games.
const crypto = require("crypto");

module.exports = function registerEventData(app, { pool, requireAdmin, events }) {
  const EXPORT_VALID_MS = 2 * 60 * 60 * 1000; // a download is good for deleting for 2 hours
  const exportsByToken = new Map(); // token -> { eventId, hash, at }

  async function readData(eventId, db = pool) {
    const registrations = (await db.query(`SELECT r.*, a.swish_number, (r.adults_count + r.kids_6_12_count + r.kids_below_6_count) AS total_participants,
        p.uploaded_at AS payment_proof_uploaded_at, sw.collected_at AS sweets_collected_at, sw.boxes AS sweets_boxes, sw.collected_by AS sweets_collected_by,
        ci.checked_in_at, ci.checked_in_by
      FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id = r.swish_account_id
      LEFT JOIN event_payment_proofs p ON p.registration_id = r.id
      LEFT JOIN event_sweet_collections sw ON sw.registration_id = r.id
      LEFT JOIN event_checkins ci ON ci.registration_id = r.id
      WHERE r.event_id = $1 ORDER BY r.id`, [eventId])).rows;
    const orders = (await db.query(`SELECT o.id, o.order_code, o.total, o.payment_status, o.delivery_status, o.food_delivery, o.snacks_delivery, o.created_at,
        v.name AS vendor_name, c.name AS customer_name, c.phone AS customer_phone
      FROM orders o LEFT JOIN vendors v ON v.id = o.vendor_id LEFT JOIN customers c ON c.id = o.customer_id
      WHERE o.event_id = $1 ORDER BY o.id`, [eventId])).rows;
    const orderItems = (await db.query(`SELECT oi.id, oi.order_id, o.order_code, oi.quantity, m.item_name, m.category, m.price, v.name AS vendor_name,
        o.payment_status, o.created_at, c.name AS customer_name, c.phone AS customer_phone
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      LEFT JOIN menu_items m ON m.id = oi.menu_item_id LEFT JOIN vendors v ON v.id = o.vendor_id LEFT JOIN customers c ON c.id = o.customer_id
      WHERE o.event_id = $1 ORDER BY oi.order_id, oi.id`, [eventId])).rows;
    const feedback = (await db.query("SELECT * FROM event_feedback WHERE event_id = $1 ORDER BY id", [eventId])).rows;
    const vendorRatings = (await db.query(`SELECT f.id, f.event_feedback_id, COALESCE(v.name, f.vendor_name) AS vendor_name, f.rating, f.comment, f.created_at
      FROM feedback f JOIN event_feedback ef ON ef.id = f.event_feedback_id LEFT JOIN vendors v ON v.id = f.vendor_id
      WHERE ef.event_id = $1 ORDER BY f.event_feedback_id, f.id`, [eventId])).rows;
    return { registrations, orders, orderItems, feedback, vendorRatings };
  }
  const hashOf = data => crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const countsOf = d => ({ registrations: d.registrations.length, orders: d.orders.length, orderItems: d.orderItems.length,
    feedback: d.feedback.length, vendorRatings: d.vendorRatings.length });
  // Over, or simply not the event the site is running now.
  const canClear = ev => !ev.is_current || events.isOver(ev);
  const clearBlock = ev => canClear(ev) ? null
    : `${ev.short_name || ev.name} is the current event and it is not over yet. Its data can be cleared from the day after the event date.`;

  // How much data an event has (for the page, before downloading).
  app.get("/admin/events/:id/data-counts", requireAdmin, async (req, res) => {
    const ev = events.get(req.params.id);
    if (!ev) return res.status(404).json({ error: "Event not found" });
    try { res.json({ counts: countsOf(await readData(ev.id)), canClear: canClear(ev), blockedReason: clearBlock(ev) }); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Everything for the Excel file, plus a token that allows deleting this exact data.
  app.get("/admin/events/:id/data-export", requireAdmin, async (req, res) => {
    const ev = events.get(req.params.id);
    if (!ev) return res.status(404).json({ error: "Event not found" });
    try {
      const data = await readData(ev.id);
      const token = crypto.randomBytes(24).toString("hex");
      const now = Date.now();
      for (const [t, x] of exportsByToken) if (now - x.at > EXPORT_VALID_MS) exportsByToken.delete(t);
      exportsByToken.set(token, { eventId: ev.id, hash: hashOf(data), at: now });
      res.set("Cache-Control", "no-store").json({ event: { id: ev.id, name: ev.name, shortName: ev.short_name, date: ev.event_date || null },
        exportedAt: new Date(now).toISOString(), exportToken: token, counts: countsOf(data), canClear: canClear(ev), blockedReason: clearBlock(ev), ...data });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Deletes the event's registrations (with payment screenshots, check-ins, sweet boxes and their
  // email/WhatsApp log), food orders (with their items, and guests who have no other orders) and
  // feedback answers (with their vendor ratings). Nothing else.
  app.post("/admin/events/:id/data-clear", requireAdmin, async (req, res) => {
    const ev = events.get(req.params.id);
    if (!ev) return res.status(404).json({ error: "Event not found" });
    const block = clearBlock(ev);
    if (block) return res.status(409).json({ error: block });
    const b = req.body || {};
    const typed = String(b.confirmName || "").trim().replace(/\s+/g, " ").toLowerCase();
    if (!typed || typed !== String(ev.name).trim().replace(/\s+/g, " ").toLowerCase())
      return res.status(400).json({ error: `Please type the event name exactly: ${ev.name}` });
    const exp = exportsByToken.get(String(b.exportToken || ""));
    if (!exp || exp.eventId !== ev.id || Date.now() - exp.at > EXPORT_VALID_MS)
      return res.status(409).json({ error: "Please download the Excel file for this event first (a download is valid for 2 hours)." });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the event's rows so nothing is added or changed between the check and the delete.
      await client.query("SELECT id FROM event_registrations WHERE event_id = $1 FOR UPDATE", [ev.id]);
      await client.query("SELECT id FROM orders WHERE event_id = $1 FOR UPDATE", [ev.id]);
      await client.query("SELECT id FROM event_feedback WHERE event_id = $1 FOR UPDATE", [ev.id]);
      const data = await readData(ev.id, client);
      if (hashOf(data) !== exp.hash) {
        await client.query("ROLLBACK");
        exportsByToken.delete(String(b.exportToken));
        return res.status(409).json({ error: "Something changed since your download (a new registration, order, payment or feedback). Please download the Excel file again, then delete." });
      }
      // scope: "orders" = registrations + food orders (feedback kept), "feedback" = feedback only, "all" = everything.
      const scope = ["orders", "feedback", "all"].includes(b.scope) ? b.scope : "all";
      const counts = countsOf(data);
      let log = { rowCount: 0 }, cust = { rowCount: 0 };
      if (scope !== "orders") await client.query("DELETE FROM event_feedback WHERE event_id = $1", [ev.id]); // vendor ratings go with them
      else { counts.feedback = 0; counts.vendorRatings = 0; }
      if (scope !== "feedback") {
        log = await client.query(`DELETE FROM event_email_log WHERE registration_id IN (SELECT id FROM event_registrations WHERE event_id = $1)`, [ev.id]);
        const custIds = (await client.query("SELECT DISTINCT customer_id FROM orders WHERE event_id = $1 AND customer_id IS NOT NULL", [ev.id])).rows.map(r => r.customer_id);
        await client.query("DELETE FROM orders WHERE event_id = $1", [ev.id]); // order items go with them
        cust = await client.query(`DELETE FROM customers c WHERE c.id = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id)`, [custIds]);
        await client.query("DELETE FROM event_registrations WHERE event_id = $1", [ev.id]); // screenshots, check-ins, sweet boxes go with them
      } else { counts.registrations = 0; counts.orders = 0; counts.orderItems = 0; }
      await client.query("COMMIT");
      exportsByToken.delete(String(b.exportToken));
      console.log(`Event data cleared for event ${ev.id} (${ev.name}) by ${req.user && (req.user.username || req.user.id)}:`, JSON.stringify(counts));
      res.json({ success: true, scope, deleted: { ...counts, messages: log.rowCount, guests: cust.rowCount } });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(500).json({ error: err.message });
    } finally { client.release(); }
  });
};

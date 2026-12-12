// Notifications for website members in the My Sangam app (app.html): a bell with an unread count and a
// list, plus phone push notifications (Web Push) for members who allow them in the installed app.
//
// A notification is written when something happens to a member's registration or food order:
// registered, payment received/confirmed, checked in, return gifts collected, food order placed, paid,
// delivered, and when admins send a group email (payment open, reminder, custom). Admins can also send
// an announcement to everyone (Admin → Event Messages → App notification).
//
// Notifications are matched to a member like their booking is (GET /my/booking): by the phone number or
// the email on their website account. Announcements (audience ALL) are shown to every member.
// "Unread" is everything newer than the time the member last opened the list.
//
// Push uses VAPID keys. They are made on first start and kept in the database (notify_meta), so nothing
// has to be set up on the server; VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in .env override them.
const webpush = require("web-push");

module.exports = function createNotifications({ pool, events, normalizePhone, bookingUrl, sweetsPassUrl }) {
  const meta = {};
  let pushReady = false;
  const relative = url => String(url || "").replace(/^https?:\/\/[^/]+/, "");
  const intlPhone = p => normalizePhone(String(p || "")) || null;
  const shortName = eventId => (events.get(eventId) || {}).short_name || "the event";
  // What the QR code is for at this registration's event (no food pickup when the event has no Click2Eat).
  const qrFor = r => {
    const e = events.get(r.event_id) || {};
    const uses = ["check-in"];
    if (e.menu_mode !== "NONE") uses.push("collecting food orders");
    if (e.sweets_enabled) uses.push("return gifts");
    return `Your QR code is for ${uses.length > 1 ? uses.slice(0, -1).join(", ") + " and " + uses[uses.length - 1] : uses[0]}.`;
  };
  const kr = n => `${Number(n || 0).toLocaleString("sv-SE")} kr`;

  async function ensureTables() {
    await pool.query(`CREATE TABLE IF NOT EXISTS notify_meta (key VARCHAR(40) PRIMARY KEY, value TEXT NOT NULL)`);
    const fresh = !(await pool.query(`SELECT to_regclass('public.member_notifications') AS t`)).rows[0].t;
    await pool.query(`CREATE TABLE IF NOT EXISTS member_notifications (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NULL,
      registration_id INTEGER NULL REFERENCES event_registrations(id) ON DELETE CASCADE,
      order_id INTEGER NULL REFERENCES orders(id) ON DELETE CASCADE,
      audience VARCHAR(10) NOT NULL DEFAULT 'ME',
      phone VARCHAR(30) NULL,
      email VARCHAR(255) NULL,
      kind VARCHAR(30) NOT NULL,
      icon VARCHAR(16) NOT NULL DEFAULT '🔔',
      title VARCHAR(200) NOT NULL,
      body VARCHAR(1000) NOT NULL DEFAULT '',
      link VARCHAR(500) NULL,
      dedupe_key VARCHAR(100) NULL UNIQUE,
      created_by VARCHAR(100) NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE INDEX IF NOT EXISTS member_notifications_phone ON member_notifications(phone)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS member_notifications_email ON member_notifications(lower(email))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS member_notification_seen (
      member_key VARCHAR(255) PRIMARY KEY, seen_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      email VARCHAR(255) NULL,
      phone VARCHAR(30) NULL,
      user_agent VARCHAR(300) NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_ok_at TIMESTAMPTZ NULL)`);
    // The first time: write the history of existing bookings and orders, so members see their past
    // activity, but none of it counts as unread (members start "seen" at launch time).
    await pool.query(`INSERT INTO notify_meta(key, value) VALUES('launched_at', now()::text) ON CONFLICT DO NOTHING`);
    if (fresh) await backfill().catch(err => console.error("notifications: backfill failed:", err.message));
    for (const r of (await pool.query("SELECT key, value FROM notify_meta")).rows) meta[r.key] = r.value;
    setupPush();
  }

  async function setupPush() {
    let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) {
      if (!meta.vapid_public || !meta.vapid_private) {
        const k = webpush.generateVAPIDKeys();
        await pool.query(`INSERT INTO notify_meta(key, value) VALUES('vapid_public',$1),('vapid_private',$2) ON CONFLICT DO NOTHING`, [k.publicKey, k.privateKey]);
        for (const r of (await pool.query("SELECT key, value FROM notify_meta")).rows) meta[r.key] = r.value;
      }
      pub = meta.vapid_public; priv = meta.vapid_private;
    }
    try {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:info@skanetamil.se", pub, priv);
      meta.public_key = pub;
      pushReady = true;
    } catch (err) { console.error("notifications: push not available:", err.message); }
  }

  async function backfill() {
    const regs = await pool.query(`SELECT * FROM event_registrations WHERE registration_status <> 'CANCELLED'`);
    for (const r of regs.rows) {
      await insert(regRow(r, "REGISTERED"), r.created_at, false);
      if (r.payment_status === "PAID") await insert(regRow(r, "PAYMENT_CONFIRMED"), r.updated_at || r.created_at, false);
    }
    const orders = await pool.query(`${ORDER_SQL} WHERE TRUE`);
    for (const o of orders.rows) {
      await insert(orderRow(o, "ORDER_PLACED"), o.created_at, false);
      if (o.delivery_status === "Delivered") await insert(orderRow(o, "ORDER_DELIVERED"), o.created_at, false);
    }
  }

  /* ---------- Messages ---------- */
  function people(r) {
    const a = Number(r.adults_count) || 0, k = (Number(r.kids_6_12_count) || 0) + (Number(r.kids_below_6_count) || 0);
    return [`${a} adult${a === 1 ? "" : "s"}`, k ? `${k} kid${k === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  }
  const refText = r => (r.ref_code ? `Reference ${r.ref_code}. ` : "");
  const REG_MESSAGES = {
    REGISTERED: r => ({ icon: "🎟️", title: `You're registered for ${shortName(r.event_id)}`,
      body: `${refText(r)}${people(r)}. ${Number(r.total_amount) > Number(r.paid_amount || 0) ? `Amount to pay: ${kr(Number(r.total_amount) - Number(r.paid_amount || 0))}.` : ""}`.trim(), link: bookingUrl(r) }),
    PAYMENT_RECEIVED: r => ({ icon: "💳", title: "Payment received – thank you!",
      body: `${refText(r)}Your ${shortName(r.event_id)} registration is complete. ${qrFor(r)}`, link: sweetsPassUrl(r) }),
    PAYMENT_CONFIRMED: r => ({ icon: "✅", title: "Payment confirmed",
      body: `${refText(r)}Your ${shortName(r.event_id)} registration is paid. See you there!`, link: sweetsPassUrl(r) }),
    PAYMENT_PENDING: r => ({ icon: "⏳", title: "Payment still pending",
      body: `${refText(r)}We couldn't confirm your payment for ${shortName(r.event_id)} yet. Please check your booking.`, link: bookingUrl(r) }),
    CANCELLED: r => ({ icon: "❌", title: "Registration cancelled",
      body: `${refText(r)}Your ${shortName(r.event_id)} registration was cancelled. Contact us if this is a mistake.`, link: "/contact.html" }),
    CHECKED_IN: r => ({ icon: "👋", title: `Welcome to ${shortName(r.event_id)}!`,
      body: `${refText(r)}You're checked in. Enjoy the event!`, link: "/app.html" }),
    SWEETS: r => ({ icon: "🎁", title: "Return gifts collected",
      body: `${refText(r)}Your return gifts have been handed over. Enjoy!`, link: "/app.html" }),
    PAYMENT_OPEN: r => ({ icon: "💳", title: `Payment is now open – ${shortName(r.event_id)}`,
      body: `${refText(r)}Please pay your registration fee by Swish.`, link: bookingUrl(r) }),
    PAYMENT_REMINDER: r => ({ icon: "⏰", title: "Reminder: payment pending",
      body: `${refText(r)}Your ${shortName(r.event_id)} payment is still pending. Tap to pay.`, link: bookingUrl(r) })
  };
  function regRow(r, kind, extra) {
    const m = kind === "CUSTOM" ? { icon: "📣", title: extra.title, body: extra.body, link: bookingUrl(r) } : REG_MESSAGES[kind](r);
    return { ...m, kind, link: relative(m.link), event_id: r.event_id, registration_id: r.id, order_id: null,
      phone: intlPhone(r.phone), email: r.email || null,
      dedupe_key: ["REGISTERED", "CHECKED_IN", "SWEETS"].includes(kind) ? `${kind}:${r.id}:${new Date(r.created_at).getTime()}` : null };
  }

  const ORDER_SQL = `SELECT o.*, v.name AS vendor, c.phone AS customer_phone, r.email AS reg_email, r.ref_code,
      (SELECT COALESCE(SUM(oi.quantity),0) FROM order_items oi WHERE oi.order_id = o.id)::int AS items
    FROM orders o JOIN vendors v ON v.id = o.vendor_id LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN event_registrations r ON r.id = o.registration_id`;
  function orderRow(o, kind) {
    const code = o.order_code || `#${o.id}`;
    const items = `${o.items} item${o.items === 1 ? "" : "s"}`;
    const phone = intlPhone(o.customer_phone);
    const receipts = `/food/receipts.html?phone=${encodeURIComponent(o.customer_phone || "")}`;
    const m = {
      ORDER_PLACED: { icon: "🛒", title: `Order placed at ${o.vendor}`,
        body: `${code} · ${items} · ${kr(o.total)}. ${o.payment_status === "PAID" ? "Paid." : "Please pay by Swish to confirm."}`,
        link: o.payment_status === "PAID" ? receipts : `/food/payment.html?phone=${encodeURIComponent(o.customer_phone || "")}` },
      ORDER_PAID: { icon: "🍛", title: `Order paid – ${o.vendor}`, body: `${code} · ${items} · ${kr(o.total)}. Show your number at the stall to collect.`, link: receipts },
      ORDER_DELIVERED: { icon: "😋", title: `Food collected from ${o.vendor}`, body: `${code} · ${items}. Enjoy your meal!`, link: receipts }
    }[kind];
    return { ...m, kind, event_id: o.event_id, registration_id: o.registration_id || null, order_id: o.id,
      phone, email: o.reg_email || null, dedupe_key: kind === "ORDER_PAID" ? null : `${kind}:${o.id}` };
  }

  /* ---------- Writing and pushing ---------- */
  async function insert(n, at, push = true) {
    const q = await pool.query(`INSERT INTO member_notifications
        (event_id, registration_id, order_id, audience, phone, email, kind, icon, title, body, link, dedupe_key, created_by, created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14, now()))
      ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [n.event_id || null, n.registration_id || null, n.order_id || null, n.audience || "ME", n.phone || null, n.email || null,
        n.kind, n.icon || "🔔", String(n.title).slice(0, 200), String(n.body || "").slice(0, 1000), n.link || null,
        n.dedupe_key || null, n.created_by || null, at || null]);
    if (q.rows.length && push) sendPush(n).catch(err => console.error("notifications: push failed:", err.message));
    return q.rows[0] || null;
  }

  async function sendPush(n) {
    if (!pushReady) return;
    const subs = n.audience === "ALL"
      ? await pool.query("SELECT * FROM push_subscriptions")
      : await pool.query(`SELECT * FROM push_subscriptions WHERE ($1::text IS NOT NULL AND phone = $1) OR ($2::text <> '' AND lower(email) = $2)`,
          [n.phone || null, String(n.email || "").trim().toLowerCase()]);
    const payload = JSON.stringify({ title: `${n.icon || ""} ${n.title}`.trim(), body: n.body || "", url: n.link || "/app.html", tag: n.dedupe_key || undefined });
    for (const s of subs.rows) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600 });
        await pool.query("UPDATE push_subscriptions SET last_ok_at = now() WHERE id = $1", [s.id]);
      } catch (err) {
        // 404/410: the phone removed the app or turned notifications off.
        if (err.statusCode === 404 || err.statusCode === 410) await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [s.id]);
        else console.error("notifications: push to", s.id, "failed:", err.statusCode || err.message);
      }
    }
  }

  // Never let a notification problem break the request that caused it.
  const safe = fn => async (...args) => { try { return await fn(...args); } catch (err) { console.error("notifications:", err.message); } };

  const forRegistration = safe(async (id, kind, extra) => {
    const r = (await pool.query("SELECT * FROM event_registrations WHERE id = $1", [id])).rows[0];
    if (r) return insert(regRow(r, kind, extra));
  });
  const forOrder = safe(async (id, kind) => {
    const o = (await pool.query(`${ORDER_SQL} WHERE o.id = $1`, [id])).rows[0];
    if (!o) return;
    if (kind === "ORDER_PAID") {
      // Paid right after ordering (Pay with Swish): turn the fresh "Order placed" into "Order paid"
      // instead of sending a second notification a few seconds later.
      const n = orderRow(o, kind);
      const merged = await pool.query(`UPDATE member_notifications SET kind=$2, icon=$3, title=$4, body=$5, link=$6
        WHERE order_id = $1 AND kind = 'ORDER_PLACED' AND created_at > now() - interval '3 minutes' RETURNING id`,
        [o.id, n.kind, n.icon, n.title, n.body, n.link]);
      if (merged.rows.length) return sendPush(n).catch(() => {});
    }
    if (kind === "ORDER_DELIVERED" && o.delivery_status !== "Delivered") return;
    return insert(orderRow(o, kind));
  });
  const announce = safe(async ({ title, body, link, by }) =>
    insert({ audience: "ALL", kind: "ANNOUNCEMENT", icon: "📣", title, body, link: link || "/app.html", event_id: events.currentEventId(), created_by: by }));

  /* ---------- Member endpoints ---------- */
  function memberWhere(me, offset = 0) {
    const phone = intlPhone(me.phone);
    const email = String(me.email || "").trim().toLowerCase();
    return { sql: `(n.audience = 'ALL' OR ($${offset + 1}::text IS NOT NULL AND n.phone = $${offset + 1}) OR ($${offset + 2}::text <> '' AND lower(n.email) = $${offset + 2}))`, params: [phone, email], key: email || phone };
  }

  function register(app, { memberFromRequest, requirePerm }) {
    app.get("/my/notifications", async (req, res) => {
      res.set("Cache-Control", "no-store");
      const me = await memberFromRequest(req, res); if (!me) return;
      try {
        const w = memberWhere(me);
        const seen = await pool.query(`INSERT INTO member_notification_seen(member_key, seen_at) VALUES($1, $2::timestamptz)
          ON CONFLICT (member_key) DO UPDATE SET member_key = EXCLUDED.member_key RETURNING seen_at`, [w.key, meta.launched_at]);
        const seenAt = seen.rows[0].seen_at;
        const list = await pool.query(`SELECT n.id, n.kind, n.icon, n.title, n.body, n.link, n.created_at, n.created_at > $3 AS unread
          FROM member_notifications n WHERE ${w.sql} AND n.created_at > now() - interval '365 days'
          ORDER BY n.created_at DESC, n.id DESC LIMIT 50`, [...w.params, seenAt]);
        // Keep the phone on this member's push subscriptions in step with their account.
        if (me.email) pool.query("UPDATE push_subscriptions SET phone = $2 WHERE lower(email) = $1 AND phone IS DISTINCT FROM $2", [w.params[1], w.params[0]]).catch(() => {});
        res.json({ unread: list.rows.filter(n => n.unread).length, notifications: list.rows, pushKey: pushReady ? meta.public_key : null });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post("/my/notifications/seen", async (req, res) => {
      const me = await memberFromRequest(req, res); if (!me) return;
      try {
        await pool.query(`INSERT INTO member_notification_seen(member_key, seen_at) VALUES($1, now())
          ON CONFLICT (member_key) DO UPDATE SET seen_at = now()`, [memberWhere(me).key]);
        res.json({ success: true });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post("/my/push", async (req, res) => {
      const me = await memberFromRequest(req, res); if (!me) return;
      const s = req.body && req.body.subscription;
      if (!s || typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth)
        return res.status(400).json({ error: "Invalid subscription" });
      try {
        const w = memberWhere(me);
        await pool.query(`INSERT INTO push_subscriptions(endpoint, p256dh, auth, email, phone, user_agent) VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, email = EXCLUDED.email, phone = EXCLUDED.phone, user_agent = EXCLUDED.user_agent`,
          [s.endpoint.slice(0, 2000), String(s.keys.p256dh).slice(0, 200), String(s.keys.auth).slice(0, 100), w.params[1] || null, w.params[0], String(req.headers["user-agent"] || "").slice(0, 300)]);
        res.json({ success: true });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Logging out (or turning notifications off) stops push to this phone. No login needed: knowing the
    // endpoint is enough, and it is only known to that phone.
    app.post("/push/unsubscribe", async (req, res) => {
      try {
        await pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [String((req.body && req.body.endpoint) || "")]);
        res.json({ success: true });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Admin: send an announcement to every member (bell in the app + push to phones that allow it).
    app.get("/admin/notifications", requirePerm("messages"), async (req, res) => {
      try {
        const q = await pool.query(`SELECT id, title, body, link, created_by, created_at FROM member_notifications
          WHERE audience = 'ALL' ORDER BY created_at DESC LIMIT 20`);
        const subs = await pool.query("SELECT COUNT(*)::int AS n FROM push_subscriptions");
        res.json({ announcements: q.rows, pushPhones: subs.rows[0].n });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });
    app.post("/admin/notifications", requirePerm("messages"), async (req, res) => {
      const title = String((req.body && req.body.title) || "").trim();
      const body = String((req.body && req.body.body) || "").trim();
      let link = String((req.body && req.body.link) || "").trim();
      if (!title) return res.status(400).json({ error: "Please write a title." });
      if (link && !/^(\/|https:\/\/)/.test(link)) return res.status(400).json({ error: "The link must start with / or https://" });
      const by = req.user && (req.user.username || req.user.id);
      const saved = await announce({ title: title.slice(0, 120), body: body.slice(0, 500), link: link || null, by: by ? String(by) : null });
      if (!saved) return res.status(500).json({ error: "Could not save the notification." });
      res.json({ success: true, id: saved.id });
    });
    app.delete("/admin/notifications/:id", requirePerm("messages"), async (req, res) => {
      try {
        const q = await pool.query("DELETE FROM member_notifications WHERE id = $1 AND audience = 'ALL' RETURNING id", [req.params.id]);
        if (!q.rows.length) return res.status(404).json({ error: "Not found" });
        res.json({ success: true });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });
  }

  return { ensureTables, register, forRegistration, forOrder, announce };
};

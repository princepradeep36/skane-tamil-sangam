require("dotenv").config();
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("./db");
const mailer = require("./mailer");
const wa = require("./whatsapp");
const { validBookingKey, bookingUrl, sweetsPassUrl, readSweetsPass, passReady } = require("./booking-link");
const registerConnectionGame = require("./connection-game"); // not "whatsapp": route bodies use that name for the phone field
const registerQuizGame = require("./quiz-game");
const registerSweets = require("./sweets");
const registerFeedback = require("./feedback");
const registerEventData = require("./event-data");
const registerStaff = require("./staff");
const createEvents = require("./events");
const { ensureRefs, nextOrderCode, registrationIdFromRef } = require("./refs");
const createNotifications = require("./notifications");

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET environment variable is required");

const app = express();
const events = createEvents(pool);
const notify = createNotifications({ pool, events, normalizePhone: v => normalizeInternationalPhone(v), bookingUrl, sweetsPassUrl });

app.use(express.json());

function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return res.status(401).json({ error: "Authentication required" });
  try {
    req.user = jwt.verify(authHeader.substring(7), JWT_SECRET);
    next();
  } catch (_) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}
function requireAdmin(req, res, next) {
  authenticateToken(req, res, () => req.user.role === "admin" ? next() : res.status(403).json({ error: "Admin access required" }));
}
// Vendors, admins, and staff accounts with the Food area. Food staff act as an admin for this
// request, so they can see every vendor like an admin does.
function requireVendor(req, res, next) {
  authenticateToken(req, res, async () => {
    if (["vendor", "admin"].includes(req.user.role)) return next();
    try {
      const perms = await permissionsOf(req.user);
      if (perms && perms.includes("food")) { req.user = { ...req.user, role: "admin" }; return next(); }
    } catch (err) { return res.status(500).json({ error: err.message }); }
    res.status(403).json({ error: "Vendor access required" });
  });
}
const { requirePerm, hasPerm, permissionsOf, ensureStaffColumns } = registerStaff({ app, pool, authenticateToken, requireAdmin, bcrypt });

function vendorScope(req, requestedVendorId) {
  if (req.user.role === "admin") return Number(requestedVendorId);
  if (!req.user.vendorId) return null;
  return Number(req.user.vendorId);
}

app.get("/health", (req, res) => res.json({ status: "ok", service: "food-backend" }));

/* ================= SITE SETTINGS (admin on/off switches) ================= */

const SETTING_DEFAULTS = {
  event_registration_enabled: true,
  food_new_orders_enabled: true, // Site Controls: new Click2Eat orders (existing ones can still be paid)
  vendor_menu_edit_enabled: true
};

async function ensureSiteSettings() {
  await pool.query(`CREATE TABLE IF NOT EXISTS site_settings (key VARCHAR(100) PRIMARY KEY, value BOOLEAN NOT NULL)`);
  for (const [key, value] of Object.entries(SETTING_DEFAULTS)) {
    await pool.query(`INSERT INTO site_settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO NOTHING`, [key, value]);
  }
}

// Registration open/closed belongs to the current event (Events page). Click2Eat has two switches:
// the event's own one (Admin → Events: Click2Eat at this event at all) and the site-wide
// "New Click2Eat orders" one here (off = no new orders, but existing orders can still be paid).
const EVENT_SWITCHES = { event_registration_enabled: "registration_open" };
async function getSettings() {
  const result = await pool.query(`SELECT key, value FROM site_settings`);
  const settings = { ...SETTING_DEFAULTS };
  result.rows.forEach(r => { if (r.key in settings) settings[r.key] = r.value; });
  const ev = events.current();
  for (const [key, column] of Object.entries(EVENT_SWITCHES)) settings[key] = ev ? !!ev[column] : false;
  settings.click2eat_enabled = events.click2eatOn(ev);
  settings.food_ordering_enabled = settings.click2eat_enabled && settings.food_new_orders_enabled; // new orders allowed
  if (ev) settings.event = { id: ev.id, name: ev.name, shortName: ev.short_name, menuMode: ev.menu_mode || "BOTH", isOver: events.isOver(ev) };
  return settings;
}

const EVENT_OVER_MESSAGE = "This event is over. See you at the next one!";
const EVENT_KEYS = ["event_registration_enabled", "food_ordering_enabled"];
function requireSetting(key, message) {
  return async (req, res, next) => {
    try {
      if (EVENT_KEYS.includes(key) && events.isOver()) return res.status(423).json({ error: EVENT_OVER_MESSAGE });
      if ((await getSettings())[key]) return next();
      res.status(423).json({ error: message }); // not 403: staff pages log out on 403
    } catch (err) { res.status(500).json({ error: err.message }); }
  };
}

const requireEventRegistrationOpen = requireSetting("event_registration_enabled", "Event registration is currently closed.");
const requireFoodOrderingOpen = requireSetting("food_ordering_enabled", "Food ordering is currently closed.");
// Guest Click2Eat pages (view, change, pay orders) need Click2Eat switched on for the event.
const CLICK2EAT_OFF_MESSAGE = "Click2Eat isn't available for this event.";
function requireClick2Eat(req, res, next) {
  if (events.click2eatOn()) return next();
  res.status(423).json({ error: CLICK2EAT_OFF_MESSAGE, code: "CLICK2EAT_OFF" });
}
async function requireVendorMenuEditing(req, res, next) {
  if (req.user.role === "admin") return next();
  return requireSetting("vendor_menu_edit_enabled", "Menu changes by vendors are currently turned off. Please contact the admin.")(req, res, next);
}

app.get("/settings", async (req, res) => {
  try { res.json(await getSettings()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/admin/settings", requirePerm("settings"), async (req, res) => {
  try {
    for (const key of Object.keys(SETTING_DEFAULTS)) {
      if (typeof req.body[key] !== "boolean") continue;
      if (EVENT_SWITCHES[key]) { await events.setCurrentSwitch(EVENT_SWITCHES[key], req.body[key]); continue; }
      await pool.query(`INSERT INTO site_settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, req.body[key]]);
    }
    await events.reload(); // events.js keeps a copy of the new-orders switch for /event/current
    res.json(await getSettings());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ================= AUTHENTICATION ROUTES ================= */

app.post("/login", async (req, res) => {
  const { username, password } = req.body;
  try {
    const user = await pool.query("SELECT * FROM users WHERE username=$1", [username]);
    if (user.rows.length === 0) return res.status(401).json({ error: "Invalid credentials" });

    const passwordMatches = await bcrypt.compare(password, user.rows[0].password);
    if (!passwordMatches) return res.status(401).json({ error: "Invalid credentials" });

    const { id, role, vendor_id } = user.rows[0];
    const token = jwt.sign({ userId: id, username, role, vendorId: vendor_id }, JWT_SECRET, { expiresIn: "8h" });
    res.json({ role, vendor_id, token, permissions: await permissionsOf({ userId: id, role }) });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post("/admin/users", requireAdmin, async (req, res) => {
  const { username, password, role, vendor_id } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 12);
    await pool.query(
      "INSERT INTO users(username, password, role, vendor_id) VALUES($1, $2, $3, $4)",
      [username, hashedPassword, role, vendor_id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ================= ADMIN ROUTES (Crucial - Do not remove) ================= */

app.post("/admin/vendor", requirePerm("food"), async (req, res) => {
  const { name, phone, swish } = req.body;
  try {
    await pool.query("INSERT INTO vendors(name, phone, swish) VALUES($1,$2,$3)", [name, phone, swish]);
    res.send("Vendor created");
  } catch (err) { res.status(500).send(err.message); }
});

app.post("/admin/vendor-full", requirePerm("food"), async (req, res) => {
  const { name, phone, swish } = req.body;
  try {
    // 1. Create Vendor
    const vendorRes = await pool.query(
      "INSERT INTO vendors(name, phone, swish) VALUES($1,$2,$3) RETURNING id",
      [name, phone, swish]
    );
    const vendorId = vendorRes.rows[0].id;

    // 2. Generate Credentials
    const cleanName = name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const randomSuffix = crypto.randomInt(100, 1000);
    const username = `${cleanName}${randomSuffix}`;
    const password = crypto.randomBytes(9).toString('base64url');
    const hashedPassword = await bcrypt.hash(password, 12);

    // 3. Create User
    await pool.query(
      "INSERT INTO users(username, password, role, vendor_id) VALUES($1, $2, 'vendor', $3)",
      [username, hashedPassword, vendorId]
    );

    res.json({ success: true, username, password });
  } catch (err) { res.status(500).send(err.message); }
});

// Passwords are stored hashed, so admins see usernames and can issue a fresh password to re-share.
app.get("/admin/vendor-logins", requirePerm("food"), async (req, res) => {
  try {
    const q = await pool.query("SELECT vendor_id, username FROM users WHERE role='vendor' AND vendor_id IS NOT NULL ORDER BY id");
    res.json(q.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/admin/vendor/:id/reset-password", requirePerm("food"), async (req, res) => {
  try {
    const vendorRes = await pool.query("SELECT id, name FROM vendors WHERE id=$1", [req.params.id]);
    if (!vendorRes.rows.length) return res.status(404).json({ error: "Vendor not found" });
    const password = crypto.randomBytes(9).toString('base64url');
    const hashedPassword = await bcrypt.hash(password, 12);
    const updated = await pool.query(
      "UPDATE users SET password=$1 WHERE id=(SELECT id FROM users WHERE role='vendor' AND vendor_id=$2 ORDER BY id LIMIT 1) RETURNING username",
      [hashedPassword, req.params.id]
    );
    let username = updated.rows[0]?.username;
    if (!username) {
      // Vendor was created without a login: create one now.
      const cleanName = vendorRes.rows[0].name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      username = `${cleanName}${crypto.randomInt(100, 1000)}`;
      await pool.query("INSERT INTO users(username, password, role, vendor_id) VALUES($1, $2, 'vendor', $3)", [username, hashedPassword, req.params.id]);
    }
    res.json({ success: true, username, password });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const MENU_CATEGORIES = ['FOOD', 'SNACKS'];
function normalizeMenuCategory(category) {
  return MENU_CATEGORIES.includes(category) ? category : 'FOOD';
}
// Optional free text shown under a menu item (description, ingredients).
function normalizeMenuText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, 500);
  return text || null;
}

app.post("/admin/menu", requirePerm("food"), async (req, res) => {
  const { vendor_id, item_name, price, max_quantity, category, description, ingredients } = req.body;
  try {
    await pool.query("INSERT INTO menu_items(vendor_id,item_name,price,max_quantity,category,description,ingredients) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [vendor_id, item_name, price, max_quantity, normalizeMenuCategory(category), normalizeMenuText(description), normalizeMenuText(ingredients)]);
    res.send("Menu item added");
  } catch (err) { res.status(500).send(err.message); }
});

app.put("/admin/menu/:id", requirePerm("food"), async (req,res) => {
  const { item_name, price, max_quantity, category, description, ingredients } = req.body;
  // description/ingredients are only changed when sent, so older clients don't wipe them.
  const q=await pool.query(`UPDATE menu_items SET item_name=$1,price=$2,max_quantity=$3,category=COALESCE($5,category),
      description=CASE WHEN $6 THEN $7 ELSE description END, ingredients=CASE WHEN $8 THEN $9 ELSE ingredients END
      WHERE id=$4 RETURNING id`,
    [item_name,price,max_quantity,req.params.id,category === undefined ? null : normalizeMenuCategory(category),
     description !== undefined, normalizeMenuText(description), ingredients !== undefined, normalizeMenuText(ingredients)]);
  if(!q.rows.length) return res.status(404).json({error:"Menu item not found"});
  res.json({success:true});
});

app.delete("/admin/vendor/:id", requirePerm("food"), async (req,res) => {
  try {
    await pool.query("DELETE FROM vendors WHERE id=$1",[req.params.id]);
    res.json({success:true});
  } catch(err) { res.status(409).json({error:"Vendor cannot be deleted while related orders exist. Deactivate menu items instead."}); }
});

// Full admins: delete every stall with its menu, item photos and vendor logins, to set up new
// stalls for the next event. Refused while food orders still point at the stalls (deleting a stall
// would delete its orders): those are cleared per event on Export & Clear Event Data first.
// Stall ratings in event feedback keep the stall's name. Event Swish numbers are not touched.
app.post("/admin/vendors/delete-all", requireAdmin, async (req, res) => {
  if (String(req.body?.confirm || "").trim().toUpperCase() !== "DELETE ALL STALLS")
    return res.status(400).json({ error: 'Please type DELETE ALL STALLS to confirm.' });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const orders = await client.query(`SELECT COALESCE(e.short_name, 'an earlier event') AS event, COUNT(*)::int AS n
      FROM orders o LEFT JOIN events e ON e.id = o.event_id WHERE o.vendor_id IS NOT NULL GROUP BY 1 ORDER BY 1`);
    if (orders.rows.length) {
      await client.query("ROLLBACK");
      const list = orders.rows.map(r => `${r.n} for ${r.event}`).join(", ");
      return res.status(409).json({ error: `The stalls still have food orders (${list}). Download and clear them first on Admin → Settings → Export & Clear Event Data, then delete the stalls.` });
    }
    await client.query("UPDATE feedback f SET vendor_name = v.name FROM vendors v WHERE v.id = f.vendor_id AND f.vendor_name IS NULL");
    const logins = await client.query("DELETE FROM users WHERE role = 'vendor' RETURNING id");
    const items = await client.query("SELECT COUNT(*)::int AS n FROM menu_items WHERE vendor_id IS NOT NULL");
    const stalls = await client.query("DELETE FROM vendors RETURNING id"); // menus and item photos go with them
    await client.query("COMMIT");
    console.log(`All stalls deleted by ${req.user.username || req.user.userId}: ${stalls.rowCount} stalls, ${items.rows[0].n} items, ${logins.rowCount} logins`);
    res.json({ success: true, stalls: stalls.rowCount, items: items.rows[0].n, logins: logins.rowCount });
  } catch (err) { await client.query("ROLLBACK"); res.status(500).json({ error: err.message }); }
  finally { client.release(); }
});

app.get("/vendors", async (req, res) => {
  const vendors = await pool.query(`
    SELECT 
      v.id, 
      v.name, 
      v.phone, 
      v.swish,
      v.closed,
      COALESCE(
        json_agg(
          json_build_object(
            'id', m.id, 
            'item_name', m.item_name, 
            'price', m.price, 
            'max_quantity', m.max_quantity,
            'category', m.category,
            'description', m.description,
            'ingredients', m.ingredients,
            'image_updated_at', m.image_updated_at,
            'sold_out', m.sold_out,
            'sold_quantity', COALESCE(sold.qty, 0)
          ) ORDER BY m.id
        ) FILTER (WHERE m.id IS NOT NULL AND m.is_active = TRUE), 
        '[]'
      ) AS menu
    FROM vendors v 
    LEFT JOIN menu_items m ON v.id = m.vendor_id
    LEFT JOIN (
      SELECT oi.menu_item_id, SUM(oi.quantity) as qty
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.event_id = $1
      GROUP BY oi.menu_item_id
    ) sold ON m.id = sold.menu_item_id
    GROUP BY v.id 
    ORDER BY v.id
  `, [events.currentEventId()]);
  // Guest menus (?for=menu) only show what this event sells (Food only, Snacks only or both), and
  // leave out stalls with nothing to show. Vendor and admin pages get every item.
  if (req.query.for === "menu") {
    const allowed = events.menuCategories();
    const categoryOf = m => (m.category === "SNACKS" ? "SNACKS" : "FOOD");
    return res.json(vendors.rows.map(v => ({ ...v, menu: v.menu.filter(m => allowed.includes(categoryOf(m))) })).filter(v => v.menu.length));
  }
  res.json(vendors.rows);
});

app.delete("/admin/menu/:id", requirePerm("food"), async (req, res) => {
  // Soft delete to preserve order history constraints
  await pool.query("UPDATE menu_items SET is_active = FALSE WHERE id=$1", [req.params.id]);
  res.send("Deleted (Soft)");
});

app.post("/vendor/menu", requireVendor, requireVendorMenuEditing, async (req, res) => {
  const { item_name, price, max_quantity, category, description, ingredients } = req.body;
  const vendorId = vendorScope(req, req.body.vendor_id);
  if (!vendorId) return res.status(403).json({ error: "Vendor account is not linked" });
  try {
    await pool.query("INSERT INTO menu_items(vendor_id,item_name,price,max_quantity,category,description,ingredients) VALUES($1,$2,$3,$4,$5,$6,$7)", [vendorId, item_name, price, max_quantity, normalizeMenuCategory(category), normalizeMenuText(description), normalizeMenuText(ingredients)]);
    res.json({ success: true });
  } catch (err) { res.status(500).send(err.message); }
});

app.delete("/vendor/menu/:id", requireVendor, requireVendorMenuEditing, async (req, res) => {
  const vendorId = vendorScope(req, req.query.vendor_id);
  const result = await pool.query("UPDATE menu_items SET is_active=FALSE WHERE id=$1 AND vendor_id=$2 RETURNING id", [req.params.id, vendorId]);
  if (!result.rows.length) return res.status(404).json({ error: "Menu item not found" });
  res.json({ success: true });
});

// Item photos: a vendor can change its own items, an admin any item.
async function findEditableMenuItem(req, res) {
  const params = [req.params.id];
  let query = "SELECT id FROM menu_items WHERE id=$1";
  if (req.user.role !== "admin") { params.push(req.user.vendorId); query += " AND vendor_id=$2"; }
  const q = await pool.query(query, params);
  if (!q.rows.length) { res.status(404).json({ error: "Menu item not found" }); return null; }
  return q.rows[0].id;
}

app.put("/vendor/menu/:id/image", requireVendor, requireVendorMenuEditing, express.raw({ type: 'image/*', limit: '5mb' }), async (req, res) => {
  const image = Buffer.isBuffer(req.body) ? req.body : null;
  const contentType = image && imageContentType(image);
  if (!contentType) return res.status(400).json({ error: "Please choose a JPG, PNG or WebP photo." });
  try {
    const id = await findEditableMenuItem(req, res);
    if (!id) return;
    await pool.query(`INSERT INTO menu_item_images(menu_item_id,content_type,image) VALUES($1,$2,$3)
      ON CONFLICT (menu_item_id) DO UPDATE SET content_type=EXCLUDED.content_type, image=EXCLUDED.image`, [id, contentType, image]);
    await pool.query("UPDATE menu_items SET image_updated_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/vendor/menu/:id/image", requireVendor, requireVendorMenuEditing, async (req, res) => {
  try {
    const id = await findEditableMenuItem(req, res);
    if (!id) return;
    await pool.query("DELETE FROM menu_item_images WHERE menu_item_id=$1", [id]);
    await pool.query("UPDATE menu_items SET image_updated_at=NULL WHERE id=$1", [id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Sold out: a vendor can switch its own items, an admin any item. Always allowed, even when menu
// editing is turned off, so a stall can stop selling straight away.
app.put("/vendor/menu/:id/sold-out", requireVendor, async (req, res) => {
  try {
    const id = await findEditableMenuItem(req, res);
    if (!id) return;
    await pool.query("UPDATE menu_items SET sold_out=$1 WHERE id=$2", [!!req.body.soldOut, id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Close or reopen a whole stall: its own stall for a vendor, any stall for an admin.
app.put("/vendor/stall/:id/closed", requireVendor, async (req, res) => {
  const vendorId = vendorScope(req, req.params.id);
  if (!vendorId || (req.user.role !== "admin" && Number(req.params.id) !== vendorId)) return res.status(403).json({ error: "Cannot change another stall" });
  try {
    const q = await pool.query("UPDATE vendors SET closed=$1 WHERE id=$2 RETURNING id", [!!req.body.closed, vendorId]);
    if (!q.rows.length) return res.status(404).json({ error: "Stall not found" });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Description and ingredients: a vendor can edit its own items, an admin any item.
app.put("/vendor/menu/:id/details", requireVendor, async (req, res) => {
  try {
    const id = await findEditableMenuItem(req, res);
    if (!id) return;
    await pool.query("UPDATE menu_items SET description=$1, ingredients=$2 WHERE id=$3",
      [normalizeMenuText(req.body.description), normalizeMenuText(req.body.ingredients), id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Public: the menu links here with ?v=<image_updated_at>, so a new photo gets a new URL.
app.get("/menu-item/:id/image", async (req, res) => {
  try {
    const q = await pool.query("SELECT content_type, image FROM menu_item_images WHERE menu_item_id=$1", [req.params.id]);
    if (!q.rows.length) return res.status(404).json({ error: "No photo" });
    res.set("Content-Type", q.rows[0].content_type).set("Cache-Control", "public, max-age=604800").send(q.rows[0].image);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ================= CUSTOMER & ORDER ROUTES ================= */

// Food orders are only for people whose event registration is paid. The food page
// asks for a 10-digit phone (07...), while registrations store +46..., or +<code>
// for other countries, so a 10-digit number also matches the same digits after any code.
async function foodOrderEligibility(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const notRegistered = { eligible: false, code: "NOT_REGISTERED",
    error: "We couldn't find an event registration for this phone number. Food orders are only for registered guests who have paid. Please register for the event first, or use the phone number you registered with." };
  if (!digits) return notRegistered;
  const normalized = normalizeInternationalPhone(String(phone));
  const q = await pool.query(`SELECT id, payment_status FROM event_registrations
    WHERE registration_status <> 'CANCELLED' AND event_id = $4
      AND (phone = $1 OR phone = $2 OR (length($3) = 10 AND left($3, 1) <> '0' AND phone LIKE '+%' AND right(phone, 10) = $3))
    ORDER BY (payment_status = 'PAID') DESC, id LIMIT 1`,
    [normalized, legacySwedishPhone(normalized) || digits, digits, events.currentEventId()]);
  if (!q.rows.length) return notRegistered;
  if (q.rows[0].payment_status !== "PAID") return { eligible: false, code: "NOT_PAID",
    error: "Your event registration isn't paid yet. Please pay your event fee and mark it as paid on the event registration page, then come back to order food." };
  return { eligible: true, registrationId: q.rows[0].id };
}

app.get("/food-eligibility/:phone", async (req, res) => {
  if (events.isOver()) return res.json({ eligible: false, code: "EVENT_OVER", error: EVENT_OVER_MESSAGE });
  if (!events.click2eatOn()) return res.json({ eligible: false, code: "CLICK2EAT_OFF", error: CLICK2EAT_OFF_MESSAGE });
  try { res.json(await foodOrderEligibility(req.params.phone)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Click2Eat phones are read like the registration form, then stored the way food orders
// always were: Swedish numbers as 07..., other countries as +<code>... Lookups also match
// the +46 form of the same number.
function normalizeFoodPhone(value) {
  let phone = String(value || "").trim().replace(/[\s().-]/g, "");
  if (/^7\d{8}$/.test(phone)) phone = "0" + phone;
  else if (/^[6-9]\d{9}$/.test(phone)) phone = "+91" + phone;
  const international = normalizeInternationalPhone(phone);
  return international && (legacySwedishPhone(international) || international);
}
function customerPhones(value) {
  const phone = normalizeFoodPhone(value);
  return phone ? [...new Set([phone, normalizeInternationalPhone(phone)])] : [];
}

// Checks a cart before it becomes orders: the stall must be open and every item still on sale and in stock.
async function orderProblem(cart) {
  const wanted = new Map();
  for (const vendorId in cart || {}) {
    for (const item of cart[vendorId].items || []) wanted.set(Number(item.id), (wanted.get(Number(item.id)) || 0) + Number(item.quantity || 0));
  }
  if (!wanted.size) return "Your cart is empty.";
  const q = await pool.query(`SELECT m.id, m.item_name, m.is_active, m.sold_out, m.max_quantity, m.category, v.closed, v.name AS vendor,
      (SELECT COALESCE(SUM(si.quantity), 0) FROM order_items si JOIN orders so ON so.id = si.order_id WHERE si.menu_item_id = m.id AND so.event_id = $2)::int AS sold
    FROM menu_items m JOIN vendors v ON v.id = m.vendor_id WHERE m.id = ANY($1)`, [[...wanted.keys()], events.currentEventId()]);
  for (const id of wanted.keys()) if (!q.rows.some(r => r.id === id)) return "An item in your cart is no longer on the menu. Please refresh the page.";
  for (const r of q.rows) {
    if (r.closed) return `${r.vendor} is closed now, so ${r.item_name} can't be ordered. Please remove it from your cart.`;
    if (!events.menuCategories().includes(r.category === "SNACKS" ? "SNACKS" : "FOOD")) return `${r.item_name} isn't sold at this event. Please remove it from your cart.`;
    if (!r.is_active || r.sold_out) return `${r.item_name} is sold out. Please remove it from your cart.`;
    const max = Number(r.max_quantity) || 0;
    if (max > 0 && r.sold + wanted.get(r.id) > max) {
      const left = Math.max(0, max - r.sold);
      return left ? `We don't have enough ${r.item_name} for that quantity. Please lower it.` : `${r.item_name} is sold out. Please remove it from your cart.`;
    }
  }
  return null;
}

app.post("/order", requireFoodOrderingOpen, async (req, res) => {
  const { name, cart } = req.body;
  const phone = normalizeFoodPhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: "Please enter your phone number with country code, e.g. +46 70 123 45 67." });
  const eligibility = await foodOrderEligibility(phone).catch(err => ({ eligible: false, error: err.message }));
  if (!eligibility.eligible) return res.status(403).json(eligibility);
  try {
    const problem = await orderProblem(cart);
    if (problem) return res.status(409).json({ error: problem });
  } catch (err) { return res.status(500).json({ error: err.message }); }
  let customer = await pool.query("SELECT id FROM customers WHERE phone = ANY($1) ORDER BY id LIMIT 1", [customerPhones(phone)]);
  if (customer.rows.length === 0) {
    customer = await pool.query("INSERT INTO customers(name,phone) VALUES($1,$2) RETURNING id", [name, phone]);
  }
  const customerId = customer.rows[0].id;

  const placed = [];
  for (const vendorId in cart) {
    let total = 0;
    cart[vendorId].items.forEach(i => total += i.price * i.quantity);
    const pStatus = cart[vendorId].paid ? 'PAID' : 'UNPAID';

    // Every order carries the family's reference number (the one number for everything).
    const code = await nextOrderCode(pool, eligibility.registrationId);
    const order = await pool.query(
      `INSERT INTO orders(customer_id, vendor_id, total, payment_status, delivery_status, event_id, registration_id, order_no, order_code)
       VALUES($1,$2,$3,$4,'Pending',$5,$6,$7,$8) RETURNING id, order_code`,
      [customerId, vendorId, total, pStatus, events.currentEventId(), eligibility.registrationId || null, code?.orderNo || null, code?.orderCode || null]
    );
    placed.push({ id: order.rows[0].id, orderCode: order.rows[0].order_code, vendorId: Number(vendorId) });

    for (const item of cart[vendorId].items) {
      await pool.query("INSERT INTO order_items(order_id, menu_item_id, quantity) VALUES($1,$2,$3)",
        [order.rows[0].id, item.id, item.quantity]);
    }
  }
  res.json({ success: true, orders: placed });
  for (const o of placed) await notify.forOrder(o.id, "ORDER_PLACED");
});

app.get("/orders/:phone", requireClick2Eat, async (req, res) => {
  if (events.isOver()) return res.json([]);
  const data = await pool.query(`
    SELECT o.id, o.order_code, o.total, o.payment_status, o.delivery_status, v.name AS vendor, o.vendor_id,
      o.food_delivery, o.snacks_delivery,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category <> 'SNACKS') AS has_food,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category = 'SNACKS') AS has_snacks
    FROM orders o JOIN vendors v ON o.vendor_id = v.id
    JOIN customers c ON o.customer_id = c.id WHERE c.phone = ANY($1) AND o.event_id = $2 ORDER BY o.id`, [customerPhones(req.params.phone), events.currentEventId()]);
  res.json(data.rows);
});

app.get("/order/:id/details", async (req, res) => {
  const data = await pool.query(`
    SELECT oi.id, m.item_name, oi.quantity, m.price, m.category, oi.delivered FROM order_items oi
    JOIN menu_items m ON oi.menu_item_id = m.id WHERE oi.order_id=$1 ORDER BY oi.id`, [req.params.id]);
  res.json(data.rows);
});

// Before paying, a customer can add items, change quantities or remove items. Lowering or
// removing is always allowed; adding needs food ordering to be open and the item in stock.
async function findUnpaidOrder(req, res) {
  const order = await pool.query(`SELECT o.id, o.vendor_id, o.payment_status FROM orders o JOIN customers c ON o.customer_id = c.id
    WHERE o.id = $1 AND c.phone = ANY($2)`, [req.params.id, customerPhones(req.body.phone)]);
  if (!order.rows.length) { res.status(404).json({ error: "Order not found" }); return null; }
  if (order.rows[0].payment_status === "PAID") { res.status(409).json({ error: "This order is already paid, so it can't be changed." }); return null; }
  return order.rows[0];
}

// Returns an error message when adding `extra` more of a menu item isn't possible, otherwise null.
async function cannotAdd(menuItemId, extra) {
  if (!(await getSettings()).food_ordering_enabled) return "Food ordering is closed now, so you can only lower quantities or remove items.";
  const q = await pool.query(`SELECT m.item_name, m.max_quantity, m.is_active, m.sold_out, m.category, v.closed, v.name AS vendor,
    (SELECT COALESCE(SUM(si.quantity), 0) FROM order_items si JOIN orders so ON so.id = si.order_id WHERE si.menu_item_id = m.id AND so.event_id = $2)::int AS sold
    FROM menu_items m JOIN vendors v ON v.id = m.vendor_id WHERE m.id = $1`, [menuItemId, events.currentEventId()]);
  const item = q.rows[0];
  if (!item || !item.is_active) return "This item isn't available any more.";
  if (!events.menuCategories().includes(item.category === "SNACKS" ? "SNACKS" : "FOOD")) return `${item.item_name} isn't sold at this event.`;
  if (item.closed) return `${item.vendor} is closed now, so you can only lower quantities or remove items.`;
  if (item.sold_out) return `${item.item_name} is sold out.`;
  const max = Number(item.max_quantity) || 0;
  if (max > 0 && item.sold + extra > max) {
    const left = Math.max(0, max - item.sold);
    return left ? `We don't have enough ${item.item_name} for that quantity. Please lower it.` : `${item.item_name} is sold out.`;
  }
  return null;
}

// Recalculates the total from menu prices; an order with no items left is cancelled.
async function refreshOrderTotal(orderId, res) {
  const sum = await pool.query(`SELECT COALESCE(SUM(oi.quantity * m.price), 0) AS total, COUNT(*)::int AS items
    FROM order_items oi JOIN menu_items m ON oi.menu_item_id = m.id WHERE oi.order_id = $1`, [orderId]);
  if (!sum.rows[0].items) {
    await pool.query("DELETE FROM orders WHERE id = $1 AND payment_status <> 'PAID'", [orderId]);
    return res.json({ success: true, removed: true });
  }
  await pool.query("UPDATE orders SET total = $1 WHERE id = $2", [sum.rows[0].total, orderId]);
  res.json({ success: true, total: Number(sum.rows[0].total) });
}

// Sets one item's quantity; 0 removes it.
app.put("/order/:id/item/:itemId", requireClick2Eat, async (req, res) => {
  try {
    const order = await findUnpaidOrder(req, res);
    if (!order) return;
    const quantity = Number(req.body.quantity);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99) return res.status(400).json({ error: "Please choose a quantity between 0 and 99." });
    const row = (await pool.query("SELECT id, menu_item_id, quantity FROM order_items WHERE id = $1 AND order_id = $2", [req.params.itemId, order.id])).rows[0];
    if (!row) return res.status(404).json({ error: "This item isn't in the order any more." });
    if (quantity > row.quantity) {
      const problem = await cannotAdd(row.menu_item_id, quantity - row.quantity);
      if (problem) return res.status(409).json({ error: problem });
    }
    if (quantity === 0) await pool.query("DELETE FROM order_items WHERE id = $1", [row.id]);
    else await pool.query("UPDATE order_items SET quantity = $1 WHERE id = $2", [quantity, row.id]);
    await refreshOrderTotal(order.id, res);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Cancels a whole unpaid order (its items go with it: ON DELETE CASCADE).
app.delete("/order/:id", requireClick2Eat, async (req, res) => {
  try {
    const order = await findUnpaidOrder(req, res);
    if (!order) return;
    await pool.query("DELETE FROM orders WHERE id = $1 AND payment_status <> 'PAID'", [order.id]);
    res.json({ success: true, removed: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Adds one of another item from the same vendor (or one more, if it's already in the order).
app.post("/order/:id/items", requireClick2Eat, async (req, res) => {
  try {
    const order = await findUnpaidOrder(req, res);
    if (!order) return;
    const menuItem = await pool.query("SELECT id FROM menu_items WHERE id = $1 AND vendor_id = $2", [Number(req.body.menuItemId) || 0, order.vendor_id]);
    if (!menuItem.rows.length) return res.status(404).json({ error: "This item isn't on this vendor's menu." });
    const problem = await cannotAdd(menuItem.rows[0].id, 1);
    if (problem) return res.status(409).json({ error: problem });
    const existing = await pool.query("SELECT id, quantity FROM order_items WHERE order_id = $1 AND menu_item_id = $2", [order.id, menuItem.rows[0].id]);
    if (existing.rows.length) {
      if (existing.rows[0].quantity >= 99) return res.status(400).json({ error: "Please choose a quantity between 0 and 99." });
      await pool.query("UPDATE order_items SET quantity = quantity + 1 WHERE id = $1", [existing.rows[0].id]);
    } else {
      await pool.query("INSERT INTO order_items(order_id, menu_item_id, quantity) VALUES($1,$2,1)", [order.id, menuItem.rows[0].id]);
    }
    await refreshOrderTotal(order.id, res);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/order/:id/pay", requireClick2Eat, async (req, res) => {
  try {
    const result = await pool.query(
      "UPDATE orders SET payment_status = 'PAID' WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).send("Order not found");
    res.json({ success: true, order: result.rows[0] });
    notify.forOrder(result.rows[0].id, "ORDER_PAID");
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ================= VENDOR DASHBOARD ROUTES ================= */

app.get("/vendors-dropdown", async (req, res) => {
  const result = await pool.query("SELECT id, name FROM vendors ORDER BY name");
  res.json(result.rows);
});

app.get("/vendor-orders/:vendorId", requireVendor, async (req, res) => {
  const vendorId = vendorScope(req, req.params.vendorId);
  if (req.user.role !== "admin" && Number(req.params.vendorId) !== vendorId) return res.status(403).json({ error: "Cannot access another vendor" });
  const data = await pool.query(`
    SELECT o.id AS order_id, o.order_code, o.delivery_status, o.food_delivery, o.snacks_delivery, o.total, c.name AS customer_name, c.phone AS customer_phone,
      oi.id AS item_id, oi.delivered, m.item_name, m.price, m.category, oi.quantity
    FROM orders o JOIN customers c ON o.customer_id = c.id
    JOIN order_items oi ON o.id = oi.order_id
    JOIN menu_items m ON oi.menu_item_id = m.id
    WHERE o.vendor_id = $1 AND o.payment_status = 'PAID' AND o.event_id = $2 ORDER BY o.id DESC, oi.id`, [vendorId, events.adminEventId(req)]);
  res.json(data.rows);
});

// Orders placed but not paid yet, so a stall can see what may still come.
app.get("/vendor-unpaid-orders/:vendorId", requireVendor, async (req, res) => {
  const vendorId = vendorScope(req, req.params.vendorId);
  if (req.user.role !== "admin" && Number(req.params.vendorId) !== vendorId) return res.status(403).json({ error: "Cannot access another vendor" });
  try {
    const data = await pool.query(`
      SELECT o.id AS order_id, o.order_code, o.total, c.name AS customer_name, c.phone AS customer_phone, m.item_name, m.price, m.category, oi.quantity
      FROM orders o JOIN customers c ON o.customer_id = c.id
      JOIN order_items oi ON o.id = oi.order_id
      JOIN menu_items m ON oi.menu_item_id = m.id
      WHERE o.vendor_id = $1 AND o.payment_status <> 'PAID' AND o.event_id = $2 ORDER BY o.id DESC, oi.id`, [vendorId, events.adminEventId(req)]);
    res.json(data.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/vendor-summary", requireVendor, async (req, res) => {
  const requested = req.query.vendorId;
  const vendorId = vendorScope(req, requested);
  const params = [events.adminEventId(req)];
  let vendorFilter = "";
  if (req.user.role !== "admin" || requested) { params.push(vendorId); vendorFilter = " AND o.vendor_id = $2"; }
  const data = await pool.query(`
    SELECT v.name AS vendor_name, v.phone, m.item_name, SUM(oi.quantity) AS total_quantity, SUM(oi.quantity * m.price) AS total_amount
    FROM orders o JOIN vendors v ON o.vendor_id = v.id
    JOIN order_items oi ON o.id = oi.order_id
    JOIN menu_items m ON oi.menu_item_id = m.id
    WHERE o.payment_status = 'PAID' AND o.event_id = $1${vendorFilter}
    GROUP BY v.id, v.name, v.phone, m.item_name`, params);
  res.json(data.rows);
});

// A stall that received the money some other way (cash, Swish to the stall) marks the order paid.
app.put("/vendor/order/:id/mark-paid", requireVendor, async (req, res) => {
  try {
    const params = [req.params.id];
    let query = "UPDATE orders SET payment_status = 'PAID' WHERE id = $1 AND payment_status <> 'PAID'";
    if (req.user.role !== "admin") { query += " AND vendor_id = $2"; params.push(req.user.vendorId); }
    const result = await pool.query(query + " RETURNING id", params);
    if (!result.rows.length) return res.status(404).json({ error: "Order not found, or it's already paid." });
    res.json({ success: true });
    notify.forOrder(result.rows[0].id, "ORDER_PAID");
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delivery has two parts, Food and Snacks (from each item's menu category). An order is fully
// "Delivered" when every part it has is delivered. Body: { part: "FOOD" | "SNACKS", status } for one part,
// or { status } for the whole order ("Delivered" marks every part delivered, anything else resets them).
const DELIVERY_STATUSES = ["Pending", "Accepted", "Delivered"];
async function refreshDeliveryStatus(orderId) {
  const r = await pool.query(`SELECT o.delivery_status, o.food_delivery, o.snacks_delivery,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category <> 'SNACKS') AS has_food,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category = 'SNACKS') AS has_snacks
    FROM orders o WHERE o.id = $1`, [orderId]);
  const o = r.rows[0];
  if (!o || (!o.has_food && !o.has_snacks)) return;
  const allDone = (!o.has_food || o.food_delivery === "Delivered") && (!o.has_snacks || o.snacks_delivery === "Delivered");
  const anyDone = (o.has_food && o.food_delivery === "Delivered") || (o.has_snacks && o.snacks_delivery === "Delivered");
  let next = o.delivery_status;
  if (allDone) next = "Delivered";
  else if (o.delivery_status === "Delivered" || (anyDone && o.delivery_status === "Pending")) next = "Accepted";
  if (next !== o.delivery_status) await pool.query("UPDATE orders SET delivery_status = $1 WHERE id = $2", [next, orderId]);
}

app.put("/order/:id/delivery", requireVendor, async (req, res) => {
  const { status, part } = req.body;
  if (!DELIVERY_STATUSES.includes(status)) return res.status(400).json({ error: "Status is required" });
  if (part !== undefined && !["FOOD", "SNACKS"].includes(part)) return res.status(400).json({ error: "Part must be FOOD or SNACKS" });
  try {
    const params = [req.params.id];
    let query;
    if (part) {
      const col = part === "FOOD" ? "food_delivery" : "snacks_delivery";
      params.push(status === "Delivered" ? "Delivered" : "Pending");
      query = `UPDATE orders SET ${col} = $2 WHERE id = $1`;
    } else {
      params.push(status, status === "Delivered" ? "Delivered" : "Pending");
      query = "UPDATE orders SET delivery_status = $2, food_delivery = $3, snacks_delivery = $3 WHERE id = $1";
    }
    if (req.user.role !== "admin") { params.push(req.user.vendorId); query += ` AND vendor_id = $${params.length}`; }
    const result = await pool.query(query + " RETURNING id", params);
    if (!result.rows.length) return res.status(404).json({ error: "Order not found" });
    // Keep the per-item ticks in line with the part (or whole order) that was just marked.
    await pool.query(`UPDATE order_items oi SET delivered = $2 FROM menu_items m
      WHERE oi.order_id = $1 AND m.id = oi.menu_item_id AND ($3::text IS NULL OR (CASE WHEN m.category = 'SNACKS' THEN 'SNACKS' ELSE 'FOOD' END) = $3)`,
      [req.params.id, status === "Delivered", part || null]);
    await refreshDeliveryStatus(req.params.id);
    const o = await pool.query("SELECT delivery_status, food_delivery, snacks_delivery FROM orders WHERE id = $1", [req.params.id]);
    res.json({ success: true, ...o.rows[0] });
    notify.forOrder(req.params.id, "ORDER_DELIVERED");
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// A vendor ticks one item as handed over (or unticks it). When every Food (or Snacks) item of the order
// is ticked, that part counts as delivered, and the order is Delivered when all its parts are.
app.put("/vendor/order-item/:id/delivered", requireVendor, async (req, res) => {
  try {
    const params = [req.params.id];
    let query = `SELECT oi.id, oi.order_id FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = $1 AND o.payment_status = 'PAID'`;
    if (req.user.role !== "admin") { query += " AND o.vendor_id = $2"; params.push(req.user.vendorId); }
    const item = (await pool.query(query, params)).rows[0];
    if (!item) return res.status(404).json({ error: "Item not found, or the order isn't paid yet." });
    await pool.query("UPDATE order_items SET delivered = $2 WHERE id = $1", [item.id, !!req.body.delivered]);
    await pool.query(`UPDATE orders o SET
        food_delivery = CASE WHEN EXISTS (SELECT 1 FROM order_items i JOIN menu_items m ON m.id = i.menu_item_id WHERE i.order_id = o.id AND m.category <> 'SNACKS' AND NOT i.delivered) THEN 'Pending' ELSE 'Delivered' END,
        snacks_delivery = CASE WHEN EXISTS (SELECT 1 FROM order_items i JOIN menu_items m ON m.id = i.menu_item_id WHERE i.order_id = o.id AND m.category = 'SNACKS' AND NOT i.delivered) THEN 'Pending' ELSE 'Delivered' END,
        delivery_status = CASE WHEN delivery_status = 'Pending' THEN 'Accepted' ELSE delivery_status END
      WHERE o.id = $1`, [item.order_id]);
    await refreshDeliveryStatus(item.order_id);
    const o = await pool.query("SELECT delivery_status, food_delivery, snacks_delivery FROM orders WHERE id = $1", [item.order_id]);
    res.json({ success: true, ...o.rows[0] });
    notify.forOrder(item.order_id, "ORDER_DELIVERED");
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// A stall scans a family's QR code (the same one used at the entrance and for sweet boxes), or types
// their reference number, to find that family's orders at the stall.
app.post("/vendor/find-family", requireVendor, async (req, res) => {
  try {
    const text = String(req.body?.code || "").trim();
    const id = readSweetsPass(text) || await registrationIdFromRef(pool, text);
    if (!id) return res.status(404).json({ error: "This is not a Sangam QR code or reference number." });
    const r = (await pool.query("SELECT id, ref_code, first_name, last_name, event_id, payment_status, registration_status FROM event_registrations WHERE id = $1", [id])).rows[0];
    if (!r || r.event_id !== events.currentEventId()) return res.status(404).json({ error: "This QR code is for another event." });
    const vendorId = vendorScope(req, req.body?.vendorId);
    const orders = await pool.query(`SELECT o.order_code, o.payment_status, o.delivery_status FROM orders o
      WHERE o.registration_id = $1 AND ($2::int IS NULL OR o.vendor_id = $2) ORDER BY o.order_no, o.id`, [r.id, vendorId || null]);
    res.json({ ref: r.ref_code, name: `${r.first_name} ${r.last_name}`.trim(), cancelled: r.registration_status === "CANCELLED",
      registrationPaid: r.payment_status === "PAID", orders: orders.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/change-password", authenticateToken, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });
  try {
    const userRes = await pool.query("SELECT * FROM users WHERE id=$1", [req.user.userId]);
    if (!userRes.rows.length) return res.status(404).json({ error: "User not found" });
    if (!await bcrypt.compare(oldPassword, userRes.rows[0].password)) return res.status(401).json({ error: "Incorrect old password" });
    const hashedNewPassword = await bcrypt.hash(newPassword, 12);
    await pool.query("UPDATE users SET password=$1 WHERE id=$2", [hashedNewPassword, req.user.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).send(err.message); }
});

/* ================= EVENT REGISTRATION ROUTES ================= */

// Event prices in SEK come from the event (Events page). Always calculate on the server, never trust client totals.
function eventTotal(ev, adults, children) {
  return adults * Number(ev?.adult_price || 0) + children * Number(ev?.child_price || 0);
}
function validCount(value) {
  return Number.isInteger(value) && value >= 0;
}
function normalizeInternationalPhone(value) {
  if (typeof value !== "string") return null;
  let phone = value.trim().replace(/[\s().-]/g, "");
  if (phone.startsWith("00")) phone = "+" + phone.slice(2);
  // Backward-friendly Swedish local mobile/phone format. New UI asks for country code.
  if (/^0\d{9}$/.test(phone)) phone = "+46" + phone.slice(1);
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) return null;
  return phone;
}
function legacySwedishPhone(value) {
  return /^\+46\d{9}$/.test(value || "") ? "0" + value.slice(3) : null;
}

// Migration-safe lifecycle fields. This runs on every backend start, so existing Docker
// volumes are upgraded without requiring `docker compose down -v`.
async function ensureEventRegistrationLifecycle() {
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS registration_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP NULL`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS cultural_activity_type VARCHAR(30) NULL`);
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS comments VARCHAR(1000) NULL`);
  await pool.query(`UPDATE event_registrations SET registration_status='ACTIVE' WHERE registration_status IS NULL`);
  // How much of the fee has been paid, so adding people later only asks for the difference.
  await pool.query(`ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS paid_amount INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`UPDATE event_registrations SET paid_amount=total_amount WHERE payment_status='PAID' AND paid_amount=0`);
  await pool.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS category VARCHAR(20) NOT NULL DEFAULT 'FOOD'`);
  await pool.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS description VARCHAR(500) NULL`);
  await pool.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS ingredients VARCHAR(500) NULL`);
  // Item photos live in their own table so the menu list never loads image data.
  await pool.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_updated_at TIMESTAMP NULL`);
  // A vendor or admin can mark an item sold out, or close the whole stall, at any time.
  await pool.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS sold_out BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE vendors ADD COLUMN IF NOT EXISTS closed BOOLEAN NOT NULL DEFAULT FALSE`);
  // Delivery per part: Food and Snacks. Orders delivered before this existed count as fully delivered.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS food_delivery VARCHAR(20) NOT NULL DEFAULT 'Pending'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS snacks_delivery VARCHAR(20) NOT NULL DEFAULT 'Pending'`);
  await pool.query(`UPDATE orders SET food_delivery='Delivered', snacks_delivery='Delivered'
    WHERE delivery_status='Delivered' AND food_delivery='Pending' AND snacks_delivery='Pending'`);
  await pool.query(`CREATE TABLE IF NOT EXISTS menu_item_images (
    menu_item_id INTEGER PRIMARY KEY REFERENCES menu_items(id) ON DELETE CASCADE,
    content_type VARCHAR(50) NOT NULL,
    image BYTEA NOT NULL)`);
  // One payment screenshot per registration; a new upload replaces the old one.
  await pool.query(`CREATE TABLE IF NOT EXISTS event_payment_proofs (
    registration_id INTEGER PRIMARY KEY REFERENCES event_registrations(id) ON DELETE CASCADE,
    content_type VARCHAR(50) NOT NULL,
    image BYTEA NOT NULL,
    uploaded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
}


// A Swish number's limit counts the registrations of one event, so each event starts afresh.
async function allocateSwishAccount(client, amount, excludeRegistrationId = null, eventId = events.currentEventId()) {
  const accounts = await client.query(`SELECT id,label,swish_number,limit_amount,priority FROM event_swish_accounts WHERE active=TRUE ORDER BY priority,id FOR UPDATE`);
  for (const a of accounts.rows) {
    const used = await client.query(`SELECT COALESCE(SUM(total_amount),0)::int AS allocated_amount FROM event_registrations WHERE swish_account_id=$1 AND registration_status <> 'CANCELLED' AND id IS DISTINCT FROM $2 AND event_id=$3`, [a.id, excludeRegistrationId, eventId]);
    a.allocated_amount = used.rows[0].allocated_amount;
    if (Number(a.allocated_amount) + Number(amount) <= Number(a.limit_amount)) return a;
  }
  return null;
}

async function registrationWithSwish(client, id) {
  const q = await client.query(`SELECT r.*, GREATEST(r.total_amount - r.paid_amount, 0) AS amount_due,
      a.swish_number, a.label AS swish_label, a.limit_amount AS swish_limit
    FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id=r.swish_account_id WHERE r.id=$1`, [id]);
  const r = q.rows[0];
  // The family's QR pass (entrance check-in) exists only once the registration is paid.
  if (r) r.pass_url = passReady(r) ? sweetsPassUrl(r).replace(/^https?:\/\/[^/]+/, "") : null;
  return r;
}

// Route older unpaid registrations after an admin adds or increases a Swish account.
async function assignPendingUnroutedRegistrations(client) {
  const pending = await client.query(`SELECT id,total_amount FROM event_registrations WHERE registration_status <> 'CANCELLED' AND payment_status <> 'PAID' AND swish_account_id IS NULL AND event_id=$1 ORDER BY created_at,id FOR UPDATE`, [events.currentEventId()]);
  let assigned = 0;
  for (const registration of pending.rows) {
    if (Number(registration.total_amount) <= 0) continue;
    const swish = await allocateSwishAccount(client, Number(registration.total_amount), Number(registration.id));
    if (!swish) continue;
    await client.query(`UPDATE event_registrations SET swish_account_id=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [swish.id, registration.id]);
    assigned++;
  }
  return assigned;
}

function normalizeCulturalActivity(culturalInterest, culturalActivityType) {
  if (!culturalInterest) return null;
  return ['GROUP_DANCE', 'GROUP_SINGING'].includes(culturalActivityType) ? culturalActivityType : null;
}
function normalizeRegistrationComments(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 1000) : null;
}

// Public status only: tells the registration page whether a Swish payment
// account has been configured, without exposing the Swish number itself.
app.get("/event/payment-availability", async (req, res) => {
  try {
    const result = await pool.query(`SELECT EXISTS(SELECT 1 FROM event_swish_accounts WHERE active=TRUE) AS configured`);
    res.json({ swishConfigured: result.rows[0].configured === true });
  } catch (error) {
    console.error("Failed to check event payment availability", error);
    res.status(500).json({ error: "Unable to check payment availability" });
  }
});

// A family is registered only when they pay (Pradeep, 2026-12-24): the form's Pay with Swish /
// Show Swish QR code buttons send payNow, and the registration is saved already PAID, just like
// tapping Pay on an existing booking (admins still check the bank and can set it unpaid). Nothing
// is saved without payNow unless the fee is 0 kr, and nothing is saved while no Swish number can
// take the payment.
function sendRegisteredMessages(saved, paid) {
  const kind = paid ? 'PAYMENT_RECEIVED' : 'REGISTRATION';
  notify.forRegistration(saved.id, 'REGISTERED');
  if (paid) notify.forRegistration(saved.id, 'PAYMENT_RECEIVED');
  // One "Registration confirmed" email (already paid, with the QR code) rather than "Payment received".
  mailer.sendToRegistration(saved, paid ? 'REGISTRATION_PAID' : 'REGISTRATION');
  if (wa.confirmationsOn()) wa.sendTemplate(saved, kind);
}
app.post("/event/register", requireEventRegistrationOpen, async (req, res) => {
  const { firstName, lastName, email, phone, whatsapp, adultsCount, kids6to12Count,
    kidsBelow6Count, volunteerInterest, culturalInterest, culturalActivityType, comments, photoConsent, payNow } = req.body;
  const normalizedPhone = normalizeInternationalPhone(phone);
  const normalizedWhatsapp = normalizeInternationalPhone(whatsapp);
  const normalizedCulturalActivity = normalizeCulturalActivity(!!culturalInterest, culturalActivityType);
  const normalizedComments = normalizeRegistrationComments(comments);
  if (!!culturalInterest && !normalizedCulturalActivity) return res.status(400).json({ error: "Please select Group Dance or Group Singing for cultural activities." });
  if (!firstName || !lastName || !email || !normalizedPhone || !normalizedWhatsapp || !photoConsent ||
      !validCount(adultsCount) || !validCount(kids6to12Count) || !validCount(kidsBelow6Count) ||
      adultsCount + kids6to12Count + kidsBelow6Count < 1) {
    return res.status(400).json({ error: "Please complete all mandatory fields, enter phone and WhatsApp numbers with country code (for example +46701234567 or +919876543210), accept the consent, and register at least one participant." });
  }
  const ev = events.current();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const amount = eventTotal(ev, adultsCount, kids6to12Count);
    const legacyPhone = legacySwedishPhone(normalizedPhone);
    const existing = await client.query(`SELECT id,registration_status FROM event_registrations WHERE (phone=$1 OR ($2::text IS NOT NULL AND phone=$2)) AND event_id=$3 FOR UPDATE`, [normalizedPhone, legacyPhone, ev.id]);
    const active = existing.rows.length && existing.rows[0].registration_status !== 'CANCELLED';
    if (!active && amount > 0 && !payNow) {
      await client.query('ROLLBACK');
      return res.status(402).json({ code: "PAY_TO_REGISTER", error: "Your registration is saved only when you pay. Please tap Pay with Swish (or Show Swish QR code on a computer)." });
    }
    const swish = await allocateSwishAccount(client, amount, existing.rows[0]?.id || null);
    if (!active && amount > 0 && !swish) {
      await client.query('ROLLBACK');
      return res.status(409).json({ code: "PAYMENT_NOT_OPEN", error: "Swish payment isn't open yet, and registrations are taken only with payment. Please try again later." });
    }
    const paid = amount > 0;
    const payStatus = paid ? 'PAID' : 'PENDING', paidAmount = paid ? amount : 0;
    if (existing.rows.length && existing.rows[0].registration_status === 'CANCELLED') {
      const revived = await client.query(`UPDATE event_registrations SET
        first_name=$1,last_name=$2,email=$3,phone=$4,whatsapp=$5,adults_count=$6,kids_6_12_count=$7,kids_below_6_count=$8,
        volunteer_interest=$9,cultural_interest=$10,cultural_activity_type=$11,comments=$12,photo_consent=$13,total_amount=$14,swish_account_id=$15,
        payment_status=$17,paid_amount=$18,registration_status='ACTIVE',cancelled_at=NULL,created_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
        WHERE id=$16 RETURNING id`,
        [firstName.trim(),lastName.trim(),email.trim(),normalizedPhone,normalizedWhatsapp,adultsCount,kids6to12Count,kidsBelow6Count,!!volunteerInterest,!!culturalInterest,normalizedCulturalActivity,normalizedComments,!!photoConsent,amount,swish?.id || null,existing.rows[0].id,payStatus,paidAmount]);
      const saved = await registrationWithSwish(client, revived.rows[0].id);
      await client.query('COMMIT');
      res.status(201).json(saved);
      return sendRegisteredMessages(saved, paid);
    }
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ code: "BOOKING_EXISTS", error: "You are already booked with this phone number. Please use Find Booking above to view or update your registration." });
    }
    const result = await client.query(`INSERT INTO event_registrations
      (first_name,last_name,email,phone,whatsapp,adults_count,kids_6_12_count,kids_below_6_count,volunteer_interest,cultural_interest,cultural_activity_type,comments,photo_consent,total_amount,swish_account_id,event_id,payment_status,paid_amount)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [firstName.trim(),lastName.trim(),email.trim(),normalizedPhone,normalizedWhatsapp,adultsCount,kids6to12Count,kidsBelow6Count,!!volunteerInterest,!!culturalInterest,normalizedCulturalActivity,normalizedComments,!!photoConsent,amount,swish?.id || null,ev.id,payStatus,paidAmount]);
    const saved = await registrationWithSwish(client, result.rows[0].id);
    await client.query('COMMIT');
    res.status(201).json(saved);
    sendRegisteredMessages(saved, paid);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(409).json({ code: "BOOKING_EXISTS", error: "You are already booked with this phone number. Please use Find Booking above to view or update your registration." });
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

app.get("/event/registration/:phone", async (req, res) => {
  if (events.isOver()) return res.status(410).json({ code: "EVENT_OVER", error: EVENT_OVER_MESSAGE });
  const normalizedPhone = normalizeInternationalPhone(req.params.phone);
  if (!normalizedPhone) return res.status(400).json({ error: "Enter a valid phone number with country code, for example +46701234567 or +919876543210." });
  const legacyPhone = legacySwedishPhone(normalizedPhone);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`SELECT id,total_amount,payment_status,swish_account_id
      FROM event_registrations WHERE (phone=$1 OR ($2::text IS NOT NULL AND phone=$2)) AND registration_status <> 'CANCELLED' AND event_id=$3 FOR UPDATE`, [normalizedPhone, legacyPhone, events.currentEventId()]);
    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Registration not found" });
    }

    const registration = found.rows[0];
    // A registration may have been created before the admin configured a Swish account.
    // When an unpaid booking is reopened, try the routing rules again so it can receive
    // a newly configured Swish number without forcing the user to edit the booking first.
    if (registration.payment_status !== 'PAID' && !registration.swish_account_id) {
      const swish = await allocateSwishAccount(client, Number(registration.total_amount), Number(registration.id));
      if (swish) {
        await client.query(`UPDATE event_registrations
          SET swish_account_id=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2`,
          [swish.id, registration.id]);
      }
    }

    const saved = await registrationWithSwish(client, registration.id);
    await client.query('COMMIT');
    res.json(saved);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

// Personal link from an email or WhatsApp message: opens the booking without typing the phone number.
app.get("/event/booking/:id/:key", async (req, res) => {
  if (events.isOver()) return res.status(410).json({ code: "EVENT_OVER", error: EVENT_OVER_MESSAGE });
  if (!/^\d+$/.test(req.params.id) || !validBookingKey(req.params.id, req.params.key))
    return res.status(404).json({ error: "This link is not valid any more. Please find your booking with your phone number." });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(`SELECT id,total_amount,payment_status,swish_account_id,event_id FROM event_registrations
      WHERE id=$1 AND registration_status <> 'CANCELLED' FOR UPDATE`, [req.params.id]);
    if (!found.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: "Registration not found" }); }
    if (found.rows[0].event_id !== events.currentEventId()) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `This link is for ${events.get(found.rows[0].event_id)?.short_name || "an earlier event"}, which is over. Please register for the new event below.` });
    }
    const registration = found.rows[0];
    // Same as the phone lookup: give an unpaid booking a Swish number if one has been configured since.
    if (registration.payment_status !== 'PAID' && !registration.swish_account_id) {
      const swish = await allocateSwishAccount(client, Number(registration.total_amount), Number(registration.id));
      if (swish) await client.query(`UPDATE event_registrations SET swish_account_id=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [swish.id, registration.id]);
    }
    const saved = await registrationWithSwish(client, registration.id);
    await client.query('COMMIT');
    res.json(saved);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

app.put("/event/registration/:id", requireEventRegistrationOpen, (req, res) => saveRegistrationEdit(req, res, false));

// Admins can correct any registration (names, contact details, counts), even when registration is closed.
// The photo consent is the family's own choice, so an admin edit keeps whatever they chose.
app.put("/admin/event-registration/:id", requirePerm("registrations"), (req, res) => saveRegistrationEdit(req, res, true));

async function saveRegistrationEdit(req, res, byAdmin) {
  const { firstName, lastName, email, phone, whatsapp, adultsCount, kids6to12Count, kidsBelow6Count, volunteerInterest, culturalInterest, culturalActivityType, comments } = req.body;
  let { photoConsent } = req.body;
  const current = await pool.query("SELECT photo_consent, event_id FROM event_registrations WHERE id=$1", [req.params.id]).catch(() => ({ rows: [] }));
  // Families can only change bookings for the current event; admins can correct any event's.
  if (!current.rows.length || (!byAdmin && current.rows[0].event_id !== events.currentEventId())) return res.status(404).json({ error: 'Registration not found' });
  const ev = events.get(current.rows[0].event_id);
  if (byAdmin) photoConsent = current.rows[0].photo_consent;
  const normalizedPhone = normalizeInternationalPhone(phone);
  const normalizedWhatsapp = normalizeInternationalPhone(whatsapp);
  const normalizedCulturalActivity = normalizeCulturalActivity(!!culturalInterest, culturalActivityType);
  const normalizedComments = normalizeRegistrationComments(comments);
  if (!!culturalInterest && !normalizedCulturalActivity) return res.status(400).json({ error: "Please select Group Dance or Group Singing for cultural activities." });
  if (!firstName || !lastName || !email || !normalizedPhone || !normalizedWhatsapp || (!byAdmin && !photoConsent) || !validCount(adultsCount) || !validCount(kids6to12Count) || !validCount(kidsBelow6Count) || adultsCount + kids6to12Count + kidsBelow6Count < 1)
    return res.status(400).json({ error: "Please complete all mandatory fields, enter phone and WhatsApp numbers with country code (for example +46701234567 or +919876543210), accept the consent, and register at least one participant." });
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const amount=eventTotal(ev,adultsCount,kids6to12Count);
    const swish=await allocateSwishAccount(client, amount, Number(req.params.id), ev.id);
    const result=await client.query(`UPDATE event_registrations SET first_name=$1,last_name=$2,email=$3,phone=$4,whatsapp=$5,adults_count=$6,kids_6_12_count=$7,kids_below_6_count=$8,volunteer_interest=$9,cultural_interest=$10,cultural_activity_type=$11,comments=$12,photo_consent=$13,total_amount=$14,swish_account_id=$15,
      payment_status=CASE WHEN adults_count=$6 AND kids_6_12_count=$7 AND kids_below_6_count=$8 THEN payment_status
        WHEN paid_amount>0 AND $14<=paid_amount THEN 'PAID' ELSE 'PENDING' END,registration_status='ACTIVE',cancelled_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$16 AND registration_status <> 'CANCELLED' RETURNING id`,
      [firstName.trim(),lastName.trim(),email.trim(),normalizedPhone,normalizedWhatsapp,adultsCount,kids6to12Count,kidsBelow6Count,!!volunteerInterest,!!culturalInterest,normalizedCulturalActivity,normalizedComments,!!photoConsent,amount,swish?.id || null,req.params.id]);
    if(!result.rows.length){await client.query('ROLLBACK');return res.status(404).json({error:'Registration not found'});}
    const saved=await registrationWithSwish(client,result.rows[0].id); await client.query('COMMIT'); res.json(saved);
  } catch(err){await client.query('ROLLBACK'); if(err.code==='23505') return res.status(409).json({error:'That phone number is already used by another registration.'}); res.status(500).json({error:err.message});}
  finally{client.release();}
}

// Customer payment confirmation, matching the existing Click2Eat food-payment flow.
// This records the customer's confirmation; it is not a bank-side Swish verification.
// The request body may be a Swish payment screenshot (raw image bytes, older pages), which admins can view.
function imageContentType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
// Opening Swish (Pay with Swish, or showing the Swish QR code) marks the registration paid straight
// away; no screenshot is needed (Pradeep, 2026-12-07). Admins check the bank and can set it back to
// unpaid on Event Registrations. Older pages may still send a screenshot, which is then kept.
app.put("/event/registration/:id/pay", express.raw({ type: 'image/*', limit: '5mb' }), async (req, res) => {
  if (events.isOver()) return res.status(423).json({ error: EVENT_OVER_MESSAGE });
  const image = Buffer.isBuffer(req.body) && req.body.length ? req.body : null;
  const contentType = image && imageContentType(image);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query("SELECT payment_status, paid_amount, total_amount FROM event_registrations WHERE id=$1 FOR UPDATE", [req.params.id]);
    const alreadyPaid = before.rows[0] && before.rows[0].payment_status === 'PAID' && Number(before.rows[0].paid_amount) >= Number(before.rows[0].total_amount);
    const result = await client.query(
      `UPDATE event_registrations
       SET payment_status='PAID', paid_amount=GREATEST(paid_amount, total_amount), updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND registration_status <> 'CANCELLED' AND event_id=$2 RETURNING id`,
      [req.params.id, events.currentEventId()]
    );
    if (!result.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: "Registration not found" }); }
    if (contentType) await client.query(`INSERT INTO event_payment_proofs(registration_id,content_type,image) VALUES($1,$2,$3)
      ON CONFLICT (registration_id) DO UPDATE SET content_type=EXCLUDED.content_type, image=EXCLUDED.image, uploaded_at=CURRENT_TIMESTAMP`,
      [result.rows[0].id, contentType, image]);
    const saved = await registrationWithSwish(client, result.rows[0].id);
    await client.query('COMMIT');
    res.json({ success: true, registration: saved });
    if (alreadyPaid) return; // tapped Pay with Swish again: no second confirmation
    notify.forRegistration(saved.id, 'PAYMENT_RECEIVED');
    mailer.sendToRegistration(saved, 'PAYMENT_RECEIVED');
    if (wa.confirmationsOn()) wa.sendTemplate(saved, 'PAYMENT_RECEIVED');
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

app.get("/admin/event-registration/:id/payment-proof", requirePerm("registrations"), async (req, res) => {
  try {
    const q = await pool.query("SELECT content_type,image FROM event_payment_proofs WHERE registration_id=$1", [req.params.id]);
    if (!q.rows.length) return res.status(404).json({ error: "No payment screenshot uploaded" });
    res.set('Content-Type', q.rows[0].content_type).set('Cache-Control', 'no-store').send(q.rows[0].image);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/admin/event-registration/:id", requirePerm("registrations"), async (req, res) => {
  try {
    // Soft-cancel for audit history. Summary queries exclude CANCELLED rows and
    // clearing swish_account_id immediately releases that allocation.
    const result = await pool.query(`UPDATE event_registrations
      SET registration_status='CANCELLED', cancelled_at=CURRENT_TIMESTAMP,
          swish_account_id=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE id=$1 AND registration_status <> 'CANCELLED'
      RETURNING id,payment_status,total_amount`, [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: "Registration not found or already cancelled" });
    res.json({ success: true, registration_status: 'CANCELLED' });
    notify.forRegistration(result.rows[0].id, 'CANCELLED');
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/admin/event-registrations", requirePerm("registrations"), async (req, res) => {
  try {
    const result = await pool.query(`SELECT r.*, a.swish_number, a.label AS swish_label, (r.adults_count+r.kids_6_12_count+r.kids_below_6_count) AS total_participants,
      p.uploaded_at AS payment_proof_uploaded_at, sw.collected_at AS sweets_collected_at, sw.boxes AS sweets_boxes, sw.collected_by AS sweets_collected_by,
      ci.checked_in_at, ci.checked_in_by
      FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id=r.swish_account_id
      LEFT JOIN event_payment_proofs p ON p.registration_id=r.id
      LEFT JOIN event_sweet_collections sw ON sw.registration_id=r.id
      LEFT JOIN event_checkins ci ON ci.registration_id=r.id WHERE r.event_id=$1 ORDER BY r.created_at DESC`, [events.adminEventId(req)]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/admin/event-registration-summary", requirePerm("registrations"), async (req, res) => {
  try {
    const result = await pool.query(`SELECT COUNT(*)::int AS total_registrations,
      COALESCE(SUM(adults_count),0)::int AS total_adults,
      COALESCE(SUM(kids_6_12_count),0)::int AS total_kids_6_12,
      COALESCE(SUM(kids_below_6_count),0)::int AS total_kids_below_6,
      COALESCE(SUM(adults_count + kids_6_12_count + kids_below_6_count),0)::int AS total_participants,
      COUNT(*) FILTER (WHERE volunteer_interest)::int AS volunteer_families,
      COUNT(*) FILTER (WHERE cultural_interest)::int AS cultural_interest_families,
      COALESCE(SUM(total_amount),0)::int AS total_registration_value,
      COALESCE(SUM(LEAST(paid_amount, total_amount)),0)::int AS total_amount_collected,
      COALESCE(SUM(GREATEST(total_amount - paid_amount, 0)),0)::int AS total_amount_pending
      FROM event_registrations
      WHERE registration_status <> 'CANCELLED' AND event_id=$1`, [events.adminEventId(req)]);
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/admin/event-registration/:id/payment", requirePerm("registrations"), async (req, res) => {
  const { status } = req.body;
  if (!['PENDING','PAID'].includes(status)) return res.status(400).json({ error: "Invalid payment status" });
  try {
    const before = await pool.query("SELECT payment_status FROM event_registrations WHERE id=$1", [req.params.id]);
    const result = await pool.query(`UPDATE event_registrations SET payment_status=$1::text,
      paid_amount=CASE WHEN $1::text='PAID' THEN total_amount ELSE 0 END,updated_at=CURRENT_TIMESTAMP
      WHERE id=$2 AND registration_status <> 'CANCELLED' RETURNING *`, [status, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: "Registration not found" });
    res.json(result.rows[0]);
    if (before.rows[0] && before.rows[0].payment_status !== status) notify.forRegistration(result.rows[0].id, status === 'PAID' ? 'PAYMENT_CONFIRMED' : 'PAYMENT_PENDING');
  } catch (err) { res.status(500).json({ error: err.message }); }
});


/* ================= EVENT EMAILS (ADMIN) ================= */

const EMAIL_AUDIENCES = {
  ALL: "TRUE",
  UNPAID: "r.payment_status <> 'PAID' AND r.total_amount > r.paid_amount",
  PAID: "r.payment_status = 'PAID'"
};
const GROUP_KINDS = ['PAYMENT_OPEN', 'PAYMENT_REMINDER', 'CUSTOM'];
const emailBatches = new Map();

// Registrations a group email would go to. skipHours leaves out people who got the same kind of email recently.
async function emailRecipients(audience, kind, skipHours, eventId) {
  const where = EMAIL_AUDIENCES[audience];
  if (!where) throw Object.assign(new Error("Unknown audience"), { status: 400 });
  const hours = Math.max(0, Math.min(Number(skipHours) || 0, 24 * 60));
  const q = await pool.query(`SELECT r.*, GREATEST(r.total_amount - r.paid_amount, 0) AS amount_due, a.swish_number
    FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id = r.swish_account_id
    WHERE r.registration_status <> 'CANCELLED' AND r.event_id = $3 AND COALESCE(r.email,'') <> '' AND ${where}
      AND ($2::int = 0 OR NOT EXISTS (SELECT 1 FROM event_email_log l WHERE l.registration_id = r.id AND l.kind = $1
        AND l.channel = 'EMAIL' AND l.status = 'SENT' AND l.created_at > CURRENT_TIMESTAMP - make_interval(hours => $2::int)))
    ORDER BY r.id`, [kind, hours, eventId]);
  return q.rows;
}

function readGroupEmail(body) {
  const { audience, kind, subject, message, includePayment, skipHours } = body || {};
  if (!GROUP_KINDS.includes(kind)) throw Object.assign(new Error("Unknown email type"), { status: 400 });
  if (kind === 'CUSTOM' && (!String(subject || '').trim() || !String(message || '').trim()))
    throw Object.assign(new Error("Please write a subject and a message."), { status: 400 });
  return { audience, kind, skipHours, custom: { subject: String(subject || '').trim(), body: String(message || '').trim(), includePayment: !!includePayment } };
}

app.get("/admin/email/status", requirePerm("messages"), (req, res) => {
  res.json({ configured: mailer.configured(), from: mailer.fromAddress() || null });
});

app.post("/admin/email/preview", requirePerm("messages"), async (req, res) => {
  try {
    const g = readGroupEmail(req.body);
    const recipients = await emailRecipients(g.audience, g.kind, g.skipHours, events.adminEventId(req));
    const sample = recipients[0] || { event_id: events.adminEventId(req), id: 123, first_name: 'Anu', adults_count: 2, kids_6_12_count: 1, kids_below_6_count: 0, total_amount: 260, paid_amount: 0, amount_due: 260, payment_status: 'PENDING', swish_number: '1234567890' };
    const { subject, html } = mailer.TEMPLATES[g.kind](sample, g.custom);
    res.json({ count: recipients.length, recipients: recipients.map(r => ({ id: r.id, name: `${r.first_name} ${r.last_name}`, email: r.email, amount_due: Number(r.amount_due) })), subject, html });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

app.post("/admin/email/send", requirePerm("messages"), async (req, res) => {
  try {
    const g = readGroupEmail(req.body);
    const recipients = await emailRecipients(g.audience, g.kind, g.skipHours, events.adminEventId(req));
    if (!recipients.length) return res.status(400).json({ error: "Nobody matches this selection." });
    if (!mailer.configured()) return res.status(400).json({ error: "Email sending is not set up yet. Add the SMTP settings on the server first." });
    const batchId = crypto.randomUUID();
    const batch = { total: recipients.length, sent: 0, failed: 0, done: false, stoppedForLimit: false, notSent: 0 };
    emailBatches.set(batchId, batch);
    res.json({ batchId, total: batch.total });
    // Send one at a time with a short pause so the mail provider does not throttle us.
    // The same message also lands in each member's app (bell + push).
    for (const r of recipients) await notify.forRegistration(r.id, g.kind, g.kind === 'CUSTOM'
      ? { title: g.custom.subject.replace(/\{first_name\}/g, r.first_name).replace(/\{(reference|registration_id)\}/g, String(r.ref_code || r.id)).replace(/\{amount_due\}/g, String(r.amount_due)).slice(0, 200),
          body: g.custom.body.replace(/\{first_name\}/g, r.first_name).replace(/\{(reference|registration_id)\}/g, String(r.ref_code || r.id)).replace(/\{amount_due\}/g, String(r.amount_due)).slice(0, 1000) } : undefined);
    for (const [i, r] of recipients.entries()) {
      (await mailer.sendToRegistration(r, g.kind, g.custom, batchId)) ? batch.sent++ : batch.failed++;
      // Once the provider's daily limit is reached every further email would fail too, so stop here.
      if (mailer.hitSendingLimit()) { batch.stoppedForLimit = true; batch.notSent = recipients.length - i - 1; break; }
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    batch.done = true;
  } catch (err) { if (!res.headersSent) res.status(err.status || 500).json({ error: err.message }); }
});

app.get("/admin/email/batch/:id", requirePerm("messages"), (req, res) => {
  const batch = emailBatches.get(req.params.id);
  if (!batch) return res.status(404).json({ error: "Unknown batch" });
  res.json(batch);
});

app.post("/admin/email/test", requirePerm("messages"), async (req, res) => {
  const to = String(req.body?.to || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: "Enter a valid email address." });
  if (!mailer.configured()) return res.status(400).json({ error: "Email sending is not set up yet. Add the SMTP settings on the server first." });
  try {
    await mailer.sendRaw(to, "Test email from Skåne Tamil Sangam", mailer.layout("Test email", "<p>Email sending works. 🎉</p>"));
    res.json({ success: true });
  } catch (err) { res.status(502).json({ error: `Could not send: ${err.message}` }); }
});

app.get("/admin/email/log", requirePerm("messages"), async (req, res) => {
  try {
    const q = await pool.query(`SELECT l.id, l.registration_id, l.kind, l.channel, l.to_email, l.subject, l.status, l.error, l.created_at,
      r.first_name, r.last_name FROM event_email_log l LEFT JOIN event_registrations r ON r.id = l.registration_id
      ORDER BY l.id DESC LIMIT 200`);
    res.json(q.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ================= WHATSAPP MESSAGES (ADMIN, SENT BY HAND) ================= */

const WHATSAPP_KINDS = ['PAYMENT_REMINDER', 'PAYMENT_OPEN', 'SWEETS_PASS', 'FEEDBACK', 'CUSTOM'];

// Families to message, each with a ready-written WhatsApp text and when they last got this message.
app.post("/admin/whatsapp/list", requirePerm("messages"), async (req, res) => {
  const { audience, kind, message, includePayment } = req.body || {};
  const where = EMAIL_AUDIENCES[audience];
  if (!where || !WHATSAPP_KINDS.includes(kind)) return res.status(400).json({ error: "Unknown message or audience." });
  if (kind === 'CUSTOM' && !String(message || '').trim()) return res.status(400).json({ error: "Please write a message." });
  try {
    const q = await pool.query(`SELECT r.*, GREATEST(r.total_amount - r.paid_amount, 0) AS amount_due, a.swish_number,
        (SELECT MAX(l.created_at) FROM event_email_log l WHERE l.registration_id = r.id AND l.kind = $1 AND l.channel = 'WHATSAPP') AS last_sent
      FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id = r.swish_account_id
      WHERE r.registration_status <> 'CANCELLED' AND r.event_id = $2 AND ${where}
      ORDER BY r.id`, [kind, events.adminEventId(req)]);
    const custom = { body: String(message || '').trim(), includePayment: !!includePayment };
    res.json(q.rows.map(r => ({
      id: r.id,
      name: `${r.first_name} ${r.last_name}`,
      whatsapp: r.whatsapp,
      digits: wa.whatsappDigits(r.whatsapp),
      amount_due: Number(r.amount_due),
      last_sent: r.last_sent,
      text: wa.MESSAGES[kind](r, custom)
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/admin/whatsapp/status", requirePerm("messages"), (req, res) => {
  res.json({ apiConfigured: wa.apiConfigured(), confirmations: wa.confirmationsOn(), templates: wa.TEMPLATE_NAMES });
});

// Families who still owe money and have not had this WhatsApp message in the last skipHours.
async function whatsappUnpaidRecipients(kind, skipHours, eventId) {
  const hours = Math.max(0, Math.min(Number(skipHours) || 0, 24 * 60));
  const q = await pool.query(`SELECT r.*, GREATEST(r.total_amount - r.paid_amount, 0) AS amount_due, a.swish_number
    FROM event_registrations r LEFT JOIN event_swish_accounts a ON a.id = r.swish_account_id
    WHERE r.registration_status <> 'CANCELLED' AND r.event_id = $3 AND COALESCE(r.whatsapp,'') <> ''
      AND r.payment_status <> 'PAID' AND r.total_amount > r.paid_amount
      AND ($2::int = 0 OR NOT EXISTS (SELECT 1 FROM event_email_log l WHERE l.registration_id = r.id AND l.kind = $1
        AND l.channel = 'WHATSAPP' AND l.status = 'SENT' AND l.created_at > CURRENT_TIMESTAMP - make_interval(hours => $2::int)))
    ORDER BY r.id`, [kind, hours, eventId]);
  return q.rows;
}

app.post("/admin/whatsapp/send-all", requirePerm("messages"), async (req, res) => {
  const { kind, skipHours, dryRun } = req.body || {};
  if (!['PAYMENT_REMINDER', 'PAYMENT_OPEN'].includes(kind)) return res.status(400).json({ error: "Only payment reminders and payment-open messages can be sent to everyone." });
  try {
    const recipients = await whatsappUnpaidRecipients(kind, skipHours, events.adminEventId(req));
    if (dryRun) return res.json({ count: recipients.length });
    if (!recipients.length) return res.status(400).json({ error: "Nobody to message: every unpaid family already got it." });
    if (!wa.apiConfigured()) return res.status(400).json({ error: "Automatic WhatsApp is not set up yet. Add WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID on the server." });
    const batchId = crypto.randomUUID();
    const batch = { total: recipients.length, sent: 0, failed: 0, done: false, stoppedForLimit: false, notSent: 0 };
    emailBatches.set(batchId, batch);
    res.json({ batchId, total: batch.total });
    for (const [i, r] of recipients.entries()) {
      (await wa.sendTemplate(r, kind, batchId)) ? batch.sent++ : batch.failed++;
      if (wa.hitLimit()) { batch.stoppedForLimit = true; batch.notSent = recipients.length - i - 1; break; }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    batch.done = true;
  } catch (err) { if (!res.headersSent) res.status(500).json({ error: err.message }); }
});

// The admin tapped "Send on WhatsApp" for this family: remember it so the list shows it as done.
app.post("/admin/whatsapp/sent", requirePerm("messages"), async (req, res) => {
  const { registrationId, kind } = req.body || {};
  if (!WHATSAPP_KINDS.includes(kind)) return res.status(400).json({ error: "Unknown message." });
  try {
    const q = await pool.query("SELECT id, whatsapp FROM event_registrations WHERE id=$1", [registrationId]);
    if (!q.rows.length) return res.status(404).json({ error: "Registration not found" });
    const names = { PAYMENT_REMINDER: 'Payment reminder', PAYMENT_OPEN: 'Payment is now open', SWEETS_PASS: 'Welcome + QR code', FEEDBACK: 'Please share your feedback', CUSTOM: 'Own message' };
    await pool.query(`INSERT INTO event_email_log(registration_id,kind,to_email,subject,status,channel) VALUES($1,$2,$3,$4,'SENT','WHATSAPP')`,
      [q.rows[0].id, kind, String(q.rows[0].whatsapp || '').slice(0, 255), `WhatsApp: ${names[kind]}`]);
    res.json({ success: true, sent_at: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ================= EVENT SWISH ADMIN ================= */
app.get('/admin/event-swish-accounts', requirePerm("swish"), async (req,res)=>{try{const q=await pool.query(`SELECT a.*,
  COALESCE(SUM(r.total_amount),0)::int allocated_amount,
  COALESCE(SUM(LEAST(r.paid_amount, r.total_amount)),0)::int paid_amount
  FROM event_swish_accounts a LEFT JOIN event_registrations r ON r.swish_account_id=a.id AND r.registration_status <> 'CANCELLED' AND r.event_id=$1
  GROUP BY a.id ORDER BY a.priority,a.id`,[events.adminEventId(req)]);res.json(q.rows)}catch(e){res.status(500).json({error:e.message})}});
app.post('/admin/event-swish-accounts', requirePerm("swish"), async (req,res)=>{
  const {label,swishNumber,limitAmount,priority=1,active=true}=req.body;
  if(!/^\d{10}$/.test(String(swishNumber||''))||Number(limitAmount)<=0) return res.status(400).json({error:'Swish number must be 10 digits and limit must be greater than 0.'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const q=await client.query(`INSERT INTO event_swish_accounts(label,swish_number,limit_amount,priority,active) VALUES($1,$2,$3,$4,$5) RETURNING *`,[label||'',swishNumber,Number(limitAmount),Number(priority)||1,!!active]);
    const assigned=await assignPendingUnroutedRegistrations(client);
    await client.query('COMMIT');
    res.status(201).json({...q.rows[0],pending_registrations_assigned:assigned});
  } catch(e) { await client.query('ROLLBACK'); res.status(e.code==='23505'?409:500).json({error:e.message}); } finally { client.release(); }
});
app.put('/admin/event-swish-accounts/:id', requirePerm("swish"), async (req,res)=>{
  const {label,swishNumber,limitAmount,priority=1,active=true}=req.body;
  if(!/^\d{10}$/.test(String(swishNumber||''))||Number(limitAmount)<=0) return res.status(400).json({error:'Swish number must be 10 digits and limit must be greater than 0.'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const q=await client.query(`UPDATE event_swish_accounts SET label=$1,swish_number=$2,limit_amount=$3,priority=$4,active=$5,updated_at=CURRENT_TIMESTAMP WHERE id=$6 RETURNING *`,[label||'',swishNumber,Number(limitAmount),Number(priority)||1,!!active,req.params.id]);
    if(!q.rows.length){await client.query('ROLLBACK');return res.status(404).json({error:'Swish account not found'});}
    const assigned=await assignPendingUnroutedRegistrations(client);
    await client.query('COMMIT');
    res.json({...q.rows[0],pending_registrations_assigned:assigned});
  } catch(e) { await client.query('ROLLBACK'); res.status(e.code==='23505'?409:500).json({error:e.message}); } finally { client.release(); }
});
app.delete('/admin/event-swish-accounts/:id', requirePerm("swish"), async (req,res)=>{try{const used=await pool.query("SELECT COUNT(*)::int c FROM event_registrations WHERE swish_account_id=$1 AND registration_status <> 'CANCELLED'",[req.params.id]);if(used.rows[0].c>0)return res.status(409).json({error:'This Swish number is already assigned to registrations. Deactivate it instead.'});await pool.query('DELETE FROM event_swish_accounts WHERE id=$1',[req.params.id]);res.json({success:true})}catch(e){res.status(500).json({error:e.message})}});

const PORT = process.env.PORT || 3000;

/* ================= ADMIN ORDER MANAGEMENT ================= */

// Helper to recalculate order total
async function recalcOrderTotal(orderId) {
  const res = await pool.query(`
    SELECT SUM(oi.quantity * m.price) as new_total
    FROM order_items oi
    JOIN menu_items m ON oi.menu_item_id = m.id
    WHERE oi.order_id = $1
  `, [orderId]);

  const newTotal = res.rows[0].new_total || 0;
  await pool.query("UPDATE orders SET total = $1 WHERE id = $2", [newTotal, orderId]);
  // Removing items can change which parts (Food / Snacks) the order still has.
  await refreshDeliveryStatus(orderId);
}

app.get("/admin/orders", requirePerm("food"), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT o.id, o.order_code, o.total, o.payment_status, o.delivery_status, o.created_at,
             v.name AS vendor_name, c.name AS customer_name, c.phone AS customer_phone,
      o.food_delivery, o.snacks_delivery,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category <> 'SNACKS') AS has_food,
      EXISTS (SELECT 1 FROM order_items pi JOIN menu_items pm ON pm.id = pi.menu_item_id WHERE pi.order_id = o.id AND pm.category = 'SNACKS') AS has_snacks
      FROM orders o
      JOIN vendors v ON o.vendor_id = v.id
      JOIN customers c ON o.customer_id = c.id
      WHERE o.event_id = $1
      ORDER BY o.created_at DESC
    `, [events.adminEventId(req)]);
    res.json(result.rows);
  } catch (err) { res.status(500).send(err.message); }
});

app.delete("/admin/order/:id", requirePerm("food"), async (req, res) => {
  try {
    await pool.query("DELETE FROM orders WHERE id=$1", [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).send(err.message); }
});

app.delete("/admin/order-item/:id", requirePerm("food"), async (req, res) => {
  try {
    const del = await pool.query("DELETE FROM order_items WHERE id=$1 RETURNING order_id", [req.params.id]);
    if (del.rows.length > 0) {
      await recalcOrderTotal(del.rows[0].order_id);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: "Item not found" });
    }
  } catch (err) { res.status(500).send(err.message); }
});

app.put("/admin/order-item/:id", requirePerm("food"), async (req, res) => {
  const { quantity } = req.body;
  if (quantity < 1) return res.status(400).send("Qty must be positive");
  try {
    const update = await pool.query("UPDATE order_items SET quantity=$1 WHERE id=$2 RETURNING order_id", [quantity, req.params.id]);
    if (update.rows.length > 0) {
      await recalcOrderTotal(update.rows[0].order_id);
      res.json({ success: true });
    } else {
      res.status(404).send("Item not found");
    }
  } catch (err) { res.status(500).send(err.message); }
});

app.put("/admin/order/:id/payment", requirePerm("food"), async (req, res) => {
  const { status } = req.body; // 'PAID' or 'UNPAID'
  if (!['PAID', 'UNPAID'].includes(status)) return res.status(400).send("Invalid status");
  
  try {
    const before = await pool.query("SELECT payment_status FROM orders WHERE id=$1", [req.params.id]);
    await pool.query("UPDATE orders SET payment_status=$1 WHERE id=$2", [status, req.params.id]);
    res.json({ success: true, status });
    if (status === 'PAID' && before.rows[0] && before.rows[0].payment_status !== 'PAID') notify.forOrder(req.params.id, "ORDER_PAID");
  } catch (err) { res.status(500).send(err.message); }
});

/* ================= MEMBER APP ("My Sangam" home, app.html) ================= */
// A logged-in website member sees their booking for the current event, their QR pass and food orders.
// The member's token is checked by the website backend, which also gives us the email and phone on the
// account. The booking is the one registered with that phone number (or, failing that, that email).
const SITE_BACKEND_URL = (process.env.SITE_BACKEND_URL || "http://site-backend:3001").replace(/\/$/, "");
// The logged-in member (from the website backend), or null after sending the error response.
async function memberFromRequest(req, res) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) { res.status(401).json({ error: "Please log in." }); return null; }
  try {
    const r = await fetch(`${SITE_BACKEND_URL}/api/user/me`, { headers: { Authorization: auth } });
    if (r.status === 401 || r.status === 404) { res.status(401).json({ error: "Please log in again." }); return null; }
    if (!r.ok) throw new Error(`site-backend ${r.status}`);
    return await r.json();
  } catch (err) {
    console.error(`${req.path}: member check failed:`, err.message);
    res.status(502).json({ error: "Could not load your details right now. Please try again." });
    return null;
  }
}
app.get("/my/booking", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const me = await memberFromRequest(req, res);
  if (!me) return;
  try {
    const phone = normalizeInternationalPhone(me.phone);
    const legacy = phone ? legacySwedishPhone(phone) : null;
    const email = String(me.email || "").trim().toLowerCase();
    const found = await pool.query(`SELECT r.*, GREATEST(r.total_amount - r.paid_amount, 0) AS amount_due,
        (r.phone = $2 OR ($3::text IS NOT NULL AND r.phone = $3)) AS phone_match
      FROM event_registrations r
      WHERE r.event_id = $1 AND r.registration_status <> 'CANCELLED'
        AND ((($2::text IS NOT NULL) AND (r.phone = $2 OR ($3::text IS NOT NULL AND r.phone = $3))) OR ($4 <> '' AND lower(r.email) = $4))
      ORDER BY phone_match DESC, r.id DESC LIMIT 1`, [events.currentEventId(), phone || null, legacy, email]);
    const r = found.rows[0];
    const result = { member: { firstName: me.firstName || "", email: me.email || "", phone: me.phone || "", role: me.role || "member" }, registration: null, orders: [] };
    if (events.isOver()) return res.json({ ...result, eventOver: true });
    if (r) {
      const checkin = await pool.query("SELECT checked_in_at FROM event_checkins WHERE registration_id=$1", [r.id]).catch(() => ({ rows: [] }));
      result.registration = {
        name: `${r.first_name} ${r.last_name}`.trim(), phone: r.phone, refCode: r.ref_code,
        adults: r.adults_count, kids6to12: r.kids_6_12_count, kidsUnder6: r.kids_below_6_count,
        total: r.total_amount, amountDue: Number(r.amount_due), paymentStatus: r.payment_status,
        checkedIn: !!(checkin.rows[0] && checkin.rows[0].checked_in_at),
        // Relative links keep the member inside the app.
        bookingUrl: bookingUrl(r).replace(/^https?:\/\/[^/]+/, ""), passUrl: passReady(r) ? sweetsPassUrl(r).replace(/^https?:\/\/[^/]+/, "") : null
      };
    }
    const orderPhone = r ? r.phone : phone;
    if (orderPhone && events.click2eatOn()) { // no Click2Eat at this event: no food orders in the app
      const orders = await pool.query(`SELECT o.id, o.order_code, o.total, o.payment_status, o.delivery_status, v.name AS vendor,
          (SELECT COALESCE(SUM(oi.quantity),0) FROM order_items oi WHERE oi.order_id = o.id)::int AS items
        FROM orders o JOIN vendors v ON v.id = o.vendor_id JOIN customers c ON c.id = o.customer_id
        WHERE c.phone = ANY($1) AND o.event_id = $2 ORDER BY o.id DESC`, [customerPhones(orderPhone), events.currentEventId()]);
      result.orders = orders.rows;
      result.orderPhone = normalizeFoodPhone(orderPhone);
    }
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reuse existing details endpoint for fetching items of an order
// app.get("/order/:id/details") is already available and public

const ensureConnectionTables = registerConnectionGame(app, { pool, requireAdmin: requirePerm("games"), imageContentType });
const ensureClueTables = registerConnectionGame(app, { pool, requireAdmin: requirePerm("games"), imageContentType, kind: "clue" });
const ensureQuizTables = registerQuizGame(app, { pool, requireAdmin: requirePerm("games"), imageContentType });
const ensureSweetsTable = registerSweets(app, { pool, requirePerm, hasPerm, wa, events, notify });
notify.register(app, { memberFromRequest, requirePerm });
const ensureFeedbackTable = registerFeedback(app, { pool, requireVendor, requirePerm, vendorScope, normalizePhone: normalizeFoodPhone, events });
events.register(app, { requirePerm, imageContentType, express });
registerEventData(app, { pool, requireAdmin, events });

ensureEventRegistrationLifecycle()
  .then(() => mailer.ensureEmailLog())
  .then(() => ensureConnectionTables())
  .then(() => ensureClueTables())
  .then(() => ensureQuizTables())
  .then(() => ensureStaffColumns())
  .then(() => ensureSweetsTable())
  .then(() => ensureFeedbackTable())
  .then(() => ensureSiteSettings())
  .then(() => events.ensureTables())
  .then(() => ensureRefs(pool))
  .then(() => notify.ensureTables())
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`)))
  .catch(err => { console.error('Failed to initialize event registration lifecycle:', err); process.exit(1); });
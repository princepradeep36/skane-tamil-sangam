// Events: every registration, food order and feedback answer belongs to one event (Diwali 2026,
// Pongal 2027, ...). Admins create and edit events on the Events page: name, date, venue, prices,
// page texts (rich text), banner and partner logo, and whether registration and food ordering are
// open. Exactly one event is the "current" one: the public registration page, Click2Eat, the QR
// scanner and the feedback form always use it. Admin pages can look at an earlier event by sending
// an X-Event-Id header (see frontend/food/auth.js).
//
// All events are kept in memory (there are only a handful) so email and WhatsApp templates can
// read them without a database call. Every change goes through this module, which reloads the cache.
const fs = require("fs");
const path = require("path");
const sanitizeHtml = require("sanitize-html");

const TEXT_FIELDS = {
  name: 150, short_name: 60, emoji: 20, time_text: 100, venue: 150, summary: 500,
  contacts_text: 1000, partner_name: 150, highlight_text: 600
};
const HTML_FIELDS = ["intro_html", "consent_html", "thanks_html", "feedback_intro_html", "feedback_thanks_html"];

// The feedback form's questions. Admins choose per event which ones are asked and can reword them
// ("{event}" becomes the event's short name). The answers keep their fixed columns in event_feedback.
const FEEDBACK_QUESTIONS = [
  { key: "success", label: "Rate the success of {event}", required: true },
  { key: "enjoyed", label: "What did you enjoy the most, what worked well?" },
  { key: "notWorked", label: "What did not work or could have been better?" },
  { key: "problems", label: "Were there any unforeseen problems?" },
  { key: "differently", label: "What would you do differently if we do this event again?" },
  { key: "app", label: "How was the website/app experience?" },
  { key: "appReg", label: "Registration", part: true },
  { key: "appPay", label: "Registration payment", part: true },
  { key: "appFood", label: "Food ordering (Click2Eat)", part: true },
  { key: "appGame", label: "Clue Game", part: true },
  { key: "sweets", label: "Rate the return gifts" },
  { key: "vendors", label: "Vendor feedback" },
  { key: "other", label: "Any other comments?" }
];
// Saved settings merged over the defaults: { key: { show, label } } for every question.
function feedbackQuestions(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  return Object.fromEntries(FEEDBACK_QUESTIONS.map(q => {
    const v = s[q.key] || {};
    const label = String(v.label ?? "").trim().slice(0, 300) || q.label;
    return [q.key, { show: q.required ? true : v.show !== false, label }];
  }));
}
// NONE = no Click2Eat at this event (no stalls; e.g. Pongal 2027, where the Sangam serves dinner and snacks).
const MENU_MODES = ["BOTH", "FOOD", "SNACKS", "NONE"];
const BOOL_FIELDS = ["ask_volunteer", "ask_cultural", "registration_open", "food_open", "sweets_enabled", "feedback_open"];
const IMAGE_KINDS = ["banner", "partner", "highlight"];
// Built-in picture per image kind (a file in frontend/) when nothing is uploaded.
const IMAGE_FALLBACK = { banner: "banner_fallback", partner: "partner_logo_fallback", highlight: "highlight_image_fallback" };

// Rich text from the editor: only simple formatting, links and images survive.
function cleanHtml(value) {
  const html = sanitizeHtml(String(value || "").slice(0, 200000), {
    allowedTags: ["p", "br", "strong", "b", "em", "i", "u", "s", "h2", "h3", "h4", "ul", "ol", "li", "a", "blockquote", "span", "img"],
    // Text colour from the editor sits on <span>, or on <strong>/<em>/<u>/<s>/<a> when the text is also bold etc.
    allowedAttributes: { a: ["href", "target", "rel", "style"], img: ["src", "alt"], span: ["style"], strong: ["style"], b: ["style"], em: ["style"], i: ["style"], u: ["style"], s: ["style"], p: ["class"], li: ["class"], h2: ["class"], h3: ["class"] },
    allowedClasses: { p: ["ql-align-center", "ql-align-right"], h2: ["ql-align-center"], h3: ["ql-align-center"], li: ["ql-indent-1", "ql-indent-2"] },
    allowedStyles: { "*": { color: [/^#[0-9a-f]{3,6}$/i, /^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/] } },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["https", "http"] },
    transformTags: { a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener" }) }
  }).trim();
  return html === "<p><br></p>" || html === "<p></p>" ? "" : html;
}

const DIWALI_CONSENT = `<p>I consent to Skåne Tamil Sangam photographing me and/or my children/family during this event and sharing these photos on Skåne Tamil Sangam’s social media channels and website.</p><p>Photos will first be uploaded to our shared drive. If I would like any specific photo of myself or my children/family to be removed, I can request its removal by sending a WhatsApp message to <strong>+46 73 057 91 31</strong>.</p>`;

function createEvents(pool) {
  let cache = new Map();
  let currentId = null;
  // Admin → Site Controls "New Click2Eat orders" (site-wide, kept in site_settings by server.js).
  let newOrdersOpen = true;
  let sponsors = new Map(); // event id -> [{ id, name, link, v }] in display order (logos stay in the database)

  async function reload() {
    const q = await pool.query(`SELECT e.*, (SELECT json_object_agg(kind, extract(epoch FROM updated_at)::bigint) FROM event_images i WHERE i.event_id = e.id) AS images
      FROM events e ORDER BY e.event_date DESC NULLS LAST, e.id DESC`);
    cache = new Map(q.rows.map(r => [r.id, r]));
    const s = await pool.query(`SELECT id, event_id, name, link, extract(epoch FROM updated_at)::bigint AS v FROM event_sponsors ORDER BY event_id, sort, id`).catch(() => ({ rows: [] }));
    sponsors = new Map();
    for (const r of s.rows) {
      if (!sponsors.has(r.event_id)) sponsors.set(r.event_id, []);
      sponsors.get(r.event_id).push({ id: r.id, name: r.name, link: r.link, v: r.v });
    }
    currentId = (q.rows.find(r => r.is_current) || q.rows[0] || {}).id || null;
    const o = await pool.query(`SELECT value FROM site_settings WHERE key = 'food_new_orders_enabled'`).catch(() => ({ rows: [] }));
    newOrdersOpen = o.rows.length ? !!o.rows[0].value : true;
  }

  // Click2Eat at an event: the event's own switch (Admin → Events). Off (or no stalls) means
  // Click2Eat isn't shown or usable by guests at all for that event.
  const click2eatOn = (ev = current()) => !!(ev && ev.food_open && (ev.menu_mode || "BOTH") !== "NONE");
  // New orders also need the site-wide Site Controls switch; when only that one is off,
  // guests can still view and pay the orders they already placed.
  const newOrdersOn = (ev = current()) => click2eatOn(ev) && newOrdersOpen;

  async function ensureTables() {
    await pool.query(`CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      short_name VARCHAR(60) NOT NULL,
      emoji VARCHAR(20) NOT NULL DEFAULT '🎉',
      event_date DATE NULL,
      time_text VARCHAR(100) NOT NULL DEFAULT '',
      venue VARCHAR(150) NOT NULL DEFAULT '',
      summary VARCHAR(500) NOT NULL DEFAULT '',
      adult_price INTEGER NOT NULL DEFAULT 0 CHECK (adult_price >= 0),
      child_price INTEGER NOT NULL DEFAULT 0 CHECK (child_price >= 0),
      intro_html TEXT NOT NULL DEFAULT '',
      consent_html TEXT NOT NULL DEFAULT '',
      thanks_html TEXT NOT NULL DEFAULT '',
      contacts_text TEXT NOT NULL DEFAULT '',
      partner_name VARCHAR(150) NOT NULL DEFAULT '',
      ask_volunteer BOOLEAN NOT NULL DEFAULT TRUE,
      ask_cultural BOOLEAN NOT NULL DEFAULT TRUE,
      registration_open BOOLEAN NOT NULL DEFAULT FALSE,
      food_open BOOLEAN NOT NULL DEFAULT FALSE,
      sweets_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      sweets_start_at TIMESTAMPTZ NULL,
      banner_fallback VARCHAR(200) NULL,
      partner_logo_fallback VARCHAR(200) NULL,
      is_current BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS events_one_current ON events ((TRUE)) WHERE is_current`);
    // What Click2Eat sells at this event: BOTH (food and snacks), FOOD only or SNACKS only.
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS menu_mode VARCHAR(10) NOT NULL DEFAULT 'BOTH'`);
    // Feedback form per event: open or closed, its texts and which questions it asks.
    // Events that existed before this switch keep their form open (as it always was); new events start closed.
    const hadFeedbackOpen = (await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'events' AND column_name = 'feedback_open'`)).rows.length;
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS feedback_open BOOLEAN NOT NULL DEFAULT FALSE`);
    if (!hadFeedbackOpen) await pool.query(`UPDATE events SET feedback_open = TRUE`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS feedback_intro_html TEXT NOT NULL DEFAULT ''`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS feedback_thanks_html TEXT NOT NULL DEFAULT ''`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS feedback_questions JSONB NULL`);
    // Short notice shown in a gold box at the top of the registration form (e.g. a giveaway).
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS highlight_text VARCHAR(600) NOT NULL DEFAULT ''`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS highlight_image_fallback VARCHAR(100) NULL`);
    await pool.query(`CREATE TABLE IF NOT EXISTS event_images (
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      kind VARCHAR(20) NOT NULL,
      content_type VARCHAR(50) NOT NULL,
      image BYTEA NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (event_id, kind))`);
    // Sponsors shown under "In collaboration with" on the registration page (Pradeep, 2026-12-12).
    await pool.query(`CREATE TABLE IF NOT EXISTS event_sponsors (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      link VARCHAR(300) NULL,
      content_type VARCHAR(50) NOT NULL,
      image BYTEA NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);

    // First start with events: everything so far was Diwali 2026, so it becomes that event.
    if (!(await pool.query("SELECT 1 FROM events LIMIT 1")).rows.length) {
      const s = await pool.query("SELECT key, value FROM site_settings").catch(() => ({ rows: [] }));
      const setting = (key, dflt) => { const r = s.rows.find(x => x.key === key); return r ? r.value : dflt; };
      await pool.query(`INSERT INTO events(name, short_name, emoji, event_date, time_text, venue, summary, adult_price, child_price,
          consent_html, contacts_text, partner_name, registration_open, food_open, sweets_enabled, sweets_start_at,
          banner_fallback, partner_logo_fallback, is_current)
        VALUES('Diwali Celebration 2026', 'Diwali 2026', '🪔', '2026-11-15', 'from 10:00 AM', 'Tryckeriet',
          'Join Skåne Tamil Sangam for our Festival of Lights celebration. Register your family, select adults and children, and complete the event payment through Swish.',
          100, 60, $1, 'Ajish: 0722199316\nPradeep: 0725283137', 'Prime Tone Productions', $2, $3, TRUE, $4,
          'diwali-2026-banner-1600.webp', 'prime-tone-logo.webp', TRUE)`,
        [DIWALI_CONSENT, setting("event_registration_enabled", true), setting("food_ordering_enabled", true),
         process.env.SWEETS_START_AT || "2026-11-15T16:00:00+01:00"]);
    }
    const first = (await pool.query("SELECT id FROM events ORDER BY is_current DESC, id LIMIT 1")).rows[0].id;

    // Tie the existing data to an event. Rows from before events existed belong to the first one (Diwali 2026).
    for (const table of ["event_registrations", "orders", "event_feedback"]) {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS event_id INTEGER NULL REFERENCES events(id)`);
      await pool.query(`UPDATE ${table} SET event_id = $1 WHERE event_id IS NULL`, [first]);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${table}_event_idx ON ${table}(event_id)`);
    }
    await seedPongal2027();
    await replaceDraftEvents();
    await updatePongalDinner();
    await updatePongalStartTime();
    await seedPongalSponsors();
    await seedPongalLuckyDraw();
    // One registration per phone number per event (it used to be one per phone number overall).
    const uniques = await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid = 'event_registrations'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) = 'UNIQUE (phone)'`);
    for (const { conname } of uniques.rows) await pool.query(`ALTER TABLE event_registrations DROP CONSTRAINT "${conname}"`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS event_registrations_event_phone ON event_registrations(event_id, phone)`);
    await reload();
  }

  // One-time setup of Pongal 2027 (Pradeep, 2026-12-07): same time, venue, prices, contacts and Swish
  // partner (Prime Tone Productions) as Diwali 2026. Updated 2026-12-12: starts 3:00 PM, dinner included,
  // the Sangam provides the snacks, so there is no Click2Eat (menu_mode NONE); no return gifts. It becomes the current event with registration and snack pre-orders open.
  // Runs once (remembered in site_settings), so editing or deleting it on the Events page sticks.
  const PONGAL = {
    time: "from 2:30 PM",
    summary: "Join Skåne Tamil Sangam for our Pongal harvest celebration from 2:30 PM. Dinner is included and the Sangam provides snacks. Register your family, select adults and children, and complete the event payment through Swish.",
    intro: "<p>Vanakkam! Skåne Tamil Sangam warmly invites you and your family to celebrate <strong>Pongal 2027</strong>, our harvest festival, with cultural programmes, games and fun for all ages.</p><p>The celebration starts at <strong>2:30 PM</strong>. <strong>Dinner is included</strong> in the registration fee, and the Sangam provides snacks during the event.</p>",
  };
  async function seedPongal2027() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'seeded_pongal_2027'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    await createPongal2027();
    await pool.query("INSERT INTO site_settings(key, value) VALUES('seeded_pongal_2027', TRUE) ON CONFLICT (key) DO NOTHING");
  }
  async function createPongal2027() {
    const exists = await pool.query("SELECT 1 FROM events WHERE short_name ILIKE 'pongal 2027%' OR name ILIKE '%pongal%2027%'");
    const src = (await pool.query(`SELECT * FROM events ORDER BY (name ILIKE '%diwali%') DESC, is_current DESC, id DESC LIMIT 1`)).rows[0];
    if (!exists.rows.length && src) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE events SET is_current = FALSE WHERE is_current");
        const q = await client.query(`INSERT INTO events(name, short_name, emoji, event_date, time_text, venue, summary, adult_price, child_price,
            intro_html, consent_html, thanks_html, contacts_text, partner_name, ask_volunteer, ask_cultural,
            registration_open, food_open, sweets_enabled, sweets_start_at, menu_mode, feedback_open, feedback_questions,
            banner_fallback, partner_logo_fallback, is_current)
          VALUES('Pongal Celebration 2027', 'Pongal 2027', '🌾', '2027-01-23', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
            TRUE, FALSE, FALSE, NULL, 'NONE', FALSE, $13, 'pongal-2027-banner-v3.webp', $14, TRUE) RETURNING id`,
          [PONGAL.time, src.venue, PONGAL.summary,
           src.adult_price, src.child_price,
           PONGAL.intro,
           src.consent_html,
           "<p>Thank you for registering for <strong>Pongal 2027</strong>! Your QR code for the entrance appears as soon as your registration is paid. We look forward to celebrating with you.</p>",
           src.contacts_text, src.partner_name || "Prime Tone Productions", src.ask_volunteer, src.ask_cultural,
           src.feedback_questions ? JSON.stringify(src.feedback_questions) : null, src.partner_logo_fallback]);
        // The partner logo (Prime Tone Productions) uploaded for Diwali comes along; the banner is the new Pongal one.
        await client.query(`INSERT INTO event_images(event_id, kind, content_type, image)
          SELECT $1, kind, content_type, image FROM event_images WHERE event_id = $2 AND kind = 'partner'`, [q.rows[0].id, src.id]);
        await client.query("COMMIT");
      } catch (err) { await client.query("ROLLBACK"); throw err; }
      finally { client.release(); }
    }
  }

  // The live site already had draft events made by hand (e.g. a "Pongal Celebration 2027" duplicated
  // from Diwali), so the setup above skipped Pongal. Pradeep (2026-12-07): remove those drafts and use
  // the prepared Pongal 2027. Once: every event that is not current and has no registrations, orders
  // or feedback (so not Diwali 2026) is deleted, then Pongal 2027 is created and made current.
  async function replaceDraftEvents() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'replaced_draft_events_2026_12'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    await pool.query(`DELETE FROM events e WHERE NOT e.is_current
      AND NOT EXISTS (SELECT 1 FROM event_registrations r WHERE r.event_id = e.id)
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.event_id = e.id)
      AND NOT EXISTS (SELECT 1 FROM event_feedback f WHERE f.event_id = e.id)`);
    await createPongal2027();
    await pool.query("INSERT INTO site_settings(key, value) VALUES('replaced_draft_events_2026_12', TRUE) ON CONFLICT (key) DO NOTHING");
  }

  // Pradeep (2026-12-12): Pongal 2027 now starts at 3:00 PM, dinner (not lunch) is included and the
  // Sangam provides the snacks, so there are no stalls. Once: new time and texts, new banner, and
  // Click2Eat switched off (menu_mode NONE). Texts edited by hand keep their wording; only the old
  // lunch / Click2Eat sentences are swapped.
  async function updatePongalDinner() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'pongal_2027_dinner_2026_12'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    const rows = (await pool.query("SELECT id, summary, intro_html, thanks_html FROM events WHERE short_name ILIKE 'pongal 2027%' OR name ILIKE '%pongal%2027%'")).rows;
    for (const ev of rows) {
      const fix = t => String(t || "")
        .replace("Join Skåne Tamil Sangam for our Pongal harvest celebration. Lunch is included.", "Join Skåne Tamil Sangam for our Pongal harvest celebration from 3:00 PM. Dinner is included and the Sangam provides snacks.")
        .replace("<p><strong>Lunch is included</strong> in the registration fee. Snacks can be pre-ordered through Click2Eat.</p>", "<p>The celebration starts at <strong>3:00 PM</strong>. <strong>Dinner is included</strong> in the registration fee, and the Sangam provides snacks during the event.</p>")
        .replace(/\s*Snacks can be pre-ordered (through|on) Click2Eat\.?/gi, "")
        .replace(/\b10[:.]00\s*(AM|a\.?m\.?)/gi, "3:00 PM")
        .replace(/\bLunch\b/g, "Dinner").replace(/\blunch\b/g, "dinner");
      await pool.query(`UPDATE events SET time_text = $2, summary = $3, intro_html = $4, thanks_html = $5, menu_mode = 'NONE', food_open = FALSE,
          banner_fallback = 'pongal-2027-banner-v2.webp', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [ev.id, PONGAL.time, fix(ev.summary), fix(ev.intro_html), fix(ev.thanks_html)]);
    }
    await pool.query("INSERT INTO site_settings(key, value) VALUES('pongal_2027_dinner_2026_12', TRUE) ON CONFLICT (key) DO NOTHING");
  }

  // Pradeep (2026-12-13): Pongal 2027 now starts at 2:30 PM. Once: "3:00 PM" becomes "2:30 PM" in the
  // time and texts, and the built-in banner becomes v3 (new name so phones don't show the cached v2).
  async function updatePongalStartTime() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'pongal_2027_230pm_2026_12'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    const rows = (await pool.query("SELECT id, time_text, summary, intro_html, thanks_html FROM events WHERE short_name ILIKE 'pongal 2027%' OR name ILIKE '%pongal%2027%'")).rows;
    const fix = t => t == null ? t : String(t).replace(/\b3[:.]00\s*(PM|p\.?m\.?)/gi, "2:30 PM");
    for (const ev of rows) {
      await pool.query(`UPDATE events SET time_text = $2, summary = $3, intro_html = $4, thanks_html = $5,
          banner_fallback = CASE WHEN banner_fallback = 'pongal-2027-banner-v2.webp' THEN 'pongal-2027-banner-v3.webp' ELSE banner_fallback END,
          updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [ev.id, fix(ev.time_text), fix(ev.summary), fix(ev.intro_html), fix(ev.thanks_html)]);
    }
    await pool.query("INSERT INTO site_settings(key, value) VALUES('pongal_2027_230pm_2026_12', TRUE) ON CONFLICT (key) DO NOTHING");
  }

  // Pradeep (2026-12-12): Pongal 2027 sponsors Maria's Kitchen and Tamilkadai (Indian Super Market).
  // Once; after that admins add or remove sponsors on the Events page.
  async function seedPongalSponsors() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'pongal_2027_sponsors_2026_12'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    const ev = (await pool.query("SELECT id FROM events WHERE short_name ILIKE 'pongal 2027%' OR name ILIKE '%pongal%2027%' ORDER BY is_current DESC, id DESC LIMIT 1")).rows[0];
    if (ev) {
      const seed = [["Maria's Kitchen", "https://mariasrestaurant.se/", "sponsor-marias-kitchen.webp"], ["Tamilkadai · Indian Super Market", "https://tamilkadai.se/", "sponsor-tamilkadai.webp"]];
      for (const [i, [name, link, file]] of seed.entries()) {
        const image = fs.readFileSync(path.join(__dirname, "seed", file));
        await pool.query("INSERT INTO event_sponsors(event_id, name, link, content_type, image, sort) VALUES($1, $2, $3, 'image/webp', $4, $5)", [ev.id, name, link, image, i + 1]);
      }
    }
    await pool.query("INSERT INTO site_settings(key, value) VALUES('pongal_2027_sponsors_2026_12', TRUE) ON CONFLICT (key) DO NOTHING");
  }

  // Pradeep (2026-12-27): the Pongal 2027 poster. Once: the registration form notice gets the poster's
  // "Lucky draw" panel (Tamil + English, one line each) with a laptop picture, and the time becomes the poster's
  // 14:30 – 20:00 when it is still the plain "from 2:30 PM". Admins edit both on the Events page.
  const LUCKY_DRAW = [
    "🎁 அதிர்ஷ்டக் குலுக்கல் · Lucky draw",
    "புதுப்பிக்கப்பட்ட லேப்டாப் ஒன்று — ஒரு அதிர்ஷ்டக் குடும்பத்திற்கு இலவசம்!",
    "A refurbished laptop, free, for one lucky family.",
    "பதிவு செய்யும் ஒவ்வொரு குடும்பமும் குலுக்கலில்",
    "Every family who registers is entered · one registration per family",
  ].join("\n");
  async function seedPongalLuckyDraw() {
    const done = await pool.query("SELECT 1 FROM site_settings WHERE key = 'pongal_2027_lucky_draw_2026_12'").catch(() => ({ rows: [] }));
    if (done.rows.length) return;
    const where = "(short_name ILIKE 'pongal 2027%' OR name ILIKE '%pongal%2027%')";
    await pool.query(`UPDATE events SET highlight_text = $1, updated_at = CURRENT_TIMESTAMP WHERE ${where} AND highlight_text = ''`, [LUCKY_DRAW]);
    // A laptop illustration of our own beside the text until a photo of the real laptop is uploaded.
    await pool.query(`UPDATE events SET highlight_image_fallback = 'lucky-draw-laptop.svg' WHERE ${where} AND highlight_image_fallback IS NULL`);
    await pool.query(`UPDATE events SET time_text = '2:30 PM – 8:00 PM', updated_at = CURRENT_TIMESTAMP
      WHERE ${where} AND time_text ~* '^\\s*(from\\s+)?2[:.]30\\s*(PM|p\\.?m\\.?)\\s*(onwards)?\\s*$'`);
    await pool.query("INSERT INTO site_settings(key, value) VALUES('pongal_2027_lucky_draw_2026_12', TRUE) ON CONFLICT (key) DO NOTHING");
  }

  const sponsorList = ev => (sponsors.get(ev.id) || []).map(s => ({ id: s.id, name: s.name, link: s.link || null, logoUrl: `/food-api/event/sponsor/${s.id}/logo?v=${s.v}` }));

  const current = () => cache.get(currentId) || null;
  const get = id => cache.get(Number(id)) || null;
  const currentEventId = () => currentId;

  // Admin pages: the event chosen in the page's event picker, otherwise the current one.
  function adminEventId(req) {
    const id = Number(req.headers["x-event-id"] || req.query.event);
    return cache.has(id) ? id : currentId;
  }

  function dateText(ev, style = "long") {
    if (!ev || !ev.event_date) return "";
    const d = new Date(`${ev.event_date}T12:00:00Z`); // DATE columns are read as "YYYY-MM-DD" strings (db.js)
    const part = options => d.toLocaleDateString("en-GB", { timeZone: "UTC", ...options });
    return style === "long"
      ? `${part({ weekday: "long" })} ${part({ day: "numeric", month: "long", year: "numeric" })}`
      : `${part({ weekday: "short" })} ${part({ day: "numeric", month: "short" })}`;
  }
  // "Sunday 15 November 2026 at Tryckeriet, from 10:00 AM"
  function whenText(ev) {
    if (!ev) return "";
    return [dateText(ev), ev.venue && `at ${ev.venue}`].filter(Boolean).join(" ") + (ev.time_text ? `, ${ev.time_text}` : "");
  }
  // "Sun 15 Nov · 10:00 AM · Tryckeriet"
  function shortWhenText(ev) {
    if (!ev) return "";
    return [dateText(ev, "short"), String(ev.time_text || "").replace(/^from\s+/i, ""), ev.venue].filter(Boolean).join(" · ");
  }
  const isoDate = ev => (ev && ev.event_date) || null;

  // An event is over from the day after its date (Swedish time). Members and guests then no longer
  // see its bookings, QR codes or food orders; admin pages still show everything.
  function isOver(ev = current()) {
    let d = isoDate(ev);
    if (!d) return false;
    if (d instanceof Date) d = d.toISOString().slice(0, 10);
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
    return today > String(d).slice(0, 10);
  }

  function imageUrl(ev, kind) {
    const v = ev.images && ev.images[kind];
    if (v) return `/food-api/event/${ev.id}/image/${kind}?v=${v}`;
    const fallback = ev[IMAGE_FALLBACK[kind]];
    return fallback ? `/${fallback}` : null;
  }

  // What public pages need. No internal fields.
  function publicView(ev) {
    if (!ev) return null;
    return {
      id: ev.id, name: ev.name, shortName: ev.short_name, emoji: ev.emoji, date: isoDate(ev), timeText: ev.time_text, venue: ev.venue,
      whenText: whenText(ev), shortWhenText: shortWhenText(ev), summary: ev.summary,
      adultPrice: ev.adult_price, childPrice: ev.child_price,
      introHtml: ev.intro_html, consentHtml: ev.consent_html, thanksHtml: ev.thanks_html,
      partnerName: ev.partner_name, partnerLogoUrl: ev.partner_name ? imageUrl(ev, "partner") : null, bannerUrl: imageUrl(ev, "banner"),
      sponsors: sponsorList(ev), highlightText: ev.highlight_text || "",
      highlightImageUrl: ev.highlight_text ? imageUrl(ev, "highlight") : null,
      askVolunteer: ev.ask_volunteer, askCultural: ev.ask_cultural,
      isOver: isOver(ev),
      registrationOpen: ev.registration_open, foodOpen: newOrdersOn(ev), click2eat: click2eatOn(ev), menuMode: ev.menu_mode || "BOTH",
      sweetsEnabled: ev.sweets_enabled, sweetsStartAt: ev.sweets_start_at,
      feedbackOpen: !!ev.feedback_open, feedbackIntroHtml: ev.feedback_intro_html || "", feedbackThanksHtml: ev.feedback_thanks_html || "",
      feedbackQuestions: feedbackQuestions(ev.feedback_questions)
    };
  }
  function adminView(ev) {
    return { ...publicView(ev), foodOpen: !!ev.food_open, partnerImageUrl: imageUrl(ev, "partner"), isCurrent: ev.is_current, contactsText: ev.contacts_text, hasBanner: !!(ev.images && ev.images.banner), hasPartnerLogo: !!(ev.images && ev.images.partner), highlightImageAdminUrl: imageUrl(ev, "highlight") };
  }

  // Reads the editor form. Returns { values } or { error }.
  function readForm(body) {
    const b = body || {};
    const v = {};
    const map = { name: "name", shortName: "short_name", emoji: "emoji", timeText: "time_text", venue: "venue", summary: "summary", contactsText: "contacts_text", partnerName: "partner_name", highlightText: "highlight_text" };
    for (const [from, to] of Object.entries(map)) v[to] = String(b[from] ?? "").trim().slice(0, TEXT_FIELDS[to]);
    if (!v.name) return { error: "Please give the event a name, e.g. Pongal Vizha 2027." };
    if (!v.short_name) v.short_name = v.name.slice(0, 60);
    if (!v.emoji) v.emoji = "🎉";
    if (b.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) return { error: "Please choose the event date." };
    v.event_date = b.date || null;
    for (const [from, to] of [["adultPrice", "adult_price"], ["childPrice", "child_price"]]) {
      const n = Number(b[from] ?? 0);
      if (!Number.isInteger(n) || n < 0 || n > 100000) return { error: "Prices must be whole kronor (0 or more)." };
      v[to] = n;
    }
    v.intro_html = cleanHtml(b.introHtml);
    v.consent_html = cleanHtml(b.consentHtml);
    v.thanks_html = cleanHtml(b.thanksHtml);
    v.feedback_intro_html = cleanHtml(b.feedbackIntroHtml);
    v.feedback_thanks_html = cleanHtml(b.feedbackThanksHtml);
    v.feedback_questions = JSON.stringify(feedbackQuestions(b.feedbackQuestions));
    for (const [from, to] of [["askVolunteer", "ask_volunteer"], ["askCultural", "ask_cultural"], ["registrationOpen", "registration_open"], ["foodOpen", "food_open"], ["sweetsEnabled", "sweets_enabled"], ["feedbackOpen", "feedback_open"]]) v[to] = !!b[from];
    v.menu_mode = MENU_MODES.includes(b.menuMode) ? b.menuMode : "BOTH";
    if (v.menu_mode === "NONE") v.food_open = false;
    if (b.sweetsStartAt) {
      const t = new Date(b.sweetsStartAt);
      if (isNaN(t)) return { error: "Please check the return gift start time." };
      v.sweets_start_at = t.toISOString();
    } else v.sweets_start_at = null;
    return { values: v };
  }

  function register(app, { requirePerm, imageContentType, express }) {
    const requireEvents = requirePerm("settings");

    app.get("/event/current", (req, res) => {
      const ev = current();
      if (!ev) return res.status(404).json({ error: "No event yet." });
      res.set("Cache-Control", "no-store").json(publicView(ev));
    });

    // The feedback form's event (may be an earlier event than the current one, see feedbackEvent).
    app.get("/event/feedback", (req, res) => {
      const ev = feedbackEvent();
      if (!ev) return res.status(404).json({ error: "No feedback form is open right now." });
      res.set("Cache-Control", "no-store").json(publicView(ev));
    });

    // Admin "Preview page" link: the registration page shows any event's texts without taking bookings.
    app.get("/event/preview/:id", (req, res) => {
      const ev = get(req.params.id);
      if (!ev) return res.status(404).json({ error: "Event not found" });
      res.set("Cache-Control", "no-store").json(publicView(ev));
    });

    app.get("/event/sponsor/:sid/logo", async (req, res) => {
      try {
        const q = await pool.query("SELECT content_type, image FROM event_sponsors WHERE id = $1", [Number(req.params.sid) || 0]);
        if (!q.rows.length) return res.status(404).json({ error: "No logo" });
        res.set("Content-Type", q.rows[0].content_type).set("Cache-Control", "public, max-age=604800").send(q.rows[0].image);
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.get("/event/:id/image/:kind", async (req, res) => {
      try {
        const q = await pool.query("SELECT content_type, image FROM event_images WHERE event_id = $1 AND kind = $2", [Number(req.params.id) || 0, req.params.kind]);
        if (!q.rows.length) return res.status(404).json({ error: "No image" });
        res.set("Content-Type", q.rows[0].content_type).set("Cache-Control", "public, max-age=604800").send(q.rows[0].image);
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Every event with a few totals, newest first. Any staff member can read the list (the admin
    // pages' event picker uses it); only admins with Site controls can change events.
    app.get("/admin/events", requirePerm(...["registrations", "swish", "messages", "checkin", "sweets", "games", "food", "settings"]), async (req, res) => {
      try {
        const q = await pool.query(`SELECT e.id,
            (SELECT COUNT(*) FROM event_registrations r WHERE r.event_id = e.id AND r.registration_status <> 'CANCELLED')::int AS registrations,
            (SELECT COUNT(*) FROM orders o WHERE o.event_id = e.id)::int AS orders
          FROM events e`);
        const counts = new Map(q.rows.map(r => [r.id, r]));
        res.json([...cache.values()].map(ev => ({ ...adminView(ev), registrations: counts.get(ev.id)?.registrations || 0, orders: counts.get(ev.id)?.orders || 0 })));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    const COLS = ["name", "short_name", "emoji", "event_date", "time_text", "venue", "summary", "adult_price", "child_price", "intro_html", "consent_html", "thanks_html",
      "contacts_text", "partner_name", "highlight_text", "ask_volunteer", "ask_cultural", "registration_open", "food_open", "sweets_enabled", "sweets_start_at", "menu_mode",
      "feedback_open", "feedback_intro_html", "feedback_thanks_html", "feedback_questions"];

    // Duplicate: a full copy of an event (texts, prices, switches, banner and partner logo) to edit
    // into the next one. The copy has no date, is not current and has registration and food closed.
    app.post("/admin/events/:id/duplicate", requireEvents, async (req, res) => {
      const src = get(req.params.id);
      if (!src) return res.status(404).json({ error: "Event not found" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const values = { ...src, name: `Copy of ${src.name}`.slice(0, 150), short_name: `Copy of ${src.short_name}`.slice(0, 60),
          event_date: null, sweets_start_at: null, registration_open: false, food_open: false, feedback_open: false,
          feedback_questions: src.feedback_questions ? JSON.stringify(src.feedback_questions) : null };
        const cols = [...COLS, "banner_fallback", "partner_logo_fallback", "highlight_image_fallback"];
        const q = await client.query(`INSERT INTO events(${cols.join(",")}) VALUES(${cols.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
          cols.map(c => values[c] ?? null));
        const id = q.rows[0].id;
        await client.query(`INSERT INTO event_images(event_id, kind, content_type, image)
          SELECT $1, kind, content_type, image FROM event_images WHERE event_id = $2`, [id, src.id]);
        await client.query(`INSERT INTO event_sponsors(event_id, name, link, content_type, image, sort)
          SELECT $1, name, link, content_type, image, sort FROM event_sponsors WHERE event_id = $2`, [id, src.id]);
        await client.query("COMMIT");
        await reload();
        res.status(201).json(adminView(get(id)));
      } catch (err) { await client.query("ROLLBACK"); res.status(500).json({ error: err.message }); }
      finally { client.release(); }
    });

    app.post("/admin/events", requireEvents, async (req, res) => {
      const { values, error } = readForm(req.body);
      if (error) return res.status(400).json({ error });
      try {
        const q = await pool.query(`INSERT INTO events(${COLS.join(",")}) VALUES(${COLS.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`,
          COLS.map(c => values[c]));
        await reload();
        res.status(201).json(adminView(get(q.rows[0].id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.put("/admin/events/:id", requireEvents, async (req, res) => {
      if (!get(req.params.id)) return res.status(404).json({ error: "Event not found" });
      const { values, error } = readForm(req.body);
      if (error) return res.status(400).json({ error });
      try {
        await pool.query(`UPDATE events SET ${COLS.map((c, i) => `${c} = $${i + 1}`).join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${COLS.length + 1}`,
          [...COLS.map(c => values[c]), Number(req.params.id)]);
        await reload();
        res.json(adminView(get(req.params.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Makes this the event the public pages, Click2Eat and the scanner use.
    app.put("/admin/events/:id/current", requireEvents, async (req, res) => {
      if (!get(req.params.id)) return res.status(404).json({ error: "Event not found" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE events SET is_current = FALSE WHERE is_current");
        await client.query("UPDATE events SET is_current = TRUE WHERE id = $1", [Number(req.params.id)]);
        await client.query("COMMIT");
        await reload();
        res.json({ success: true });
      } catch (err) { await client.query("ROLLBACK"); res.status(500).json({ error: err.message }); }
      finally { client.release(); }
    });

    // Only an event nobody registered for or ordered at can be deleted (a draft made by mistake).
    app.delete("/admin/events/:id", requireEvents, async (req, res) => {
      const ev = get(req.params.id);
      if (!ev) return res.status(404).json({ error: "Event not found" });
      if (ev.is_current) return res.status(409).json({ error: "This is the current event. Make another event current first." });
      try {
        const used = await pool.query(`SELECT (SELECT COUNT(*) FROM event_registrations WHERE event_id = $1) + (SELECT COUNT(*) FROM orders WHERE event_id = $1)
          + (SELECT COUNT(*) FROM event_feedback WHERE event_id = $1) AS n`, [ev.id]);
        if (Number(used.rows[0].n) > 0) return res.status(409).json({ error: "This event has registrations, orders or feedback, so it is kept for the records." });
        await pool.query("DELETE FROM events WHERE id = $1", [ev.id]);
        await reload();
        res.json({ success: true });
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.put("/admin/events/:id/image/:kind", requireEvents, express.raw({ type: "image/*", limit: "5mb" }), async (req, res) => {
      const ev = get(req.params.id);
      if (!ev || !IMAGE_KINDS.includes(req.params.kind)) return res.status(404).json({ error: "Event not found" });
      const image = Buffer.isBuffer(req.body) ? req.body : null;
      const contentType = image && imageContentType(image);
      if (!contentType) return res.status(400).json({ error: "Please choose a JPG, PNG or WebP image (up to 5 MB)." });
      try {
        await pool.query(`INSERT INTO event_images(event_id, kind, content_type, image) VALUES($1, $2, $3, $4)
          ON CONFLICT (event_id, kind) DO UPDATE SET content_type = EXCLUDED.content_type, image = EXCLUDED.image, updated_at = CURRENT_TIMESTAMP`,
          [ev.id, req.params.kind, contentType, image]);
        await reload();
        res.json(adminView(get(ev.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Sponsors: the logo is the request body; name and optional website come in the query string.
    app.post("/admin/events/:id/sponsors", requireEvents, express.raw({ type: "image/*", limit: "5mb" }), async (req, res) => {
      const ev = get(req.params.id);
      if (!ev) return res.status(404).json({ error: "Event not found" });
      const name = String(req.query.name || "").trim().slice(0, 100);
      let link = String(req.query.link || "").trim().slice(0, 300);
      if (link && !/^https?:\/\//i.test(link)) link = `https://${link}`;
      if (link && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(link)) return res.status(400).json({ error: "Please check the website address." });
      const image = Buffer.isBuffer(req.body) ? req.body : null;
      const contentType = image && imageContentType(image);
      if (!name) return res.status(400).json({ error: "Please type the sponsor's name." });
      if (!contentType) return res.status(400).json({ error: "Please choose a JPG, PNG or WebP logo (up to 5 MB)." });
      try {
        await pool.query(`INSERT INTO event_sponsors(event_id, name, link, content_type, image, sort)
          VALUES($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(sort), 0) + 1 FROM event_sponsors WHERE event_id = $1))`, [ev.id, name, link || null, contentType, image]);
        await reload();
        res.status(201).json(adminView(get(ev.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.delete("/admin/events/:id/sponsors/:sid", requireEvents, async (req, res) => {
      const ev = get(req.params.id);
      if (!ev) return res.status(404).json({ error: "Event not found" });
      try {
        await pool.query("DELETE FROM event_sponsors WHERE id = $1 AND event_id = $2", [Number(req.params.sid) || 0, ev.id]);
        await reload();
        res.json(adminView(get(ev.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    // Move a sponsor one place up or down (body { dir: -1 | 1 }).
    app.put("/admin/events/:id/sponsors/:sid/move", requireEvents, express.json(), async (req, res) => {
      const ev = get(req.params.id);
      if (!ev) return res.status(404).json({ error: "Event not found" });
      const list = (sponsors.get(ev.id) || []).map(s => s.id);
      const i = list.indexOf(Number(req.params.sid));
      const j = i + (Number(req.body && req.body.dir) < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= list.length) return res.json(adminView(ev));
      [list[i], list[j]] = [list[j], list[i]];
      try {
        for (const [k, sid] of list.entries()) await pool.query("UPDATE event_sponsors SET sort = $1 WHERE id = $2", [k + 1, sid]);
        await reload();
        res.json(adminView(get(ev.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.delete("/admin/events/:id/image/:kind", requireEvents, async (req, res) => {
      const ev = get(req.params.id);
      if (!ev || !IMAGE_KINDS.includes(req.params.kind)) return res.status(404).json({ error: "Event not found" });
      try {
        await pool.query("DELETE FROM event_images WHERE event_id = $1 AND kind = $2", [ev.id, req.params.kind]);
        await pool.query(`UPDATE events SET ${IMAGE_FALLBACK[req.params.kind]} = NULL WHERE id = $1`, [ev.id]);
        await reload();
        res.json(adminView(get(ev.id)));
      } catch (err) { res.status(500).json({ error: err.message }); }
    });
  }

  // The event the public feedback form is for: the current event while its "Feedback form open"
  // switch is on, otherwise the latest other event whose form is still open. So Diwali 2026 keeps
  // collecting feedback after Pongal 2027 becomes the current event, until its switch is turned off.
  function feedbackEvent() {
    const cur = current();
    if (cur && cur.feedback_open) return cur;
    return [...cache.values()].find(e => e.feedback_open) || null; // cache is newest date first
  }
  const feedbackOpen = () => !!feedbackEvent();
  const currentFeedbackQuestions = () => feedbackQuestions(feedbackEvent() && feedbackEvent().feedback_questions);

  // Site Controls switches that belong to the current event.
  async function setCurrentSwitch(column, value) {
    if (!currentId || !["registration_open"].includes(column)) return;
    await pool.query(`UPDATE events SET ${column} = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [!!value, currentId]);
    await reload();
  }

  // Menu categories guests can order at the current event.
  function menuCategories(ev = current()) {
    const mode = (ev && ev.menu_mode) || "BOTH";
    if (mode === "NONE") return [];
    return mode === "BOTH" ? ["FOOD", "SNACKS"] : [mode];
  }
  const api = { click2eatOn, newOrdersOn, feedbackEvent, feedbackOpen, currentFeedbackQuestions, isOver, menuCategories, ensureTables, reload, register, current, get, currentEventId, adminEventId, whenText, shortWhenText, publicView, setCurrentSwitch, cleanHtml };
  createEvents.instance = api;
  return api;
}

// The event a registration belongs to (email and WhatsApp templates use its name, date and venue).
createEvents.of = r => (createEvents.instance && (createEvents.instance.get(r && r.event_id) || createEvents.instance.current())) || {};
module.exports = createEvents;

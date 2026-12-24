// Event emails: registration and payment confirmations, plus admin group emails.
// Needs SMTP_HOST, SMTP_USER and SMTP_PASS (SMTP_PORT defaults to 587, MAIL_FROM to SMTP_USER).
// Without them nothing is sent and every attempt is logged as SKIPPED.
const nodemailer = require("nodemailer");
const pool = require("./db");
const { bookingUrl, sweetsPassUrl } = require("./booking-link");
const events = require("./events");
const { refOf } = require("./refs");

// Name, emoji and "Sunday 15 November 2026 at Tryckeriet, from 10:00 AM" of the registration's event.
// What Click2Eat sells at the registration's event, for "collect your pre-ordered ...".
function foodWord(r) { return { FOOD: "food", SNACKS: "snacks" }[events.of(r).menu_mode] || "food and snacks"; }
// What the family's QR code is for: check-in, plus Click2Eat pickup (not when the event has no
// Click2Eat) and return gifts (when the event has them).
function qrUses(r) {
  const e = events.of(r), uses = [];
  if (e.menu_mode !== "NONE") uses.push(`at the stalls to collect your pre-ordered ${foodWord(r)}`);
  if (e.sweets_enabled) uses.push("to collect your return gifts");
  if (!uses.length) return "Show it at the entrance to check in.";
  return `It is one QR code for everything: show it at the entrance to check in, ${uses.join(", and ")}.`;
}

function eventInfo(r) {
  const ev = events.of(r);
  return { name: ev.name || "our event", short: ev.short_name || ev.name || "our event", emoji: ev.emoji || "🎉", when: events.instance ? events.instance.whenText(ev) : "" };
}

let transporter = null;
function configured() {
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}
function fromAddress() {
  return process.env.MAIL_FROM || (process.env.SMTP_USER ? `Skåne Tamil Sangam <${process.env.SMTP_USER}>` : "");
}
function getTransporter() {
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT) || 587;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
  }
  return transporter;
}

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function amountDue(r) {
  return r.amount_due != null ? Number(r.amount_due) : Math.max(Number(r.total_amount) - Number(r.paid_amount || 0), 0);
}

// The Sangam logo goes inside every email as an embedded picture (not a link to the website),
// so it shows even when the mail app blocks pictures from websites.
const path = require("path");
const LOGO_CID = "sts-logo";
const LOGO_FILE = path.join(__dirname, "email-logo.png");

// One festive layout for every email. bodyHtml must already be escaped.
function layout(title, bodyHtml, r) {
  const e = eventInfo(r || {});
  return `<!doctype html><html><body style="margin:0;background:#fdfaf6;font-family:Arial,Helvetica,sans-serif;color:#1c1c1e">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fdfaf6;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #f4e2b8">
<tr><td style="background:#0056b3;color:#fff;padding:22px 26px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:16px;vertical-align:middle"><img src="cid:${LOGO_CID}" width="64" height="64" alt="Skåne Tamil Sangam" style="display:block;width:64px;height:64px;border-radius:50%;background:#fff"></td>
<td style="vertical-align:middle;color:#fff"><div style="font-size:13px;letter-spacing:2px;color:#ffc107;font-weight:bold">SKÅNE TAMIL SANGAM</div>
<div style="font-size:22px;font-weight:bold;margin-top:6px">${esc(e.emoji)} ${esc(title)}</div></td></tr></table></td></tr>
<tr><td style="padding:24px 26px;font-size:15px;line-height:1.6">${bodyHtml}</td></tr>
<tr><td style="padding:16px 26px;background:#fff8e6;color:#6b5b2e;font-size:12px;line-height:1.5">
${esc(e.name)}${e.when ? ` · ${esc(e.when)}` : ""}<br>You are receiving this because you registered for this event. Reply to this email if you have questions.<br>Found this in Spam or Junk? Please mark it as "Not spam" so our next emails reach your inbox.</td></tr>
</table></td></tr></table></body></html>`;
}

function button(label, url) {
  return `<p style="margin:22px 0"><a href="${esc(url)}" style="background:#0056b3;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;
}

function participants(r) {
  const parts = [`${r.adults_count} adult${r.adults_count == 1 ? "" : "s"}`];
  if (Number(r.kids_6_12_count)) parts.push(`${r.kids_6_12_count} child${r.kids_6_12_count == 1 ? "" : "ren"} (6–12)`);
  if (Number(r.kids_below_6_count)) parts.push(`${r.kids_below_6_count} child${r.kids_below_6_count == 1 ? "" : "ren"} under 6`);
  return parts.join(", ");
}

function paymentBlock(r) {
  const due = amountDue(r);
  if (r.payment_status === "PAID" || due <= 0) return "";
  if (!r.swish_number) return `<p><b>Payment:</b> ${due} kr. The payment details will be shared soon.</p>`;
  return `<p style="background:#fff8e6;border:1px solid #f4d48a;border-radius:12px;padding:12px 14px"><b>Amount to pay: ${due} kr</b><br>Swish number: <b>${esc(r.swish_number)}</b><br>Message: ${esc(eventInfo(r).short)} ${esc(refOf(r))}</p>
<p>Open <a href="${esc(bookingUrl(r))}">your booking</a> and tap <b>Pay with Swish</b>: Swish opens with the amount and reference filled in.</p>`;
}

const seeYou = e => e.when ? `<p>See you on ${esc(e.when)}!</p>` : "";

const TEMPLATES = {
  REGISTRATION: r => { const e = eventInfo(r); return {
    subject: `Your ${e.short} registration is confirmed`,
    html: layout("Registration confirmed", `<p>Vanakkam ${esc(r.first_name)},</p>
<p>Thank you for registering for <b>Skåne Tamil Sangam ${esc(e.short)}</b>. Here are your details:</p>
<p><b>Reference number:</b> ${esc(refOf(r))}<br><b>Participants:</b> ${esc(participants(r))}<br><b>Registration fee:</b> ${esc(r.total_amount)} kr</p>
${paymentBlock(r)}
<p>You can view or change your booking at any time with this button.</p>${button("Open my registration", bookingUrl(r))}
${seeYou(e)}`, r) }; },
  // New registration made by paying (Pay with Swish on the form): confirmed and paid in one email.
  REGISTRATION_PAID: r => { const e = eventInfo(r); return {
    subject: `Your ${e.short} registration is confirmed`,
    html: layout("Registration confirmed", `<p>Vanakkam ${esc(r.first_name)},</p>
<p>Thank you for registering for <b>Skåne Tamil Sangam ${esc(e.short)}</b>. Your registration is confirmed.</p>
<p><b>Registration number:</b> ${esc(refOf(r))}<br><b>Participants:</b> ${esc(participants(r))}<br><b>Registration fee paid:</b> ${esc(Math.min(Number(r.paid_amount || r.total_amount), Number(r.total_amount)))} kr</p>
<p>Your QR code is ready. ${esc(qrUses(r))}</p>${button("Show my QR code", sweetsPassUrl(r))}
<p>You can view or change your booking at any time <a href="${esc(bookingUrl(r))}">here</a>.</p>
${seeYou(e)}`, r) }; },
  PAYMENT_RECEIVED: r => { const e = eventInfo(r); return {
    subject: `Payment received – ${e.short}`,
    html: layout("Payment received", `<p>Vanakkam ${esc(r.first_name)},</p>
<p>We have received your payment confirmation for registration <b>${esc(refOf(r))}</b>. Your registration for <b>Skåne Tamil Sangam ${esc(e.short)}</b> is complete. Thank you!</p>
<p><b>Participants:</b> ${esc(participants(r))}<br><b>Paid:</b> ${esc(Math.min(Number(r.paid_amount || r.total_amount), Number(r.total_amount)))} kr</p>
<p>Your QR code is ready. ${esc(qrUses(r))}</p>${button("Show my QR code", sweetsPassUrl(r))}
<p>You can view or change your booking at any time <a href="${esc(bookingUrl(r))}">here</a>.</p>
${seeYou(e)}`, r) }; },
  PAYMENT_OPEN: r => { const e = eventInfo(r); return {
    subject: `Payment is now open – ${e.short}`,
    html: layout("Payment is now open", `<p>Vanakkam ${esc(r.first_name)},</p>
<p>Payment for <b>Skåne Tamil Sangam ${esc(e.short)}</b> is now open. Please pay your registration fee by Swish.</p>
${paymentBlock(r)}${button("Pay for my registration", bookingUrl(r))}`, r) }; },
  PAYMENT_REMINDER: r => { const e = eventInfo(r); return {
    subject: `Reminder: please complete your ${e.short} payment`,
    html: layout("Payment reminder", `<p>Vanakkam ${esc(r.first_name)},</p>
<p>This is a friendly reminder that the payment for your ${esc(e.short)} registration (reference <b>${esc(refOf(r))}</b>) is still pending.</p>
${paymentBlock(r)}${button("Pay now", bookingUrl(r))}
<p>If you have already paid, you can ignore this email. We check every payment against our bank account.</p>`, r) }; },
  // Admin-written message. {first_name}, {amount_due} and {registration_id} are filled in per person.
  CUSTOM: (r, custom) => {
    const fill = s => String(s || "").replace(/\{first_name\}/g, r.first_name).replace(/\{amount_due\}/g, String(amountDue(r))).replace(/\{registration_id\}/g, String(refOf(r))).replace(/\{reference\}/g, String(refOf(r)));
    const body = esc(fill(custom.body)).replace(/\n/g, "<br>");
    return {
      subject: fill(custom.subject).slice(0, 200),
      html: layout(fill(custom.subject).slice(0, 120), `<p>${body}</p>${custom.includePayment ? paymentBlock(r) : ""}${button("Open my registration", bookingUrl(r))}`, r)
    };
  }
};

function plainText(html) {
  return html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, "$2: $1")
    .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n").trim();
}

async function ensureEmailLog() {
  await pool.query(`CREATE TABLE IF NOT EXISTS event_email_log (
    id SERIAL PRIMARY KEY,
    registration_id INTEGER NULL REFERENCES event_registrations(id) ON DELETE SET NULL,
    kind VARCHAR(30) NOT NULL,
    to_email VARCHAR(255) NOT NULL,
    subject VARCHAR(255) NOT NULL,
    status VARCHAR(10) NOT NULL,
    error VARCHAR(500) NULL,
    batch_id VARCHAR(40) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // WhatsApp messages sent by hand from the admin page are logged here too.
  await pool.query(`ALTER TABLE event_email_log ADD COLUMN IF NOT EXISTS channel VARCHAR(10) NOT NULL DEFAULT 'EMAIL'`);
}

async function log(entry) {
  await pool.query(`INSERT INTO event_email_log(registration_id,kind,to_email,subject,status,error,batch_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [entry.registration_id || null, entry.kind, String(entry.to).slice(0, 255), String(entry.subject).slice(0, 255), entry.status, entry.error ? String(entry.error).slice(0, 500) : null, entry.batch_id || null]).catch(err => console.error("email log failed:", err.message));
}

async function sendRaw(to, subject, html) {
  const attachments = html.includes(`cid:${LOGO_CID}`) ? [{ filename: "skane-tamil-sangam.png", path: LOGO_FILE, cid: LOGO_CID }] : [];
  await getTransporter().sendMail({ from: fromAddress(), to, subject, html, text: plainText(html), attachments });
}

// Sends one templated email to a registration and records the result. Never throws.
async function sendToRegistration(r, kind, custom, batchId) {
  const { subject, html } = TEMPLATES[kind](r, custom || {});
  const base = { registration_id: r.id, kind, to: r.email || "", subject, batch_id: batchId };
  if (!r.email) return log({ ...base, status: "FAILED", error: "No email address" }).then(() => false);
  if (!configured()) return log({ ...base, status: "SKIPPED", error: "Email sending is not set up (SMTP settings missing)" }).then(() => false);
  try {
    lastErrorWasLimit = false;
    await sendRaw(r.email, subject, html);
    await log({ ...base, status: "SENT" });
    return true;
  } catch (err) {
    lastErrorWasLimit = isSendingLimit(err.message);
    await log({ ...base, status: "FAILED", error: err.message });
    return false;
  }
}

// Gmail and other providers answer 550 5.4.5 / 4.7.x when the daily sending limit is reached.
let lastErrorWasLimit = false;
function isSendingLimit(message) {
  return /5\.4\.5|4\.7\.0|sending limit|limit exceeded|rate limit|too many/i.test(String(message || ""));
}

module.exports = { hitSendingLimit: () => lastErrorWasLimit, configured, fromAddress, TEMPLATES, ensureEmailLog, sendToRegistration, sendRaw, layout, amountDue };

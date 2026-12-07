require('dotenv').config();
const express = require('express');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('./db');
const { encryptData, decryptData } = require('./encryption');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET environment variable is required');

const app = express();
app.use(express.json());

function authenticateToken(req,res,next){
  const h=req.headers.authorization;
  if(!h || !h.startsWith('Bearer ')) return res.status(401).json({error:'Authentication required'});
  try{req.user=jwt.verify(h.substring(7),JWT_SECRET);next();}catch(_){return res.status(401).json({error:'Invalid or expired token'});}
}
function requireAdmin(req,res,next){authenticateToken(req,res,()=>req.user.role==='admin'?next():res.status(403).json({error:'Admin access required'}));}


// --- Email Configuration ---
// Note: To send real emails, add SMTP credentials to .env
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.ethereal.email',
    port: process.env.SMTP_PORT || 587,
    auth: {
        user: process.env.SMTP_USER || null,
        pass: process.env.SMTP_PASS || null
    }
});

const sendResetEmail = async (email, token) => {
    const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:8080'}/reset-password.html?token=${token}`;

    // Log for development if no SMTP user is provided
    if (!process.env.SMTP_USER) {
        console.log("-----------------------------------------");
        console.log(`PASSWORD RESET REQUEST FOR: ${email}`);
        console.log(`LINK: ${resetUrl}`);
        console.log("-----------------------------------------");
        return;
    }

    const mailOptions = {
        from: '"Skåne Tamil Sangam" <noreply@skanetamil.se>',
        to: email,
        subject: 'Password Reset Request',
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
                <h2 style="color: #002b5c;">Password Reset Request</h2>
                <p>Hello,</p>
                <p>We received a request to reset your password for your Skåne Tamil Sangam account. Click the button below to set a new password:</p>
                <div style="text-align: center; margin: 30px 0;">
                    <a href="${resetUrl}" style="background-color: #002b5c; color: white; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold;">Reset Password</a>
                </div>
                <p>If you didn't request this, you can safely ignore this email. This link will expire in 1 hour.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="font-size: 12px; color: #777;">Skåne Tamil Sangam - Southern Sweden</p>
            </div>
        `
    };

    try {
        await transporter.sendMail(mailOptions);
    } catch (error) {
        console.error("Email send failed:", error);
    }
};



// Members stay logged in on their phone app for 30 days; website admins still log in every 8 hours.
const memberTokenLife = user => (user.role === 'admin' ? '8h' : '30d');

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'site-backend' }));

// --- ROUTES ---

// 1. Register Member (With Encryption & Hashing)
app.post('/api/register', async (req, res) => {
    const { firstName, lastName, email, phone, password, category, dob } = req.body;
    if (!firstName || !lastName || !email || !password || !category) {
        return res.status(400).json({ error: "Please fill in your first name, last name, email, password and membership type." });
    }
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const encryptedLastName = encryptData(lastName);
        const encryptedPhone = encryptData(phone);

        const query = `INSERT INTO members (first_name, last_name, email, phone, password, category, dob) 
                       VALUES ($1, $2, $3, $4, $5, $6, $7)`;
        await pool.query(query, [firstName, encryptedLastName, email, encryptedPhone, hashedPassword, category, dob || null]);

        res.status(201).json({ message: "Registration successful and data encrypted!" });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: "An account with this email already exists. Please log in, or use Forgot password." });
        console.error('Registration failed:', err.message);
        res.status(500).json({ error: "Could not create your account right now. Please try again later." });
    }
});

// 1.1 Login (With Role Support)
app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM members WHERE email = $1', [email]);
        if (result.rows.length === 0) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const user = result.rows[0];
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: memberTokenLife(user) });
        res.json({
            message: "Login successful", role: user.role, token,
            user: { firstName: user.first_name, lastName: user.last_name, email: user.email }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 1.1b Sign in with Google: the page sends Google's ID token; we check it with Google, then log the
// member in, creating the account on first use. Needs GOOGLE_CLIENT_ID (the web client ID from Google Cloud).
app.get('/api/auth/google/config', (req, res) => {
    res.json({ clientId: process.env.GOOGLE_CLIENT_ID || null });
});

app.post('/api/auth/google', async (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) return res.status(503).json({ error: "Google sign-in is not set up yet." });
    const credential = String(req.body?.credential || '');
    if (!credential) return res.status(400).json({ error: "Missing Google credential" });
    try {
        const check = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
        const info = await check.json().catch(() => ({}));
        const validIssuer = info.iss === 'accounts.google.com' || info.iss === 'https://accounts.google.com';
        if (!check.ok || info.aud !== clientId || !validIssuer || String(info.email_verified) !== 'true' || !info.email || Number(info.exp) * 1000 < Date.now()) {
            return res.status(401).json({ error: "Google sign-in could not be verified. Please try again." });
        }
        const email = String(info.email).toLowerCase();
        let result = await pool.query('SELECT * FROM members WHERE lower(email) = $1', [email]);
        if (!result.rows.length) {
            // First Google sign-in: create the member. The random password is never used; they can set one with "Forgot password".
            const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
            result = await pool.query(`INSERT INTO members (first_name, last_name, email, password, category)
                VALUES ($1, $2, $3, $4, 'Primary') RETURNING *`,
                [info.given_name || email.split('@')[0], encryptData(info.family_name || ''), email, randomPassword]);
        }
        const user = result.rows[0];
        const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: memberTokenLife(user) });
        res.json({
            message: "Login successful", role: user.role, token,
            user: { firstName: user.first_name, lastName: user.last_name, email: user.email }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 1.1c The logged-in member's own details, for the app home (app.html). The food backend also calls this
// to find the member's event booking by phone or email.
app.get('/api/user/me', authenticateToken, async (req, res) => {
    try {
        const r = await pool.query('SELECT id, first_name, last_name, email, phone, role FROM members WHERE id = $1', [req.user.userId]);
        if (!r.rows.length) return res.status(404).json({ error: "User not found" });
        const m = r.rows[0];
        let lastName = '', phone = '';
        try { lastName = decryptData(m.last_name); } catch (e) { /* unreadable */ }
        try { phone = decryptData(m.phone); } catch (e) { /* unreadable */ }
        res.set('Cache-Control', 'no-store').json({ id: m.id, firstName: m.first_name, lastName, email: m.email, phone, role: m.role || 'member' });
    } catch (err) {
        res.status(500).json({ error: "Could not load your details" });
    }
});

// 1.1d Members can add or change the phone number on their account (the one they register for events with).
app.put('/api/user/phone', authenticateToken, async (req, res) => {
    const phone = String(req.body?.phone || '').trim().replace(/[\s().-]/g, '');
    if (!/^\+?\d{7,15}$/.test(phone)) return res.status(400).json({ error: "Please enter your phone number with country code, e.g. +46 70 123 45 67." });
    try {
        const r = await pool.query('UPDATE members SET phone = $1 WHERE id = $2', [encryptData(phone), req.user.userId]);
        if (!r.rowCount) return res.status(404).json({ error: "User not found" });
        res.json({ phone });
    } catch (err) {
        res.status(500).json({ error: "Could not save your phone number" });
    }
});

// 1.2 Change Password (Secure)
app.post('/api/user/change-password', authenticateToken, async (req, res) => {
    const { oldPassword, newPassword } = req.body;
    const email = req.user.email;
    try {
        const result = await pool.query('SELECT password FROM members WHERE email = $1', [email]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: "User not found" });
        }

        const user = result.rows[0];
        const isMatch = await bcrypt.compare(oldPassword, user.password);
        if (!isMatch) {
            return res.status(401).json({ error: "Incorrect current password" });
        }

        const hashedNewPassword = await bcrypt.hash(newPassword, 10);
        await pool.query('UPDATE members SET password = $1 WHERE email = $2', [hashedNewPassword, email]);

        res.json({ message: "Password updated successfully!" });
    } catch (err) {
        res.status(500).json({ error: "Failed to update password" });
    }
});

// 1.3 Forgot Password (Initiate)
app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    try {
        const result = await pool.query('SELECT * FROM members WHERE email = $1', [email]);
        if (result.rows.length === 0) {
            // Don't reveal if email exists, just say "checked"
            return res.json({ message: "If an account exists, a reset link has been sent." });
        }

        const token = crypto.randomBytes(32).toString('hex');
        const expiry = new Date(Date.now() + 3600000); // 1 hour from now

        await pool.query('UPDATE members SET reset_token = $1, reset_token_expiry = $2 WHERE email = $3', [token, expiry, email]);

        await sendResetEmail(email, token);

        res.json({ message: "If an account exists, a reset link has been sent." });
    } catch (err) {
        res.status(500).json({ error: "Processing failure" });
    }
});

// 1.4 Reset Password (Complete)
app.post('/api/reset-password', async (req, res) => {
    const { token, newPassword } = req.body;
    try {
        const result = await pool.query('SELECT * FROM members WHERE reset_token = $1 AND reset_token_expiry > NOW()', [token]);
        if (result.rows.length === 0) {
            return res.status(400).json({ error: "Invalid or expired token" });
        }

        const user = result.rows[0];
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        await pool.query('UPDATE members SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2', [hashedPassword, user.id]);

        res.json({ message: "Password reset successful! You can now login." });
    } catch (err) {
        res.status(500).json({ error: "Reset failed" });
    }
});

// 2. Admin: View Decrypted Members
app.get('/api/admin/members', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM members ORDER BY id DESC');
        const decryptedData = result.rows.map(m => ({
            ...m,
            last_name: decryptData(m.last_name),
            phone: decryptData(m.phone)
        }));
        res.json(decryptedData);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2.1 Admin: Get all events
app.get('/api/admin/events', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM events ORDER BY event_date DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2.2 Admin: Get registrations for a specific event
app.get('/api/admin/registrations/:eventId', requireAdmin, async (req, res) => {
    const { eventId } = req.params;
    try {
        const query = (eventId === 'all' || !eventId)
            ? 'SELECT * FROM event_registrations ORDER BY registration_date DESC'
            : 'SELECT * FROM event_registrations WHERE event_id = $1 ORDER BY registration_date DESC';

        const params = (eventId === 'all' || !eventId) ? [] : [eventId];
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. CMS: Fetch content for a page
app.get('/api/content/:page', async (req, res) => {
    const { page } = req.params;
    try {
        const result = await pool.query('SELECT section_key, content, content_type FROM page_content WHERE page_key = $1', [page]);
        const contentMap = {};
        result.rows.forEach(row => {
            contentMap[row.section_key] = {
                content: row.content,
                type: row.content_type
            };
        });
        res.json(contentMap);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. Admin: Update CMS content
app.post('/api/admin/content/update', requireAdmin, async (req, res) => {
    const { page_key, section_key, content, content_type } = req.body;
    try {
        const query = `
            INSERT INTO page_content (page_key, section_key, content, content_type)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (page_key, section_key)
            DO UPDATE SET content = EXCLUDED.content, content_type = EXCLUDED.content_type, updated_at = CURRENT_TIMESTAMP
        `;
        await pool.query(query, [page_key, section_key, content, content_type || 'text']);
        res.json({ message: "Content updated successfully" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3001;
// Columns added after the first release, so older databases are brought up to date on every start.
async function ensureMemberColumns() {
  await pool.query(`ALTER TABLE members ADD COLUMN IF NOT EXISTS phone TEXT`);
}

ensureMemberColumns()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`)))
  .catch(err => { console.error('Failed to initialize database:', err); process.exit(1); });
// Creates an administrator with a one-time temporary password (they must change it at first sign-in),
// or makes an existing account the super admin.
const crypto = require("crypto");
const { pool, tx } = require("./db");
const auth = require("./auth");
const audit = require("./audit");

const LABELS = { super_admin: "Super admin", regional_admin: "Regional admin" };
const cleanEmail = (email) => String(email || "").trim().toLowerCase();

async function createAdmin({ email, name, source, role = "regional_admin" }) {
  email = cleanEmail(email);
  name = String(name || "").trim();
  if (!LABELS[role]) throw new Error(`Unknown administrator role ${role}.`);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !name) throw new Error("A valid email and full name are required.");
  const { rows: [existing] } = await pool.query("SELECT 1 FROM users WHERE lower(email) = $1", [email]);
  if (existing) throw new Error(`An account for ${email} already exists. Use the dashboard to reset its password.`);
  const password = auth.temporaryPassword();
  const passwordHash = await auth.hashPassword(password);
  await tx(async (client) => {
    const id = crypto.randomUUID();
    await client.query("INSERT INTO users (id, email, full_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)", [id, email, name, role, passwordHash]);
    await audit.record(client, { ip: source, userAgent: source }, "user.create", { target: { type: "user", id, label: name }, details: { email, role: LABELS[role], centre: "All centres" } });
  });
  return password;
}

// Gives an existing account the super admin role (and reactivates it). Returns its name, or null if there is no such account.
async function promoteToSuper({ email, source }) {
  email = cleanEmail(email);
  return tx(async (client) => {
    const { rows: [user] } = await client.query("SELECT u.*, r.label AS role_label FROM users u JOIN roles r ON r.code = u.role WHERE lower(u.email) = $1 FOR UPDATE", [email]);
    if (!user) return null;
    if (user.role === "super_admin" && user.is_active) return user.full_name;
    await client.query("UPDATE users SET role = 'super_admin', is_active = TRUE, updated_at = NOW(3) WHERE id = $1", [user.id]);
    await client.query("DELETE FROM user_centres WHERE user_id = $1", [user.id]);
    await client.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
    const changes = [{ label: "Role", from: user.role_label, to: LABELS.super_admin }, ...(user.is_active ? [] : [{ label: "Status", from: "Deactivated", to: "Active" }])];
    await audit.record(client, { ip: source, userAgent: source }, "user.update", { target: { type: "user", id: user.id, label: user.full_name }, details: { changes } });
    return user.full_name;
  });
}

// On a brand-new install with ADMIN_EMAIL and ADMIN_NAME set, creates the first account as the super admin and
// prints the temporary password to the server log. Does nothing once any account exists.
async function bootstrapAdmin(log = console.log) {
  if (!process.env.ADMIN_EMAIL) return;
  const { rows: [{ count }] } = await pool.query("SELECT count(*) AS count FROM users");
  if (count) return;
  const password = await createAdmin({ email: process.env.ADMIN_EMAIL, name: process.env.ADMIN_NAME, source: "first start-up", role: "super_admin" });
  log(`Created the first super admin <${cleanEmail(process.env.ADMIN_EMAIL)}>. Temporary password: ${password} (must be changed at first sign-in; you can now remove ADMIN_EMAIL and ADMIN_NAME).`);
}

module.exports = { createAdmin, promoteToSuper, bootstrapAdmin };

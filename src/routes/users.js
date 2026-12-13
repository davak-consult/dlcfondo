const crypto = require("crypto");
const express = require("express");
const { query, tx } = require("../db");
const audit = require("../audit");
const auth = require("../auth");
const { centres } = require("../members");
const { listRoles } = require("../roles");
const { SUPER, needsCentre, canAssign, roleOf } = require("../../public/roles.js");

const router = express.Router();
router.param("id", (req, res, next, id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? next() : res.status(404).json({ error: "Account not found." }));
const CENTRE_NEEDED = "Choose the fellowship centre this person looks after.";
const NOT_YOURS = "Your role can’t manage accounts with this role.";
const userRow = async (client, id) => (await client.query("SELECT * FROM users WHERE id = $1", [id])).rows[0];
const target = (u) => ({ type: "user", id: u.id, label: u.full_name || u.fullName });
const view = (row, roles) => ({ id: row.id, email: row.email, fullName: row.full_name, role: row.role, roleLabel: roles.find((r) => r.code === row.role)?.label || row.role, centreId: row.centre_id, isActive: !!row.is_active, mustChangePassword: !!row.must_change_password, lockedUntil: row.locked_until, lastLoginAt: row.last_login_at, createdAt: row.created_at });

async function validate(req, roles, { partial = false } = {}) {
  const body = req.body || {}, errors = {}, data = {};
  if (!partial || body.fullName !== undefined) { data.fullName = String(body.fullName || "").trim().replace(/\s+/g, " "); if (!data.fullName || data.fullName.length > 120) errors.fullName = "Enter their full name."; }
  if (!partial) { data.email = String(body.email || "").trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email) || data.email.length > 254) errors.email = "Enter a valid email address."; }
  if (!partial || body.role !== undefined) {
    data.role = roles.find((r) => r.code === body.role);
    if (!data.role) errors.role = "Choose a role.";
    else if (!canAssign(req.user, data.role)) errors.role = "Your role can’t give out this role.";
  }
  if (!partial || body.centreId !== undefined || body.role !== undefined) {
    data.centreId = body.centreId ? Number(body.centreId) : null;
    if (data.centreId && !(await centres()).some((c) => c.id === data.centreId)) errors.centreId = "Choose a centre.";
    // Someone who looks after one centre can only give accounts for that centre.
    else if (data.centreId && !roleOf(req.user).regional && data.centreId !== req.user.centreId) errors.centreId = "You can only add accounts for your own centre.";
  }
  if (body.isActive !== undefined) data.isActive = body.isActive === true;
  return { data, errors };
}
// Accounts this user may change: ones whose current role they could give out themselves (so nobody can
// demote, lock out or reset the password of someone with more access), within their own centre if they have one.
const manageable = (req, row, roles) => canAssign(req.user, roles.find((r) => r.code === row.role)) && (roleOf(req.user).regional || row.centre_id === req.user.centreId);

router.get("/", async (req, res) => {
  const roles = await listRoles();
  const { rows } = await query("SELECT * FROM users ORDER BY is_active DESC, role, full_name");
  const visible = roleOf(req.user).regional ? rows : rows.filter((row) => row.centre_id === req.user.centreId);
  res.json({ items: visible.map((row) => ({ ...view(row, roles), canManage: manageable(req, row, roles) })) });
});

router.post("/", async (req, res) => {
  const roles = await listRoles();
  const { data, errors } = await validate(req, roles);
  if (data.role && needsCentre(data.role) && !data.centreId && !errors.centreId) errors.centreId = CENTRE_NEEDED;
  if (data.role && !needsCentre(data.role)) data.centreId = null;
  if (Object.keys(errors).length) return res.status(400).json({ error: errors.role === "Your role can’t give out this role." ? errors.role : "Some details need attention.", errors });
  const { rows: [existing] } = await query("SELECT 1 FROM users WHERE lower(email) = $1", [data.email]);
  if (existing) return res.status(400).json({ error: "An account with this email already exists.", errors: { email: "An account with this email already exists." } });
  const temporaryPassword = auth.temporaryPassword();
  const passwordHash = await auth.hashPassword(temporaryPassword);
  const user = await tx(async (client) => {
    const id = crypto.randomUUID();
    await client.query(
      "INSERT INTO users (id, email, full_name, role, centre_id, password_hash, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, TRUE)",
      [id, data.email, data.fullName, data.role.code, data.centreId, passwordHash]);
    const row = await userRow(client, id);
    await audit.record(client, audit.contextFrom(req), "user.create", { target: target(row), details: { email: row.email, role: data.role.label, centre: (await centres()).find((c) => c.id === row.centre_id)?.name || "All centres" } });
    return row;
  });
  res.status(201).json({ user: view(user, roles), temporaryPassword });
});

router.patch("/:id", async (req, res) => {
  const roles = await listRoles();
  const { data, errors } = await validate(req, roles, { partial: true });
  if (Object.keys(errors).length) return res.status(400).json({ error: errors.role === "Your role can’t give out this role." ? errors.role : "Some details need attention.", errors });
  const label = (code) => roles.find((r) => r.code === code)?.label || code;
  const result = await tx(async (client) => {
    const { rows: [before] } = await client.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!before) { res.status(404).json({ error: "Account not found." }); return null; }
    if (!manageable(req, before, roles)) { res.status(403).json({ error: NOT_YOURS, code: "FORBIDDEN" }); return null; }
    const role = data.role || roles.find((r) => r.code === before.role);
    const centreId = !needsCentre(role) ? null : (data.centreId !== undefined ? data.centreId : before.centre_id);
    if (needsCentre(role) && !centreId) { res.status(400).json({ error: CENTRE_NEEDED, errors: { centreId: CENTRE_NEEDED } }); return null; }
    if (before.id === req.user.id && (role.code !== before.role || data.isActive === false)) { res.status(400).json({ error: "You can’t change your own role or deactivate yourself. Ask another administrator." }); return null; }
    const isActive = data.isActive ?? !!before.is_active;
    if (before.role === SUPER && (role.code !== SUPER || !isActive)) {
      const { rows: [{ count }] } = await client.query("SELECT count(*) AS count FROM users WHERE role = $1 AND is_active AND id <> $2", [SUPER, before.id]);
      if (!count) { res.status(400).json({ error: "There must always be at least one active super admin." }); return null; }
    }
    await client.query(
      "UPDATE users SET full_name = $1, role = $2, centre_id = $3, is_active = $4, locked_until = CASE WHEN $5 THEN NULL ELSE locked_until END, updated_at = NOW(3) WHERE id = $6",
      [data.fullName ?? before.full_name, role.code, centreId, isActive, req.body?.unlock === true, before.id]);
    const after = await userRow(client, before.id);
    if (!after.is_active || after.role !== before.role || after.centre_id !== before.centre_id) await client.query("DELETE FROM sessions WHERE user_id = $1", [after.id]);
    const list = await centres(); const centreName = (id) => list.find((c) => c.id === id)?.name || "All centres";
    const changes = [
      ["Full name", before.full_name, after.full_name], ["Role", label(before.role), label(after.role)],
      ["Centre", centreName(before.centre_id), centreName(after.centre_id)], ["Status", before.is_active ? "Active" : "Deactivated", after.is_active ? "Active" : "Deactivated"],
      ["Lock", before.locked_until > new Date() ? "Locked" : "Unlocked", after.locked_until > new Date() ? "Locked" : "Unlocked"]
    ].filter(([, from, to]) => from !== to).map(([label, from, to]) => ({ label, from, to }));
    await audit.record(client, audit.contextFrom(req), "user.update", { target: target(after), details: { changes } });
    return after;
  });
  if (result) res.json({ user: view(result, roles) });
});

router.post("/:id/reset-password", async (req, res) => {
  const roles = await listRoles();
  const { rows: [existing] } = await query("SELECT * FROM users WHERE id = $1", [req.params.id]);
  if (!existing) return res.status(404).json({ error: "Account not found." });
  if (!manageable(req, existing, roles)) return res.status(403).json({ error: NOT_YOURS, code: "FORBIDDEN" });
  const temporaryPassword = auth.temporaryPassword();
  const passwordHash = await auth.hashPassword(temporaryPassword);
  const user = await tx(async (client) => {
    await client.query("UPDATE users SET password_hash = $1, must_change_password = TRUE, failed_logins = 0, locked_until = NULL, updated_at = NOW(3) WHERE id = $2", [passwordHash, existing.id]);
    const row = await userRow(client, existing.id);
    await client.query("DELETE FROM sessions WHERE user_id = $1", [row.id]);
    await audit.record(client, audit.contextFrom(req), "user.password_reset", { target: target(row) });
    return row;
  });
  res.json({ user: view(user, roles), temporaryPassword });
});

module.exports = router;

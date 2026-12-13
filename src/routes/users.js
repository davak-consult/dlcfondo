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
const CENTRE_NEEDED = "Choose at least one fellowship centre this person looks after.";
const NOT_YOURS = "Your role can’t manage accounts with this role.";
const CANT_GIVE = "Your role can’t give out this role.";
const userRow = async (client, id) => (await client.query("SELECT * FROM users WHERE id = $1", [id])).rows[0];
const target = (u) => ({ type: "user", id: u.id, label: u.full_name || u.fullName });

// The centres each account looks after: Map of user id → sorted centre ids.
async function centreMap(run = query, userId = null) {
  const { rows } = await run(`SELECT user_id, centre_id FROM user_centres${userId ? " WHERE user_id = $1" : ""} ORDER BY centre_id`, userId ? [userId] : []);
  const map = new Map();
  rows.forEach((r) => { if (!map.has(r.user_id)) map.set(r.user_id, []); map.get(r.user_id).push(r.centre_id); });
  return map;
}
async function setCentres(client, userId, ids) {
  await client.query("DELETE FROM user_centres WHERE user_id = $1", [userId]);
  for (const id of ids) await client.query("INSERT INTO user_centres (user_id, centre_id) VALUES ($1, $2)", [userId, id]);
}
const names = (ids, list) => ids.map((id) => list.find((c) => c.id === id)?.name || `centre ${id}`).join(", ") || "All centres";
const view = (row, roles, centreIds) => ({ id: row.id, email: row.email, fullName: row.full_name, role: row.role, roleLabel: roles.find((r) => r.code === row.role)?.label || row.role, centreIds, isActive: !!row.is_active, mustChangePassword: !!row.must_change_password, lockedUntil: row.locked_until, lastLoginAt: row.last_login_at, createdAt: row.created_at });

async function validate(req, roles, { partial = false } = {}) {
  const body = req.body || {}, errors = {}, data = {};
  if (!partial || body.fullName !== undefined) { data.fullName = String(body.fullName || "").trim().replace(/\s+/g, " "); if (!data.fullName || data.fullName.length > 120) errors.fullName = "Enter their full name."; }
  if (!partial) { data.email = String(body.email || "").trim().toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email) || data.email.length > 254) errors.email = "Enter a valid email address."; }
  if (!partial || body.role !== undefined) {
    data.role = roles.find((r) => r.code === body.role);
    if (!data.role) errors.role = "Choose a role.";
    else if (!canAssign(req.user, data.role)) errors.role = CANT_GIVE;
  }
  if (!partial || body.centreIds !== undefined) {
    const raw = Array.isArray(body.centreIds) ? body.centreIds : [];
    data.centreIds = [...new Set(raw.map(Number))].sort((a, b) => a - b);
    const known = (await centres()).map((c) => c.id);
    if (data.centreIds.some((id) => !known.includes(id))) errors.centreIds = "Choose centres from the list.";
    // Someone who looks after some centres can only give access to those centres.
    else if (!roleOf(req.user).regional && data.centreIds.some((id) => !req.user.centreIds.includes(id))) errors.centreIds = "You can only give access to centres you look after yourself.";
  }
  if (body.isActive !== undefined) data.isActive = body.isActive === true;
  return { data, errors };
}
// A role that names its own centres decides the centres of every account given it.
const roleCentres = (role) => role && !role.regional && role.centreIds?.length ? role.centreIds : null;
const OUTSIDE = "This role covers centres you don’t look after, so you can’t give it out.";
const outsideOwn = (req, ids) => !roleOf(req.user).regional && ids.some((id) => !req.user.centreIds.includes(id));
const failed = (res, errors) => res.status(400).json({ error: [CANT_GIVE, OUTSIDE].includes(errors.role) ? errors.role : "Some details need attention.", errors });

// Accounts this user may change: ones whose role they could give out themselves (so nobody can demote, lock out
// or reset the password of someone with more access), and, unless they cover every centre, only accounts within
// the centres they look after.
function manageable(req, row, roles, centreIds) {
  if (!canAssign(req.user, roles.find((r) => r.code === row.role))) return false;
  return roleOf(req.user).regional || (centreIds.length > 0 && centreIds.every((id) => req.user.centreIds.includes(id)));
}

router.get("/", async (req, res) => {
  const [roles, map, { rows }] = await Promise.all([listRoles(), centreMap(), query("SELECT * FROM users ORDER BY is_active DESC, role, full_name")]);
  const regional = roleOf(req.user).regional;
  const visible = rows.filter((row) => regional || (map.get(row.id) || []).some((id) => req.user.centreIds.includes(id)));
  res.json({ items: visible.map((row) => { const ids = map.get(row.id) || []; return { ...view(row, roles, ids), canManage: manageable(req, row, roles, ids) }; }) });
});

router.post("/", async (req, res) => {
  const roles = await listRoles();
  const { data, errors } = await validate(req, roles);
  if (roleCentres(data.role)) {
    data.centreIds = roleCentres(data.role);
    delete errors.centreIds;
    if (outsideOwn(req, data.centreIds)) errors.role = OUTSIDE;
  }
  if (data.role && needsCentre(data.role) && !data.centreIds.length && !errors.centreIds) errors.centreIds = CENTRE_NEEDED;
  if (data.role && !needsCentre(data.role)) data.centreIds = [];
  if (Object.keys(errors).length) return failed(res, errors);
  const { rows: [existing] } = await query("SELECT 1 FROM users WHERE lower(email) = $1", [data.email]);
  if (existing) return res.status(400).json({ error: "An account with this email already exists.", errors: { email: "An account with this email already exists." } });
  const temporaryPassword = auth.temporaryPassword();
  const passwordHash = await auth.hashPassword(temporaryPassword);
  const user = await tx(async (client) => {
    const id = crypto.randomUUID();
    await client.query(
      "INSERT INTO users (id, email, full_name, role, password_hash, must_change_password) VALUES ($1, $2, $3, $4, $5, TRUE)",
      [id, data.email, data.fullName, data.role.code, passwordHash]);
    await setCentres(client, id, data.centreIds);
    const row = await userRow(client, id);
    await audit.record(client, audit.contextFrom(req), "user.create", { target: target(row), details: { email: row.email, role: data.role.label, centre: names(data.centreIds, await centres()) } });
    return row;
  });
  res.status(201).json({ user: view(user, roles, data.centreIds), temporaryPassword });
});

router.patch("/:id", async (req, res) => {
  const roles = await listRoles();
  const { data, errors } = await validate(req, roles, { partial: true });
  if (Object.keys(errors).length) return failed(res, errors);
  const label = (code) => roles.find((r) => r.code === code)?.label || code;
  const result = await tx(async (client) => {
    const { rows: [before] } = await client.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!before) { res.status(404).json({ error: "Account not found." }); return null; }
    const beforeIds = (await centreMap(client.query.bind(client), before.id)).get(before.id) || [];
    if (!manageable(req, before, roles, beforeIds)) { res.status(403).json({ error: NOT_YOURS, code: "FORBIDDEN" }); return null; }
    const role = data.role || roles.find((r) => r.code === before.role);
    const centreIds = !needsCentre(role) ? [] : roleCentres(role) || (data.centreIds ?? beforeIds);
    if (data.role && roleCentres(role) && outsideOwn(req, centreIds)) { res.status(400).json({ error: OUTSIDE, errors: { role: OUTSIDE } }); return null; }
    if (needsCentre(role) && !centreIds.length) { res.status(400).json({ error: CENTRE_NEEDED, errors: { centreIds: CENTRE_NEEDED } }); return null; }
    if (before.id === req.user.id && (role.code !== before.role || data.isActive === false)) { res.status(400).json({ error: "You can’t change your own role or deactivate yourself. Ask another administrator." }); return null; }
    const isActive = data.isActive ?? !!before.is_active;
    if (before.role === SUPER && (role.code !== SUPER || !isActive)) {
      const { rows: [{ count }] } = await client.query("SELECT count(*) AS count FROM users WHERE role = $1 AND is_active AND id <> $2", [SUPER, before.id]);
      if (!count) { res.status(400).json({ error: "There must always be at least one active super admin." }); return null; }
    }
    await client.query(
      "UPDATE users SET full_name = $1, role = $2, is_active = $3, locked_until = CASE WHEN $4 THEN NULL ELSE locked_until END, updated_at = NOW(3) WHERE id = $5",
      [data.fullName ?? before.full_name, role.code, isActive, req.body?.unlock === true, before.id]);
    const centresChanged = centreIds.join(",") !== beforeIds.join(",");
    if (centresChanged) await setCentres(client, before.id, centreIds);
    const after = await userRow(client, before.id);
    if (!after.is_active || after.role !== before.role || centresChanged) await client.query("DELETE FROM sessions WHERE user_id = $1", [after.id]);
    const list = await centres();
    const changes = [
      ["Full name", before.full_name, after.full_name], ["Role", label(before.role), label(after.role)],
      ["Centres", names(beforeIds, list), names(centreIds, list)], ["Status", before.is_active ? "Active" : "Deactivated", after.is_active ? "Active" : "Deactivated"],
      ["Lock", before.locked_until > new Date() ? "Locked" : "Unlocked", after.locked_until > new Date() ? "Locked" : "Unlocked"]
    ].filter(([, from, to]) => from !== to).map(([label, from, to]) => ({ label, from, to }));
    await audit.record(client, audit.contextFrom(req), "user.update", { target: target(after), details: { changes } });
    return { row: after, centreIds };
  });
  if (result) res.json({ user: view(result.row, roles, result.centreIds) });
});

router.post("/:id/reset-password", async (req, res) => {
  const roles = await listRoles();
  const { rows: [existing] } = await query("SELECT * FROM users WHERE id = $1", [req.params.id]);
  if (!existing) return res.status(404).json({ error: "Account not found." });
  const ids = (await centreMap(query, existing.id)).get(existing.id) || [];
  if (!manageable(req, existing, roles, ids)) return res.status(403).json({ error: NOT_YOURS, code: "FORBIDDEN" });
  const temporaryPassword = auth.temporaryPassword();
  const passwordHash = await auth.hashPassword(temporaryPassword);
  const user = await tx(async (client) => {
    await client.query("UPDATE users SET password_hash = $1, must_change_password = TRUE, failed_logins = 0, locked_until = NULL, updated_at = NOW(3) WHERE id = $2", [passwordHash, existing.id]);
    const row = await userRow(client, existing.id);
    await client.query("DELETE FROM sessions WHERE user_id = $1", [row.id]);
    await audit.record(client, audit.contextFrom(req), "user.password_reset", { target: target(row) });
    return row;
  });
  res.json({ user: view(user, roles, ids), temporaryPassword });
});

module.exports = router;

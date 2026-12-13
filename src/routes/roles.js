// Roles and what each may do and see. Anyone who manages users can list them (to assign them);
// only the super admin can create, change or remove them. The super admin role itself is fixed.
const express = require("express");
const { tx } = require("../db");
const { centres } = require("../members");
const audit = require("../audit");
const { requirePermission } = require("../auth");
const { listRoles, getRole } = require("../roles");
const { PERMISSIONS, GRANTABLE, MEMBER_TYPES, memberTypesOf, hideable, canAssign } = require("../../public/roles.js");
const { FIELDS, groupLabel } = require("../../public/member-schema.js");

const router = express.Router();
const HIDEABLE = hideable(FIELDS).map((f) => f.key);
const permissionLabel = (key) => PERMISSIONS.find((p) => p.key === key)?.label || key;
const fieldLabel = (key) => { const f = FIELDS.find((x) => x.key === key); return f ? groupLabel(f) : key; };
const target = (role) => ({ type: "role", id: role.code, label: role.label });
const slug = (text) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 32) || "role";

router.get("/", async (req, res) => {
  const roles = await listRoles();
  res.json({ items: roles.map((role) => ({ ...role, assignable: canAssign(req.user, role) })) });
});

router.use(requirePermission("roles.manage"));

function validate(body, roles, known, current = null) {
  const errors = {};
  const label = String(body?.label || "").trim().replace(/\s+/g, " ");
  if (label.length < 2 || label.length > 80) errors.label = "Give the role a name (2–80 characters).";
  else if (roles.some((r) => r.code !== current?.code && r.label.toLowerCase() === label.toLowerCase())) errors.label = "Another role already has this name.";
  const description = String(body?.description || "").trim().replace(/\s+/g, " ").slice(0, 300);
  const pick = (value, allowed) => Array.isArray(value) ? [...new Set(value.filter((v) => allowed.includes(v)))] : [];
  const data = {
    label, description, regional: body?.regional === true, femaleOnly: body?.femaleOnly === true,
    memberTypes: MEMBER_TYPES.filter((t) => pick(body?.memberTypes, MEMBER_TYPES).includes(t)),
    permissions: GRANTABLE.filter((p) => pick(body?.permissions, GRANTABLE).includes(p)),
    hiddenFields: HIDEABLE.filter((k) => pick(body?.hiddenFields, HIDEABLE).includes(k))
  };
  // Centres the role names itself. A role covering every centre needs none.
  const ids = Array.isArray(body?.centreIds) ? [...new Set(body.centreIds.map(Number))].sort((a, b) => a - b) : [];
  if (ids.some((id) => !known.some((c) => c.id === id))) errors.centreIds = "Choose centres from the list.";
  // Ticking every type is the same as not limiting it.
  if (Array.isArray(body?.memberTypes) && !data.memberTypes.length) errors.memberTypes = "Tick at least one member type.";
  if (data.memberTypes.length === MEMBER_TYPES.length) data.memberTypes = [];
  data.centreIds = data.regional ? [] : ids;
  return { data, errors };
}
async function save(client, code, data) {
  await client.query(
    "UPDATE roles SET label = $1, description = $2, regional = $3, female_only = $4, member_types = $5, permissions = $6, hidden_fields = $7, updated_at = NOW(3) WHERE code = $8",
    [data.label, data.description, data.regional, data.femaleOnly, JSON.stringify(data.memberTypes), JSON.stringify(data.permissions), JSON.stringify(data.hiddenFields), code]);
  await client.query("DELETE FROM role_centres WHERE role_code = $1", [code]);
  for (const id of data.centreIds) await client.query("INSERT INTO role_centres (role_code, centre_id) VALUES ($1, $2)", [code, id]);
  // Every account with a role that names its centres looks after exactly those centres.
  if (data.centreIds.length) {
    const { rows } = await client.query("SELECT id FROM users WHERE role = $1", [code]);
    for (const { id } of rows) {
      await client.query("DELETE FROM user_centres WHERE user_id = $1", [id]);
      for (const centreId of data.centreIds) await client.query("INSERT INTO user_centres (user_id, centre_id) VALUES ($1, $2)", [id, centreId]);
    }
  }
}
const membersText = (role) => { const t = memberTypesOf(role); return `${t ? t.map((x) => x + "s").join(" and ") : "All members"}${role.femaleOnly ? ", female only" : ""}`; };
const centreNames = (ids, list) => ids.map((id) => list.find((c) => c.id === id)?.name || `centre ${id}`).join(", ");
const scopeText = (role, list) => role.regional ? "Every centre" : role.centreIds.length ? centreNames(role.centreIds, list) : "Selected centres for each account";

router.post("/", async (req, res) => {
  const [roles, known] = await Promise.all([listRoles(), centres()]);
  const { data, errors } = validate(req.body, roles, known);
  if (Object.keys(errors).length) return res.status(400).json({ error: "Some details need attention.", errors });
  let code = slug(data.label);
  for (let n = 2; roles.some((r) => r.code === code); n++) code = `${slug(data.label).slice(0, 32)}_${n}`;
  await tx(async (client) => {
    await client.query("INSERT INTO roles (code, label, member_types, permissions, hidden_fields) VALUES ($1, $2, '[]', '[]', '[]')", [code, data.label]);
    await save(client, code, data);
    await audit.record(client, audit.contextFrom(req), "role.create", { target: target({ code, label: data.label }), details: {
      scope: scopeText(data, known), members: membersText(data),
      permissions: data.permissions.map(permissionLabel), hidden: data.hiddenFields.map(fieldLabel)
    } });
  });
  res.status(201).json({ role: await getRole(code) });
});

router.patch("/:code", async (req, res) => {
  const [roles, known] = await Promise.all([listRoles(), centres()]);
  const before = roles.find((r) => r.code === req.params.code);
  if (!before) return res.status(404).json({ error: "Role not found." });
  if (before.system) return res.status(400).json({ error: "The super admin role always has full access and can’t be changed." });
  const { data, errors } = validate(req.body, roles, known, before);
  if (Object.keys(errors).length) return res.status(400).json({ error: "Some details need attention.", errors });
  const result = await tx(async (client) => {
    if (!data.regional && before.regional && !data.centreIds.length) {
      const { rows: [{ n }] } = await client.query("SELECT count(*) AS n FROM users u WHERE u.role = $1 AND NOT EXISTS (SELECT 1 FROM user_centres uc WHERE uc.user_id = u.id)", [before.code]);
      if (n) { res.status(409).json({ error: `${n} account${n === 1 ? " with this role has" : "s with this role have"} no fellowship centre. Give ${n === 1 ? "it" : "them"} centres under Users before limiting this role to selected centres.` }); return null; }
    }
    await save(client, before.code, data);
    const list = (items, label) => items.join(", ") || `No ${label}`;
    const changes = [
      ["Name", before.label, data.label], ["Description", before.description, data.description],
      ["Centres", scopeText(before, known), scopeText(data, known)],
      ["Members", membersText(before), membersText(data)],
      ["Permissions", list(before.permissions.map(permissionLabel), "permissions"), list(data.permissions.map(permissionLabel), "permissions")],
      ["Hidden details", list(before.hiddenFields.map(fieldLabel), "hidden details"), list(data.hiddenFields.map(fieldLabel), "hidden details")]
    ].filter(([, from, to]) => from !== to).map(([label, from, to]) => ({ label, from, to }));
    await audit.record(client, audit.contextFrom(req), "role.update", { target: target({ code: before.code, label: data.label }), details: { changes } });
    return true;
  });
  // Permissions are read on every request, so people with this role get the new rules straight away.
  if (result) res.json({ role: await getRole(before.code) });
});

// Only roles nobody has ever been given (including deactivated accounts) can be removed.
router.delete("/:code", async (req, res) => {
  const role = await getRole(req.params.code);
  if (!role) return res.status(404).json({ error: "Role not found." });
  if (role.system) return res.status(400).json({ error: "The super admin role can’t be removed." });
  if (role.users) return res.status(409).json({ error: `${role.label} can’t be removed while ${role.users} account${role.users === 1 ? " has" : "s have"} it (including deactivated ones). Give ${role.users === 1 ? "that account" : "those accounts"} another role first.` });
  await tx(async (client) => {
    await client.query("DELETE FROM roles WHERE code = $1", [role.code]);
    await audit.record(client, audit.contextFrom(req), "role.delete", { target: target(role) });
  });
  res.status(204).end();
});

module.exports = router;

const express = require("express");
const { query, tx } = require("../db");
const audit = require("../audit");
const { centres, formOptions, fromRow, toColumns, diff, snapshot, target, clean, recentMonths, memberRow } = require("../members");
const { phoneDigits } = require("../../public/member-schema.js");
const { scopeWhere, outOfScope, visibleCentres, roleOf } = require("../scope");
const { requirePermission } = require("../auth");
const { hiddenFields, memberTypesOf } = require("../../public/roles.js");
const { redactMember, redactEntry } = require("../roles");

const router = express.Router();
// Users are always limited to their scope (own centre unless regional; female only for sisters' coordinators),
// whatever the request asks for.
const scopeClause = (req, params, requestedCentre = null) => scopeWhere(req.user, params, requestedCentre);

async function denied(req, reason, resource) {
  await audit.log(audit.contextFrom(req), "access.denied", { details: { resource, reason } });
}

// Loads a live member the current user may access, or sends 404 (never revealing other centres' records).
async function loadMember(req, res, client = null, lock = false) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) { res.status(404).json({ error: "Member not found." }); return null; }
  const run = client ? client.query.bind(client) : query;
  const { rows: [row] } = await run(`SELECT * FROM members WHERE id = $1 AND deleted_at IS NULL${lock ? " FOR UPDATE" : ""}`, [id]);
  const reason = row && outOfScope(req.user, { centreId: row.centre_id, gender: row.gender, role: row.role });
  if (reason) {
    await denied(req, `${reason} (member #${id})`, `member #${id}`);
    res.status(404).json({ error: "Member not found." });
    return null;
  }
  if (!row) { res.status(404).json({ error: "Member not found." }); return null; }
  return fromRow(row, await centres());
}

// Fields a search looks in. Every word typed must match one of them (or the centre name, or the phone digits).
// Details the user's role may not see are left out, so a search can't reveal them.
const SEARCHED_KEYS = ["firstName", "otherNames", "surname", "faculty", "department", "programme", "level", "position", "staffDepartment", "stateCode", "ppa", "phone", "whatsapp", "email", "unit", "stateOfOrigin", "homeChurch"];
const toColumn = (key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const searched = (user) => { const hidden = hiddenFields(user); return `concat_ws(' ', ${SEARCHED_KEYS.filter((k) => !hidden.has(k)).map(toColumn).join(", ")})`; };
const FILTERS = { role: ["Student", "Staff", "Corps member"], gender: ["Male", "Female"], status: ["New member", "Active", "Inactive", "Graduated"], isWorker: ["Yes", "No"] };
const COLUMNS = { role: "role", gender: "gender", status: "status", isWorker: "is_worker" };
const SORTS = { newest: "created_at DESC, id DESC", oldest: "created_at ASC, id ASC", name: "surname ASC, first_name ASC, id ASC" };
const like = (text) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

router.get("/", async (req, res) => {
  const params = [];
  const centreId = req.query.centreId ? Number(req.query.centreId) : null;
  const where = [`deleted_at IS NULL`, `approval = 'approved'`, scopeClause(req, params, centreId)];
  const q = String(req.query.q || "").trim().replace(/\s+/g, " ").slice(0, 100);
  // A query that looks like a phone number ("0803 123 4567") is one search term; otherwise each word is.
  const words = /^[\d\s+()-]{7,}$/.test(q) ? [q] : q.split(" ").filter(Boolean).slice(0, 6);
  const hidden = hiddenFields(req.user);
  words.forEach((word) => {
    params.push(like(word));
    const n = params.length, alternatives = [`${searched(req.user)} LIKE $${n}`, `centre_id IN (SELECT id FROM centres WHERE name LIKE $${n})`];
    const digits = phoneDigits(word).replace(/^\+?234/, "0");
    if (!hidden.has("phone") && /^\+?\d{4,}$/.test(phoneDigits(word))) { params.push(like(digits)); alternatives.push(`${NORMALISED_PHONE} LIKE $${params.length}`); }
    where.push(`(${alternatives.join(" OR ")})`);
  });
  Object.entries(FILTERS).forEach(([key, allowed]) => {
    if (hidden.has(key)) return;
    const value = String(req.query[key] || "");
    if (allowed.includes(value)) { params.push(value); where.push(`${COLUMNS[key]} = $${params.length}`); }
  });
  const order = SORTS[req.query.sort] || SORTS.newest;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const filter = where.join(" AND ");
  const [{ rows }, { rows: [count] }] = await Promise.all([
    query(`SELECT * FROM members WHERE ${filter} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params),
    query(`SELECT count(*) AS total FROM members WHERE ${filter}`, params)
  ]);
  const list = await centres();
  const total = count.total;
  const ctx = audit.contextFrom(req);
  if (q && offset === 0) await audit.log(ctx, "directory.search", { details: { query: q, results: total } });
  if (centreId && offset === 0 && req.query.logFilter === "1") await audit.log(ctx, "directory.filter", { details: { centre: list.find((c) => c.id === centreId)?.name || `centre ${centreId}` } });
  res.json({ items: rows.map((row) => redactMember(req.user, fromRow(row, list))), total });
});


router.get("/stats", async (req, res) => {
  const params = [];
  const scope = scopeClause(req, params);
  const where = `deleted_at IS NULL AND approval = 'approved' AND ${scope}`;
  const { rows: [{ pending }] } = await query(`SELECT count(*) AS pending FROM members WHERE deleted_at IS NULL AND approval = 'pending' AND ${scope}`, params);
  const { rows: pendingByCentre } = await query(`SELECT centre_id, count(*) AS n FROM members WHERE deleted_at IS NULL AND approval = 'pending' AND ${scope} GROUP BY centre_id`, params);
  const { rows: byCentre } = await query(`SELECT centre_id, count(*) AS total, CAST(SUM(role = 'Staff') AS SIGNED) AS staff, CAST(SUM(role = 'Corps member') AS SIGNED) AS corps FROM members WHERE ${where} GROUP BY centre_id`, params);
  // Running total of members at the end of each of the last six months.
  const { rows: joined } = await query(`SELECT DATE_FORMAT(date_joined, '%Y-%m') AS month, count(*) AS n FROM members WHERE ${where} GROUP BY month`, params);
  const monthly = recentMonths(6).map((month) => ({ month, total: joined.filter((r) => r.month <= month).reduce((sum, r) => sum + r.n, 0) }));
  const list = visibleCentres(req.user, await centres());
  const centreStats = list.map((c) => { const row = byCentre.find((r) => r.centre_id === c.id) || { total: 0, staff: 0, corps: 0 }; return { ...c, total: row.total, staff: row.staff, corps: row.corps, students: row.total - row.staff - row.corps, pending: Number(pendingByCentre.find((r) => r.centre_id === c.id)?.n || 0) }; });
  const sum = (key) => centreStats.reduce((n, c) => n + c[key], 0);
  const total = sum("total"), staff = sum("staff"), corps = sum("corps");
  res.json({ total, staff, corps, students: total - staff - corps, pending, centres: centreStats, monthly });
});

// The stored phone number without spaces, dashes, brackets or dots, and with +234/234 written as 0 (as phoneDigits does).
const STRIPPED_PHONE = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '(', ''), ')', ''), '.', '')";
const NORMALISED_PHONE = `CASE WHEN ${STRIPPED_PHONE} LIKE '+234%' THEN CONCAT('0', SUBSTRING(${STRIPPED_PHONE}, 5))
  WHEN ${STRIPPED_PHONE} LIKE '234%' THEN CONCAT('0', SUBSTRING(${STRIPPED_PHONE}, 4)) ELSE ${STRIPPED_PHONE} END`;

// Warns about likely duplicates before saving. Campus pastors don't see names from other centres.
router.post("/duplicates", requirePermission("members.add", "members.edit"), async (req, res) => {
  const phone = phoneDigits(req.body?.phone).replace(/^\+?234/, "0");
  const email = String(req.body?.email || "").trim().toLowerCase();
  const excludeId = Number(req.body?.excludeId) || 0;
  if (!phone && !email) return res.json({ matches: [] });
  const { rows } = await query(
    `SELECT * FROM members WHERE deleted_at IS NULL AND id <> $1 AND (
       ($2 <> '' AND ${NORMALISED_PHONE} = $2)
       OR ($3 <> '' AND lower(email) = $3)) LIMIT 5`, [excludeId, phone, email]);
  const list = await centres();
  res.json({ matches: rows.map((row) => {
    const m = fromRow(row, list);
    const reasons = [];
    if (phone && phoneDigits(m.phone).replace(/^\+?234/, "0") === phone) reasons.push("phone number");
    if (email && m.email.toLowerCase() === email) reasons.push("email");
    const visible = !outOfScope(req.user, m);
    return { name: visible ? m.name : "A member", centre: m.centre, reasons };
  }) });
});

// Registrations from the public page waiting for approval, within the user's scope.
router.get("/pending", requirePermission("registrations.approve"), async (req, res) => {
  const params = [];
  const { rows } = await query(`SELECT * FROM members WHERE deleted_at IS NULL AND approval = 'pending' AND ${scopeClause(req, params)} ORDER BY created_at, id`, params);
  const list = await centres();
  res.json({ items: rows.map((row) => redactMember(req.user, fromRow(row, list))) });
});

async function decide(req, res, decision) {
  const result = await tx(async (client) => {
    const member = await loadMember(req, res, client, true); if (!member) return null;
    if (member.approval !== "pending") { res.status(409).json({ error: `${member.name} has already been ${member.approval}.` }); return null; }
    if (decision === "approve") {
      await client.query("UPDATE members SET approval = 'approved', approved_at = NOW(3), approved_by = $1, date_joined = CURRENT_DATE, updated_at = NOW(3), updated_by = $1 WHERE id = $2", [req.user.id, member.id]);
      await audit.record(client, audit.contextFrom(req), "member.approve", { target: target(member), details: { centre: member.centre } });
    } else {
      await client.query("UPDATE members SET approval = 'rejected', deleted_at = NOW(3), deleted_by = $1 WHERE id = $2", [req.user.id, member.id]);
      const reason = String(req.body?.reason || "").trim().slice(0, 300);
      await audit.record(client, audit.contextFrom(req), "member.reject", { target: target(member), details: { centre: member.centre, ...(reason && { reason }), snapshot: snapshot(member) } });
    }
    return member;
  });
  if (result) res.json({ ok: true, name: result.name, centre: result.centre });
}
router.post("/:id/approve", requirePermission("registrations.approve"), (req, res) => decide(req, res, "approve"));
router.post("/:id/reject", requirePermission("registrations.approve"), (req, res) => decide(req, res, "reject"));

router.get("/:id", async (req, res) => {
  const member = await loadMember(req, res); if (!member) return;
  await audit.log(audit.contextFrom(req), "member.view", { target: target(member) });
  res.json(redactMember(req.user, member));
});

router.get("/:id/history", async (req, res) => {
  const member = await loadMember(req, res); if (!member) return;
  const { rows } = await query(
    `SELECT seq, ts, actor_name, actor_email, action, target_label, details FROM audit_log
      WHERE target_type = 'member' AND target_id = $1 AND action <> 'member.view' ORDER BY seq DESC LIMIT 20`, [String(member.id)]);
  res.json({ items: rows.map((row) => redactEntry(req.user, audit.rowToEntry(row))) });
});

// before: the stored member when editing. Details the user's role can't see aren't taken from the request:
// an edit keeps the stored values, and a new member starts with them blank (not required of this user).
async function cleanFor(req, res, body, before = null) {
  const list = await centres();
  const role = roleOf(req.user);
  const hidden = hiddenFields(req.user);
  const input = { ...(body || {}) };
  hidden.forEach((key) => { input[key] = before ? before[key] : ""; });
  const result = clean(input, formOptions(visibleCentres(req.user, list)));
  const data = result.data;
  const errors = Object.fromEntries(Object.entries(result.errors).filter(([key]) => before || !hidden.has(key)));
  if (role.femaleOnly && data.gender && data.gender !== "Female") errors.gender = "Sisters’ coordinators can only add or edit female members.";
  const types = memberTypesOf(role);
  if (types && data.role && !types.includes(data.role)) errors.role = `Your role can only add or edit ${types.map((t) => t.toLowerCase() + "s").join(" and ") || "no"} members.`;
  if (Object.keys(errors).length) {
    const elsewhere = list.some((c) => c.institution === body?.institution && c.name === body?.centre);
    if ((errors.institution || errors.centre) && !role.regional && elsewhere) await denied(req, `${role.label.toLowerCase()}s can only add members to their own centre`, "members");
    if (role.femaleOnly && data.gender === "Male") await denied(req, "sisters’ coordinators can only add or edit female members", "members");
    if (types && data.role && !types.includes(data.role)) await denied(req, `${role.label.toLowerCase()} accounts can't add or edit ${data.role.toLowerCase()} members`, "members");
    res.status(400).json({ error: "Some details need attention.", errors });
    return null;
  }
  return { data, centre: list.find((c) => c.institution === data.institution && c.name === data.centre) };
}

router.post("/", requirePermission("members.add"), async (req, res) => {
  const cleaned = await cleanFor(req, res, req.body); if (!cleaned) return;
  const { columns, values } = toColumns(cleaned.data, cleaned.centre.id);
  const member = await tx(async (client) => {
    const { insertId } = await client.query(
      `INSERT INTO members (${columns.join(", ")}, date_joined, created_by, updated_by) VALUES (${values.map((_, i) => `$${i + 1}`).join(", ")}, CURRENT_DATE, $${values.length + 1}, $${values.length + 1})`,
      [...values, req.user.id]);
    const created = fromRow(await memberRow(client, insertId), await centres());
    await audit.record(client, audit.contextFrom(req), "member.create", { target: target(created), details: { centre: created.centre, role: created.role } });
    return created;
  });
  res.status(201).json(redactMember(req.user, member));
});

router.put("/:id", requirePermission("members.edit"), async (req, res) => {
  const result = await tx(async (client) => {
    // Check access to this member before looking at the submitted details.
    const before = await loadMember(req, res, client, true); if (!before) return null;
    const cleaned = await cleanFor(req, res, req.body, before); if (!cleaned) return null;
    // Optimistic concurrency: refuse to overwrite someone else's newer save.
    if (req.body.updatedAt && req.body.updatedAt !== before.updatedAt) {
      res.status(409).json({ error: "Someone else updated this member while you were editing. Reload to see their changes.", code: "CONFLICT" });
      return null;
    }
    const { columns, values } = toColumns(cleaned.data, cleaned.centre.id);
    const sets = columns.map((column, i) => `${column} = $${i + 1}`);
    await client.query(
      `UPDATE members SET ${sets.join(", ")}, updated_at = NOW(3), updated_by = $${values.length + 1} WHERE id = $${values.length + 2}`,
      [...values, req.user.id, before.id]);
    const after = fromRow(await memberRow(client, before.id), await centres());
    await audit.record(client, audit.contextFrom(req), "member.update", { target: target(after), details: { changes: diff(before, after) } });
    return after;
  });
  if (result) res.json(redactMember(req.user, result));
});

router.delete("/:id", requirePermission("members.remove"), async (req, res) => {
  const removed = await tx(async (client) => {
    const member = await loadMember(req, res, client, true); if (!member) return null;
    await client.query("UPDATE members SET deleted_at = NOW(3), deleted_by = $1 WHERE id = $2", [req.user.id, member.id]);
    await audit.record(client, audit.contextFrom(req), "member.delete", { target: target(member), details: { centre: member.centre, snapshot: snapshot(member) } });
    return member;
  });
  if (removed) res.status(204).end();
});

module.exports = router;

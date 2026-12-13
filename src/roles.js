// Roles stored in the database, and hiding the member details a user's role may not see.
const { query } = require("./db");
const { hiddenFields } = require("../public/roles.js");

const list = (value) => { if (Array.isArray(value)) return value; try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed : []; } catch { return []; } };

// A roles row (or a users row joined with roles, columns prefixed role_) as an access object.
function toAccess(row, prefix = "") {
  const get = (column) => row[`${prefix}${column}`];
  return {
    code: prefix ? row.role : row.code, label: get("label"), description: get("description") ?? "",
    regional: !!get("regional"), femaleOnly: !!get("female_only"), memberTypes: list(get("member_types")),
    permissions: list(get("permissions")), hiddenFields: list(get("hidden_fields")), system: !!get("is_system")
  };
}
// Columns to add to a users query (with "JOIN roles r ON r.code = u.role") so toUser can build user.access.
const ROLE_COLUMNS = "r.label AS role_label, r.description AS role_description, r.regional AS role_regional, r.female_only AS role_female_only, r.member_types AS role_member_types, r.permissions AS role_permissions, r.hidden_fields AS role_hidden_fields, r.is_system AS role_is_system";

// Each role with its account count and, for roles that name their own centres, those centre ids.
async function listRoles(run = query) {
  const [{ rows }, { rows: links }] = await Promise.all([
    run(`SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.code) AS users FROM roles r ORDER BY r.is_system DESC, r.regional DESC, r.label`),
    run("SELECT role_code, centre_id FROM role_centres ORDER BY centre_id")
  ]);
  return rows.map((row) => ({ ...toAccess(row), users: Number(row.users), centreIds: links.filter((l) => l.role_code === row.code).map((l) => l.centre_id) }));
}
const getRole = async (code, run = query) => (await listRoles(run)).find((r) => r.code === code) || null;

// A member as this user may see it: hidden details are blanked, including summaries built from them.
function redactMember(user, member) {
  const hidden = hiddenFields(user);
  if (!hidden.size || !member) return member;
  const out = { ...member };
  hidden.forEach((key) => { if (key in out) out[key] = ""; });
  out.course = out.role === "Staff" ? out.position : out.role === "Corps member" ? out.ppa : out.programme;
  out.levelLabel = out.role === "Student" ? out.level : out.role;
  return out;
}

// An audit entry as this user may see it: before/after values and removal snapshots of hidden details are withheld.
const WITHHELD = "(hidden for your role)";
function redactEntry(user, entry) {
  const hidden = hiddenFields(user);
  const details = entry.details;
  if (!hidden.size || !details || typeof details !== "object") return entry;
  const out = { ...details };
  if (Array.isArray(out.changes)) out.changes = out.changes.map((c) => hidden.has(c.field) ? { ...c, from: WITHHELD, to: WITHHELD } : c);
  if (out.snapshot) out.snapshot = Object.fromEntries(Object.entries(out.snapshot).filter(([key]) => !hidden.has(key)));
  return { ...entry, details: out };
}

module.exports = { toAccess, ROLE_COLUMNS, listRoles, getRole, redactMember, redactEntry, WITHHELD };

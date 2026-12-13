// Which members a signed-in user may see: the centres they look after unless their role is regional, and only
// female members if their role is limited to them. Every member query and record check goes through here.
const { roleOf } = require("../public/roles.js");

// SQL condition for the user's scope, adding its values to params. A regional user may narrow it to one centre.
function scopeWhere(user, params, requestedCentre = null) {
  const role = roleOf(user), parts = [];
  if (!role.regional) {
    const ids = user.centreIds || [];
    parts.push(ids.length ? `centre_id IN (${ids.map((id) => { params.push(id); return `$${params.length}`; }).join(", ")})` : "FALSE");
  }
  // Narrowing to one centre only applies within the user's own centres; any other request is ignored.
  if (requestedCentre && visibleCentres(user, [{ id: requestedCentre }]).length) { params.push(requestedCentre); parts.push(`centre_id = $${params.length}`); }
  if (role.femaleOnly) parts.push("gender = 'Female'");
  return parts.length ? parts.join(" AND ") : "TRUE";
}

// Why a member is outside the user's scope ("" if it's inside). member: {centreId, gender}.
function outOfScope(user, member) {
  const role = roleOf(user);
  if (!role.regional && !(user.centreIds || []).includes(member.centreId)) return `${role.label.toLowerCase()} accounts can only open members of the centres they look after`;
  if (role.femaleOnly && member.gender !== "Female") return "sisters’ coordinators can only open female members";
  return "";
}

const visibleCentres = (user, list) => roleOf(user).regional ? list : list.filter((c) => (user.centreIds || []).includes(c.id));

module.exports = { scopeWhere, outOfScope, visibleCentres, roleOf };

// Role-based access rules, shared by the browser (window.Roles) and the server (require).
// Roles themselves live in the database (see migrations/008_roles.sql); a signed-in user carries their
// role's settings as user.access = {code, label, regional, femaleOnly, permissions, hiddenFields, system}.
//   regional: sees every fellowship centre (otherwise only their own centre)
//   femaleOnly: sees and manages female members only
//   memberTypes: the member types it sees (Student, Staff, Corps member); empty means all of them
//   permissions: what they may do beyond viewing members in their scope
//   hiddenFields: member details they may not see (e.g. "dob")
(function (root, factory) {
  const roles = factory();
  if (typeof module === "object" && module.exports) module.exports = roles;
  else root.Roles = roles;
})(typeof self !== "undefined" ? self : this, () => {
  const SUPER = "super_admin";
  const PERMISSIONS = [
    {key: "members.add", label: "Add members", group: "Members"},
    {key: "members.edit", label: "Edit member details", group: "Members"},
    {key: "members.remove", label: "Remove members", group: "Members"},
    {key: "registrations.approve", label: "Approve or reject online registrations", group: "Members"},
    {key: "reports.export", label: "Download reports (CSV)", group: "Members"},
    {key: "centres.map", label: "Set the Google Maps location of their centres", group: "Members"},
    {key: "centres.manage", label: "Add, rename and remove fellowship centres", group: "Administration"},
    {key: "users.manage", label: "Create user accounts and assign roles", group: "Administration"},
    {key: "audit.view", label: "View and export the audit log", group: "Administration"},
    {key: "roles.manage", label: "Define roles and what they can see", group: "Administration", superOnly: true}
  ];
  // Permissions a role editor may grant (defining roles stays with the super admin).
  const GRANTABLE = PERMISSIONS.filter((p) => !p.superOnly).map((p) => p.key);
  // Member details every role sees: who the member is, where they belong and their status.
  const CORE_FIELDS = ["firstName", "surname", "otherNames", "gender", "institution", "centre", "role", "status"];
  const hideable = (fields) => fields.filter((f) => f.key && f.type !== "checkbox" && !CORE_FIELDS.includes(f.key));

  const NO_ACCESS = {code: "", label: "No role", regional: false, femaleOnly: false, memberTypes: [], permissions: [], hiddenFields: [], system: false};
  const roleOf = (user) => (user && user.access) || NO_ACCESS;
  const MEMBER_TYPES = ["Student", "Staff", "Corps member"];
  // The member types a role is limited to, or null if it sees every type.
  const memberTypesOf = (role) => { const t = (role && role.memberTypes || []).filter((x) => MEMBER_TYPES.includes(x)); return t.length && t.length < MEMBER_TYPES.length ? t : null; };
  const isSuper = (user) => roleOf(user).code === SUPER;
  // The super admin always has every permission, including ones added after their role was saved.
  const can = (user, permission) => isSuper(user) || roleOf(user).permissions.includes(permission);
  const hiddenFields = (user) => new Set(isSuper(user) ? [] : roleOf(user).hiddenFields);
  // Roles tied to one fellowship centre must have a centre chosen for them.
  const needsCentre = (role) => !!role && !role.regional;

  // Whether someone may give this role to an account (or change an account that has it). Nobody can hand
  // out more than they have: the role's permissions, centres, members and visible details must all fit
  // inside the assigner's own. Only the super admin assigns the super admin role.
  function canAssign(user, role) {
    if (!role || !can(user, "users.manage")) return false;
    if (isSuper(user)) return true;
    if (role.code === SUPER || role.system) return false;
    const mine = roleOf(user), hidden = hiddenFields(user);
    return role.permissions.every((p) => mine.permissions.includes(p))
      && (mine.regional || !role.regional)
      && (!mine.femaleOnly || role.femaleOnly)
      && (!memberTypesOf(mine) || (memberTypesOf(role) || MEMBER_TYPES).every((t) => memberTypesOf(mine).includes(t)))
      && [...hidden].every((key) => role.hiddenFields.includes(key));
  }
  return {SUPER, MEMBER_TYPES, memberTypesOf, PERMISSIONS, GRANTABLE, CORE_FIELDS, hideable, roleOf, isSuper, can, hiddenFields, needsCentre, canAssign};
});

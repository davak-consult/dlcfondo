const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers");
const audit = require("../src/audit");

let admin, adeyemiPastor;
before(async () => {
  await h.resetDatabase();
  await h.createUser({ email: "admin@dlcf.test", name: "Regional Admin" });
  await h.createUser({ email: "adeyemi@dlcf.test", name: "Adeyemi Pastor", role: "campus_pastor", centreId: 1 });
  admin = await h.signedIn("admin@dlcf.test");
  adeyemiPastor = await h.signedIn("adeyemi@dlcf.test");
});
after(() => h.pool.end());

describe("security basics", () => {
  test("security headers are set", async () => {
    const res = await h.request(h.app).get("/");
    assert.match(res.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.match(res.headers["content-security-policy"], /script-src 'self'/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["x-powered-by"], undefined);
  });
  test("API requires sign-in", async () => {
    assert.equal((await h.request(h.app).get("/api/members")).status, 401);
  });
  test("mutations without the anti-CSRF header are blocked", async () => {
    const res = await admin.raw.post("/api/members").send(h.validMember());
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "CSRF");
  });
  test("mutations from another origin are blocked", async () => {
    const res = await admin.post("/api/members").set("Origin", "https://evil.example").send(h.validMember());
    assert.equal(res.status, 403);
  });
  test("session cookie is httpOnly and SameSite=Strict", async () => {
    const res = await h.client().post("/api/auth/login").send({ email: "admin@dlcf.test", password: h.PASSWORD });
    const cookie = res.headers["set-cookie"].join(";");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
  });
  test("malformed JSON gets a clean 400", async () => {
    const res = await admin.post("/api/members").set("Content-Type", "application/json").send("{bad");
    assert.equal(res.status, 400);
    assert.doesNotMatch(JSON.stringify(res.body), /SyntaxError|at /);
  });
});

describe("sign-in", () => {
  test("wrong password and unknown email give the same message and are audited", async () => {
    const a = await h.client().post("/api/auth/login").send({ email: "admin@dlcf.test", password: "nope-nope-nope" });
    const b = await h.client().post("/api/auth/login").send({ email: "ghost@dlcf.test", password: "nope-nope-nope" });
    assert.equal(a.status, 401); assert.equal(b.status, 401);
    assert.equal(a.body.error, b.body.error);
    const last = await h.lastAudit();
    assert.equal(last.action, "auth.login_failed");
    assert.equal(last.details.reason, "no account with this email");
  });
  test("account locks after 5 failures and the lock is audited", async () => {
    await h.createUser({ email: "lockme@dlcf.test" });
    for (let i = 0; i < 5; i++) await h.client().post("/api/auth/login").send({ email: "lockme@dlcf.test", password: "wrong-password-x" });
    const res = await h.client().post("/api/auth/login").send({ email: "lockme@dlcf.test", password: h.PASSWORD });
    assert.equal(res.status, 423);
    assert.ok((await h.auditActions()).includes("auth.locked"));
  });
  test("temporary password forces a change before anything else", async () => {
    await h.createUser({ email: "new@dlcf.test", mustChange: true });
    const c = await h.signedIn("new@dlcf.test");
    assert.equal((await c.get("/api/members")).status, 403);
    assert.equal((await c.post("/api/auth/password").send({ currentPassword: h.PASSWORD, newPassword: "short" })).status, 400);
    assert.equal((await c.post("/api/auth/password").send({ currentPassword: h.PASSWORD, newPassword: "new-password-123" })).status, 400, "contains email name");
    assert.equal((await c.post("/api/auth/password").send({ currentPassword: h.PASSWORD, newPassword: "Blessed-Assurance-7" })).status, 200);
    assert.equal((await c.get("/api/members")).status, 200);
  });
  test("logout ends the session", async () => {
    const c = await h.signedIn("admin@dlcf.test");
    assert.equal((await c.post("/api/auth/logout")).status, 204);
    assert.equal((await c.get("/api/auth/me")).status, 401);
  });
});

describe("members", () => {
  let memberId, updatedAt;
  test("validation errors come back per field", async () => {
    const res = await admin.post("/api/members").send(h.validMember({ phone: "123", firstName: "", level: "900 level" }));
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.phone && res.body.errors.firstName && res.body.errors.level);
  });
  test("create is saved with an audit entry in the same transaction", async () => {
    const res = await admin.post("/api/members").send(h.validMember({ unknownField: "x", position: "should be dropped" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.centre, "UNIMED Centre");
    assert.equal(res.body.phone, "0803 123 4567");
    assert.equal(res.body.position, "", "hidden staff field is cleared");
    assert.equal(res.body.unknownField, undefined);
    memberId = res.body.id; updatedAt = res.body.updatedAt;
    const last = await h.lastAudit();
    assert.equal(last.action, "member.create");
    assert.equal(last.target_id, String(memberId));
  });
  test("only workers have a unit: required for workers, cleared for non-workers", async () => {
    const res = await admin.post("/api/members").send(h.validMember({ isWorker: "Yes", phone: "08030000020" }));
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.unit);
    assert.ok((await admin.post("/api/members").send(h.validMember({ isWorker: "", phone: "08030000021" }))).body.errors.isWorker);
    const ok = await admin.post("/api/members").send(h.validMember({ isWorker: "No", unit: "Choir", leadership: "Unit leader", phone: "08030000022", firstName: "Nonworker" }));
    assert.equal(ok.status, 201);
    assert.deepEqual([ok.body.unit, ok.body.leadership], ["", ""]);
  });
  test("students must give their faculty, department, level and campus address; everyone a home address", async () => {
    const res = await admin.post("/api/members").send(h.validMember({ faculty: "", department: "", level: "", residence: "", homeAddress: "", phone: "08030000023" }));
    assert.equal(res.status, 400);
    assert.deepEqual(["faculty", "department", "level", "residence", "homeAddress"].filter((k) => res.body.errors[k]), ["faculty", "department", "level", "residence", "homeAddress"]);
    const staff = await admin.post("/api/members").send(h.validMember({ role: "Staff", staffCategory: "Academic", staffDepartment: "Physics", position: "Lecturer II", residence: "", phone: "08030000024", firstName: "Staffer" }));
    assert.equal(staff.status, 201, JSON.stringify(staff.body));
  });
  test("matric number, staff ID and date joined aren't collected; date joined is the day added", async () => {
    const res = await admin.post("/api/members").send(h.validMember({ matricNo: "ACE/123", staffId: "S-9", dateJoined: "2020-01-01", phone: "08030000025", firstName: "Dated" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.matricNo, undefined);
    const { rows: [row] } = await h.pool.query("SELECT matric_no, staff_id, DATE_FORMAT(date_joined, '%Y-%m-%d') AS joined, DATE_FORMAT(UTC_DATE(), '%Y-%m-%d') AS today FROM members WHERE id = $1", [res.body.id]);
    assert.deepEqual([row.matric_no, row.staff_id, row.joined], ["", "", row.today]);
  });
  test("viewing a profile is audited", async () => {
    await admin.get(`/api/members/${memberId}`).expect(200);
    assert.equal((await h.lastAudit()).action, "member.view");
  });
  test("update records a field-level diff", async () => {
    const res = await admin.put(`/api/members/${memberId}`).send({ ...h.validMember({ status: "Active", isWorker: "Yes", unit: "Choir" }), updatedAt });
    assert.equal(res.status, 200);
    const last = await h.lastAudit();
    assert.equal(last.action, "member.update");
    assert.deepEqual(last.details.changes.map((c) => [c.field, c.from, c.to]), [["status", "New member", "Active"], ["isWorker", "No", "Yes"], ["unit", "", "Choir"]]);
  });
  test("a stale edit is refused instead of overwriting newer changes", async () => {
    const res = await admin.put(`/api/members/${memberId}`).send({ ...h.validMember(), updatedAt });
    assert.equal(res.status, 409);
  });
  test("search is audited and finds by phone", async () => {
    const res = await admin.get("/api/members?q=0803 123");
    assert.equal(res.body.total, 1);
    assert.equal((await h.lastAudit()).action, "directory.search");
  });
  test("duplicate check finds same phone", async () => {
    const res = await admin.post("/api/members/duplicates").send({ phone: "+2348031234567" });
    assert.equal(res.body.matches.length, 1);
    assert.deepEqual(res.body.matches[0].reasons, ["phone number"]);
  });
  test("CSV export neutralises spreadsheet formulas and is audited", async () => {
    await admin.post("/api/members").send(h.validMember({ firstName: "=HYPERLINK(\"x\")", phone: "08039998888" }));
    const res = await admin.get("/api/reports/members.csv");
    assert.equal(res.status, 200);
    assert.match(res.text, /"'=HYPERLINK\(""x""\)"/);
    assert.equal((await h.lastAudit()).action, "export.csv");
  });
  test("delete is soft, hides the member and stores a snapshot", async () => {
    assert.equal((await admin.delete(`/api/members/${memberId}`)).status, 204);
    assert.equal((await admin.get(`/api/members/${memberId}`)).status, 404);
    const last = audit.rowToEntry((await h.pool.query("SELECT * FROM audit_log WHERE action = 'member.delete'")).rows[0]);
    assert.equal(last.details.snapshot.firstName, "Adaeze");
    const { rows: [row] } = await h.pool.query("SELECT deleted_at FROM members WHERE id = $1", [memberId]);
    assert.ok(row.deleted_at);
  });
});

describe("campus pastor scope", () => {
  let otherCentreMember;
  before(async () => {
    otherCentreMember = (await admin.post("/api/members").send(h.validMember({ phone: "08030000001" }))).body.id;
    await admin.post("/api/members").send(h.validMember({ institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre", phone: "08030000002", firstName: "Tola" }));
  });
  test("only sees their own centre", async () => {
    const res = await adeyemiPastor.get("/api/members?centreId=2");
    assert.ok(res.body.items.length >= 1);
    assert.ok(res.body.items.every((m) => m.centre === "Adeyemi Centre"));
    const stats = await adeyemiPastor.get("/api/members/stats");
    assert.deepEqual(stats.body.centres.map((c) => c.name), ["Adeyemi Centre"]);
  });
  test("opening another centre's member is a 404 and is audited", async () => {
    assert.equal((await adeyemiPastor.get(`/api/members/${otherCentreMember}`)).status, 404);
    assert.equal((await h.lastAudit()).action, "access.denied");
  });
  test("can't add a member to another centre", async () => {
    const res = await adeyemiPastor.post("/api/members").send(h.validMember({ phone: "08030000003" }));
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.institution);
    assert.equal((await h.lastAudit()).action, "access.denied");
  });
  test("can't open users or audit areas", async () => {
    assert.equal((await adeyemiPastor.get("/api/users")).status, 403);
    assert.equal((await adeyemiPastor.get("/api/audit")).status, 403);
    assert.equal((await h.lastAudit()).action, "access.denied");
  });
});

describe("user management", () => {
  let pastorId, tempPassword;
  test("admin creates a campus pastor with a one-time password", async () => {
    const res = await admin.post("/api/users").send({ email: "wesley@dlcf.test", fullName: "Wesley Pastor", role: "campus_pastor", centreIds: [3] });
    assert.equal(res.status, 201);
    assert.match(res.body.temporaryPassword, /^\w{4}-\w{5}-\w{5}$/);
    pastorId = res.body.user.id; tempPassword = res.body.temporaryPassword;
  });
  test("campus pastor without a centre is rejected", async () => {
    const res = await admin.post("/api/users").send({ email: "x@dlcf.test", fullName: "X", role: "campus_pastor" });
    assert.equal(res.status, 400);
  });
  test("deactivating signs the user out everywhere", async () => {
    const pastor = await h.signedIn("wesley@dlcf.test", tempPassword);
    assert.equal((await admin.patch(`/api/users/${pastorId}`).send({ isActive: false })).status, 200);
    assert.equal((await pastor.get("/api/auth/me")).status, 401);
    assert.equal((await h.client().post("/api/auth/login").send({ email: "wesley@dlcf.test", password: tempPassword })).status, 401);
    const last = audit.rowToEntry((await h.pool.query("SELECT * FROM audit_log WHERE action = 'user.update' ORDER BY seq DESC LIMIT 1")).rows[0]);
    assert.equal(last.target_id, pastorId);
    assert.deepEqual(last.details.changes, [{ label: "Status", from: "Active", to: "Deactivated" }]);
  });
  test("admin can't deactivate themselves", async () => {
    const me = (await admin.get("/api/auth/me")).body.user;
    assert.equal((await admin.patch(`/api/users/${me.id}`).send({ isActive: false })).status, 400);
  });
  test("password reset issues a new one-time password", async () => {
    await admin.patch(`/api/users/${pastorId}`).send({ isActive: true });
    const res = await admin.post(`/api/users/${pastorId}/reset-password`);
    assert.equal(res.status, 200);
    const c = await h.signedIn("wesley@dlcf.test", res.body.temporaryPassword);
    assert.equal((await c.get("/api/auth/me")).body.user.mustChangePassword, true);
  });
});

describe("fellowship centres", () => {
  let roadCentre, roadPastor;
  test("admin adds a centre under an institution; duplicates are refused", async () => {
    const res = await admin.post("/api/centres").send({ institutionId: 1, name: "  FUTA  Road Centre " });
    assert.equal(res.status, 201);
    roadCentre = res.body.centre;
    assert.equal(roadCentre.name, "FUTA Road Centre");
    assert.equal(roadCentre.institution, "Adeyemi Federal University of Education");
    assert.equal((await h.lastAudit()).action, "centre.create");
    const dupe = await admin.post("/api/centres").send({ institutionId: 1, name: "futa road centre" });
    assert.equal(dupe.status, 400);
    assert.ok(dupe.body.errors.name);
    assert.equal((await admin.post("/api/centres").send({ institutionId: 99, name: "Nowhere" })).body.errors.institutionId, "Choose an institution.");
  });
  test("the same name is allowed under a different institution", async () => {
    assert.equal((await admin.post("/api/centres").send({ institutionId: 2, name: "FUTA Road Centre" })).status, 201);
  });
  test("lists institutions with their centres and counts", async () => {
    const res = await admin.get("/api/centres");
    assert.deepEqual(res.body.institutions.map((i) => i.shortName), ["Adeyemi", "UNIMED", "Wesley", "Corpers"]);
    const adeyemi = res.body.centres.filter((c) => c.institutionId === 1).map((c) => c.name);
    assert.deepEqual(adeyemi, ["Adeyemi Centre", "FUTA Road Centre"]);
    assert.ok(res.body.centres.find((c) => c.name === "Adeyemi Centre").pastors >= 1);
  });
  test("members go to the chosen centre, which must belong to the institution", async () => {
    const wrong = await admin.post("/api/members").send(h.validMember({ institution: "Wesley University", centre: "FUTA Road Centre", phone: "08030000010" }));
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.errors.centre, /under this institution/);
    const res = await admin.post("/api/members").send(h.validMember({ institution: "Adeyemi Federal University of Education", centre: "FUTA Road Centre", phone: "08030000011", firstName: "Bisi" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.centreId, roadCentre.id);
    assert.equal(res.body.centre, "FUTA Road Centre");
  });
  test("a pastor of the new centre sees only that centre, not the rest of the institution", async () => {
    await h.createUser({ email: "road@dlcf.test", name: "Road Pastor", role: "campus_pastor", centreId: roadCentre.id });
    roadPastor = await h.signedIn("road@dlcf.test");
    const mine = await roadPastor.get("/api/members");
    assert.ok(mine.body.items.length >= 1);
    assert.ok(mine.body.items.every((m) => m.centre === "FUTA Road Centre"));
    assert.ok((await adeyemiPastor.get("/api/members")).body.items.every((m) => m.centre === "Adeyemi Centre"));
    const other = await roadPastor.post("/api/members").send(h.validMember({ institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre", phone: "08030000012" }));
    assert.equal(other.status, 400);
    assert.equal((await h.lastAudit()).action, "access.denied");
  });
  test("moving a member to another centre is recorded as a change", async () => {
    const { body: [member] } = { body: (await admin.get("/api/members?q=Bisi")).body.items };
    const res = await admin.put(`/api/members/${member.id}`).send({ ...member, centre: "Adeyemi Centre" });
    assert.equal(res.status, 200);
    assert.equal(res.body.centre, "Adeyemi Centre");
    assert.deepEqual((await h.lastAudit()).details.changes.map((c) => [c.field, c.from, c.to]), [["centre", "FUTA Road Centre", "Adeyemi Centre"]]);
  });
  test("renaming is audited; removing is refused while anyone is assigned", async () => {
    assert.equal((await admin.patch(`/api/centres/${roadCentre.id}`).send({ name: "FUTA Road" })).body.centre.name, "FUTA Road");
    assert.equal((await h.lastAudit()).action, "centre.update");
    const blocked = await admin.delete(`/api/centres/${roadCentre.id}`);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /has 1 user account/);
  });
  test("an unused centre can be removed", async () => {
    const { body: { centre } } = await admin.post("/api/centres").send({ institutionId: 3, name: "Temporary" });
    assert.equal((await admin.delete(`/api/centres/${centre.id}`)).status, 204);
    assert.equal((await h.lastAudit()).action, "centre.delete");
    assert.ok(!(await admin.get("/api/centres")).body.centres.some((c) => c.id === centre.id));
  });
  test("a centre can have a Google Maps location, shown publicly as directions", async () => {
    const link = "https://maps.app.goo.gl/7MtV2N8UwVomzgkK9";
    const res = await admin.patch(`/api/centres/${roadCentre.id}`).send({ mapUrl: link });
    assert.equal(res.status, 200);
    assert.equal(res.body.centre.mapUrl, link);
    assert.equal(res.body.centre.name, "FUTA Road", "the name is kept when only the location is sent");
    const entry = await h.lastAudit();
    assert.deepEqual([entry.details.mapFrom, entry.details.mapTo], ["", link]);
    const { body } = await h.client().get("/api/public/centres");
    assert.equal(body.maps["Adeyemi Federal University of Education"]["FUTA Road"], link);
    for (const bad of ["http://maps.app.goo.gl/x", "https://evil.example/maps", "https://goo.gl/other", "https://www.google.com/search?q=x", "javascript:alert(1)"]) {
      const refused = await admin.patch(`/api/centres/${roadCentre.id}`).send({ mapUrl: bad });
      assert.equal(refused.status, 400, bad);
      assert.ok(refused.body.errors.mapUrl, bad);
    }
    for (const good of ["https://www.google.com/maps/place/Ondo", "https://maps.google.com/?q=7.09,4.83", "https://maps.app.goo.gl/m94qhq7yGo2iB7er7?g_st=aw"]) {
      assert.equal((await admin.patch(`/api/centres/${roadCentre.id}`).send({ mapUrl: good })).status, 200, good);
    }
    assert.equal((await admin.patch(`/api/centres/${roadCentre.id}`).send({ mapUrl: "" })).body.centre.mapUrl, "");
    assert.ok(!(await h.client().get("/api/public/centres")).body.maps["Adeyemi Federal University of Education"]);
  });
  test("pastors can't manage centres", async () => {
    assert.equal((await roadPastor.get("/api/centres")).status, 403);
    assert.equal((await adeyemiPastor.post("/api/centres").send({ institutionId: 1, name: "Mine" })).status, 403);
  });
});

describe("corpers fellowship", () => {
  const corper = (overrides = {}) => h.validMember({ institution: "Corpers Fellowship", centre: "Corpers Fellowship Centre", role: "Corps member", stateCode: "OD/25B/1234", ppa: "St. Peter's Grammar School, Akure", lodgeAddress: "Corpers Lodge, Oke Aro", phone: "08090000001", firstName: "Chidi", ...overrides });
  test("is listed like an institution, offering only the corps member type", async () => {
    const { body } = await h.client().get("/api/public/centres");
    assert.deepEqual(body.centres["Corpers Fellowship"], ["Corpers Fellowship Centre"]);
    assert.equal(body.kinds["Corpers Fellowship"], "corpers");
    assert.equal(body.kinds["Wesley University"], "campus");
  });
  test("corps members give state code, PPA and lodge address, not student details", async () => {
    const res = await admin.post("/api/members").send(corper({ faculty: "Ignored", residence: "Ignored" }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual([res.body.role, res.body.stateCode, res.body.faculty, res.body.residence, res.body.levelLabel, res.body.course], ["Corps member", "OD/25B/1234", "", "", "Corps member", "St. Peter's Grammar School, Akure"]);
    const missing = await admin.post("/api/members").send(corper({ stateCode: "", ppa: "", lodgeAddress: "", phone: "08090000002" }));
    assert.deepEqual(["stateCode", "ppa", "lodgeAddress"].filter((k) => missing.body.errors[k]), ["stateCode", "ppa", "lodgeAddress"]);
    assert.ok((await admin.post("/api/members").send(corper({ stateCode: "12345", phone: "08090000003" }))).body.errors.stateCode);
  });
  test("member type must suit the institution", async () => {
    assert.ok((await admin.post("/api/members").send(corper({ role: "Student", phone: "08090000004" }))).body.errors.role);
    assert.ok((await admin.post("/api/members").send(h.validMember({ role: "Corps member", phone: "08090000005" }))).body.errors.role);
  });
  test("stats count corps members separately from students", async () => {
    const stats = (await admin.get("/api/members/stats")).body;
    assert.ok(stats.corps >= 1);
    assert.equal(stats.students + stats.staff + stats.corps, stats.total);
  });
  test("corps members can register online", async () => {
    const res = await h.client().post("/api/public/register").send({ ...corper({ phone: "08090000006", firstName: "Ngozi" }), consent: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.institution, "Corpers Fellowship");
  });
});

describe("member search", () => {
  before(async () => {
    await admin.post("/api/members").send(h.validMember({ firstName: "Searchable", surname: "Okonkwo", gender: "Male", department: "Chemistry", phone: "0815 777 1234", level: "400 level" }));
    await admin.post("/api/members").send(h.validMember({ firstName: "Zainab", surname: "Okonkwo", gender: "Female", department: "Physics", phone: "08157772222", isWorker: "Yes", unit: "Choir" }));
  });
  const names = async (query) => (await admin.get(`/api/members?limit=200&${query}`)).body.items.map((m) => m.firstName).sort();
  test("every word must match, in any field", async () => {
    assert.deepEqual(await names("q=okonkwo chem"), ["Searchable"]);
    assert.deepEqual(await names("q=okonkwo"), ["Searchable", "Zainab"]);
    assert.deepEqual(await names("q=choir zainab"), ["Zainab"]);
  });
  test("phone numbers match however they're typed", async () => {
    for (const q of ["08157771234", "0815 777 1234", "+2348157771234", "7771234"]) assert.deepEqual(await names(`q=${encodeURIComponent(q)}`), ["Searchable"], q);
  });
  test("searches the centre name", async () => {
    assert.ok((await names("q=UNIMED okonkwo")).length === 2);
  });
  test("filters by type, gender, worker and status; sorts by name", async () => {
    assert.deepEqual(await names("q=okonkwo&gender=Female"), ["Zainab"]);
    assert.deepEqual(await names("q=okonkwo&isWorker=Yes"), ["Zainab"]);
    assert.deepEqual(await names("q=okonkwo&role=Staff"), []);
    assert.deepEqual(await names("q=okonkwo&gender=Nonsense"), ["Searchable", "Zainab"], "unknown filter values are ignored");
    const sorted = (await admin.get("/api/members?limit=200&sort=name")).body.items.map((m) => m.surname);
    assert.deepEqual(sorted, [...sorted].sort((a, b) => a.localeCompare(b)));
  });
  test("pages with limit and offset", async () => {
    const all = (await admin.get("/api/members?limit=200&sort=name")).body;
    const page2 = (await admin.get("/api/members?limit=2&offset=2&sort=name")).body;
    assert.equal(page2.total, all.total);
    assert.deepEqual(page2.items.map((m) => m.id), all.items.slice(2, 4).map((m) => m.id));
  });
  test("search wildcards are treated as text", async () => {
    assert.deepEqual(await names("q=%25"), []);
  });
});

describe("sisters' coordinators", () => {
  let centreSister, regionalSister, brotherId, sisterId, otherSisterId;
  const adeyemi = { institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre" };
  before(async () => {
    const created = await admin.post("/api/users").send({ fullName: "Adeyemi Sisters", email: "sisters-adeyemi@dlcf.test", role: "centre_sister", centreIds: [1] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await admin.post("/api/users").send({ fullName: "No Centre", email: "nocentre@dlcf.test", role: "centre_sister" })).body.errors.centreIds, "Choose at least one fellowship centre this person looks after.");
    const regional = await admin.post("/api/users").send({ fullName: "Region Sisters", email: "sisters-region@dlcf.test", role: "regional_sister", centreIds: [2] });
    assert.deepEqual(regional.body.user.centreIds, [], "a role covering every centre keeps no centre list");
    await h.pool.query("UPDATE users SET must_change_password = FALSE, password_hash = $1 WHERE email IN ('sisters-adeyemi@dlcf.test', 'sisters-region@dlcf.test')", [(await h.pool.query("SELECT password_hash FROM users WHERE email = 'admin@dlcf.test'")).rows[0].password_hash]);
    centreSister = await h.signedIn("sisters-adeyemi@dlcf.test");
    regionalSister = await h.signedIn("sisters-region@dlcf.test");
    brotherId = (await admin.post("/api/members").send(h.validMember({ ...adeyemi, gender: "Male", firstName: "Brother", phone: "08011110001" }))).body.id;
    sisterId = (await admin.post("/api/members").send(h.validMember({ ...adeyemi, firstName: "Sister", phone: "08011110002" }))).body.id;
    otherSisterId = (await admin.post("/api/members").send(h.validMember({ firstName: "Unimedsister", phone: "08011110003" }))).body.id;
  });
  test("a centre sisters' coordinator sees only female members of her centre", async () => {
    const items = (await centreSister.get("/api/members?limit=200")).body.items;
    assert.ok(items.some((m) => m.id === sisterId));
    assert.ok(items.every((m) => m.gender === "Female" && m.centre === "Adeyemi Centre"));
    const stats = (await centreSister.get("/api/members/stats")).body;
    assert.equal(stats.total, items.length);
    assert.deepEqual(stats.centres.map((c) => c.name), ["Adeyemi Centre"]);
  });
  test("a regional sisters' coordinator sees female members of every centre", async () => {
    const items = (await regionalSister.get("/api/members?limit=200")).body.items;
    assert.ok(items.some((m) => m.id === sisterId) && items.some((m) => m.id === otherSisterId));
    assert.ok(items.every((m) => m.gender === "Female"));
    assert.ok((await regionalSister.get("/api/members?centreId=1")).body.items.every((m) => m.centre === "Adeyemi Centre"));
    assert.ok((await regionalSister.get("/api/members/stats")).body.centres.length > 1);
  });
  test("opening a male member is refused and audited", async () => {
    assert.equal((await centreSister.get(`/api/members/${brotherId}`)).status, 404);
    const entry = await h.lastAudit();
    assert.equal(entry.action, "access.denied");
    assert.equal(entry.actor_role, "Centre sisters’ coordinator");
    assert.equal((await regionalSister.get(`/api/members/${brotherId}`)).status, 404);
    assert.equal((await regionalSister.put(`/api/members/${brotherId}`).send(h.validMember({ ...adeyemi, gender: "Male" }))).status, 404);
  });
  test("they can add and edit female members only", async () => {
    const male = await centreSister.post("/api/members").send(h.validMember({ ...adeyemi, gender: "Male", phone: "08011110004" }));
    assert.equal(male.status, 400);
    assert.ok(male.body.errors.gender);
    assert.equal((await h.lastAudit()).action, "access.denied");
    const female = await centreSister.post("/api/members").send(h.validMember({ ...adeyemi, firstName: "Added", phone: "08011110005" }));
    assert.equal(female.status, 201);
    assert.ok((await centreSister.post("/api/members").send(h.validMember({ phone: "08011110006" }))).body.errors.centre, "not another centre");
    const member = (await centreSister.get(`/api/members/${sisterId}`)).body;
    assert.ok((await centreSister.put(`/api/members/${sisterId}`).send({ ...member, gender: "Male" })).body.errors.gender);
  });
  test("they approve female registrations only", async () => {
    const visitor = h.client();
    await visitor.post("/api/public/register").send({ ...h.validMember({ ...adeyemi, gender: "Male", firstName: "Regbrother", phone: "08011110007" }), consent: true });
    const brother = Number((await h.lastAudit()).target_id);
    await visitor.post("/api/public/register").send({ ...h.validMember({ ...adeyemi, firstName: "Regsister", phone: "08011110008" }), consent: true });
    const sister = Number((await h.lastAudit()).target_id);
    const pending = (await centreSister.get("/api/members/pending")).body.items.map((m) => m.id);
    assert.ok(pending.includes(sister) && !pending.includes(brother));
    assert.equal((await centreSister.post(`/api/members/${brother}/approve`)).status, 404);
    assert.equal((await centreSister.post(`/api/members/${sister}/approve`)).status, 200);
    assert.ok((await adeyemiPastor.get("/api/members/pending")).body.items.some((m) => m.id === brother), "the pastor still sees the brother");
  });
  test("reports contain female members only", async () => {
    const csv = (await regionalSister.get("/api/reports/members.csv")).text;
    assert.match(csv, /Unimedsister/);
    assert.doesNotMatch(csv, /Brother/);
  });
  test("they can't manage users, centres or the audit log", async () => {
    for (const path of ["/api/users", "/api/audit", "/api/centres"]) assert.equal((await regionalSister.get(path)).status, 403, path);
  });
});

describe("public registration and approval", () => {
  const visitor = () => h.client();
  const registration = (overrides = {}) => ({ ...h.validMember({ institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre", firstName: "Femi", surname: "Ojo", phone: "08070000001" }), consent: true, ...overrides });
  let pendingId;
  test("anyone can list institutions and centres", async () => {
    const res = await visitor().get("/api/public/centres");
    assert.equal(res.status, 200);
    assert.ok(res.body.centres["Adeyemi Federal University of Education"].includes("Adeyemi Centre"));
  });
  test("the landing page links to registration and the dashboard sign-in", async () => {
    const res = await h.request(h.app).get("/");
    assert.equal(res.status, 200);
    assert.match(res.text, /href="\/register"/);
    assert.match(res.text, /href="\/dashboard"/);
    assert.match((await h.request(h.app).get("/dashboard")).text, /app\.js/);
  });
  test("the registration page is served without signing in", async () => {
    const res = await h.request(h.app).get("/register");
    assert.equal(res.status, 200);
    assert.match(res.text, /register\.js/);
  });
  test("pages link fingerprinted scripts and styles so updates are never mixed with cached files", async () => {
    for (const path of ["/", "/dashboard", "/register"]) {
      const res = await h.request(h.app).get(path);
      assert.equal(res.headers["cache-control"], "no-cache");
      const assets = [...res.text.matchAll(/(?:src|href)="\.\/([\w./-]+\.(?:js|css))(\?v=[0-9a-f]{12})?"/g)];
      assert.ok(assets.length >= 2, path);
      assert.ok(assets.every((m) => m[2]), `${path}: every local asset is fingerprinted`);
      const asset = await h.request(h.app).get(`/${assets[0][1]}${assets[0][2]}`);
      assert.equal(asset.status, 200);
      assert.match(asset.headers["cache-control"], /immutable/);
    }
  });
  test("public pages are ready for search engines and link previews; private ones are kept out", async () => {
    const app = h.request(h.app);
    for (const [path, canonical] of [["/", "https://dlcfondo.org.ng/"], ["/register", "https://dlcfondo.org.ng/register"]]) {
      const page = (await app.get(path)).text;
      assert.match(page, new RegExp(`<link rel="canonical" href="${canonical}">`), path);
      assert.match(page, /<meta property="og:image" content="https:\/\/dlcfondo\.org\.ng\/images\/share\.jpg">/, path);
      assert.match(page, /<meta name="twitter:card" content="summary_large_image">/, path);
      assert.doesNotMatch(page, /noindex/, path);
    }
    const home = (await app.get("/")).text;
    const data = JSON.parse(home.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
    assert.equal(data["@graph"].find((n) => n["@type"] === "Organization").name, "Deeper Life Campus Fellowship, Ondo Region");
    const dashboard = await app.get("/dashboard");
    assert.equal(dashboard.headers["x-robots-tag"], "noindex, nofollow");
    assert.match(dashboard.text, /<meta name="robots" content="noindex, nofollow">/);
    assert.equal((await app.get("/api/public/centres")).headers["x-robots-tag"], "noindex, nofollow");
    for (const [from, to] of [["/home.html", "/"], ["/register.html", "/register"], ["/index.html?x=1", "/dashboard?x=1"]]) {
      const res = await app.get(from);
      assert.equal(res.status, 301, from);
      assert.equal(res.headers.location, to);
    }
    const robots = await app.get("/robots.txt");
    assert.match(robots.text, /Disallow: \/dashboard/);
    assert.match(robots.text, /Sitemap: https:\/\/dlcfondo\.org\.ng\/sitemap\.xml/);
    assert.match((await app.get("/sitemap.xml")).text, /<loc>https:\/\/dlcfondo\.org\.ng\/register<\/loc>/);
    for (const file of ["/images/share.jpg", "/favicon.ico", "/images/apple-touch-icon.png", "/site.webmanifest"]) assert.equal((await app.get(file)).status, 200, file);
  });
  test("a registration is saved as pending, ignoring staff-only fields", async () => {
    const res = await visitor().post("/api/public/register").send(registration({ status: "Active", notes: "let me in" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.centre, "Adeyemi Centre");
    const entry = await h.lastAudit();
    assert.equal(entry.action, "member.register");
    assert.equal(entry.user_id, null);
    pendingId = Number(entry.target_id);
    const { rows: [row] } = await h.pool.query("SELECT approval, status, notes, created_by FROM members WHERE id = $1", [pendingId]);
    assert.deepEqual([row.approval, row.status, row.notes, row.created_by], ["pending", "New member", "", null]);
  });
  test("consent, validation and the cross-site header are required", async () => {
    assert.equal((await visitor().post("/api/public/register").send(registration({ consent: false }))).status, 400);
    assert.ok((await visitor().post("/api/public/register").send(registration({ centre: "UNIMED Centre" }))).body.errors.centre);
    assert.equal((await h.request(h.app).post("/api/public/register").send(registration())).status, 403);
  });
  test("bots that fill the hidden field get a reply but nothing is saved", async () => {
    const before = (await h.pool.query("SELECT count(*) AS n FROM members")).rows[0].n;
    assert.equal((await visitor().post("/api/public/register").send(registration({ website: "http://spam" }))).status, 201);
    assert.equal((await h.pool.query("SELECT count(*) AS n FROM members")).rows[0].n, before);
  });
  test("pending members stay out of the directory and stats until approved", async () => {
    assert.ok(!(await admin.get("/api/members?q=Femi")).body.items.length);
    assert.ok((await adeyemiPastor.get("/api/members/stats")).body.pending >= 1);
  });
  test("only that centre's pastor (or the admin) sees and decides on it", async () => {
    assert.ok((await adeyemiPastor.get("/api/members/pending")).body.items.some((m) => m.id === pendingId));
    await h.createUser({ email: "wesley2@dlcf.test", name: "Wesley Pastor", role: "campus_pastor", centreId: 3 });
    const wesley = await h.signedIn("wesley2@dlcf.test");
    assert.ok(!(await wesley.get("/api/members/pending")).body.items.some((m) => m.id === pendingId));
    assert.equal((await wesley.post(`/api/members/${pendingId}/approve`)).status, 404);
  });
  test("approving lists the member; it can't be decided twice", async () => {
    const res = await adeyemiPastor.post(`/api/members/${pendingId}/approve`);
    assert.equal(res.status, 200);
    assert.equal((await h.lastAudit()).action, "member.approve");
    assert.ok((await adeyemiPastor.get("/api/members?q=Femi")).body.items.some((m) => m.id === pendingId));
    assert.equal((await adeyemiPastor.post(`/api/members/${pendingId}/reject`)).status, 409);
  });
  test("rejecting hides the registration and keeps a snapshot in the audit log", async () => {
    await visitor().post("/api/public/register").send(registration({ firstName: "Spam", phone: "08070000002" }));
    const id = Number((await h.lastAudit()).target_id);
    assert.equal((await admin.post(`/api/members/${id}/reject`).send({ reason: "Not a student here" })).status, 200);
    const entry = await h.lastAudit();
    assert.equal(entry.action, "member.reject");
    assert.equal(entry.details.reason, "Not a student here");
    assert.equal(entry.details.snapshot.firstName, "Spam");
    assert.equal((await admin.get(`/api/members/${id}`)).status, 404);
  });
});

describe("roles and access", () => {
  let superAdmin, fellowshipAdmin, memberId, roleCode;
  const adeyemi = { institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre" };
  before(async () => {
    await h.createUser({ email: "super@dlcf.test", name: "Super Admin", role: "super_admin" });
    superAdmin = await h.signedIn("super@dlcf.test");
  });

  test("only the super admin can define roles; user managers can only list them", async () => {
    assert.equal((await admin.get("/api/roles")).status, 200);
    assert.equal((await admin.post("/api/roles").send({ label: "Sneaky", permissions: ["audit.view"] })).status, 403);
    assert.equal((await adeyemiPastor.get("/api/roles")).status, 403);
    const res = await superAdmin.post("/api/roles").send({
      label: "Fellowship admin", description: "Runs one centre's records", regional: false,
      permissions: ["members.add", "members.edit", "roles.manage", "made.up"], hiddenFields: ["dob", "firstName", "nope"]
    });
    assert.equal(res.status, 201);
    roleCode = res.body.role.code;
    assert.equal(roleCode, "fellowship_admin");
    assert.deepEqual(res.body.role.permissions, ["members.add", "members.edit"], "only grantable permissions are kept");
    assert.deepEqual(res.body.role.hiddenFields, ["dob"], "core details can't be hidden");
    assert.equal((await h.lastAudit()).action, "role.create");
  });

  test("the super admin role is fixed", async () => {
    assert.equal((await superAdmin.patch("/api/roles/super_admin").send({ label: "Less", permissions: [] })).status, 400);
    assert.equal((await superAdmin.delete("/api/roles/super_admin")).status, 400);
  });

  test("a role's hidden details never reach its users", async () => {
    const created = await admin.post("/api/members").send(h.validMember({ ...adeyemi, phone: "08077770001", firstName: "Hidden", dob: "2001-05-04" }));
    assert.equal(created.status, 201);
    memberId = created.body.id;
    await h.createUser({ email: "fadmin@dlcf.test", name: "Fellowship Admin", role: roleCode, centreId: 1 });
    fellowshipAdmin = await h.signedIn("fadmin@dlcf.test");
    const me = await fellowshipAdmin.get("/api/auth/me");
    assert.deepEqual(me.body.user.access.hiddenFields, ["dob"]);
    const profile = await fellowshipAdmin.get(`/api/members/${memberId}`);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.dob, "");
    assert.equal(profile.body.phone, "0807 777 0001");
    const list = await fellowshipAdmin.get("/api/members?q=Hidden");
    assert.equal(list.body.items[0].dob, "");
    assert.equal((await admin.get(`/api/members/${memberId}`)).body.dob, "2001-05-04");
  });

  test("editing keeps hidden details, and their change history is withheld", async () => {
    await superAdmin.put(`/api/members/${memberId}`).send(h.validMember({ ...adeyemi, phone: "08077770001", firstName: "Hidden", dob: "2002-06-07" }));
    const before = (await admin.get(`/api/members/${memberId}`)).body;
    const res = await fellowshipAdmin.put(`/api/members/${memberId}`).send(h.validMember({ ...adeyemi, phone: "08077770001", firstName: "Hidden", otherNames: "Kept", dob: "1990-01-01", updatedAt: before.updatedAt }));
    assert.equal(res.status, 200);
    assert.equal((await admin.get(`/api/members/${memberId}`)).body.dob, "2002-06-07", "the hidden date of birth wasn't overwritten");
    const history = (await fellowshipAdmin.get(`/api/members/${memberId}/history`)).body.items;
    const dobChange = history.flatMap((e) => e.details.changes || []).find((c) => c.field === "dob");
    assert.equal(dobChange.from, "(hidden for your role)");
    assert.equal(dobChange.to, "(hidden for your role)");
  });

  test("a hidden required detail isn't required of that role, and a search can't reveal it", async () => {
    await superAdmin.patch(`/api/roles/${roleCode}`).send({ label: "Fellowship admin", regional: false, permissions: ["members.add", "members.edit"], hiddenFields: ["dob", "homeAddress", "phone"] });
    const res = await fellowshipAdmin.post("/api/members").send(h.validMember({ ...adeyemi, firstName: "Nophone", phone: "", homeAddress: "" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.phone, "");
    assert.equal((await fellowshipAdmin.get("/api/members?q=0807 777 0001")).body.total, 0);
    assert.equal((await admin.get("/api/members?q=0807 777 0001")).body.total, 1);
  });

  test("permissions the role lacks are refused", async () => {
    assert.equal((await fellowshipAdmin.delete(`/api/members/${memberId}`)).status, 403);
    assert.equal((await h.lastAudit()).action, "access.denied");
    assert.equal((await fellowshipAdmin.get("/api/reports/members.csv")).status, 403);
    assert.equal((await fellowshipAdmin.get("/api/members/pending")).status, 403);
    assert.equal((await fellowshipAdmin.get("/api/users")).status, 403);
  });

  test("reports leave out hidden details", async () => {
    await superAdmin.patch(`/api/roles/${roleCode}`).send({ label: "Fellowship admin", regional: false, permissions: ["members.add", "members.edit", "reports.export"], hiddenFields: ["dob"] });
    const csv = (await fellowshipAdmin.get("/api/reports/members.csv")).text;
    assert.ok(!csv.includes("Date of birth"));
    assert.ok(!csv.includes("2002-06-07"));
    assert.ok((await admin.get("/api/reports/members.csv")).text.includes("Date of birth"));
  });

  test("nobody can give out more access than they have", async () => {
    const asSuper = await admin.post("/api/users").send({ email: "climb@dlcf.test", fullName: "Climber", role: "super_admin" });
    assert.equal(asSuper.status, 400);
    assert.ok(asSuper.body.errors.role);
    const { body: { items } } = await admin.get("/api/users");
    const superAccount = items.find((u) => u.email === "super@dlcf.test");
    assert.equal(superAccount.canManage, false);
    assert.equal((await admin.patch(`/api/users/${superAccount.id}`).send({ isActive: false })).status, 403);
    assert.equal((await admin.post(`/api/users/${superAccount.id}/reset-password`)).status, 403);
    assert.equal((await admin.post("/api/users").send({ email: "fa2@dlcf.test", fullName: "Second Admin", role: roleCode, centreIds: [1] })).status, 201);
  });

  test("there is always an active super admin, and roles in use can't be removed", async () => {
    const { body: { items } } = await superAdmin.get("/api/users");
    const me = items.find((u) => u.email === "super@dlcf.test");
    assert.equal((await superAdmin.patch(`/api/users/${me.id}`).send({ role: "regional_admin" })).status, 400);
    assert.equal((await superAdmin.delete(`/api/roles/${roleCode}`)).status, 409);
    const spare = await superAdmin.post("/api/roles").send({ label: "Spare", permissions: [] });
    assert.equal((await superAdmin.delete(`/api/roles/${spare.body.role.code}`)).status, 204);
  });

  test("an account can look after several chosen centres, and only those", async () => {
    const role = (await superAdmin.post("/api/roles").send({ label: "General Coordinator", regional: false, permissions: ["members.add", "members.edit"] })).body.role;
    const created = await superAdmin.post("/api/users").send({ email: "gc@dlcf.test", fullName: "General Coordinator", role: role.code, centreIds: [2, 1, 2] });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.user.centreIds, [1, 2]);
    assert.match((await h.lastAudit()).details.centre, /Adeyemi Centre/);
    await h.pool.query("UPDATE users SET must_change_password = FALSE WHERE email = 'gc@dlcf.test'");
    const gc = await h.signedIn("gc@dlcf.test", created.body.temporaryPassword);
    const me = (await gc.get("/api/auth/me")).body.user;
    assert.deepEqual(me.centreIds, [1, 2]);
    const centresSeen = new Set((await gc.get("/api/members?limit=200")).body.items.map((m) => m.centreId));
    assert.ok(centresSeen.has(1) && centresSeen.has(2), "sees members of both centres");
    assert.ok(![...centresSeen].some((id) => id !== 1 && id !== 2), "and no others");
    assert.deepEqual((await gc.get("/api/members/stats")).body.centres.map((c) => c.id).sort(), [1, 2]);
    const wesley = await admin.post("/api/members").send(h.validMember({ institution: "Wesley University", centre: "Wesley Centre", phone: "08066660001", firstName: "Elsewhere" }));
    assert.equal((await gc.get(`/api/members/${wesley.body.id}`)).status, 404);
    assert.equal((await gc.post("/api/members").send(h.validMember({ institution: "Adeyemi Federal University of Education", centre: "Adeyemi Centre", phone: "08066660002", firstName: "Mine" }))).status, 201);
    assert.equal((await gc.post("/api/members").send(h.validMember({ institution: "Wesley University", centre: "Wesley Centre", phone: "08066660003", firstName: "Notmine" }))).status, 400);
    const changed = await superAdmin.patch(`/api/users/${created.body.user.id}`).send({ centreIds: [3] });
    assert.deepEqual(changed.body.user.centreIds, [3]);
    assert.equal((await gc.get("/api/members")).status, 401, "changing an account's centres signs it out");
    assert.equal((await superAdmin.patch(`/api/users/${created.body.user.id}`).send({ centreIds: [] })).status, 400);
  });

  test("a role limited to selected centres can't be given to accounts without any", async () => {
    const res = await superAdmin.patch("/api/roles/regional_sister").send({ label: "Regional sisters’ coordinator", regional: false, femaleOnly: true, permissions: [] });
    assert.equal(res.status, 409);
  });

  test("a role can name its centres, and every account with it looks after exactly those", async () => {
    const created = await superAdmin.post("/api/roles").send({ label: "Area coordinator", regional: false, permissions: ["members.add"], centreIds: [2, 1, 2] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const code = created.body.role.code;
    assert.deepEqual(created.body.role.centreIds, [1, 2]);
    assert.equal((await superAdmin.post("/api/roles").send({ label: "Nowhere", regional: false, centreIds: [9999] })).status, 400);

    // Centres ticked for the person are ignored: the role decides.
    const user = await superAdmin.post("/api/users").send({ fullName: "Gen Coord", email: "gencoord@dlcf.test", role: code, centreIds: [] });
    assert.equal(user.status, 201, JSON.stringify(user.body));
    assert.deepEqual(user.body.user.centreIds, [1, 2]);

    // Changing the role's centres moves everyone with it.
    assert.equal((await superAdmin.patch(`/api/roles/${code}`).send({ label: "Area coordinator", regional: false, permissions: ["members.add"], centreIds: [1] })).status, 200);
    const listed = (await superAdmin.get("/api/users")).body.items.find((u) => u.email === "gencoord@dlcf.test");
    assert.deepEqual(listed.centreIds, [1]);
    const { rows } = await h.pool.query("SELECT centre_id FROM user_centres WHERE user_id = $1", [listed.id]);
    assert.deepEqual(rows.map((r) => r.centre_id), [1]);

    // Someone who looks after one centre can't hand out a role reaching further.
    await superAdmin.patch(`/api/roles/${code}`).send({ label: "Area coordinator", regional: false, permissions: ["members.add"], centreIds: [1, 2] });
    const local = await superAdmin.post("/api/roles").send({ label: "Local user manager", regional: false, permissions: ["users.manage", "members.add"] });
    await h.createUser({ email: "onecentre@dlcf.test", role: local.body.role.code, centreIds: [1] });
    const manager = await h.signedIn("onecentre@dlcf.test");
    const refused = await manager.post("/api/users").send({ fullName: "Too Far", email: "toofar@dlcf.test", role: code, centreIds: [1] });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error, /don’t look after/);
  });

  test("a role for students can be kept away from staff members entirely", async () => {
    const created = await superAdmin.post("/api/roles").send({ label: "Student coordinator", regional: false, permissions: ["members.add", "members.edit", "registrations.approve", "reports.export"], memberTypes: ["Student", "Corps member"], centreIds: [2] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.role.memberTypes, ["Student", "Corps member"]);
    assert.equal((await superAdmin.post("/api/roles").send({ label: "Sees nobody", regional: false, memberTypes: [] })).body.errors.memberTypes, "Tick at least one member type.");
    const all = await superAdmin.post("/api/roles").send({ label: "Every type ticked", regional: false, memberTypes: ["Student", "Staff", "Corps member"] });
    assert.deepEqual(all.body.role.memberTypes, [], "ticking every type means no limit");

    const unimed = { institution: "University of Medical Sciences", centre: "UNIMED Centre" };
    const staffer = (await superAdmin.post("/api/members").send(h.validMember({ ...unimed, role: "Staff", staffCategory: "Academic", staffDepartment: "Anatomy", position: "Lecturer I", residence: "", phone: "08077770001", firstName: "Hiddenstaff" }))).body.id;
    const student = (await superAdmin.post("/api/members").send(h.validMember({ ...unimed, phone: "08077770002", firstName: "Visiblestudent" }))).body.id;
    await h.createUser({ email: "studentcoord@dlcf.test", role: created.body.role.code, centreIds: [2] });
    const coord = await h.signedIn("studentcoord@dlcf.test");

    const items = (await coord.get("/api/members?limit=200")).body.items;
    assert.ok(items.some((m) => m.id === student));
    assert.ok(items.every((m) => m.role !== "Staff"), "no staff in the list");
    assert.equal((await coord.get("/api/members?role=Staff")).body.items.length, 0);
    assert.equal((await coord.get("/api/members?q=Hiddenstaff")).body.items.length, 0);
    const coordStats = (await coord.get("/api/members/stats")).body;
    assert.equal(coordStats.staff, 0);
    assert.ok(coordStats.centres.every((c) => c.staff === 0 && c.students + c.corps === c.total), "per-centre counts leave staff out too");
    const everyone = (await superAdmin.get("/api/members/stats")).body;
    const unimedRow = everyone.centres.find((c) => c.name === "UNIMED Centre");
    assert.ok(unimedRow.staff >= 1 && unimedRow.students >= 1 && unimedRow.students + unimedRow.staff + unimedRow.corps === unimedRow.total);
    assert.equal(everyone.centres.reduce((n, c) => n + c.pending, 0), everyone.pending, "pending is counted per centre");
    assert.equal((await coord.get(`/api/members/${staffer}`)).status, 404);
    assert.equal((await h.lastAudit()).action, "access.denied");
    assert.doesNotMatch((await coord.get("/api/reports/members.csv")).text, /Hiddenstaff/);

    // They can't add a staff member or turn a student into one.
    const added = await coord.post("/api/members").send(h.validMember({ ...unimed, role: "Staff", staffCategory: "Academic", staffDepartment: "Anatomy", position: "Lecturer I", residence: "", phone: "08077770003" }));
    assert.equal(added.status, 400);
    assert.ok(added.body.errors.role);
    const record = (await coord.get(`/api/members/${student}`)).body;
    assert.ok((await coord.put(`/api/members/${student}`).send({ ...record, role: "Staff", staffCategory: "Academic", staffDepartment: "Anatomy", position: "Lecturer I" })).body.errors.role);

    // Staff registrations stay with those who can see staff.
    const visitor = h.client();
    await visitor.post("/api/public/register").send({ ...h.validMember({ ...unimed, role: "Staff", staffCategory: "Non-academic", staffDepartment: "Works", position: "Officer", residence: "", phone: "08077770004", firstName: "Pendingstaff" }), consent: true });
    const pendingStaff = Number((await h.lastAudit()).target_id);
    assert.ok(!(await coord.get("/api/members/pending")).body.items.some((m) => m.id === pendingStaff));
    assert.equal((await coord.post(`/api/members/${pendingStaff}/approve`)).status, 404);
  });

  test("a fellowship admin can set the map location of their own centres only", async () => {
    const role = await superAdmin.post("/api/roles").send({ label: "Centre admin with maps", regional: false, permissions: ["centres.map"] });
    assert.equal(role.status, 201);
    await h.createUser({ email: "mapper@dlcf.test", role: role.body.role.code, centreIds: [1] });
    const mapper = await h.signedIn("mapper@dlcf.test");
    const link = "https://maps.app.goo.gl/7MtV2N8UwVomzgkK9";
    const set = await mapper.patch("/api/centres/1").send({ mapUrl: link });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.centre.mapUrl, link);
    assert.equal((await mapper.patch("/api/centres/2").send({ mapUrl: link })).status, 403, "not someone else's centre");
    const centre = set.body.centre;
    assert.equal((await mapper.patch("/api/centres/1").send({ name: "Renamed", mapUrl: link })).status, 403, "can't rename");
    assert.equal((await mapper.patch("/api/centres/1").send({ name: centre.name, mapUrl: "" })).status, 200, "sending the unchanged name is fine");
    assert.equal((await mapper.post("/api/centres").send({ institutionId: 1, name: "New one" })).status, 403);
    assert.equal((await mapper.delete("/api/centres/1")).status, 403);
    assert.equal((await mapper.get("/api/centres")).status, 200);

    // "Add, rename and remove" on a role limited to selected centres still can't reshape the region.
    const local = await superAdmin.post("/api/roles").send({ label: "Local centre manager", regional: false, permissions: ["centres.manage"] });
    await h.createUser({ email: "localmgr@dlcf.test", role: local.body.role.code, centreIds: [1] });
    const manager = await h.signedIn("localmgr@dlcf.test");
    assert.equal((await manager.post("/api/centres").send({ institutionId: 1, name: "Elsewhere" })).status, 403);
    assert.equal((await manager.patch("/api/centres/2").send({ name: "Taken over" })).status, 403);
  });
});

describe("audit log", () => {
  test("only whitelisted browser events are accepted", async () => {
    assert.equal((await admin.post("/api/events").send({ action: "nav.view", view: "Members" })).status, 204);
    assert.equal((await admin.post("/api/events").send({ action: "member.delete" })).status, 400);
    assert.equal((await admin.post("/api/events").send({ action: "nav.view", view: "<script>" })).status, 400);
  });
  test("entries record who, where and when", async () => {
    await admin.post("/api/events").send({ action: "help.open" });
    const last = await h.lastAudit();
    assert.equal(last.actor_email, "admin@dlcf.test");
    assert.equal(last.actor_role, "Regional admin");
    assert.ok(last.ip);
  });
  test("chain stays intact under concurrent writes", async () => {
    await Promise.all(Array.from({ length: 25 }, () => admin.post("/api/events").send({ action: "notify.open" })));
    const result = await audit.verify();
    assert.equal(result.ok, true, JSON.stringify(result));
  });
  test("the database refuses to update, delete or truncate audit entries", async () => {
    await assert.rejects(h.pool.query("UPDATE audit_log SET action = 'x' WHERE seq = 1"), /append-only/);
    await assert.rejects(h.pool.query("DELETE FROM audit_log WHERE seq = 1"), /append-only/);
    await assert.rejects(h.pool.query("TRUNCATE audit_log"), /foreign key/i);
  });
  test("API lists, filters and verifies", async () => {
    const all = await admin.get("/api/audit?open=1");
    assert.ok(all.body.total > 20);
    const members = await admin.get("/api/audit?category=Member");
    assert.ok(members.body.items.every((e) => e.action.startsWith("member.")));
    const verified = await admin.post("/api/audit/verify");
    assert.equal(verified.body.ok, true);
    assert.ok(verified.body.head.hash.length === 64);
  });
  test("tampering by a database superuser is detected", async () => {
    const client = await h.pool.connect();
    try {
      await client.query("DROP TRIGGER audit_log_no_update");
      await client.query("UPDATE audit_log SET actor_email = 'someone@else.test' WHERE seq = 3");
      await h.applyMigration("002_audit_append_only.sql");
    } finally { client.release(); }
    const result = await audit.verify();
    assert.equal(result.ok, false);
    assert.equal(result.at, 3);
  });
});

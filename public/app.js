const S = window.MemberSchema, A = window.AuditActions;
const {STEPS, FIELDS} = S;
const REVIEW = STEPS.length - 1;
const PER_PAGE = 15;
const MEMBER_FILTERS = ["#typeFilter", "#genderFilter", "#statusFilter", "#workerFilter", "#schoolFilter"];
const tones = ["sage", "lilac", "peach", "butter", "blue", "rose"];
const CENTRE_DOTS = {adeyemi: "green", unimed: "violet", wesley: "amber", corpers: "teal"};
const TYPE_BADGES = {Student: ["type-student", "♙ Student"], Staff: ["type-staff", "▤ Staff"], "Corps member": ["type-corps", "✦ Corps member"]};
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const fmt = (n) => Number(n || 0).toLocaleString("en-NG");
const pct = (part, total) => total ? Math.round(part / total * 100) : 0;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const formatTime = (iso) => new Date(iso).toLocaleString("en-GB", {day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"});

const state = {user: null, centres: [], stats: null, view: "Overview", centreFilter: "", memberPage: 1, auditPage: 1, registrationPage: 1, userPage: 1, openMember: null, idleMinutes: 30, lastActivity: Date.now()};
const R = window.Roles;
const can = (permission) => R.can(state.user, permission); // what the user's role allows (the server checks too)
const isRegional = () => R.roleOf(state.user).regional;   // sees every centre
const femaleOnly = () => R.roleOf(state.user).femaleOnly; // e.g. sisters' coordinators
const isHidden = (key) => R.hiddenFields(state.user).has(key); // member details the user's role can't see
const allowedCentres = () => isRegional() ? state.centres : state.centres.filter((c) => state.user.centreIds.includes(c.id));
const severalCentres = () => allowedCentres().length > 1;
// What the member form may offer this user: institutions, and the centres under each.
function formCtx() {
  const ctx = {institutions: [], centres: {}, kinds: {}};
  allowedCentres().forEach((c) => { if (!ctx.centres[c.institution]) { ctx.institutions.push(c.institution); ctx.centres[c.institution] = []; ctx.kinds[c.institution] = c.institutionKind; } ctx.centres[c.institution].push(c.name); });
  return ctx;
}
const dotFor = (centre) => CENTRE_DOTS[centre?.institutionCode] || "green";
// <option>s for every centre, grouped under its institution.
function centreOptions(placeholder, list = state.centres) {
  const groups = [];
  list.forEach((c) => { let g = groups.find((x) => x.name === c.institution); if (!g) groups.push(g = {name: c.institution, centres: []}); g.centres.push(c); });
  return `<option value="">${esc(placeholder)}</option>${groups.map((g) => `<optgroup label="${esc(g.name)}">${g.centres.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}</optgroup>`).join("")}`;
}
const plural = (n, word) => `${fmt(n)} ${word}${Number(n) === 1 ? "" : "s"}`;
const toneFor = (id) => tones[Number(id) % tones.length];

// ---- API ---------------------------------------------------------------------
class ApiError extends Error { constructor(status, message, data) { super(message); this.status = status; this.data = data || {}; } }
async function api(path, {method = "GET", body} = {}) {
  let res;
  try {
    res = await fetch(path, {method, credentials: "same-origin", headers: {"X-Requested-With": "dlcf", ...(body !== undefined ? {"Content-Type": "application/json"} : {})}, body: body !== undefined ? JSON.stringify(body) : undefined});
  } catch {
    throw new ApiError(0, "Can’t reach the server. Check your internet connection and try again.");
  }
  state.lastActivity = Date.now();
  let data = null;
  if (res.status !== 204) { try { data = await res.json(); } catch {} }
  if (res.status === 401 && !path.startsWith("/api/auth/login")) { if (state.user) showLogin("Your session has ended. Please sign in again."); throw new ApiError(401, "Please sign in.", data); }
  if (res.status === 403 && data?.code === "PASSWORD_CHANGE_REQUIRED") { showPasswordScreen(true); throw new ApiError(403, data.error, data); }
  if (!res.ok) throw new ApiError(res.status, data?.error || "Something went wrong. Please try again.", data);
  return data;
}
// Runs an async handler and turns failures into a friendly message.
const guard = (fn) => async (...args) => {
  try { return await fn(...args); } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.data?.code === "PASSWORD_CHANGE_REQUIRED")) return;
    toast(error.message || "Something went wrong.");
    if (!(error instanceof ApiError)) console.error(error);
  }
};
const track = (action, extra = {}) => api("/api/events", {method: "POST", body: {action, ...extra}}).catch(() => {});

// ---- Screens ---------------------------------------------------------------------
function showOnly(id) {
  ["#boot", "#loginScreen", "#passwordScreen", "#appShell"].forEach((s) => { $(s).hidden = s !== id; });
}
function showLogin(notice = "") {
  state.user = null;
  closeModals(true);
  showOnly("#loginScreen");
  $("#loginNotice").textContent = notice; $("#loginNotice").hidden = !notice;
  $("#loginError").hidden = true;
  $("#loginPassword").value = "";
  setTimeout(() => ($("#loginEmail").value ? $("#loginPassword") : $("#loginEmail")).focus());
}
function showPasswordScreen(forced) {
  closeModals(true);
  showOnly("#passwordScreen");
  $("#passwordForm").reset();
  $("#passwordForm").dataset.forced = forced ? "1" : "";
  $("#passwordTitle").textContent = forced ? "Choose a new password" : "Change your password";
  $("#passwordIntro").textContent = forced ? "You signed in with a temporary password. Choose your own to continue." : "You’ll stay signed in here; other devices will be signed out.";
  $("#passwordCancel").textContent = forced ? "Sign out" : "Cancel";
  ["currentPassword", "newPassword", "confirmPassword"].forEach((k) => setError(`#e-${k}`, ""));
  setTimeout(() => $("#currentPassword").focus());
}
function setError(selector, message) {
  const node = $(selector); node.textContent = message;
  node.closest(".field")?.classList.toggle("has-error", !!message);
}

async function boot() {
  $("#todayLabel").textContent = new Date().toLocaleDateString("en-GB", {weekday: "long", day: "numeric", month: "long", year: "numeric"}).toUpperCase().replace(",", "");
  try {
    const me = await api("/api/auth/me");
    startApp(me.user, me.centres, me.session);
  } catch (error) {
    if (error.data?.code === "PASSWORD_CHANGE_REQUIRED") return;
    showLogin(error.status === 0 ? error.message : "");
  }
}
function startApp(user, centres, session) {
  state.user = user; state.centres = centres;
  if (session?.idleMinutes) state.idleMinutes = session.idleMinutes;
  if (user.mustChangePassword) return showPasswordScreen(true);
  showOnly("#appShell");
  const initials = user.fullName.split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase();
  $("#profileInitials").textContent = initials; $("#topInitials").textContent = initials;
  $("#profileName").textContent = user.fullName;
  const role = R.roleOf(user), where = role.regional ? "All centres" : user.centreName || "No centre yet";
  $("#profileScope").textContent = `${role.label} · ${where}`;
  $("#userChip").textContent = role.regional ? role.label : user.centreIds.length > 1 ? `${user.centreIds.length} centres` : where;
  $$("[data-permission]").forEach((node) => { node.hidden = !can(node.dataset.permission); });
  // The centre filter is offered to anyone who looks after more than one centre.
  $$(".regional-only").forEach((node) => { node.hidden = !severalCentres(); });
  const types = R.memberTypesOf(role);
  $("#scopeBanner").hidden = role.regional && !role.femaleOnly && !types && !R.hiddenFields(user).size;
  const hiddenNote = R.hiddenFields(user).size ? " Some member details are hidden for your role." : "";
  $("#scopeText").innerHTML = `<strong>${esc(where)}</strong> · You can see${can("members.add") ? " and add" : ""} ${role.femaleOnly ? "female " : ""}${types ? types.map((t) => t.toLowerCase() + "s").join(" and ") : "members"}${role.regional ? " in every centre" : severalCentres() ? " of these centres only" : " of this centre only"}.${esc(hiddenNote)}`;
  $("#schoolFilter").innerHTML = centreOptions(severalCentres() && !role.regional ? "All your centres" : "All centres", allowedCentres());
  $("#centresLabel").textContent = severalCentres() ? "YOUR CENTRES" : "YOUR CENTRE";
  // Nothing from a previous user's session (searches, filters, open records) carries over.
  [...MEMBER_FILTERS, "#searchBox", "#auditSearch", "#auditCategory", "#auditActor", "#auditFrom", "#auditTo", "#registrationSearch", "#userSearch"].forEach((s) => { $(s).value = ""; });
  $("#workerFilter").closest("label").hidden = isHidden("isWorker");
  $("#sortFilter").value = "newest";
  $("#genderFilterWrap").hidden = role.femaleOnly; // sisters' coordinators only see female members anyway
  // The type filter only offers the member types this role covers.
  $("#staffCount").closest(".stat-card").hidden = !!types && !types.includes("Staff");
  $("#typeFilter").innerHTML = `<option value="">All types</option>${(types || R.MEMBER_TYPES).map((t) => `<option>${esc(t)}</option>`).join("")}`;
  $$(".search-clear").forEach((b) => { b.hidden = true; });
  $("#auditIntegrity").innerHTML = "";
  Object.assign(state, {view: "", centreFilter: "", registrationCentre: "", memberPage: 1, auditPage: 1, registrationPage: 1, userPage: 1, stats: null, openMember: null});
  showView("Overview");
}

// ---- Rendering helpers -------------------------------------------------------------
function statusClass(status) { return status === "Active" ? "status-active" : status === "New member" ? "status-new" : "status-inactive"; }
// ---- Search and pagination -----------------------------------------------------------
const searchWords = (text) => String(text || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
// Escapes text and wraps the parts that match any search word in <mark>.
function highlight(text, words = []) {
  const value = String(text ?? "");
  const parts = words.filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!parts.length) return esc(value);
  return value.split(new RegExp(`(${parts.join("|")})`, "gi")).map((piece, i) => i % 2 ? `<mark>${esc(piece)}</mark>` : esc(piece)).join("");
}
// Client-side search: every word must appear somewhere in the item's text.
const matches = (text, words) => { const haystack = text.toLowerCase(); return words.every((w) => haystack.includes(w)); };
// Page numbers to show: first, last, and the pages around the current one, with gaps ("…") between.
function pageList(page, pages) {
  const shown = [...new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages))].sort((a, b) => a - b);
  return shown.flatMap((n, i) => i && n - shown[i - 1] > 1 ? ["gap", n] : [n]);
}
// Renders "Showing 16–30 of 87 members" and, above 15 items, numbered page controls.
function renderPager(container, {page, total, noun, onPage}) {
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const from = total ? (page - 1) * PER_PAGE + 1 : 0, to = Math.min(page * PER_PAGE, total);
  const summary = `<span class="pager-summary">${total ? `Showing <strong>${fmt(from)}–${fmt(to)}</strong> of <strong>${fmt(total)}</strong> ${noun}` : `No ${noun}`}</span>`;
  if (total <= PER_PAGE) { container.innerHTML = summary; container.onclick = null; return; }
  const button = (n, text, label, extra = "") => `<button type="button" class="pager-btn ${extra}" data-page="${n}" aria-label="${label}"${n < 1 || n > pages ? " disabled" : ""}>${text}</button>`;
  container.innerHTML = `${summary}<nav class="pager" aria-label="Pages">${button(page - 1, "‹ <span>Prev</span>", "Previous page", "pager-step")}${pageList(page, pages).map((n) => n === "gap" ? `<span class="pager-gap" aria-hidden="true">…</span>` : n === page ? `<button type="button" class="pager-btn pager-num active" aria-current="page" aria-label="Page ${n}, current">${n}</button>` : button(n, n, `Page ${n}`, "pager-num")).join("")}<span class="pager-mobile">${page} / ${pages}</span>${button(page + 1, "<span>Next</span> ›", "Next page", "pager-step")}</nav>`;
  container.onclick = (event) => { const b = event.target.closest("[data-page]"); if (b && !b.disabled && !b.classList.contains("active")) onPage(Number(b.dataset.page)); };
}
// After changing page, bring the top of the list back into view.
const scrollToList = (selector) => { const top = $(selector).getBoundingClientRect().top + window.scrollY - 80; if (window.scrollY > top) window.scrollTo({top, behavior: "smooth"}); };

function rowMarkup(m, words = []) {
  const centre = state.centres.find((c) => c.id === m.centreId);
  return `<tr data-person="${m.id}" tabindex="0"><td><div class="member-cell"><div class="avatar ${toneFor(m.id)}">${esc(m.initials)}</div><span><strong>${highlight(m.name, words)}</strong><small>${highlight(m.levelLabel || m.role, words)} · ${esc(m.institution.split(" ").slice(0, 2).join(" "))}${words.length && m.phone ? ` · ${highlight(m.phone, words)}` : ""}</small></span></div></td><td><span class="type-badge ${(TYPE_BADGES[m.role] || TYPE_BADGES.Student)[0]}">${(TYPE_BADGES[m.role] || TYPE_BADGES.Student)[1]}</span></td><td><span class="centre-name"><i class="centre-dot ${dotFor(centre)}"></i>${highlight(m.centre, words)}</span></td><td class="course-cell">${highlight(m.course, words)}</td><td><span class="status-badge ${statusClass(m.status)}"><i></i>${esc(m.status)}</span></td><td><button class="row-more" aria-label="View ${esc(m.name)}">•••</button></td></tr>`;
}
function bindRows(container) {
  container.querySelectorAll("[data-person]").forEach((row) => {
    row.onclick = () => openMember(Number(row.dataset.person));
    row.onkeydown = (event) => { if (event.key === "Enter") openMember(Number(row.dataset.person)); };
  });
}

async function loadStats() {
  const stats = state.stats = await api("/api/members/stats");
  $("#totalMembers").textContent = fmt(stats.total);
  $("#chartTotal").textContent = fmt(stats.total);
  $("#studentCount").textContent = fmt(stats.students);
  $("#studentShare").textContent = `${pct(stats.students, stats.total)}% of all members`;
  $("#staffCount").textContent = fmt(stats.staff);
  $("#centreCount").textContent = fmt(stats.centres.length);
  $("#pendingCount").textContent = fmt(stats.pending); $("#pendingCount").hidden = !stats.pending;
  $("#navCount").textContent = stats.total >= 1000 ? `${(stats.total / 1000).toFixed(1)}k` : fmt(stats.total);
  $("#totalScope").textContent = `${femaleOnly() ? "Female members " : ""}${isRegional() ? "across your fellowship" : `at ${state.user.centreName}`}`.replace(/^./, (c) => c.toUpperCase());
  $("#sidebarCentres").innerHTML = stats.centres.map((c) => `<button class="centre-link" data-centre="${c.id}"><i class="centre-dot ${dotFor(c)}"></i><span>${esc(c.name)}</span><small>${fmt(c.total)}</small></button>`).join("");
  $("#centreList").innerHTML = stats.centres.map((c) => `<button class="centre-row" data-centre="${c.id}"><i class="centre-dot ${dotFor(c)}"></i><span class="centre-row-copy"><strong>${esc(c.name)}</strong><small>${esc(c.institution)}</small><span class="mini-bar"><i class="${dotFor(c)}" style="width:${pct(c.total, stats.total)}%"></i></span></span><span class="centre-total"><strong>${fmt(c.total)}</strong><small>${pct(c.total, stats.total)}%</small></span><b class="row-chevron">›</b></button>`).join("");
  renderBreakdown(stats);
  renderCentresView();
  $$("[data-centre]").forEach((button) => { button.onclick = () => openCentre(Number(button.dataset.centre)); });
  renderChart(stats.monthly);
}
// Members by fellowship centre, split by member type. Every number opens the people it counts.
function renderBreakdown(stats) {
  const limit = R.memberTypesOf(R.roleOf(state.user));
  const types = [["Student", "Students", "students"], ["Staff", "Staff", "staff"], ["Corps member", "Corps members", "corps"]]
    .filter(([type, , key]) => (!limit || limit.includes(type)) && (type !== "Corps member" || stats.centres.some((c) => c.institutionKind === "corpers" || c.corps)));
  const showPending = can("registrations.approve");
  const count = (n, attrs, cls = "") => `<button type="button" class="count-link${n ? "" : " is-zero"}${cls}" ${attrs}>${fmt(n)}</button>`;
  $("#breakdownHead").innerHTML = `<tr><th>FELLOWSHIP CENTRE</th>${types.map(([, label]) => `<th>${label.toUpperCase()}</th>`).join("")}<th>TOTAL</th>${showPending ? "<th>AWAITING APPROVAL</th>" : ""}</tr>`;
  $("#breakdownRows").innerHTML = stats.centres.map((c) => `<tr><td><div class="breakdown-centre"><i class="centre-dot ${dotFor(c)}"></i><span><strong>${esc(c.name)}</strong><small>${esc(c.institutionShort || c.institution)}</small></span></div></td>${types.map(([type, label, key]) => `<td data-label="${label === "Corps members" ? "Corps" : label}">${count(c[key], `data-show-centre="${c.id}" data-show-type="${esc(type)}" aria-label="${esc(`${label} at ${c.name}: ${c[key]}`)}"`)}</td>`).join("")}<td data-label="Total"><span class="share-bar" aria-hidden="true"><i style="width:${pct(c.total, stats.total)}%"></i></span>${count(c.total, `data-show-centre="${c.id}" data-show-type="" aria-label="${esc(`Everyone at ${c.name}: ${c.total}`)}"`, " is-total")}</td>${showPending ? `<td data-label="Awaiting">${count(c.pending, `data-show-pending="${c.id}" aria-label="${esc(`Awaiting approval at ${c.name}: ${c.pending}`)}"`, c.pending ? " is-pending" : "")}</td>` : ""}</tr>`).join("");
  const pendingTotal = stats.centres.reduce((n, c) => n + c.pending, 0);
  $("#breakdownFoot").innerHTML = stats.centres.length > 1 ? `<tr><td>ALL CENTRES</td>${types.map(([type, label, key]) => `<td data-label="${label === "Corps members" ? "Corps" : label}">${count(stats[key], `data-show-centre="" data-show-type="${esc(type)}" aria-label="${esc(`All ${label.toLowerCase()}: ${stats[key]}`)}"`, " is-total")}</td>`).join("")}<td data-label="Total">${count(stats.total, `data-show-centre="" data-show-type="" aria-label="All members: ${stats.total}"`, " is-total")}</td>${showPending ? `<td data-label="Awaiting">${count(pendingTotal, `data-show-pending="" aria-label="All awaiting approval: ${pendingTotal}"`, pendingTotal ? " is-pending is-total" : "")}</td>` : ""}</tr>` : "";
  $("#breakdownPanel").hidden = !stats.centres.length;
}
// Opens the member directory filtered to one centre (or all) and one member type (or all).
const showCounted = guard(async (event) => {
  const button = event.target.closest(".count-link"); if (!button) return;
  if ("showPending" in button.dataset) {
    state.registrationCentre = button.dataset.showPending;
    $("#registrationSearch").value = "";
    state.registrationPage = 1;
    return showView("Registrations");
  }
  $("#searchBox").value = "";
  ["#genderFilter", "#statusFilter", "#workerFilter"].forEach((s) => { $(s).value = ""; });
  $("#typeFilter").value = button.dataset.showType;
  state.centreFilter = button.dataset.showCentre && severalCentres() ? button.dataset.showCentre : "";
  $("#schoolFilter").value = state.centreFilter;
  state.memberPage = 1;
  await showView("Members", {logFilter: true});
});
$("#breakdownPanel").addEventListener("click", showCounted);

function renderChart(monthly) {
  const totals = monthly.map((m) => m.total);
  const empty = !Math.max(0, ...totals);
  $("#chartEmpty").hidden = !empty; $("#chartArea").hidden = empty;
  if (empty) return;
  const step = Math.max(1, Math.ceil(Math.max(...totals) / 3));
  const points = totals.map((t, i) => [i * 680 / (totals.length - 1), 160 - t / (step * 3) * 150]);
  const line = points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const [lx, ly] = points[points.length - 1];
  $("#growthChart").innerHTML = `<defs><linearGradient id="chartFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#3e4095" stop-opacity=".16"/><stop offset="100%" stop-color="#3e4095" stop-opacity="0"/></linearGradient></defs><path d="${line} V170 H0Z" fill="url(#chartFill)"/><path d="${line}" fill="none" stroke="#3e4095" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/><circle cx="${lx}" cy="${ly}" r="5" fill="#fff" stroke="#3e4095" stroke-width="3" vector-effect="non-scaling-stroke"/>`;
  $("#chartY").innerHTML = [3, 2, 1, 0].map((k) => `<span>${fmt(step * k)}</span>`).join("");
  $("#chartX").innerHTML = monthly.map((m) => `<span>${new Date(`${m.month}-01T00:00:00`).toLocaleString("en-GB", {month: "short"})}</span>`).join("");
}
async function loadRecent() {
  const {items} = await api("/api/members?limit=4");
  $("#memberRows").innerHTML = items.map((m) => rowMarkup(m)).join("");
  $("#emptyState").hidden = items.length > 0;
  bindRows($("#memberRows"));
}

// ---- Members directory ----------------------------------------------------------------
let memberRequest = 0;
async function loadMembers({logFilter = false} = {}) {
  const ticket = ++memberRequest;
  const params = new URLSearchParams({limit: String(PER_PAGE), offset: String((state.memberPage - 1) * PER_PAGE), sort: $("#sortFilter").value});
  const q = $("#searchBox").value.trim();
  if (q) params.set("q", q);
  if (state.centreFilter) params.set("centreId", state.centreFilter);
  const filters = {role: "#typeFilter", gender: "#genderFilter", status: "#statusFilter", isWorker: "#workerFilter"};
  Object.entries(filters).forEach(([key, selector]) => { if ($(selector).value) params.set(key, $(selector).value); });
  if (logFilter) params.set("logFilter", "1");
  const {items, total} = await api(`/api/members?${params}`);
  if (ticket !== memberRequest) return; // a newer search has started
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  if (state.memberPage > pages) { state.memberPage = pages; return loadMembers(); }
  const words = searchWords(q);
  $("#allRows").innerHTML = items.map((m) => rowMarkup(m, words)).join("");
  bindRows($("#allRows"));
  const filtered = q || state.centreFilter || Object.values(filters).some((s) => $(s).value);
  $("#resetFilter").hidden = !filtered && $("#sortFilter").value === "newest";
  $("#emptyDirectory").hidden = items.length > 0;
  $("#emptyDirectoryTitle").textContent = filtered ? "No members match" : "No members yet";
  $("#emptyDirectoryText").textContent = filtered ? "Try fewer words, another spelling, or clear the filters." : "Use “Add a member” to create the first record.";
  renderPager($("#membersPager"), {page: state.memberPage, total, noun: total === 1 ? "member" : "members", onPage: guard(async (n) => { state.memberPage = n; await loadMembers(); scrollToList("#directoryView"); })});
  const centre = state.centres.find((c) => String(c.id) === String(state.centreFilter));
  $("#directoryTitle").textContent = centre ? `${centre.name} members` : isRegional() ? "All members" : severalCentres() ? "Members of your centres" : `${state.user.centreName} members`;
}
function openCentre(id) {
  state.centreFilter = severalCentres() ? String(id) : "";
  $("#schoolFilter").value = state.centreFilter;
  state.memberPage = 1;
  showView("Members", {logFilter: severalCentres()});
}

// ---- Views ------------------------------------------------------------------------
function greeting() { const hour = new Date().getHours(); return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening"; }
const VIEWS = {"Overview": "#overviewView", "Members": "#directoryView", "Registrations": "#registrationsView", "Fellowship centres": "#centresView", "Reports": "#reportsView", "Users": "#usersView", "Roles": "#rolesView", "Audit log": "#auditView"};
const VIEW_PERMISSION = {"Registrations": "registrations.approve", "Reports": "reports.export", "Users": "users.manage", "Roles": "roles.manage", "Audit log": "audit.view"};
const ADMIN_VIEWS = ["Users", "Roles", "Audit log"];
const showView = guard(async (view, {logFilter = false} = {}) => {
  if (VIEW_PERMISSION[view] && !can(VIEW_PERMISSION[view])) return;
  const changed = view !== state.view;
  state.view = view;
  $("#crumb").textContent = view;
  $("#pageTitle").textContent = view === "Overview" ? `${greeting()}, ${state.user.fullName.split(" ")[0]}` : view;
  const subtitles = {"Overview": isRegional() ? "Here’s what’s happening across your fellowship centres." : `Here’s what’s happening at ${state.user.centreName}.`, "Members": "Browse member information within your authorised access.", "Registrations": isRegional() ? "Approve people who registered online for any fellowship centre." : `Approve people who registered online for ${state.user.centreName}.`, "Fellowship centres": "Your fellowship centres and their membership.", "Reports": "Download membership reports as CSV files.", "Users": "Manage who can sign in and what they can see.", "Roles": "Define what each role can do and which member details it can see.", "Audit log": "A tamper-evident record of every action taken on this system."};
  $("#subtitle").textContent = subtitles[view];
  Object.entries(VIEWS).forEach(([name, selector]) => { $(selector).hidden = name !== view; });
  $(".heading-actions").hidden = ADMIN_VIEWS.includes(view);
  $$(".nav-item").forEach((button) => button.classList.toggle("nav-active", button.dataset.view === view));
  closeMenu();
  if (changed) { window.scrollTo({top: 0}); if (view !== "Audit log") track("nav.view", {view}); }
  if (view === "Overview") await Promise.all([loadStats(), loadRecent()]);
  if (view === "Members") await Promise.all([loadMembers({logFilter}), state.stats ? null : loadStats()]);
  if (view === "Fellowship centres") await Promise.all([loadStats(), canEditCentres() ? loadCentres() : null]);
  if (view === "Users") await loadUsers();
  if (view === "Roles") await loadRoles();
  if (view === "Registrations") await Promise.all([loadRegistrations(), loadStats()]);
  if (view === "Audit log") { state.auditPage = 1; await loadAuditMeta(); await loadAudit({open: changed}); }
});
async function refreshData() {
  await loadStats();
  if (state.view === "Overview") await loadRecent();
  if (state.view === "Members") await loadMembers();
}

// ---- Member profile ----------------------------------------------------------------
function displayValue(f, value) {
  if (!value) return "";
  if (f.type === "date") return new Date(value + "T00:00").toLocaleDateString("en-GB", {day: "numeric", month: "long", year: "numeric"});
  return value;
}
function detailSections(data) {
  return STEPS.slice(0, REVIEW).map((step, index) => ({index, heading: step.heading, rows: step.fields.filter((f) => f.key && f.type !== "checkbox" && !isHidden(f.key) && S.fieldShown(f, data)).map((f) => ({f, label: S.groupLabel(f), value: displayValue(f, data[f.key])}))}));
}
const openMember = guard(async (id) => {
  const member = await api(`/api/members/${id}`);
  closeModals(true);
  state.openMember = member;
  $("#profileAvatar").className = `avatar avatar-large ${toneFor(member.id)}`;
  $("#profileAvatar").textContent = member.initials;
  $("#profileTitle").textContent = member.name;
  $("#profileRole").textContent = [member.role, member.course, member.centre].filter(Boolean).join(" · ");
  $("#profileStatus").className = `status-badge ${statusClass(member.status)}`;
  $("#profileStatus").innerHTML = `<i></i>${esc(member.status)}`;
  $("#profileBody").innerHTML = detailSections(member).map((section) => {
    const filled = section.rows.filter((row) => row.value && !["firstName", "surname", "otherNames"].includes(row.f.key));
    return filled.length ? `<div class="profile-section"><h3>${esc(section.heading)}</h3><div class="detail-grid">${filled.map((row) => `<div class="detail-cell${row.f.wide || row.f.type === "textarea" ? " wide" : ""}"><small>${esc(row.label)}</small><strong>${esc(row.value)}</strong></div>`).join("")}</div></div>` : "";
  }).join("") + (R.hiddenFields(state.user).size ? `<p class="restricted-note">Some details are hidden for your role.</p>` : "");
  $("#profileUpdated").textContent = `Last updated ${formatTime(member.updatedAt)}`;
  $("#editMember").hidden = !can("members.edit");
  $("#removeMember").hidden = !can("members.remove");
  $("#profileActivity").innerHTML = "";
  $("#modalBackdrop").hidden = false;
  $("#closeModal").focus();
  const {items} = await api(`/api/members/${id}/history`);
  if (state.openMember?.id !== id) return;
  $("#profileActivity").innerHTML = items.length ? `<div class="member-activity"><h3>Change history</h3><ol>${items.slice(0, 8).map((e) => `<li><time datetime="${e.ts}">${esc(formatTime(e.ts))}</time><span>${esc(A.describe(e))} · ${esc(e.actor_name || "System")}</span></li>`).join("")}</ol></div>` : "";
});
const removeMember = guard(async () => {
  const member = state.openMember; if (!member) return;
  if (!await ask({title: "Remove this member?", text: "They will no longer appear in the directory. The removal is recorded in the audit log.", subject: {name: member.name, detail: member.centre}, confirm: "Remove member", tone: "danger"})) return;
  await api(`/api/members/${member.id}`, {method: "DELETE"});
  closeModals(true);
  toast(`${member.name} was removed.`);
  await refreshData();
});

// ---- Member form (wizard) ---------------------------------------------------------------
const wiz = {step: 0, reached: 0, mode: "add", member: null, dirty: false, saving: false};
// Fields that show or hide other fields (e.g. member type, worker), so changes to them re-check the form.
const CONDITION_KEYS = new Set(FIELDS.flatMap((f) => Object.keys(f.when || {})));
// A group heading is left out when the user's role can't see any field under it.
function groupHidden(step, group) {
  const fields = step.fields.slice(step.fields.indexOf(group) + 1);
  const end = fields.findIndex((f) => f.group);
  return (end < 0 ? fields : fields.slice(0, end)).filter((f) => f.type !== "checkbox").every((f) => isHidden(f.key));
}
function fieldHtml(f, step) {
  if (f.group && groupHidden(step, f)) return "";
  if (f.group) return `<div class="field-group field-wide"><h4>${esc(f.group)}</h4>${f.help ? `<p>${esc(f.help)}</p>` : ""}</div>`;
  const id = `f-${f.key}`;
  const describedBy = [f.help && `h-${f.key}`, `e-${f.key}`].filter(Boolean).join(" ");
  const req = f.required ? ` <span class="req" aria-hidden="true">*</span>` : "";
  const common = `id="${id}" name="${f.key}" aria-describedby="${describedBy}"${f.required ? ` aria-required="true"` : ""}${f.autocomplete ? ` autocomplete="${f.autocomplete}"` : ""}`;
  let label = `<label for="${id}">${esc(f.label)}${req}</label>`;
  let control;
  const options = f.options === "roles" ? S.ROLES : S.optionsOf(f, formCtx());
  if (f.type === "choice") {
    label = `<span class="field-label" id="l-${f.key}">${esc(f.label)}${req}</span>`;
    control = `<div class="choice-group" role="radiogroup" aria-labelledby="l-${f.key}" aria-describedby="${describedBy}">${options.map((o) => `<label class="choice"><input type="radio" name="${f.key}" value="${esc(o)}"><span>${esc(o)}</span></label>`).join("")}</div>`;
  } else if (f.type === "select") {
    control = `<select ${common}><option value="">${esc(f.placeholder || "Select…")}</option>${options.map((o) => `<option>${esc(o)}</option>`).join("")}</select>`;
  } else if (f.type === "textarea") {
    control = `<textarea ${common} rows="3" maxlength="${f.maxLength || 200}"></textarea>`;
  } else if (f.type === "checkbox") {
    label = ""; control = `<label class="check"><input type="checkbox" ${common}><span>${esc(f.label)}</span></label>`;
  } else {
    control = `<input type="${f.type || "text"}" ${common}${f.inputmode ? ` inputmode="${f.inputmode}"` : f.type === "tel" ? ` inputmode="tel"` : ""} maxlength="${f.maxLength || 200}"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ""}${f.max ? ` max="${f.max()}"` : ""}>`;
  }
  // Details hidden for this role stay in the form (so the conditions and copying still work) but are never shown or sent.
  const restricted = isHidden(f.key) || (f.key === "kinSameAsParent" && ["parentName", "kinName"].some(isHidden));
  return `<div class="field${f.wide ? " field-wide" : ""}${restricted ? " field-restricted" : ""}" data-field="${f.key}">${label}${control}${f.help ? `<small class="help" id="h-${f.key}">${esc(f.help)}</small>` : ""}<small class="error" id="e-${f.key}" aria-live="polite"></small></div>`;
}
function buildForm() {
  $("#wizardBody").innerHTML = STEPS.map((step, index) => `<section class="wizard-step" data-step="${index}" hidden aria-labelledby="sh-${step.id}"><div class="step-intro"><h3 id="sh-${step.id}" tabindex="-1">${esc(step.heading)}</h3><p>${esc(step.intro)}</p>${index < REVIEW && step.fields.some((f) => f.required) ? `<p class="req-note">Fields marked <span class="req">*</span> are required.</p>` : ""}</div>${index === REVIEW ? `<div id="reviewBody"></div>` : `<div class="form-grid">${step.fields.map((f) => fieldHtml(f, step)).join("")}</div>`}</section>`).join("");
  $("#stepper").innerHTML = STEPS.map((step, index) => `<li><button type="button" class="step-btn" data-goto="${index}" aria-label="Step ${index + 1}: ${esc(step.heading)}"><span class="step-num">${index + 1}</span><span class="step-name">${esc(step.title)}</span></button></li>`).join("");
}
function readForm() {
  const form = $("#memberForm"); const data = {};
  FIELDS.forEach((f) => { const el = form.elements[f.key]; if (!el || isHidden(f.key)) return; data[f.key] = f.type === "checkbox" ? el.checked : String(el.value ?? "").trim(); });
  return data;
}
function writeForm(data) {
  const form = $("#memberForm");
  FIELDS.forEach((f) => { const el = form.elements[f.key]; if (!el) return; if (f.key === "centre") refreshCentreOptions(data.centre); else if (f.type === "checkbox") el.checked = !!data[f.key]; else el.value = data[f.key] ?? ""; });
}
// Offers the fellowship centres under the chosen institution, keeping the selection when it still applies.
function refreshCentreOptions(selected) {
  const form = $("#memberForm"), select = form.elements.centre;
  const names = formCtx().centres[form.elements.institution.value] || [];
  const keep = selected ?? select.value;
  select.innerHTML = `<option value="">${names.length ? "Select a fellowship centre" : "Choose the institution first"}</option>${names.map((n) => `<option>${esc(n)}</option>`).join("")}`;
  select.value = names.includes(keep) ? keep : names.length === 1 ? names[0] : "";
}
// Shows only the member types that suit the chosen institution (e.g. Corpers Fellowship → Corps member).
function updateRoleChoices(form, ctx) {
  const limit = R.memberTypesOf(R.roleOf(state.user));
  const allowed = S.optionsOf(S.FIELDS.find((f) => f.key === "role"), ctx, {institution: form.elements.institution.value}).filter((t) => !limit || limit.includes(t));
  form.querySelectorAll('[name="role"]').forEach((input) => {
    const ok = allowed.includes(input.value);
    input.closest("label").hidden = !ok;
    if (!ok && input.checked) input.checked = false;
  });
  if (allowed.length === 1) form.querySelector(`[name="role"][value="${allowed[0]}"]`).checked = true;
}
function applyConditions() {
  refreshCentreOptions();
  updateRoleChoices($("#memberForm"), formCtx());
  if (femaleOnly()) {
    const form = $("#memberForm");
    form.querySelector('[name="gender"][value="Male"]').closest("label").hidden = true;
    form.querySelector('[name="gender"][value="Female"]').checked = true;
  }
  const data = readForm();
  FIELDS.forEach((f) => { if (f.when) $(`[data-field="${f.key}"]`).hidden = !S.fieldShown(f, data); });
  ["kinName", "kinPhone"].forEach((key) => { $(`#f-${key}`).readOnly = data.kinSameAsParent; });
  $("#f-kinRelationship").disabled = data.kinSameAsParent;
}
function syncKin() {
  const form = $("#memberForm");
  if (!form.elements.kinSameAsParent.checked) return;
  form.elements.kinName.value = form.elements.parentName.value;
  form.elements.kinPhone.value = form.elements.parentPhone.value;
  form.elements.kinRelationship.value = form.elements.parentRelationship.value;
}
const fieldError = (f, data) => S.fieldError(f, data, formCtx());
function showFieldError(key, message) {
  const wrap = $(`[data-field="${key}"]`); if (!wrap) return;
  wrap.classList.toggle("has-error", !!message);
  $(`#e-${key}`).textContent = message;
  wrap.querySelectorAll("input, select, textarea").forEach((el) => { if (message) el.setAttribute("aria-invalid", "true"); else el.removeAttribute("aria-invalid"); });
}
function validateStep(index) {
  if (index === REVIEW) {
    if (wiz.mode === "edit") return true;
    const ok = $("#consent").checked;
    $("#consentWrap").classList.toggle("has-error", !ok);
    $("#e-consent").textContent = ok ? "" : "Please confirm consent before saving.";
    return ok ? true : "consent";
  }
  const data = readForm(); let first = null;
  STEPS[index].fields.filter((f) => f.key && !isHidden(f.key)).forEach((f) => { const message = fieldError(f, data); showFieldError(f.key, message); if (message && !first) first = f.key; });
  return first || true;
}
function focusField(key) {
  const el = key === "consent" ? $("#consent") : $(`[data-field="${key}"] input, [data-field="${key}"] select, [data-field="${key}"] textarea`);
  el?.focus(); el?.closest(".field, .consent")?.scrollIntoView({block: "center"});
}
function updateStepper() {
  $$(".step-btn").forEach((button) => {
    const index = Number(button.dataset.goto);
    const reachable = wiz.mode === "edit" || index <= wiz.reached;
    const done = index !== wiz.step && (wiz.mode === "edit" || index < wiz.reached);
    button.classList.toggle("current", index === wiz.step);
    button.classList.toggle("done", done);
    button.toggleAttribute("data-reachable", reachable && index !== wiz.step);
    button.setAttribute("aria-current", index === wiz.step ? "step" : "false");
    button.querySelector(".step-num").textContent = done ? "✓" : String(index + 1);
  });
  const last = wiz.step === REVIEW;
  $("#stepCount").textContent = `Step ${wiz.step + 1} of ${STEPS.length} · ${STEPS[wiz.step].heading}`;
  $("#wizBack").textContent = wiz.step === 0 ? "Cancel" : "Back";
  $("#wizNext").textContent = wiz.saving ? "Saving…" : last ? (wiz.mode === "edit" ? "Save changes" : "Save member") : `Continue to ${STEPS[wiz.step + 1].title.toLowerCase()}`;
  $("#wizAnother").hidden = !(last && wiz.mode === "add");
  $("#wizSaveNow").hidden = !(wiz.mode === "edit" && !last);
  ["#wizNext", "#wizAnother", "#wizSaveNow"].forEach((s) => { $(s).disabled = wiz.saving; });
}
function goStep(index, {focus = true} = {}) {
  wiz.step = index; wiz.reached = Math.max(wiz.reached, index);
  $$(".wizard-step").forEach((section) => { section.hidden = Number(section.dataset.step) !== index; });
  if (index === REVIEW) renderReview();
  updateStepper();
  $("#wizardBody").scrollTop = 0;
  if (!focus) return;
  const section = $(`.wizard-step[data-step="${index}"]`);
  const first = index === REVIEW ? section.querySelector("h3") : section.querySelector(".field:not([hidden]) input:not([readonly]), .field:not([hidden]) select:not(:disabled), .field:not([hidden]) textarea");
  first?.focus({preventScroll: true});
}
function renderReview() {
  const data = readForm();
  const cards = detailSections(data).map((section) => `<div class="review-card"><header><h4>${esc(section.heading)}</h4><button type="button" class="text-link" data-goto="${section.index}">Edit</button></header><dl>${section.rows.map((row) => `<div class="${row.f.wide || row.f.type === "textarea" ? "wide" : ""}"><dt>${esc(row.label)}</dt><dd${row.value ? "" : ' class="empty"'}>${esc(row.value || "Not provided")}</dd></div>`).join("")}</dl></div>`).join("");
  const consent = wiz.mode === "add" ? `<div class="consent" id="consentWrap"><label class="check"><input type="checkbox" id="consent" aria-describedby="e-consent"><span>I confirm this member has agreed to DLCF Ondo Region keeping these details for fellowship care and administration. <span class="req">*</span></span></label><div class="field"><small class="error" id="e-consent" aria-live="polite"></small></div></div>` : "";
  $("#reviewBody").innerHTML = `<div id="dupeWarning"></div>${cards}${consent}`;
  api("/api/members/duplicates", {method: "POST", body: {phone: data.phone, email: data.email, excludeId: wiz.member?.id}}).then(({matches}) => {
    if (!matches.length || !$("#dupeWarning")) return;
    $("#dupeWarning").innerHTML = `<div class="notice notice-warn" role="status"><span>⚠</span><span><strong>Possible duplicate.</strong> ${matches.map((m) => `${esc(m.name)} (${esc(m.centre)}) has the same ${esc(m.reasons.join(" and "))}`).join("; ")}. Check this isn’t the same person before saving.</span></div>`;
  }).catch(() => {});
}
function openForm(member = null) {
  buildForm();
  Object.assign(wiz, {step: 0, reached: 0, mode: member ? "edit" : "add", member, dirty: false, saving: false});
  $("#formKicker").textContent = member ? "EDIT MEMBER" : "NEW MEMBER";
  $("#formTitle").textContent = member ? member.name : "Add a member";
  const preset = allowedCentres().find((c) => String(c.id) === String(state.centreFilter)) || (allowedCentres().length === 1 ? allowedCentres()[0] : null);
  writeForm(member || {role: "Student", institution: preset?.institution || formCtx().institutions[0], centre: preset?.name, status: "New member"});
  applyConditions();
  closeModals(true);
  $("#formBackdrop").hidden = false;
  goStep(0);
}
const saveFromForm = guard(async ({another = false} = {}) => {
  if (wiz.saving) return;
  for (let index = 0; index < REVIEW; index++) {
    const result = validateStep(index);
    if (result !== true) { goStep(index, {focus: false}); validateStep(index); focusField(result); toast(`Some details in “${STEPS[index].heading}” need attention.`); return; }
  }
  if (wiz.step === REVIEW) { const result = validateStep(REVIEW); if (result !== true) { focusField(result); return; } }
  const data = readForm();
  wiz.saving = true; updateStepper();
  let saved;
  try {
    saved = wiz.mode === "edit"
      ? await api(`/api/members/${wiz.member.id}`, {method: "PUT", body: {...data, updatedAt: wiz.member.updatedAt}})
      : await api("/api/members", {method: "POST", body: data});
  } catch (error) {
    wiz.saving = false; updateStepper();
    if (error.status === 400 && error.data.errors) {
      const keys = Object.keys(error.data.errors);
      const step = STEPS.findIndex((s) => s.fields.some((f) => keys.includes(f.key)));
      if (step > -1) { goStep(step, {focus: false}); keys.forEach((k) => showFieldError(k, error.data.errors[k])); focusField(keys.find((k) => STEPS[step].fields.some((f) => f.key === k))); }
    }
    throw error;
  }
  wiz.saving = false; wiz.dirty = false;
  await refreshData();
  if (another) {
    const keep = {role: data.role, institution: data.institution, centre: data.centre};
    openForm(); writeForm({...keep, status: "New member"}); applyConditions();
    toast(`${saved.name} saved. Ready for the next member.`);
    return;
  }
  closeModals(true);
  toast(wiz.mode === "edit" ? `${saved.name}’s details were updated.` : `${saved.name} was added to ${saved.centre}.`);
  if (wiz.mode === "edit") openMember(saved.id);
});
function onFormSubmit(event) {
  event.preventDefault();
  if (wiz.step === REVIEW) { saveFromForm(); return; }
  const result = validateStep(wiz.step);
  if (result !== true) { focusField(result); return; }
  goStep(wiz.step + 1);
}
function onFormInput(event) {
  const target = event.target;
  if (target.id === "consent") { if (target.checked) { $("#consentWrap").classList.remove("has-error"); $("#e-consent").textContent = ""; } return; }
  wiz.dirty = true;
  if (target.name === "kinSameAsParent" || target.name?.startsWith("parent")) syncKin();
  if (CONDITION_KEYS.has(target.name) || target.name === "kinSameAsParent" || target.name === "institution") applyConditions();
  const f = FIELDS.find((item) => item.key === target.name);
  if (f && target.closest(".field")?.classList.contains("has-error")) showFieldError(f.key, fieldError(f, readForm()));
  if (target.name === "kinSameAsParent" && target.checked) ["kinName", "kinPhone", "kinRelationship"].forEach((key) => showFieldError(key, ""));
}
function onFormBlur(event) {
  const target = event.target;
  const f = FIELDS.find((item) => item.key === target.name); if (!f) return;
  if (f.type === "tel" && target.value) { target.value = S.formatPhone(target.value); syncKin(); }
  if (target.type === "text" || target.type === "email") target.value = target.value.replace(/\s+/g, " ").trim();
  if (target.value) showFieldError(f.key, fieldError(f, readForm()));
}
function onStepClick(event) {
  const button = event.target.closest("[data-goto]"); if (!button) return;
  const index = Number(button.dataset.goto);
  if (index === wiz.step || (wiz.mode === "add" && index > wiz.reached)) return;
  if (index > wiz.step && wiz.mode === "add") { for (let i = wiz.step; i < index; i++) { const result = validateStep(i); if (result !== true) { goStep(i); focusField(result); return; } } }
  goStep(index);
}

// ---- Registrations awaiting approval ------------------------------------------------------
let registrations = [];
async function loadRegistrations() {
  ({items: registrations} = await api("/api/members/pending"));
  renderRegistrations();
}
function renderRegistrations() {
  const words = searchWords($("#registrationSearch").value);
  const centre = state.centres.find((c) => String(c.id) === String(state.registrationCentre || ""));
  $("#registrationCentreChip").hidden = !centre;
  if (centre) $("#registrationCentreName").textContent = `${centre.name} only`;
  const found = registrations.filter((m) => (!centre || m.centreId === centre.id) && matches([m.name, m.phone, m.centre, m.course, m.institution, m.email].join(" "), words));
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE));
  state.registrationPage = Math.min(state.registrationPage, pages);
  const shown = found.slice((state.registrationPage - 1) * PER_PAGE, state.registrationPage * PER_PAGE);
  $("#registrationRows").innerHTML = shown.map((m) => `<tr data-registration="${m.id}"><td class="cell-main"><div class="member-cell"><div class="avatar ${toneFor(m.id)}">${esc(m.initials)}</div><span><strong>${highlight(m.name, words)}</strong><small>${highlight(m.course, words)}${m.role === "Student" ? ` · ${esc(m.level)}` : ""}</small></span></div></td><td data-label="Fellowship centre">${highlight(m.centre, words)}<small class="cell-sub">${esc(state.centres.find((c) => c.id === m.centreId)?.institutionShort || "")}</small></td><td data-label="Phone">${m.phone ? `<a href="tel:${esc(m.phone.replace(/\s/g, ""))}">${highlight(m.phone, words)}</a>` : `<span class="cell-sub">${isHidden("phone") ? "Hidden" : "—"}</span>`}</td><td data-label="Registered">${esc(formatTime(m.createdAt))}</td><td class="user-actions"><button class="text-link" data-registration-action="view">View</button><button class="text-link" data-registration-action="approve">Approve</button><button class="text-link danger-link" data-registration-action="reject">Reject</button></td></tr>`).join("");
  $("#registrationsEmpty").hidden = registrations.length > 0;
  $("#registrationsNoMatch").hidden = !registrations.length || found.length > 0;
  $("#registrationSearch").closest(".search-row").hidden = registrations.length === 0;
  renderPager($("#registrationsPager"), {page: state.registrationPage, total: found.length, noun: found.length === 1 ? "registration" : "registrations", onPage: (n) => { state.registrationPage = n; renderRegistrations(); scrollToList("#registrationsView"); }});
}
const registrationAction = guard(async (event) => {
  const button = event.target.closest("[data-registration-action]"); if (!button) return;
  const member = registrations.find((m) => m.id === Number(button.closest("[data-registration]").dataset.registration));
  const action = button.dataset.registrationAction;
  if (action === "view") return openMember(member.id);
  let body;
  const who = {name: member.name, detail: [member.centre, member.course || member.role].filter(Boolean).join(" · ")};
  if (action === "approve" && !await ask({title: "Approve this registration?", text: `${member.name} will become a member of ${member.centre} and appear in the directory.`, subject: who, confirm: "Approve", tone: "success"})) return;
  if (action === "reject") {
    const reason = await ask({title: "Reject this registration?", text: "It will be removed from this list.", subject: who, confirm: "Reject", tone: "danger", icon: "warning", input: {label: "Reason (optional)", help: "Kept in the audit log, not sent to the person.", placeholder: "e.g. Registered twice"}});
    if (reason === null) return;
    body = {reason};
  }
  await api(`/api/members/${member.id}/${action}`, {method: "POST", body});
  await Promise.all([loadRegistrations(), loadStats()]);
  toast(action === "approve" ? `${member.name} is now a member of ${member.centre}.` : `The registration of ${member.name} was rejected.`);
});
$("#registrationRows").addEventListener("click", registrationAction);
$("#registrationCentreClear").addEventListener("click", () => { state.registrationCentre = ""; state.registrationPage = 1; renderRegistrations(); });
$("#copyRegisterLink").addEventListener("click", async () => {
  const link = `${window.location.origin}/register`;
  try { await navigator.clipboard.writeText(link); toast(`Copied ${link}`); } catch { await ask({title: "Copy the registration link", text: "Select the link below and copy it.", confirm: "Done", cancel: "Close", icon: "question", input: {label: "Registration link", value: link}}); }
});

// ---- Fellowship centres ---------------------------------------------------------------------
let centreAdmin = null; // {institutions, centres with member/pastor counts}, loaded for anyone who can change centres
const canEditCentres = () => can("centres.manage") || can("centres.map");
const canShapeRegion = () => can("centres.manage") && isRegional();   // add and remove centres
let editingCentre = null;
async function loadCentres() {
  centreAdmin = await api("/api/centres");
  state.centres = centreAdmin.centres.map(({members, pastors, ...c}) => c);
  $("#schoolFilter").innerHTML = centreOptions("All centres", allowedCentres()); $("#schoolFilter").value = state.centreFilter;
  renderCentresView();
}
function renderCentresView() {
  const stats = state.stats; if (!stats) return;
  const statFor = (id) => stats.centres.find((c) => c.id === id) || {total: 0, staff: 0};
  const manage = canShapeRegion(), edit = canEditCentres();
  const institutions = manage && centreAdmin ? centreAdmin.institutions
    : [...new Map(allowedCentres().map((c) => [c.institutionId, {id: c.institutionId, name: c.institution, shortName: c.institutionShort, code: c.institutionCode}])).values()];
  $("#centresView").innerHTML = institutions.map((inst) => {
    const list = allowedCentres().filter((c) => c.institutionId === inst.id);
    const total = list.reduce((sum, c) => sum + statFor(c.id).total, 0);
    const cards = list.map((c, i) => {
      const s = statFor(c.id), pastors = centreAdmin?.centres.find((x) => x.id === c.id)?.pastors;
      return `<div class="centre-detail-card"><div class="centre-card-icon tone-${i % 3}">▤</div><span class="centre-card-count">${plural(s.total, "member")}</span><h2>${esc(c.name)}</h2><p>${c.institutionKind === "corpers" ? plural(s.corps || 0, "corps member") : `${plural(s.total - s.staff - (s.corps || 0), "student")}${R.memberTypesOf(R.roleOf(state.user))?.includes("Staff") === false ? "" : `, ${fmt(s.staff)} staff`}`}${pastors !== undefined ? ` · ${pastors ? plural(pastors, "pastor") : "no pastor yet"}` : ""}</p><div class="centre-card-bottom"><button class="text-link" data-centre="${c.id}"><i class="centre-dot ${dotFor(c)}"></i>View members ›</button>${c.mapUrl ? `<a class="text-link" href="${esc(c.mapUrl)}" target="_blank" rel="noopener noreferrer">Directions ↗</a>` : ""}${edit ? `<span class="centre-card-actions"><button class="text-link" data-centre-action="rename" data-id="${c.id}">${can("centres.manage") ? "Edit" : c.mapUrl ? "Change location" : "Set location"}</button>${manage ? `<button class="text-link danger-link" data-centre-action="remove" data-id="${c.id}">Remove</button>` : ""}</span>` : ""}</div></div>`;
    }).join("");
    return `<section class="institution-group"><header class="institution-head"><div><div class="panel-kicker">${esc(inst.shortName)}</div><h2>${esc(inst.name)}</h2><p>${plural(list.length, "fellowship centre")} · ${plural(total, "member")}</p></div>${manage ? `<button class="button button-secondary" data-add-centre="${inst.id}">＋ Add centre</button>` : ""}</header><div class="centre-cards">${cards || `<p class="institution-empty">No fellowship centres yet.</p>`}</div></section>`;
  }).join("");
  $$("#centresView [data-centre]").forEach((button) => { button.onclick = () => openCentre(Number(button.dataset.centre)); });
}
function openCentreForm({institutionId, centre = null}) {
  editingCentre = centre;
  const form = $("#centreForm"); form.reset();
  $("#centreFormKicker").textContent = centre ? "EDIT FELLOWSHIP CENTRE" : "NEW FELLOWSHIP CENTRE";
  $("#centreFormTitle").textContent = centre ? centre.name : "Add a fellowship centre";
  $("#centreSave").textContent = centre ? "Save changes" : "Add centre";
  $("#c-institutionId").innerHTML = (centreAdmin?.institutions || []).map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join("");
  form.elements.institutionId.value = centre?.institutionId || institutionId;
  form.elements.institutionId.disabled = !!centre;
  form.elements.name.value = centre?.name || "";
  form.elements.name.disabled = !can("centres.manage");   // a map-location-only role can't rename
  form.elements.mapUrl.value = centre?.mapUrl || "";
  ["institutionId", "name", "mapUrl"].forEach((k) => setError(`#ce-${k}`, ""));
  $("#centreFormError").hidden = true;
  closeModals(true);
  $("#centreBackdrop").hidden = false;
  (form.elements.name.disabled ? form.elements.mapUrl : form.elements.name).focus();
}
const saveCentre = guard(async (event) => {
  event.preventDefault();
  const form = $("#centreForm");
  const body = {name: form.elements.name.value.trim(), mapUrl: form.elements.mapUrl.value.trim(), institutionId: Number(form.elements.institutionId.value)};
  ["institutionId", "name", "mapUrl"].forEach((k) => setError(`#ce-${k}`, ""));
  try {
    const {centre} = editingCentre ? await api(`/api/centres/${editingCentre.id}`, {method: "PATCH", body: can("centres.manage") ? {name: body.name, mapUrl: body.mapUrl} : {mapUrl: body.mapUrl}}) : await api("/api/centres", {method: "POST", body});
    closeModals(true);
    await Promise.all([loadCentres(), loadStats()]);
    toast(editingCentre ? `${centre.name} was updated.` : `${centre.name} was added. You can now assign a campus pastor to it under Users.`);
  } catch (error) {
    if (error.data?.errors) Object.entries(error.data.errors).forEach(([k, v]) => setError(`#ce-${k}`, v));
    $("#centreFormError").textContent = error.message; $("#centreFormError").hidden = false;
  }
});
const centreAction = guard(async (event) => {
  const add = event.target.closest("[data-add-centre]");
  if (add) return openCentreForm({institutionId: Number(add.dataset.addCentre)});
  const button = event.target.closest("[data-centre-action]"); if (!button) return;
  const centre = state.centres.find((c) => c.id === Number(button.dataset.id));
  if (button.dataset.centreAction === "rename") return openCentreForm({centre});
  if (!await ask({title: `Remove ${centre.name}?`, text: `It will be removed from ${centre.institution}. This is only possible if no members or users have ever been assigned to it.`, confirm: "Remove centre", tone: "danger"})) return;
  try { await api(`/api/centres/${centre.id}`, {method: "DELETE"}); }
  catch (error) { if (error.status === 409) return toast(error.message); throw error; }
  await Promise.all([loadCentres(), loadStats()]);
  toast(`${centre.name} was removed.`);
});

// ---- Users (anyone whose role can manage accounts) --------------------------------------------
let users = [], roles = [];
let editingUser = null;
async function loadUsers() {
  const [userList, roleList] = await Promise.all([api("/api/users"), api("/api/roles")]);
  users = userList.items; roles = roleList.items;
  renderUsers();
}
function renderUsers() {
  const words = searchWords($("#userSearch").value);
  const centreOf = (u) => u.centreIds.length ? u.centreIds.map((id) => state.centres.find((c) => c.id === id)?.name || "").filter(Boolean).join(", ") : "All centres";
  const found = users.filter((u) => matches([u.fullName, u.email, u.roleLabel, centreOf(u)].join(" "), words));
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE));
  state.userPage = Math.min(state.userPage, pages);
  $("#userRows").innerHTML = found.slice((state.userPage - 1) * PER_PAGE, state.userPage * PER_PAGE).map((u) => {
    const locked = u.lockedUntil && new Date(u.lockedUntil) > new Date();
    const status = !u.isActive ? ["Deactivated", "status-inactive"] : locked ? ["Locked", "status-new"] : u.mustChangePassword ? ["Awaiting first sign-in", "status-new"] : ["Active", "status-active"];
    const self = u.id === state.user.id;
    return `<tr data-user="${u.id}"><td class="cell-main"><div class="member-cell"><div class="avatar ${toneFor(u.email.length)}">${esc(u.fullName.split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase())}</div><span><strong>${highlight(u.fullName, words)}${self ? " (you)" : ""}</strong><small>${highlight(u.email, words)}</small></span></div></td><td data-label="Role">${highlight(u.roleLabel, words)}</td><td data-label="Centre">${highlight(centreOf(u), words)}</td><td data-label="Status"><span class="status-badge ${status[1]}"><i></i>${status[0]}</span></td><td data-label="Last sign-in">${u.lastLoginAt ? esc(formatTime(u.lastLoginAt)) : "Never"}</td><td class="user-actions">${u.canManage ? `<button class="text-link" data-user-action="edit">Edit</button><button class="text-link" data-user-action="reset">Reset password</button>${locked ? `<button class="text-link" data-user-action="unlock">Unlock</button>` : ""}${self ? "" : `<button class="text-link ${u.isActive ? "danger-link" : ""}" data-user-action="${u.isActive ? "deactivate" : "activate"}">${u.isActive ? "Deactivate" : "Reactivate"}</button>`}` : `<span class="cell-sub">Managed by a higher role</span>`}</td></tr>`;
  }).join("");
  $("#usersNoMatch").hidden = found.length > 0;
  renderPager($("#usersPager"), {page: state.userPage, total: found.length, noun: found.length === 1 ? "account" : "accounts", onPage: (n) => { state.userPage = n; renderUsers(); scrollToList("#usersView"); }});
}
// Centres grouped by institution, as tick boxes. Someone who doesn't cover every centre can only give out their own.
function centreChecks(selected = []) {
  const groups = [];
  allowedCentres().forEach((c) => { let g = groups.find((x) => x.name === c.institution); if (!g) groups.push(g = {name: c.institution, centres: []}); g.centres.push(c); });
  return groups.map((g) => `<div class="centre-picker-group"><h4>${esc(g.name)}</h4><div class="check-grid">${g.centres.map((c) => `<label class="check"><input type="checkbox" name="centreIds" value="${c.id}"${selected.includes(c.id) ? " checked" : ""}><span>${esc(c.name)}</span></label>`).join("")}</div></div>`).join("");
}
const centreNames = (ids) => ids.map((id) => state.centres.find((c) => c.id === id)?.name).filter(Boolean).join(", ");
function openUserForm(user = null) {
  editingUser = user;
  const form = $("#userForm"); form.reset();
  $("#userFormKicker").textContent = user ? "EDIT USER" : "NEW USER";
  $("#userFormTitle").textContent = user ? user.fullName : "Add a user";
  $("#userSave").textContent = user ? "Save changes" : "Create account";
  $("#u-centres").innerHTML = centreChecks(user?.centreIds || []);
  if (!user && allowedCentres().length === 1) $('#u-centres [name="centreIds"]').checked = true;
  // Only roles this user may give out (never more access than their own).
  const offered = roles.filter((r) => r.assignable || r.code === user?.role);
  $("#u-roles").innerHTML = offered.map((r) => `<label class="choice"><input type="radio" name="role" value="${esc(r.code)}"><span>${esc(r.label)}</span></label>`).join("");
  form.elements.fullName.value = user?.fullName || "";
  form.elements.email.value = user?.email || "";
  form.elements.email.disabled = !!user;
  form.elements.role.value = user?.role || (offered.find((r) => r.code === "campus_pastor") || offered.find((r) => !r.system) || offered[0])?.code || "";
  ["fullName", "email", "role", "centreIds"].forEach((k) => setError(`#ue-${k}`, ""));
  $("#userFormError").hidden = true;
  updateUserRole();
  closeModals(true);
  $("#userBackdrop").hidden = false;
  form.elements.fullName.focus();
}
const roleByCode = (code) => roles.find((r) => r.code === code);
function updateUserRole() {
  const role = roleByCode($("#userForm").elements.role.value);
  const fixed = role?.centreIds?.length && R.needsCentre(role);   // the role names its own centres
  $('[data-field="centreIds"]').hidden = !R.needsCentre(role) || !!fixed;
  $("#roleHelp").textContent = role ? [role.description, fixed ? `Looks after: ${centreNames(role.centreIds)} (set by the role).` : "", role.hiddenFields.length ? `Can’t see: ${role.hiddenFields.map(fieldName).join(", ")}.` : ""].filter(Boolean).join(" ") : "";
}
const saveUser = guard(async (event) => {
  event.preventDefault();
  const form = $("#userForm");
  const chosenCentres = [...form.querySelectorAll('[name="centreIds"]:checked')].map((input) => Number(input.value));
  const body = {fullName: form.elements.fullName.value.trim(), role: form.elements.role.value, centreIds: R.needsCentre(roleByCode(form.elements.role.value)) && !roleByCode(form.elements.role.value)?.centreIds?.length ? chosenCentres : []};
  if (!editingUser) body.email = form.elements.email.value.trim();
  ["fullName", "email", "role", "centreIds"].forEach((k) => setError(`#ue-${k}`, ""));
  try {
    const result = editingUser ? await api(`/api/users/${editingUser.id}`, {method: "PATCH", body}) : await api("/api/users", {method: "POST", body});
    closeModals(true);
    await loadUsers();
    if (result.temporaryPassword) showTempPassword(result.user, result.temporaryPassword, "Account created");
    else toast(`${result.user.fullName}’s account was updated.`);
  } catch (error) {
    if (error.data?.errors) Object.entries(error.data.errors).forEach(([k, v]) => setError(`#ue-${k}`, v));
    $("#userFormError").textContent = error.message; $("#userFormError").hidden = false;
  }
});
function showTempPassword(user, password, title) {
  $("#tempTitle").textContent = title;
  $("#tempName").textContent = user.fullName;
  $("#tempPassword").textContent = password;
  $("#tempBackdrop").hidden = false;
  $("#copyTemp").focus();
}
const userAction = guard(async (event) => {
  const button = event.target.closest("[data-user-action]"); if (!button) return;
  const user = users.find((u) => u.id === button.closest("[data-user]").dataset.user);
  const action = button.dataset.userAction;
  if (action === "edit") return openUserForm(user);
  if (action === "reset") {
    if (!await ask({title: "Reset this password?", text: "They’ll be signed out everywhere and must sign in with a new temporary password.", subject: {name: user.fullName, detail: user.email}, confirm: "Reset password", icon: "key"})) return;
    const result = await api(`/api/users/${user.id}/reset-password`, {method: "POST"});
    await loadUsers();
    return showTempPassword(result.user, result.temporaryPassword, "Password reset");
  }
  if (action === "deactivate" && !await ask({title: "Deactivate this account?", text: "They’ll be signed out immediately and won’t be able to sign in until the account is reactivated.", subject: {name: user.fullName, detail: user.email}, confirm: "Deactivate", tone: "danger", icon: "warning"})) return;
  const body = action === "unlock" ? {unlock: true} : {isActive: action === "activate"};
  const result = await api(`/api/users/${user.id}`, {method: "PATCH", body});
  await loadUsers();
  toast(action === "unlock" ? `${result.user.fullName} can sign in again.` : `${result.user.fullName} was ${action === "activate" ? "reactivated" : "deactivated"}.`);
});

// ---- Roles & access (super admin) -------------------------------------------------------------
const fieldName = (key) => { const f = FIELDS.find((x) => x.key === key); return f ? S.groupLabel(f) : key; };
const HIDEABLE = R.hideable(FIELDS);
let editingRole = null;
async function loadRoles() {
  ({items: roles} = await api("/api/roles"));
  renderRoles();
}
function renderRoles() {
  const permissionName = (key) => R.PERMISSIONS.find((p) => p.key === key)?.label || key;
  $("#roleList").innerHTML = roles.map((r) => {
    const perms = r.system ? ["Everything, including defining roles"] : r.permissions.map(permissionName);
    const scope = `${r.regional ? "Every centre" : r.centreIds?.length ? centreNames(r.centreIds) : "Selected centres for each account"}${R.memberTypesOf(r) ? ` · ${R.memberTypesOf(r).map((t) => t.toLowerCase() + "s").join(" and ")} only` : ""}${r.femaleOnly ? " · female members only" : ""}`;
    const hidden = r.hiddenFields.length ? `<p class="role-hidden"><strong>Can’t see:</strong> ${esc(r.hiddenFields.map(fieldName).join(", "))}</p>` : `<p class="role-hidden role-hidden-none">Sees every member detail</p>`;
    return `<article class="role-card${r.system ? " role-card-system" : ""}" data-role="${esc(r.code)}"><header><div><h3>${esc(r.label)}${r.system ? ` <span class="role-tag">Fixed</span>` : ""}</h3><p>${esc(r.description || "")}</p></div><span class="role-count">${plural(r.users, "account")}</span></header><p class="role-scope">${esc(scope)}</p><ul class="role-perms">${perms.length ? perms.map((p) => `<li>${esc(p)}</li>`).join("") : `<li class="role-perm-none">View members only</li>`}</ul>${hidden}${r.system ? "" : `<footer><button class="text-link" data-role-action="edit">Edit role</button></footer>`}</article>`;
  }).join("");
}
function openRoleForm(role = null) {
  editingRole = role;
  const form = $("#roleForm"); form.reset();
  $("#roleFormKicker").textContent = role ? "EDIT ROLE" : "NEW ROLE";
  $("#roleFormTitle").textContent = role ? role.label : "Create a role";
  $("#roleSave").textContent = role ? "Save role" : "Create role";
  $("#roleDelete").hidden = !role;
  $("#rolePermissions").innerHTML = R.PERMISSIONS.filter((p) => !p.superOnly).map((p) => `<label class="check"><input type="checkbox" name="permission" value="${p.key}"${role?.permissions.includes(p.key) ? " checked" : ""}><span>${esc(p.label)}</span></label>`).join("");
  $("#roleFields").innerHTML = STEPS.slice(0, REVIEW).map((step) => {
    const fields = HIDEABLE.filter((f) => step.fields.includes(f));
    return fields.length ? `<div class="role-field-group"><h4>${esc(step.heading)}</h4><div class="check-grid">${fields.map((f) => `<label class="check"><input type="checkbox" name="visibleField" value="${f.key}"${role?.hiddenFields.includes(f.key) ? "" : " checked"}><span>${esc(S.groupLabel(f))}</span></label>`).join("")}</div></div>` : "";
  }).join("");
  form.elements.label.value = role?.label || "";
  form.elements.description.value = role?.description || "";
  form.querySelector(`[name="regional"][value="${role?.regional ? "yes" : "no"}"]`).checked = true;
  $("#roleCentres").innerHTML = centreChecks(role?.centreIds || []);
  updateRoleScope();
  form.elements.femaleOnly.checked = !!role?.femaleOnly;
  const types = R.memberTypesOf(role) || R.MEMBER_TYPES;
  form.querySelectorAll('[name="memberTypes"]').forEach((input) => { input.checked = types.includes(input.value); });
  ["label", "centreIds", "memberTypes"].forEach((k) => setError(`#re-${k}`, ""));
  $("#roleFormError").hidden = true;
  closeModals(true);
  $("#roleBackdrop").hidden = false;
  form.elements.label.focus();
}
// The centre list only applies to roles limited to selected centres.
function updateRoleScope() {
  $("#roleCentresField").hidden = $("#roleForm").querySelector('[name="regional"]:checked')?.value === "yes";
}
const saveRole = guard(async (event) => {
  event.preventDefault();
  const form = $("#roleForm");
  const checked = (name) => [...form.querySelectorAll(`[name="${name}"]:checked`)].map((input) => input.value);
  const visible = checked("visibleField");
  const body = {label: form.elements.label.value.trim(), description: form.elements.description.value.trim(), regional: form.querySelector('[name="regional"]:checked')?.value === "yes", femaleOnly: form.elements.femaleOnly.checked, memberTypes: checked("memberTypes"), permissions: checked("permission"), hiddenFields: HIDEABLE.map((f) => f.key).filter((key) => !visible.includes(key))};
  body.centreIds = body.regional ? [] : checked("centreIds").map(Number);
  ["label", "centreIds", "memberTypes"].forEach((k) => setError(`#re-${k}`, ""));
  try {
    const {role} = editingRole ? await api(`/api/roles/${editingRole.code}`, {method: "PATCH", body}) : await api("/api/roles", {method: "POST", body});
    closeModals(true);
    await loadRoles();
    toast(editingRole ? `${role.label} was updated. Accounts with this role get the new access straight away.` : `${role.label} was created. Assign it to accounts under Users.`);
  } catch (error) {
    ["label", "centreIds", "memberTypes"].forEach((k) => { if (error.data?.errors?.[k]) setError(`#re-${k}`, error.data.errors[k]); });
    $("#roleFormError").textContent = error.message; $("#roleFormError").hidden = false;
  }
});
const deleteRole = guard(async () => {
  const role = editingRole; if (!role) return;
  if (!await ask({title: `Remove the role “${role.label}”?`, text: "This is only possible if no account has ever been given it.", confirm: "Remove role", tone: "danger"})) return;
  try { await api(`/api/roles/${role.code}`, {method: "DELETE"}); }
  catch (error) { $("#roleFormError").textContent = error.message; $("#roleFormError").hidden = false; return; }
  closeModals(true);
  await loadRoles();
  toast(`${role.label} was removed.`);
});
$("#addRole").addEventListener("click", () => openRoleForm());
$("#roleList").addEventListener("click", (event) => { const button = event.target.closest("[data-role-action]"); if (button) openRoleForm(roles.find((r) => r.code === button.closest("[data-role]").dataset.role)); });
$("#roleForm").addEventListener("submit", saveRole);
$("#roleForm").addEventListener("change", (event) => { if (event.target.name === "regional") updateRoleScope(); });
$("#roleDelete").addEventListener("click", deleteRole);
$("#roleForm").addEventListener("click", (event) => {
  const button = event.target.closest("[data-fields]"); if (!button) return;
  $$('#roleFields [name="visibleField"]').forEach((input) => { input.checked = button.dataset.fields === "all"; });
});

// ---- Audit log -----------------------------------------------------------------------------
let auditRequest = 0, auditItems = [];
async function loadAuditMeta() {
  const {items, categories} = await api("/api/audit/actors");
  const keepCategory = $("#auditCategory").value, keepActor = $("#auditActor").value;
  $("#auditCategory").innerHTML = `<option value="">All categories</option>${categories.map((c) => `<option${c === keepCategory ? " selected" : ""}>${esc(c)}</option>`).join("")}`;
  $("#auditActor").innerHTML = `<option value="">Everyone</option>${items.map((a) => `<option value="${esc(a.email)}"${a.email === keepActor ? " selected" : ""}>${esc(a.name)} (${esc(a.email)})</option>`).join("")}`;
}
async function loadAudit({open = false} = {}) {
  const ticket = ++auditRequest;
  const params = new URLSearchParams({limit: String(PER_PAGE), offset: String((state.auditPage - 1) * PER_PAGE)});
  if (open) params.set("open", "1");
  const fields = {q: "#auditSearch", category: "#auditCategory", actor: "#auditActor", from: "#auditFrom", to: "#auditTo"};
  Object.entries(fields).forEach(([key, selector]) => { const value = $(selector).value.trim(); if (value) params.set(key, value); });
  const {items, total} = await api(`/api/audit?${params}`);
  if (ticket !== auditRequest) return;
  auditItems = items;
  $("#auditRows").innerHTML = items.map((e) => `<tr class="audit-row sev-${A.severity(e)}" data-seq="${e.seq}" tabindex="0" aria-expanded="false"><td data-label="Entry">#${e.seq}</td><td class="audit-when" data-label="When">${esc(new Date(e.ts).toLocaleDateString("en-GB", {day: "numeric", month: "short", year: "numeric"}))}<small>${esc(new Date(e.ts).toLocaleTimeString("en-GB"))}</small></td><td data-label="Who">${esc(e.actor_name || "Not signed in")}<small class="audit-sub">${esc(e.actor_role ? `${e.actor_role}${e.actor_centre ? ` · ${e.actor_centre}` : ""}` : e.ip || "")}</small></td><td class="cell-main audit-activity"><span class="cat-badge">${esc(A.category(e))}</span>${esc(A.describe(e))}</td><td class="audit-toggle-cell"><span class="row-more audit-toggle" aria-hidden="true">›</span></td></tr><tr class="audit-detail" data-detail="${e.seq}" hidden><td colspan="5"></td></tr>`).join("");
  $("#auditEmpty").hidden = items.length > 0;
  renderPager($("#auditPager"), {page: state.auditPage, total, noun: total === 1 ? "entry" : "entries", onPage: guard(async (n) => { state.auditPage = n; await loadAudit(); scrollToList("#auditView"); })});
}
function showValue(value) { return value === "" || value == null ? `<span class="diff-empty">empty</span>` : esc(typeof value === "object" ? JSON.stringify(value) : value); }
function auditDetail(e) {
  const d = e.details || {};
  let body = "";
  if (Array.isArray(d.changes) && d.changes.length) body += `<table class="diff-table"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>${d.changes.map((c) => `<tr><td>${esc(c.label)}</td><td class="diff-from">${showValue(c.from)}</td><td class="diff-to">${showValue(c.to)}</td></tr>`).join("")}</tbody></table>`;
  if (d.snapshot) body += `<table class="diff-table"><thead><tr><th>Field</th><th>Value at removal</th></tr></thead><tbody>${Object.entries(d.snapshot).map(([key, value]) => { const f = FIELDS.find((x) => x.key === key); return `<tr><td>${esc(f ? S.groupLabel(f) : key)}</td><td>${showValue(value)}</td></tr>`; }).join("")}</tbody></table>`;
  const extra = Object.entries(d).filter(([key]) => !["changes", "snapshot"].includes(key));
  const cells = [["Action code", `<code>${esc(e.action)}</code>`], ["Recorded", esc(new Date(e.ts).toLocaleString("en-GB"))], ["Email", esc(e.actor_email || "—")], ["IP address", esc(e.ip || "—")], ["Device", esc(e.user_agent || "—")], ...(e.target_type ? [["Record", `${esc(e.target_label)} <code>${esc(e.target_type)} #${esc(e.target_id)}</code>`]] : []), ...extra.map(([key, value]) => [key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()), showValue(value)]), ["Entry hash", `<span class="audit-hash">${esc(e.hash)}</span>`], ["Previous hash", `<span class="audit-hash">${esc(e.prev_hash)}</span>`]];
  return `<div class="audit-detail-grid">${cells.map(([label, value]) => `<div><small>${esc(label)}</small>${value}</div>`).join("")}</div>${body}`;
}
function toggleAuditRow(row) {
  const detail = $(`[data-detail="${row.dataset.seq}"]`);
  if (!detail.dataset.filled) { detail.firstElementChild.innerHTML = auditDetail(auditItems.find((e) => String(e.seq) === row.dataset.seq)); detail.dataset.filled = "1"; }
  detail.hidden = !detail.hidden;
  row.setAttribute("aria-expanded", String(!detail.hidden));
}
const verifyAudit = guard(async () => {
  $("#auditVerify").disabled = true; $("#auditVerify").textContent = "Checking…";
  try {
    const result = await api("/api/audit/verify", {method: "POST"});
    $("#auditIntegrity").innerHTML = result.ok
      ? `<div class="audit-integrity integrity-ok"><b>✓</b><span><strong>Log intact.</strong> All ${fmt(result.entries)} entries are linked and unchanged since they were recorded. Latest fingerprint: <code class="audit-hash">${esc(result.head?.hash.slice(0, 16) || "")}…</code> (entry #${result.head?.seq || 0}). Note it down or export the JSON to prove the log later.</span></div>`
      : `<div class="audit-integrity integrity-bad"><b>⚠</b><span><strong>Tampering detected at entry #${esc(result.at)}.</strong> ${esc(result.reason)} Export the log and investigate how the database was accessed.</span></div>`;
    await loadAudit();
  } finally { $("#auditVerify").disabled = false; $("#auditVerify").textContent = "✓ Verify integrity"; }
});

// ---- Modals, menus, misc ------------------------------------------------------------------
// A styled "are you sure?" dialog in place of the browser's confirm() and prompt(). Resolves to true or
// false, or with input: the text typed (null if cancelled). tone: "primary", "danger" or "success".
const ASK_ICONS = {
  danger: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
  success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.8-9.8M17 6l3 3M14 9l2 2"/></svg>',
  question: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/></svg>'
};
let askDone = null;
function ask({title, text = "", confirm = "Confirm", cancel = "Cancel", tone = "primary", icon, subject = null, input = null}) {
  if (askDone) askDone(input ? null : false);
  const form = $("#askForm"), returnTo = document.activeElement;
  form.dataset.tone = tone;
  $("#askIcon").innerHTML = ASK_ICONS[icon || (tone === "danger" ? "danger" : tone === "success" ? "success" : "question")];
  $("#askTitle").textContent = title;
  $("#askText").textContent = text; $("#askText").hidden = !text;
  $("#askSubject").hidden = !subject;
  if (subject) $("#askSubject").innerHTML = `<div class="avatar ${toneFor(subject.name.length)}">${esc(subject.name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase())}</div><div><strong>${esc(subject.name)}</strong>${subject.detail ? `<span>${esc(subject.detail)}</span>` : ""}</div>`;
  $("#askField").hidden = !input;
  $("#askInput").value = input?.value || "";
  if (input) { $("#askFieldLabel").textContent = input.label; $("#askFieldHelp").textContent = input.help || ""; $("#askInput").placeholder = input.placeholder || ""; }
  $("#askConfirm").textContent = confirm; $("#askCancel").textContent = cancel;
  $("#askBackdrop").hidden = false;
  (input ? $("#askInput") : tone === "danger" ? $("#askCancel") : $("#askConfirm")).focus();
  return new Promise((resolve) => {
    askDone = (answer) => {
      askDone = null;
      $("#askBackdrop").hidden = true;
      returnTo?.focus?.();
      resolve(answer);
    };
  });
}
const answerAsk = (yes) => askDone?.(yes ? ($("#askField").hidden ? true : $("#askInput").value.trim()) : ($("#askField").hidden ? false : null));
$("#askForm").addEventListener("submit", (event) => { event.preventDefault(); answerAsk(true); });
$("#askCancel").addEventListener("click", () => answerAsk(false));
$("#askBackdrop").addEventListener("click", (event) => { if (event.target === event.currentTarget) answerAsk(false); });
$("#askBackdrop").addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); answerAsk(false); }
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); answerAsk(true); }
  if (event.key === "Tab") { // keep focus inside the dialog
    const items = [...$("#askForm").querySelectorAll("button, textarea")].filter((n) => !n.closest("[hidden]"));
    const i = items.indexOf(document.activeElement), next = event.shiftKey ? i - 1 : i + 1;
    if (next < 0 || next >= items.length) { event.preventDefault(); items[(next + items.length) % items.length].focus(); }
  }
});

function closeModals(force = false) {
  if (!force && !$("#formBackdrop").hidden && wiz.dirty) {
    ask({title: wiz.mode === "edit" ? "Discard your changes?" : "Discard this new member?", text: wiz.mode === "edit" ? "The changes you made to this member won’t be saved." : "The details you entered will be lost.", confirm: "Discard", cancel: "Keep editing", tone: "danger", icon: "warning"})
      .then((yes) => { if (yes) closeModals(true); });
    return false;
  }
  $$(".modal-backdrop").forEach((node) => { node.hidden = true; });
  if (force || $("#modalBackdrop").hidden) state.openMember = null;
  return true;
}
function toast(message) { const node = $("#toast"); node.textContent = message; node.classList.add("toast-visible"); clearTimeout(window.toastTimer); window.toastTimer = setTimeout(() => node.classList.remove("toast-visible"), 4200); }
function closeMenu() { $("#sidebar").classList.remove("sidebar-open"); $("#mobileScrim").classList.remove("scrim-visible"); }
// Downloads are plain links; check the session first so an expired one shows the sign-in screen instead of downloading an error.
const download = guard(async (event) => { event.preventDefault(); const href = event.currentTarget.getAttribute("href"); await api("/api/auth/me"); window.location.href = href; });

// ---- Wiring ---------------------------------------------------------------------------------
$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("#loginEmail").value.trim(), password = $("#loginPassword").value;
  $("#loginError").hidden = true;
  if (!email || !password) { $("#loginError").textContent = "Enter your email and password."; $("#loginError").hidden = false; return; }
  $("#loginSubmit").disabled = true; $("#loginSubmit").textContent = "Signing in…";
  try {
    const {user, centres} = await api("/api/auth/login", {method: "POST", body: {email, password}});
    $("#loginNotice").hidden = true;
    startApp(user, centres);
  } catch (error) {
    $("#loginError").textContent = error.message; $("#loginError").hidden = false;
    $("#loginPassword").value = ""; $("#loginPassword").focus();
  } finally { $("#loginSubmit").disabled = false; $("#loginSubmit").textContent = "Sign in"; }
});
$("#passwordForm").addEventListener("submit", guard(async (event) => {
  event.preventDefault();
  const current = $("#currentPassword").value, next = $("#newPassword").value, confirmValue = $("#confirmPassword").value;
  ["currentPassword", "newPassword", "confirmPassword"].forEach((k) => setError(`#e-${k}`, ""));
  if (!current) return setError("#e-currentPassword", "Enter your current password.");
  if (next.length < 10) return setError("#e-newPassword", "Use at least 10 characters.");
  if (next !== confirmValue) return setError("#e-confirmPassword", "The passwords don’t match.");
  try {
    const {user} = await api("/api/auth/password", {method: "POST", body: {currentPassword: current, newPassword: next}});
    const me = await api("/api/auth/me");
    startApp({...me.user, ...user, mustChangePassword: false}, me.centres, me.session);
    toast("Your password was changed.");
  } catch (error) {
    if (error.data?.errors) Object.entries(error.data.errors).forEach(([k, v]) => setError(`#e-${k}`, v)); else throw error;
  }
}));
$("#passwordCancel").addEventListener("click", guard(async () => {
  if ($("#passwordForm").dataset.forced) { await api("/api/auth/logout", {method: "POST"}).catch(() => {}); showLogin(); }
  else { showOnly("#appShell"); }
}));
$$("[data-reveal]").forEach((button) => button.addEventListener("click", () => {
  const input = $(`#${button.dataset.reveal}`); const show = input.type === "password";
  input.type = show ? "text" : "password"; button.textContent = show ? "Hide" : "Show"; button.setAttribute("aria-label", show ? "Hide password" : "Show password");
}));
$("#signOut").addEventListener("click", guard(async () => { await api("/api/auth/logout", {method: "POST"}); showLogin("You’ve been signed out."); }));
$("#changePassword").addEventListener("click", () => { closeMenu(); showPasswordScreen(false); });

$("#schoolFilter").addEventListener("change", guard(async () => { state.centreFilter = $("#schoolFilter").value; state.memberPage = 1; await loadMembers({logFilter: !!state.centreFilter}); }));
["#typeFilter", "#genderFilter", "#statusFilter", "#workerFilter", "#sortFilter"].forEach((s) => $(s).addEventListener("change", guard(async () => { state.memberPage = 1; await loadMembers(); })));
let searchTimer;
$("#searchBox").addEventListener("input", () => { clearTimeout(searchTimer); state.memberPage = 1; searchTimer = setTimeout(guard(loadMembers), 300); });
$("#resetFilter").addEventListener("click", guard(async () => {
  [...MEMBER_FILTERS, "#searchBox"].forEach((s) => { $(s).value = ""; }); $("#sortFilter").value = "newest";
  state.centreFilter = ""; state.memberPage = 1; syncClearButtons(); await loadMembers();
}));
$("#registrationSearch").addEventListener("input", () => { state.registrationPage = 1; renderRegistrations(); });
$("#userSearch").addEventListener("input", () => { state.userPage = 1; renderUsers(); });
// The × inside a search box clears it and re-runs the search.
function syncClearButtons() { $$(".search-clear").forEach((b) => { b.hidden = !$(b.dataset.clear).value; }); }
document.addEventListener("input", (event) => { if (event.target.matches(".search-field input")) syncClearButtons(); });
$$(".search-clear").forEach((b) => b.addEventListener("click", () => { const input = $(b.dataset.clear); input.value = ""; input.dispatchEvent(new Event("input", {bubbles: true})); input.focus(); }));
$("#closeModal").addEventListener("click", () => closeModals(true));
$$("[data-close]").forEach((button) => button.addEventListener("click", () => closeModals()));
$$(".modal-backdrop").forEach((backdrop) => backdrop.addEventListener("click", (event) => { if (event.target === event.currentTarget) closeModals(); }));
$$("[data-view]").forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.view === "Members" && button.classList.contains("nav-item")) { state.centreFilter = ""; $("#schoolFilter").value = ""; $("#typeFilter").value = ""; state.memberPage = 1; }
  if (button.dataset.view === "Registrations" && button.classList.contains("nav-item")) state.registrationCentre = "";
  showView(button.dataset.view);
}));
$("#addButton").addEventListener("click", () => openForm());
$("#directoryAdd").addEventListener("click", () => openForm());
$("#memberForm").addEventListener("submit", onFormSubmit);
$("#memberForm").addEventListener("input", onFormInput);
$("#memberForm").addEventListener("change", onFormInput);
$("#memberForm").addEventListener("focusout", onFormBlur);
$("#stepper").addEventListener("click", onStepClick);
$("#wizardBody").addEventListener("click", onStepClick);
$("#wizBack").addEventListener("click", () => { if (wiz.step === 0) closeModals(); else goStep(wiz.step - 1); });
$("#wizAnother").addEventListener("click", () => saveFromForm({another: true}));
$("#wizSaveNow").addEventListener("click", () => saveFromForm());
$("#editMember").addEventListener("click", () => { if (state.openMember) openForm(state.openMember); });
$("#removeMember").addEventListener("click", removeMember);
$("#exportButton").addEventListener("click", () => { track("export.print", {view: state.view}); window.print(); });
$$("#downloadSummary, #downloadMonthly, #auditCsv, #auditJson").forEach((link) => link.addEventListener("click", download));
$("#helpButton").addEventListener("click", () => { track("help.open"); closeMenu(); closeModals(true); $("#helpBackdrop").hidden = false; $("#helpBackdrop [data-close]").focus(); });
$("#notifyButton").addEventListener("click", () => { track("notify.open"); toast("You’re all caught up. There are no new notifications."); });
$("#openMenu").addEventListener("click", () => { $("#sidebar").classList.add("sidebar-open"); $("#mobileScrim").classList.add("scrim-visible"); });
$("#closeMenu").addEventListener("click", closeMenu); $("#mobileScrim").addEventListener("click", closeMenu);
$("#addUser").addEventListener("click", () => openUserForm());
$("#centresView").addEventListener("click", centreAction);
$("#centreForm").addEventListener("submit", saveCentre);
$("#userForm").addEventListener("submit", saveUser);
$("#userForm").addEventListener("change", (event) => { if (event.target.name === "role") updateUserRole(); });
$("#userRows").addEventListener("click", userAction);
$("#copyTemp").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("#tempPassword").textContent); toast("Copied."); } catch { toast("Select the password and copy it manually."); } });
let auditTimer;
["#auditSearch", "#auditCategory", "#auditActor", "#auditFrom", "#auditTo"].forEach((id) => $(id).addEventListener("input", () => { clearTimeout(auditTimer); state.auditPage = 1; auditTimer = setTimeout(guard(loadAudit), 300); }));
$("#auditReset").addEventListener("click", guard(async () => { ["#auditSearch", "#auditCategory", "#auditActor", "#auditFrom", "#auditTo"].forEach((id) => { $(id).value = ""; }); state.auditPage = 1; syncClearButtons(); await loadAudit(); }));
$("#auditRows").addEventListener("click", (event) => { const row = event.target.closest(".audit-row"); if (row) toggleAuditRow(row); });
$("#auditRows").addEventListener("keydown", (event) => { const row = event.target.closest(".audit-row"); if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); toggleAuditRow(row); } });
$("#auditVerify").addEventListener("click", verifyAudit);
document.addEventListener("keydown", (event) => {
  if (!state.user || $("#appShell").hidden) return;
  // "/" jumps to the search box of the page you're on; Esc in a search box clears it.
  const typing = event.target.closest?.("input, textarea, select, [contenteditable]");
  const searchFor = {"Members": "#searchBox", "Registrations": "#registrationSearch", "Users": "#userSearch", "Audit log": "#auditSearch"}[state.view];
  if (event.key === "/" && !typing && searchFor && $(".modal-backdrop:not([hidden])") === null) { event.preventDefault(); $(searchFor).focus(); return; }
  if (event.key === "Escape" && event.target.matches?.(".search-field input") && event.target.value) { event.preventDefault(); event.target.value = ""; event.target.dispatchEvent(new Event("input", {bubbles: true})); return; }
  if (!$("#askBackdrop").hidden) return; // the dialog handles its own keys
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); if (!closeModals()) return; showView("Members").then(() => $("#searchBox").focus()); }
  if (event.key === "Escape") { closeModals(); closeMenu(); }
});
// Show the sign-in screen promptly when the server-side idle timeout has passed.
setInterval(() => {
  if (state.user && !document.hidden && Date.now() - state.lastActivity > state.idleMinutes * 60000) api("/api/auth/me").catch(() => {});
}, 60000);
["click", "keydown"].forEach((type) => document.addEventListener(type, () => { if (state.user && Date.now() - state.lastActivity > 5 * 60000) api("/api/auth/me").catch(() => {}); }, {passive: true}));

boot();

// Fellowship centres under each institution. Adding and removing centres needs "centres.manage" on a role
// covering every centre. Renaming needs "centres.manage"; setting a map location needs "centres.manage" or
// "centres.map". Someone who looks after selected centres can only change those centres.
const express = require("express");
const { forbid } = require("../auth");
const { can, roleOf } = require("../../public/roles.js");
const { query, tx } = require("../db");
const audit = require("../audit");
const { centres, clearCentreCache, institutionList } = require("../members");

const router = express.Router();
const regionWide = (req) => roleOf(req.user).regional;
const ownCentre = (req, id) => regionWide(req) || req.user.centreIds.includes(id);
// Adding and removing centres changes the shape of the whole region.
const requireRegionalManage = (req, res, next) => can(req.user, "centres.manage") && regionWide(req) ? next() : forbid(req, res, "centres.manage");
const target = (centre) => ({ type: "centre", id: centre.id, label: centre.name });

function cleanName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  return name.length >= 2 && name.length <= 120 ? { name } : { error: "Enter a centre name (2–120 characters)." };
}
const slug = (text) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "centre";
// Only Google Maps links are accepted, since they are shown to the public as directions.
function isGoogleMaps(url) {
  const host = url.hostname, path = url.pathname;
  if (host === "maps.app.goo.gl") return true;                                         // share links from the app
  if (host === "goo.gl") return path.startsWith("/maps");                               // older short links
  if (/^maps\.google\.[a-z.]+$/.test(host)) return true;                              // maps.google.com
  return /^(www\.)?google\.[a-z.]+$/.test(host) && path.startsWith("/maps");           // google.com/maps/…
}
function cleanMapUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return { mapUrl: "" };
  let url; try { url = new URL(text); } catch { url = null; }
  return url && url.protocol === "https:" && isGoogleMaps(url) && text.length <= 500
    ? { mapUrl: url.href } : { error: "Paste a Google Maps link, e.g. https://maps.app.goo.gl/…" };
}
const duplicate = (res, name, institution) => res.status(400).json({ error: `${institution} already has a centre called “${name}”.`, errors: { name: `${institution} already has a centre with this name.` } });

// Every institution with its centres, plus how many live members and active pastors each centre has.
router.get("/", async (req, res) => {
  const [list, insts, { rows: memberCounts }, { rows: pastorCounts }] = await Promise.all([
    centres(), institutionList(),
    query("SELECT centre_id, count(*) AS n FROM members WHERE deleted_at IS NULL GROUP BY centre_id"),
    query("SELECT uc.centre_id, count(*) AS n FROM user_centres uc JOIN users u ON u.id = uc.user_id WHERE u.role = 'campus_pastor' AND u.is_active GROUP BY uc.centre_id")
  ]);
  const count = (rows, id) => rows.find((r) => r.centre_id === id)?.n || 0;
  res.json({
    institutions: insts,
    centres: list.map((c) => ({ ...c, members: count(memberCounts, c.id), pastors: count(pastorCounts, c.id) }))
  });
});

router.post("/", requireRegionalManage, async (req, res) => {
  const institution = (await institutionList()).find((i) => i.id === Number(req.body?.institutionId));
  const { name, error } = cleanName(req.body?.name);
  const map = cleanMapUrl(req.body?.mapUrl);
  const errors = { ...(!institution && { institutionId: "Choose an institution." }), ...(error && { name: error }), ...(map.error && { mapUrl: map.error }) };
  if (Object.keys(errors).length) return res.status(400).json({ error: "Some details need attention.", errors });
  if ((await centres()).some((c) => c.institutionId === institution.id && c.name.toLowerCase() === name.toLowerCase())) return duplicate(res, name, institution.shortName);
  const taken = new Set((await query("SELECT code FROM centres")).rows.map((r) => r.code));
  const base = `${institution.code}-${slug(name)}`;
  let code = base;
  for (let n = 2; taken.has(code); n++) code = `${base}-${n}`;
  const centre = await tx(async (client) => {
    const { insertId } = await client.query("INSERT INTO centres (code, name, institution_id, map_url) VALUES ($1, $2, $3, $4)", [code, name, institution.id, map.mapUrl]);
    const created = { id: insertId, code, name, mapUrl: map.mapUrl, institutionId: institution.id, institution: institution.name };
    await audit.record(client, audit.contextFrom(req), "centre.create", { target: target(created), details: { institution: institution.name, ...(map.mapUrl && { mapUrl: map.mapUrl }) } });
    return created;
  });
  clearCentreCache();
  res.status(201).json({ centre });
});

router.patch("/:id", async (req, res) => {
  const before = (await centres()).find((c) => c.id === Number(req.params.id));
  if (!before) return res.status(404).json({ error: "Centre not found." });
  if (!ownCentre(req, before.id)) return forbid(req, res, "centres.map");
  // Someone who may only set map locations can't rename the centre.
  if (!can(req.user, "centres.manage") && req.body?.name !== undefined && String(req.body.name).trim().replace(/\s+/g, " ") !== before.name) {
    return res.status(403).json({ error: "Your role can set the centre’s map location but not rename it.", code: "FORBIDDEN" });
  }
  // Either detail may be sent on its own; whatever isn't sent stays as it is.
  const { name, error } = req.body?.name === undefined ? { name: before.name } : cleanName(req.body.name);
  const map = req.body?.mapUrl === undefined ? { mapUrl: before.mapUrl } : cleanMapUrl(req.body.mapUrl);
  if (error || map.error) return res.status(400).json({ error: error || map.error, errors: { ...(error && { name: error }), ...(map.error && { mapUrl: map.error }) } });
  if ((await centres()).some((c) => c.id !== before.id && c.institutionId === before.institutionId && c.name.toLowerCase() === name.toLowerCase())) return duplicate(res, name, before.institutionShort);
  await tx(async (client) => {
    await client.query("UPDATE centres SET name = $1, map_url = $2 WHERE id = $3", [name, map.mapUrl, before.id]);
    await audit.record(client, audit.contextFrom(req), "centre.update", { target: target({ id: before.id, name }), details: {
      institution: before.institution, from: before.name, to: name,
      ...(map.mapUrl !== before.mapUrl && { mapFrom: before.mapUrl, mapTo: map.mapUrl })
    } });
  });
  clearCentreCache();
  res.json({ centre: { ...before, name, mapUrl: map.mapUrl } });
});

// Only centres nobody has ever been assigned to can be removed, so records and history stay intact.
router.delete("/:id", requireRegionalManage, async (req, res) => {
  const centre = (await centres()).find((c) => c.id === Number(req.params.id));
  if (!centre) return res.status(404).json({ error: "Centre not found." });
  const result = await tx(async (client) => {
    const { rows: [{ members }] } = await client.query("SELECT count(*) AS members FROM members WHERE centre_id = $1", [centre.id]);
    const { rows: [{ users }] } = await client.query("SELECT count(*) AS users FROM user_centres WHERE centre_id = $1", [centre.id]);
    if (members || users) return { blocked: true, members, users };
    await client.query("DELETE FROM centres WHERE id = $1", [centre.id]);
    await audit.record(client, audit.contextFrom(req), "centre.delete", { target: target(centre), details: { institution: centre.institution } });
    return { blocked: false };
  });
  if (result.blocked) {
    const parts = [result.members && `${result.members} member record${result.members === 1 ? "" : "s"}`, result.users && `${result.users} user account${result.users === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    return res.status(409).json({ error: `${centre.name} can’t be removed because it has ${parts} (including removed or deactivated ones). Rename it instead, or move them to another centre first.` });
  }
  clearCentreCache();
  res.status(204).end();
});

module.exports = router;

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const config = require("./config");
const { query } = require("./db");
const auth = require("./auth");

function requestLogger(req, res, next) {
  if (!config.logRequests || !req.path.startsWith("/api")) return next();
  const start = process.hrtime.bigint();
  res.on("finish", () => console.log(JSON.stringify({
    level: res.statusCode >= 500 ? "error" : "info", time: new Date().toISOString(), method: req.method, path: req.path,
    status: res.statusCode, ms: Number(process.hrtime.bigint() - start) / 1e6, user: req.user?.id || null, ip: req.ip
  })));
  next();
}

const PUBLIC = path.join(__dirname, "..", "public");
const fingerprint = (file) => crypto.createHash("sha256").update(fs.readFileSync(path.join(PUBLIC, file))).digest("hex").slice(0, 12);
// Each page with its local script/stylesheet links stamped with ?v=<content hash>. Built once at start-up.
// The not-found page can be shown at any depth (/a/b/c), so its links start from the site root.
const pages = Object.fromEntries(["home.html", "index.html", "register.html", "404.html"].map((file) => [file,
  fs.readFileSync(path.join(PUBLIC, file), "utf8").replace(/(src|href)="\.\/([\w./-]+\.(?:js|css))"/g, (_, attr, asset) => `${attr}="${file === "404.html" ? "/" : "./"}${asset}?v=${fingerprint(asset)}"`)]));

function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"], imgSrc: ["'self'", "data:"], connectSrc: ["'self'"],
      formAction: ["'self'"], frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'self'"],
      upgradeInsecureRequests: config.cookieSecure ? [] : null
    } },
    strictTransportSecurity: config.cookieSecure ? { maxAge: 31536000, includeSubDomains: true } : false
  }));
  app.use(cookieParser());
  app.use(express.json({ limit: "100kb" }));

  app.get("/healthz", async (req, res) => {
    // Reports only the error code (e.g. ER_ACCESS_DENIED_ERROR, ER_NO_SUCH_TABLE), never connection details.
    try { await query("SELECT 1 FROM schema_migrations LIMIT 1"); res.json({ ok: true }); } catch (error) { res.status(503).json({ ok: false, error: error.code || "DATABASE_ERROR" }); }
  });

  const api = express.Router();
  api.use((req, res, next) => { res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" }); next(); });
  api.use(auth.csrfGuard);
  api.use(auth.loadSession);
  api.use(requestLogger);
  api.use("/auth", require("./routes/auth"));
  api.use("/public", require("./routes/public"));
  api.use("/members", auth.requireAuth, require("./routes/members"));
  api.use("/reports", auth.requireAuth, auth.requirePermission("reports.export"), require("./routes/reports"));
  api.use("/events", auth.requireAuth, require("./routes/events"));
  api.use("/users", auth.requireAuth, auth.requirePermission("users.manage"), require("./routes/users"));
  api.use("/roles", auth.requireAuth, auth.requirePermission("roles.manage", "users.manage"), require("./routes/roles"));
  api.use("/centres", auth.requireAuth, auth.requirePermission("centres.manage", "centres.map"), require("./routes/centres"));
  api.use("/audit", auth.requireAuth, auth.requirePermission("audit.view"), require("./routes/audit"));
  api.use((req, res) => res.status(404).json({ error: "Not found." }));
  app.use("/api", api);

  // Pages are never cached, and the scripts and styles they link to carry a fingerprint of their contents
  // (e.g. app.js?v=3f9a…), so after an update browsers always get matching files, never an old mix.
  const sendPage = (file) => (req, res) => res.set("Cache-Control", "no-cache").type("html").send(pages[file]);
  // One address per page, so search engines don't split a page's ranking across duplicates.
  const moved = (to) => (req, res) => res.redirect(301, to + (req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : ""));
  app.get("/home.html", moved("/"));
  app.get("/register.html", moved("/register"));
  app.get("/index.html", moved("/dashboard"));
  app.get("/", sendPage("home.html"));
  app.get("/register", sendPage("register.html"));
  // The dashboard and the API are private: keep them out of search results.
  app.use("/dashboard", (req, res, next) => { res.set("X-Robots-Tag", "noindex, nofollow"); next(); });
  app.get("/dashboard", sendPage("index.html"));
  app.use(express.static(PUBLIC, {
    index: false,
    // Fingerprinted links (?v=…) and font files (named after their contents) never change, so they are cached for a year.
    setHeaders: (res, file) => res.set("Cache-Control", res.req.query.v || file.includes(`${path.sep}fonts${path.sep}`) ? "public, max-age=31536000, immutable" : "public, max-age=3600")
  }));

  // Anything else: a proper "not found" page for people, JSON for everything else.
  app.use((req, res) => {
    res.status(404);
    if (["GET", "HEAD"].includes(req.method) && req.accepts(["html", "json"]) === "html") return res.set("Cache-Control", "no-cache").type("html").send(pages["404.html"]);
    res.json({ error: "Not found." });
  });

  // Errors: details go to the server log, never to the browser.
  app.use((error, req, res, next) => {
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "The request body isn’t valid JSON." });
    if (error.type === "entity.too.large") return res.status(413).json({ error: "The request is too large." });
    console.error(JSON.stringify({ level: "error", time: new Date().toISOString(), method: req.method, path: req.path, error: error.message, stack: error.stack }));
    if (res.headersSent) return next(error);
    res.status(500).json({ error: "Something went wrong on our side. Please try again." });
  });
  return app;
}

module.exports = { createApp };

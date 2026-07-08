/**
 * ClutterSnap test suite — zero dependencies, uses Node's built-in runner.
 * Run:  npm test   (or: node --test test/)
 *
 * Covers the server API surface (demo mode), static hosting, the
 * path-traversal guard, and the pricing lookup logic.
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");

const PORT = 5599;
const BASE = `http://localhost:${PORT}`;
const ROOT = path.join(__dirname, "..");
let server;

before(async () => {
  // Spawn the real server in demo mode (no eBay credentials in env)
  const env = { ...process.env, PORT: String(PORT) };
  delete env.EBAY_CLIENT_ID;
  delete env.EBAY_CLIENT_SECRET;
  delete env.ANTHROPIC_API_KEY;
  server = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    env,
    cwd: ROOT,
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${BASE}/api/health`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("server did not start within 5s");
});

after(() => server.kill());

// ---------- API ----------
test("GET /api/health reports ok and demo mode without credentials", async () => {
  const res = await fetch(`${BASE}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.ebay, false);
});

test("GET /api/price without q returns 400", async () => {
  const res = await fetch(`${BASE}/api/price`);
  assert.equal(res.status, 400);
});

test("GET /api/price in demo mode returns live:false, never an error status", async () => {
  const res = await fetch(`${BASE}/api/price?q=laptop`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.live, false);
});

test("health reports deepscan:false without an Anthropic key", async () => {
  const body = await (await fetch(`${BASE}/api/health`)).json();
  assert.equal(body.deepscan, false);
});

test("POST /api/deepscan degrades gracefully when disabled", async () => {
  const res = await fetch(`${BASE}/api/deepscan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image: "abc" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.enabled, false);
});

// ---------- Static hosting ----------
test("GET / serves the app shell as HTML", async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(await res.text(), /ClutterSnap/);
});

test("GET /js/app.js serves JavaScript with the right MIME type", async () => {
  const res = await fetch(`${BASE}/js/app.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /javascript/);
});

test("GET on a missing file returns 404", async () => {
  const res = await fetch(`${BASE}/does-not-exist.xyz`);
  assert.equal(res.status, 404);
});

test("path traversal outside the app root is blocked", async () => {
  // fetch() normalizes ../ in URLs, so send the raw path over http directly
  const rawGet = (rawPath) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "localhost", port: PORT, path: rawPath, method: "GET" },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });

  // Note: a literal "/../foo" is collapsed to "/foo" by WHATWG URL parsing
  // before it reaches the filesystem, so the dangerous vectors are the
  // percent-encoded ones that survive parsing and decode server-side.
  for (const attempt of [
    "/..%2f..%2fwindows/win.ini",
    "/..%5c..%5cwindows%5cwin.ini",
    "/%2e%2e/%2e%2e/windows/win.ini",
  ]) {
    const status = await rawGet(attempt);
    assert.ok(
      status === 403 || status === 404,
      `expected ${attempt} to be blocked, got ${status}`
    );
  }
});

test("hidden files and credentials are never served", async () => {
  for (const p of ["/.gitignore", "/.git/config", "/.claude/launch.json", "/ebay.config.json"]) {
    const res = await fetch(`${BASE}${p}`);
    assert.equal(res.status, 404, `expected ${p} to be hidden, got ${res.status}`);
  }
});

// ---------- Pricing logic (browser file loaded in a sandbox) ----------
function loadPricing() {
  const code = fs.readFileSync(path.join(ROOT, "js", "pricing-data.js"), "utf8");
  const ctx = vm.createContext({ fetch: async () => { throw new Error("no network in tests"); } });
  return vm.runInContext(`${code}\n;({ PRICE_TABLE, NOT_SELLABLE, lookupPrice })`, ctx);
}

test("every price table entry has a sane range", () => {
  const { PRICE_TABLE } = loadPricing();
  for (const [name, { low, high }] of Object.entries(PRICE_TABLE)) {
    assert.ok(low > 0, `${name}: low must be positive`);
    assert.ok(high >= low, `${name}: high must be >= low`);
  }
});

test("no class is both priced and marked not-sellable", () => {
  const { PRICE_TABLE, NOT_SELLABLE } = loadPricing();
  for (const name of Object.keys(PRICE_TABLE)) {
    assert.ok(!NOT_SELLABLE.has(name), `${name} is in both tables`);
  }
});

// ---------- Clutter scoring (pure function loaded in a sandbox) ----------
function loadClutterScore() {
  const code = fs.readFileSync(path.join(ROOT, "js", "clutter-score.js"), "utf8");
  const ctx = vm.createContext({});
  return vm.runInContext(`${code}\n;({ clutterScoreFrom })`, ctx);
}

test("clutter score stays within 0–100 and maps to a level", () => {
  const { clutterScoreFrom } = loadClutterScore();
  for (const [items, cov, edge] of [[0, 0, 0], [5, 0.1, 8], [25, 0.7, 30], [500, 5, 999]]) {
    const r = clutterScoreFrom(items, cov, edge);
    assert.ok(r.score >= 0 && r.score <= 100, `score ${r.score} out of range`);
    assert.ok(typeof r.level === "string" && r.level.length > 0);
    assert.ok(typeof r.blurb === "string" && r.blurb.length > 0);
  }
});

test("clutter score is monotonic: more items/coverage/edges never lowers it", () => {
  const { clutterScoreFrom } = loadClutterScore();
  assert.ok(clutterScoreFrom(20, 0.5, 20).score > clutterScoreFrom(2, 0.05, 6).score);
  assert.ok(clutterScoreFrom(10, 0.6, 15).score >= clutterScoreFrom(10, 0.2, 15).score);
  assert.ok(clutterScoreFrom(10, 0.3, 28).score >= clutterScoreFrom(10, 0.3, 10).score);
});

test("empty tidy scene scores Serene, saturated scene scores Overflowing", () => {
  const { clutterScoreFrom } = loadClutterScore();
  assert.equal(clutterScoreFrom(0, 0, 3).level, "Serene");
  assert.equal(clutterScoreFrom(30, 0.9, 35).level, "Overflowing");
});

test("lookupPrice: sellable, not-sellable, and unknown classes", () => {
  const { lookupPrice } = loadPricing();
  const laptop = lookupPrice("laptop");
  assert.equal(laptop.sellable, true);
  assert.ok(laptop.low > 0 && laptop.high >= laptop.low);

  assert.equal(lookupPrice("person").sellable, false);
  assert.equal(lookupPrice("flux capacitor").sellable, false);
});

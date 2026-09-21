/**
 * ClutterSnap server — static file host + live pricing API. Zero dependencies.
 *
 * Run:  node server.js          (http://localhost:5173)
 *
 * Live eBay pricing activates when credentials are present, otherwise the
 * frontend falls back to its static price table:
 *   1. Create a free app at https://developer.ebay.com (takes ~5 min)
 *   2. Copy ebay.config.example.json → ebay.config.json and paste your
 *      Client ID + Client Secret (production keyset)
 *
 * Uses the eBay Browse API (active used listings) and returns the 25th–75th
 * percentile as the price range. True *sold* comps require eBay's restricted
 * Marketplace Insights API — swap the search URL here if you get approved.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 5173;
const ROOT = __dirname;

// ---------- Config ----------
let config = {
  clientId: process.env.EBAY_CLIENT_ID || "",
  clientSecret: process.env.EBAY_CLIENT_SECRET || "",
  marketplace: "EBAY_US",
  env: "production", // or "sandbox"
};
try {
  Object.assign(config, JSON.parse(fs.readFileSync(path.join(ROOT, "ebay.config.json"), "utf8")));
} catch { /* no config file — demo mode */ }

const ebayEnabled = Boolean(config.clientId && config.clientSecret);
const EBAY_HOST = config.env === "sandbox" ? "api.sandbox.ebay.com" : "api.ebay.com";

// ---------- AI deep scan (Claude vision) ----------
// Enabled when ANTHROPIC_API_KEY is set AND @anthropic-ai/sdk is installed
// (npm install). Finds sellable items beyond the on-device model's 80 classes.
let anthropic = null;
if (process.env.ANTHROPIC_API_KEY) {
  try {
    const Anthropic = require("@anthropic-ai/sdk");
    anthropic = new Anthropic();
  } catch {
    console.warn("ANTHROPIC_API_KEY is set but @anthropic-ai/sdk is missing — run `npm install` to enable deep scan.");
  }
}
const deepscanEnabled = Boolean(anthropic);

const DEEPSCAN_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          resale_low: { type: "number" },
          resale_high: { type: "number" },
          sellable: { type: "boolean" },
        },
        required: ["name", "resale_low", "resale_high", "sellable"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

const DEEPSCAN_PROMPT =
  "You are helping someone declutter their home. List every distinct sellable " +
  "item visible in this photo — clothes, toys, tools, electronics, furniture, " +
  "decor, kitchenware, books, sports gear, and anything else with resale value. " +
  "For each item give a short lowercase name and a typical used-market resale " +
  "price range in whole US dollars. Group identical small items (e.g. 'books (about 12)'). " +
  "Mark things not worth selling (fixtures, trash, food, worn-out items) as " +
  "sellable false. Never list people or pets.";

async function deepScan(imageBase64) {
  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-6", // Sonnet: ~2c per deep scan (was Opus at ~5-7c)
    max_tokens: 2048,
    output_config: { format: { type: "json_schema", schema: DEEPSCAN_SCHEMA } },
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: imageBase64 } },
        { type: "text", text: DEEPSCAN_PROMPT },
      ],
    }],
  });
  if (response.stop_reason === "refusal") return { items: [] };
  const text = response.content.find((b) => b.type === "text");
  return JSON.parse(text.text);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---------- eBay OAuth (client credentials) ----------
let cachedToken = null;
let tokenExpiresAt = 0;

async function getEbayToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) return cachedToken;
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
  const res = await fetch(`https://${EBAY_HOST}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
    },
    body: "grant_type=client_credentials&scope=" +
      encodeURIComponent("https://api.ebay.com/oauth/api_scope"),
  });
  if (!res.ok) throw new Error(`eBay OAuth failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + data.expires_in * 1000;
  return cachedToken;
}

// ---------- Price lookup with in-memory cache ----------
const priceCache = new Map(); // query -> { result, expiresAt }
const PRICE_CACHE_MS = 6 * 60 * 60 * 1000; // 6h — used prices move slowly

async function getLivePrice(query) {
  const key = query.toLowerCase().trim();
  const hit = priceCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.result;

  const token = await getEbayToken();
  const params = new URLSearchParams({
    q: key,
    limit: "50",
    filter: "conditions:{USED},buyingOptions:{FIXED_PRICE}",
  });
  const res = await fetch(
    `https://${EBAY_HOST}/buy/browse/v1/item_summary/search?${params}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-EBAY-C-MARKETPLACE-ID": config.marketplace,
      },
    }
  );
  if (!res.ok) throw new Error(`eBay search failed: ${res.status} ${await res.text()}`);
  const data = await res.json();

  const prices = (data.itemSummaries || [])
    .map((it) => parseFloat(it.price && it.price.value))
    .filter((p) => Number.isFinite(p) && p > 0)
    .sort((a, b) => a - b);

  if (prices.length < 3) {
    const result = { live: false, reason: "too few listings", sampleSize: prices.length };
    priceCache.set(key, { result, expiresAt: Date.now() + PRICE_CACHE_MS });
    return result;
  }

  const pct = (p) => prices[Math.min(prices.length - 1, Math.floor(prices.length * p))];
  const result = {
    live: true,
    low: Math.round(pct(0.25)),
    high: Math.round(pct(0.75)),
    median: Math.round(pct(0.5)),
    sampleSize: prices.length,
    query: key,
  };
  priceCache.set(key, { result, expiresAt: Date.now() + PRICE_CACHE_MS });
  return result;
}

// ---------- HTTP server ----------
const MIME = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // --- API routes ---
  if (url.pathname === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      ebay: ebayEnabled,
      deepscan: deepscanEnabled,
      marketplace: config.marketplace,
    });
  }

  if (url.pathname === "/api/deepscan" && req.method === "POST") {
    if (!deepscanEnabled) return sendJson(res, 200, { enabled: false, items: null });
    try {
      const body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
      if (!body.image || typeof body.image !== "string") {
        return sendJson(res, 400, { error: "missing image (base64 jpeg)" });
      }
      return sendJson(res, 200, { enabled: true, ...(await deepScan(body.image)) });
    } catch (err) {
      console.error("[deepscan]", err.message);
      return sendJson(res, 200, { enabled: true, items: null, error: "deep scan failed" });
    }
  }

  if (url.pathname === "/api/price") {
    const q = (url.searchParams.get("q") || "").slice(0, 80);
    if (!q) return sendJson(res, 400, { error: "missing q parameter" });
    if (!ebayEnabled) return sendJson(res, 200, { live: false, reason: "no eBay credentials configured" });
    try {
      return sendJson(res, 200, await getLivePrice(q));
    } catch (err) {
      console.error("[price]", q, err.message);
      return sendJson(res, 200, { live: false, reason: "ebay error" });
    }
  }

  // --- Static files (with path-traversal guard) ---
  let filePath = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
  if (url.pathname === "/" || fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT, "index.html");
  }
  // Never serve hidden files/dirs (.git, .claude, …) or credentials
  const segments = path.relative(ROOT, filePath).split(path.sep);
  if (segments.some((s) => s.startsWith(".")) ||
      segments[0].toLowerCase() === "ebay.config.json") {
    res.writeHead(404); return res.end("Not found");
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    res.end(buf);
  });
});

server.listen(PORT, () => {
  console.log(`ClutterSnap running at http://localhost:${PORT}`);
  console.log(ebayEnabled
    ? `Live eBay pricing ON (${config.env}, ${config.marketplace})`
    : "Live eBay pricing OFF — using static estimates. See ebay.config.example.json to enable.");
  console.log(deepscanEnabled
    ? "AI deep scan ON (Claude vision)"
    : "AI deep scan OFF — set ANTHROPIC_API_KEY and run `npm install` to enable.");
});

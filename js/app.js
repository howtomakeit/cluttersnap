/**
 * ClutterSnap — main app logic.
 * Flow: Camera/Upload → COCO-SSD detection (on-device) → price lookup →
 *       time-savings calc → results with before/after visualization.
 */

const MIN_CONFIDENCE = 0.35;
const MINUTES_LOST_PER_ITEM_PER_DAY = 2.5; // avg time lost searching/shuffling per cluttered item
const FREE_SCANS = 5; // free tier: 5 scans, then Pro ($2.99/mo)
// Deep scan is the preferred detector when available, but we never wait forever
// for it — after this long we render the on-device results and merge AI items late.
const DEEPSCAN_TIMEOUT_MS = 25000;

const state = {
  model: null,
  image: null,       // HTMLImageElement of the current scan
  detections: [],    // [{ class, score, bbox, price, included }] — single source of truth
  cocoDetections: [],// on-device detections after label corrections (pre deep-scan merge)
  deepItems: [],     // raw AI deep-scan items
  view: "before",
};

// ---------- Detection corrections ----------
// COCO-SSD knows only 80 classes, so in a cluttered home it sometimes grabs
// the nearest wrong label with middling confidence (a storage bin becomes a
// "dining table", a folding table becomes an "oven"). Below the per-class
// floors we'd rather say "unknown item" than print a confident wrong label.
// The AI deep scan (when enabled) can still rename these via mergeDetections.
const LOW_CONFIDENCE_DEMOTE = {
  "dining table": 0.60, "oven": 0.60, "refrigerator": 0.55,
  "couch": 0.60, "bed": 0.60, "toilet": 0.60, "sink": 0.60,
};
const UNKNOWN_CLASS = "unknown item"; // priced via lookupPrice → not sellable, honest label

/**
 * Give raw on-device detections their price lookup and default inclusion.
 * Must run before applyLabelCorrections so demoted labels get re-priced.
 */
function enrichDetections(raw) {
  return raw.map((d) => ({
    class: d.class,
    score: d.score,
    bbox: d.bbox, // [x, y, width, height] in image pixels
    price: lookupPrice(d.class),
    included: true,
  }));
}

/**
 * Post-process on-device detections:
 *  1. Drop "person" boxes fully contained in another large box — that's a face
 *     in a framed photo/picture, not a person (privacy + accuracy).
 *  2. Demote commonly-confused classes below their confidence floor to
 *     "unknown item" instead of a wrong label.
 */
function applyLabelCorrections(detections) {
  const framed = new Set();
  detections.forEach((d, i) => {
    if (d.class !== "person" || !d.bbox) return;
    const insideFrame = detections.some((k, j) =>
      j !== i && k.bbox &&
      containment(k.bbox, d.bbox) > 0.9 &&   // person fully inside the other box
      areaRatio(k.bbox, d.bbox) < 0.5         // …and small relative to it (it's a frame)
    );
    if (insideFrame) framed.add(i);
  });
  return detections
    .filter((_, i) => !framed.has(i))
    .map((d) => {
      const floor = LOW_CONFIDENCE_DEMOTE[d.class];
      if (floor && d.score !== null && d.score < floor) {
        return { ...d, class: UNKNOWN_CLASS, price: lookupPrice(UNKNOWN_CLASS) };
      }
      return d;
    });
}

const $ = (id) => document.getElementById(id);

// ---------- Screen routing ----------
function showScreen(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $(`screen-${name}`).classList.add("active");
}

// ---------- Model loading (starts immediately in the background) ----------
const modelReady = cocoSsd
  .load()
  .then((m) => {
    state.model = m;
    const el = $("model-status");
    el.textContent = "✓ AI model ready — everything runs on your device";
    el.classList.add("ready");
    return m;
  })
  .catch((err) => {
    $("model-status").textContent = "Couldn't load the AI model — check your connection and refresh.";
    console.error("Model load failed:", err);
    throw err;
  });

// ---------- Free-tier gate ----------
function isPro() {
  return localStorage.getItem("cluttersnap_pro") === "1";
}

function scansUsed() {
  return JSON.parse(localStorage.getItem("cluttersnap_history") || "[]").length;
}

function gateAllows() {
  if (isPro() || scansUsed() < FREE_SCANS) return true;
  $("paywall").classList.remove("hidden");
  return false;
}

$("btn-close-paywall").addEventListener("click", () => $("paywall").classList.add("hidden"));
$("btn-subscribe").addEventListener("click", () => {
  alert("Payments coming soon! (Wire this button to Stripe Checkout / RevenueCat.)");
});

// ---------- Photo intake ----------
$("btn-upload").addEventListener("click", () => {
  if (gateAllows()) $("file-input").click();
});

$("file-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  loadImageAndScan(url, () => URL.revokeObjectURL(url));
  e.target.value = "";
});

$("btn-sample").addEventListener("click", () => {
  if (gateAllows()) loadImageAndScan("assets/sample.jpg");
});

// Camera capture
let cameraStream = null;
let cameraFacing = "environment"; // rear camera by default; "user" = selfie cam

async function startCamera(facing) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: 1920 } },
    audio: false,
  });
  stopCamera();
  cameraStream = stream;
  cameraFacing = facing;
  const video = $("camera-feed");
  video.srcObject = stream;
  // Mirror the preview for the selfie camera so it behaves like a mirror
  video.classList.toggle("mirrored", facing === "user");
}

$("btn-camera").addEventListener("click", async () => {
  if (!gateAllows()) return;
  try {
    await startCamera(cameraFacing);
    showScreen("camera");
  } catch (err) {
    console.warn("Camera unavailable:", err);
    alert("Couldn't access the camera — try uploading a photo instead.");
  }
});

$("btn-flip").addEventListener("click", async () => {
  const next = cameraFacing === "environment" ? "user" : "environment";
  try {
    await startCamera(next);
  } catch (err) {
    console.warn("Couldn't flip camera:", err);
  }
});

$("btn-shutter").addEventListener("click", () => {
  const video = $("camera-feed");
  if (!video.videoWidth) return; // stream not ready yet

  // Shutter flash
  const flash = $("capture-flash");
  flash.classList.add("firing");
  setTimeout(() => flash.classList.remove("firing"), 120);

  const cap = document.createElement("canvas");
  cap.width = video.videoWidth;
  cap.height = video.videoHeight;
  const ctx = cap.getContext("2d");
  if (cameraFacing === "user") {
    // Un-mirror the selfie preview so the saved photo matches reality
    ctx.translate(cap.width, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, 0, 0);
  stopCamera();
  loadImageAndScan(cap.toDataURL("image/jpeg", 0.9));
});

$("btn-cancel-camera").addEventListener("click", () => {
  stopCamera();
  showScreen("home");
});

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
  $("camera-feed").srcObject = null;
}

function loadImageAndScan(src, cleanup) {
  const img = new Image();
  img.onload = () => {
    if (cleanup) cleanup();
    runScan(img);
  };
  img.onerror = () => {
    if (cleanup) cleanup();
    alert("Couldn't load that image — try another one.");
    showScreen("home");
  };
  img.src = src;
}

// ---------- Detection pipeline ----------

/**
 * Two-pass detection: full frame first, then four overlapping quadrant tiles
 * upscaled to full model resolution — catches small items (books, remotes,
 * bottles) the single pass misses in wide room shots. Overlapping duplicates
 * are merged with per-class non-maximum suppression.
 */
async function detectThoroughly(model, img) {
  const results = await model.detect(img, 30, MIN_CONFIDENCE);

  const tileW = Math.round(img.width * 0.6);
  const tileH = Math.round(img.height * 0.6);
  const tile = document.createElement("canvas");
  tile.width = tileW;
  tile.height = tileH;
  const ctx = tile.getContext("2d");

  for (const [tx, ty] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const sx = Math.round(tx * (img.width - tileW));
    const sy = Math.round(ty * (img.height - tileH));
    ctx.drawImage(img, sx, sy, tileW, tileH, 0, 0, tileW, tileH);
    const dets = await model.detect(tile, 20, MIN_CONFIDENCE + 0.1);
    for (const d of dets) {
      results.push({ ...d, bbox: [d.bbox[0] + sx, d.bbox[1] + sy, d.bbox[2], d.bbox[3]] });
    }
  }

  // Cross-tile NMS: merge same-class boxes that overlap heavily OR where one
  // box is mostly contained in another (a tile seeing part of a large object)
  results.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const d of results) {
    const dup = kept.some((k) =>
      k.class === d.class &&
      (iou(k.bbox, d.bbox) > 0.45 ||
        // containment only merges similarly-sized boxes (a tile re-seeing a large
        // object) — a small item inside a big region is a distinct item
        (containment(k.bbox, d.bbox) > 0.7 && areaRatio(k.bbox, d.bbox) > 0.3))
    );
    if (!dup) kept.push(d);
  }
  return kept;
}

function intersectArea(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return Math.max(0, w) * Math.max(0, h);
}

function iou(a, b) {
  const inter = intersectArea(a, b);
  return inter / (a[2] * a[3] + b[2] * b[3] - inter);
}

// Intersection over the smaller box's area — 1.0 means fully contained
function containment(a, b) {
  return intersectArea(a, b) / Math.min(a[2] * a[3], b[2] * b[3]);
}

function areaRatio(a, b) {
  const areaA = a[2] * a[3];
  const areaB = b[2] * b[3];
  return Math.min(areaA, areaB) / Math.max(areaA, areaB);
}

async function runScan(img) {
  state.image = img;
  showScreen("analyzing");
  $("analyzing-status").textContent = "Scanning for clutter…";

  try {
    await servicesReady; // learn whether deep scan / live pricing are available
    const model = await modelReady;

    // COCO-SSD (provides the boxes) and the AI deep scan run in parallel.
    // The deep scan is the preferred detector when enabled — we wait for it
    // (bounded) so the first paint already includes AI-found items, with the
    // AI label winning over on-device guesses. If it times out or fails, we
    // render the on-device results now and merge the AI items late.
    const cocoPromise = detectThoroughly(model, img)
      .then(enrichDetections)
      .then(applyLabelCorrections);
    const deepPromise = Features.deepscan
      ? fetchDeepScanDetections(img)
      : Promise.resolve(null);

    const cocoDets = await cocoPromise;
    state.cocoDetections = cocoDets;
    state.deepItems = [];

    const deep = await Promise.race([
      deepPromise,
      new Promise((res) => setTimeout(() => res("timeout"), DEEPSCAN_TIMEOUT_MS)),
    ]);
    const deepTimedOut = deep === "timeout";
    if (!deepTimedOut && Array.isArray(deep)) state.deepItems = deep;

    rebuildDetections();
    renderResults();
    saveScanToHistory();
    showScreen("results");

    if (deepTimedOut && Features.deepscan) {
      // Late merge: the AI scan is still running — fold its items in when it lands.
      $("deepscan-status").classList.remove("hidden");
      deepPromise.then((items) => {
        $("deepscan-status").classList.add("hidden");
        if (Array.isArray(items) && items.length) {
          state.deepItems = items;
          rebuildDetections();
          renderResults();
          refreshHistoryEntry();
        }
      }).catch(() => $("deepscan-status").classList.add("hidden"));
    }

    applyLivePrices(); // upgrades static estimates to live eBay comps (async, no await)
  } catch (err) {
    console.error("Scan failed:", err);
    alert("Something went wrong analyzing the photo. Please try again.");
    showScreen("home");
  }
}

/**
 * Rebuild state.detections from the corrected on-device detections plus the
 * AI deep-scan items. The AI label wins on overlap (it sees what COCO can't);
 * unmatched AI items become list-only entries. New items default to included;
 * the user's keep/sell checkboxes survive rebuilds.
 */
function rebuildDetections() {
  const prevIncluded = new Map(
    state.detections.map((d) => [detectionKey(d), d.included])
  );
  state.detections = mergeDetections(state.cocoDetections, state.deepItems);
  for (const d of state.detections) {
    const key = detectionKey(d);
    if (prevIncluded.has(key)) d.included = prevIncluded.get(key);
  }
  // Sellable, highest-value items first
  state.detections.sort(
    (a, b) => (b.price.sellable - a.price.sellable) || (b.price.high - a.price.high)
  );
}

function detectionKey(d) {
  return `${d.class}|${d.bbox ? d.bbox.map(Math.round).join(",") : "nobbox"}`;
}

const normName = (s) => String(s || "").toLowerCase().trim();
function namesOverlap(a, b) {
  const x = normName(a), y = normName(b);
  return x === y || (x.length > 3 && y.includes(x)) || (y.length > 3 && x.includes(y));
}

/**
 * Merge AI deep-scan items into the on-device detections.
 * - AI item overlaps an existing detection (by name) → the AI's name and
 *   resale range win, the on-device bounding box is kept. This is how the
 *   preferred detector corrects COCO-SSD mislabels ("dining table" →
 *   "plastic storage bin") while keeping the box on the photo.
 * - No overlap → a boxless, list-only entry (tagged AI) that still counts in
 *   the item list and resale totals.
 */
function mergeDetections(cocoDets, deepItems) {
  const merged = cocoDets.map((d) => ({ ...d, _aiClaimed: false }));
  for (const item of deepItems || []) {
    const name = normName(item.name);
    if (!name || !item.sellable) continue;
    const price = {
      low: Math.max(1, Math.round(item.resale_low)),
      high: Math.max(1, Math.round(item.resale_high)),
      sellable: true,
      deep: true,
    };
    const idx = merged.findIndex((d) => !d._aiClaimed && namesOverlap(d.class, name));
    if (idx >= 0) {
      merged[idx] = { ...merged[idx], class: name, price, _aiClaimed: true };
      continue;
    }
    // No name overlap. If exactly one unclaimed "unknown item" box exists, the
    // AI almost certainly means it (e.g. the storage bin COCO called a
    // "dining table") — rename it and keep the box. With several unknowns the
    // match is ambiguous, so the AI item stays boxless instead of guessing.
    const unknowns = merged.filter((d) => !d._aiClaimed && d.class === UNKNOWN_CLASS);
    if (unknowns.length === 1) {
      const u = merged.indexOf(unknowns[0]);
      merged[u] = { ...merged[u], class: name, price, _aiClaimed: true };
      continue;
    }
    merged.push({ class: name, score: null, bbox: null, price, included: true });
  }
  return merged.map(({ _aiClaimed, ...d }) => d);
}

// ---------- Live pricing upgrade ----------
async function applyLivePrices() {
  if (PricingService.mode !== "live") return;
  const scanImage = state.image; // bail if the user starts a new scan mid-fetch
  const classes = [...new Set(
    state.detections.filter((d) => d.price.sellable).map((d) => d.class)
  )];
  await Promise.all(classes.map(async (cls) => {
    const live = await PricingService.getLive(cls);
    if (!live || state.image !== scanImage) return;
    state.detections.forEach((d) => { if (d.class === cls) d.price = live; });
  }));
  if (state.image !== scanImage) return;
  renderItemList();
  renderSummary();
  renderView();
}

// ---------- AI deep scan (server-side Claude vision) ----------
const Features = { deepscan: false };

/**
 * Ask the server's /api/deepscan (Claude vision) for sellable items beyond
 * the on-device model's 80 classes. Pure fetch — returns the raw items array
 * (or null on failure) so the caller decides when/how to merge.
 */
async function fetchDeepScanDetections(img) {
  try {
    // Downscale before upload — plenty for recognition, keeps the request small
    const maxSide = 1024;
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const base64 = c.toDataURL("image/jpeg", 0.85).split(",")[1];

    const res = await fetch("/api/deepscan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: base64 }),
    });
    const data = await res.json();
    if (!data.items) return null;
    return data.items.filter((it) => it && it.sellable !== false && normName(it.name));
  } catch (err) {
    console.warn("Deep scan failed:", err);
    return null;
  }
}

// ---------- Results rendering ----------
function renderResults() {
  const canvas = $("result-canvas");
  // Cap canvas size for performance; CSS scales it to fit
  const maxW = 1200;
  const scale = Math.min(1, maxW / state.image.width);
  canvas.width = Math.round(state.image.width * scale);
  canvas.height = Math.round(state.image.height * scale);

  renderView();
  renderItemList();
  renderSummary();
  renderClutterLevel();
  assertRenderConsistency();
}

/**
 * Dev sanity check: the boxes on the canvas, the "What we found" rows, and
 * the summary totals must all derive from the same state.detections array —
 * no boxes without list entries, no totals without boxes.
 */
function assertRenderConsistency() {
  const rows = $("item-list").querySelectorAll("li").length;
  const expectedRows = state.detections.length || 1; // empty state renders one placeholder row
  if (rows !== expectedRows) {
    console.warn(`[consistency] list rows (${rows}) ≠ detections (${state.detections.length})`);
  }
  const selling = state.detections.filter((d) => d.price.sellable && d.included).length;
  if (Number($("sum-items").textContent) !== selling) {
    console.warn("[consistency] summary item count doesn't match detections");
  }
}

function renderClutterLevel() {
  // Score comes from the image itself (analyzeClutter) — independent of what
  // the detector found, so deep-scan timing can't skew it.
  const result = analyzeClutter(state.image);
  state.clutterScore = result.score;
  $("clutter-score").textContent = result.score === null ? "–" : result.score;
  $("clutter-level").textContent = result.level;
  $("clutter-blurb").textContent = result.blurb;
  const fill = $("clutter-fill");
  if (result.score === null) {
    fill.style.width = "100%";
    fill.className = "unknown"; // "Couldn't assess" — never a fake "Serene"
  } else {
    fill.style.width = `${Math.max(3, result.score)}%`;
    fill.className = result.score <= 24 ? "calm" : result.score <= 49 ? "mild" : result.score <= 74 ? "busy" : "chaos";
  }
}

function renderView() {
  const canvas = $("result-canvas");
  if (state.view === "after") {
    renderDecluttered(canvas, state.image, state.detections);
    $("after-badge").classList.remove("hidden");
  } else {
    renderBefore(canvas, state.image, state.detections);
    $("after-badge").classList.add("hidden");
  }
  $("toggle-before").classList.toggle("active", state.view === "before");
  $("toggle-after").classList.toggle("active", state.view === "after");
}

$("toggle-before").addEventListener("click", () => { state.view = "before"; renderView(); });
$("toggle-after").addEventListener("click", () => { state.view = "after"; renderView(); });

function renderItemList() {
  const list = $("item-list");
  list.innerHTML = "";

  if (state.detections.length === 0) {
    list.innerHTML = `<li><span class="item-name">No items detected — try a closer, well-lit shot.</span></li>`;
    return;
  }

  state.detections.forEach((det, i) => {
    const li = document.createElement("li");
    if (!det.price.sellable) li.classList.add("excluded");

    const liveTag = det.price.live
      ? ` <span class="live-tag" title="Live eBay comps (${det.price.sampleSize} used listings)">eBay</span>`
      : ` <span class="est-tag" title="Rough estimate from typical resale ranges — not live comps">estimate</span>`;
    const deepTag = det.price.deep
      ? ` <span class="live-tag" title="Found by AI deep scan">AI</span>`
      : "";
    const priceHtml = det.price.sellable
      ? `<span class="item-price">~$${det.price.low}–$${det.price.high}${liveTag}${deepTag}</span>`
      : `<span class="item-price no-value">not sellable</span>`;
    // Number matches the box drawn on the photo (#n) so rows and boxes pair up.
    // Boxless AI items have no canvas number — the AI tag marks them instead.
    const numHtml = det.bbox
      ? `<span class="item-num" title="Matches box #${i + 1} on the photo">#${i + 1}</span>`
      : `<span class="item-num item-num-ai" title="Found by AI deep scan — no box on the photo">AI</span>`;
    const confLine = det.score === null
      ? "found by AI deep scan"
      : `${Math.round(det.score * 100)}% confidence`;

    li.innerHTML = `
      ${numHtml}
      <input type="checkbox" ${det.included && det.price.sellable ? "checked" : ""}
             ${det.price.sellable ? "" : "disabled"} data-index="${i}" />
      <span class="item-name">${displayName(det.class)}
        <span class="item-conf">${confLine}</span>
      </span>
      ${priceHtml}`;
    list.appendChild(li);
  });

  list.querySelectorAll("input[type=checkbox]").forEach((cb) => {
    cb.addEventListener("change", () => {
      state.detections[Number(cb.dataset.index)].included = cb.checked;
      renderSummary();
      renderView();
    });
  });
}

function renderSummary() {
  const selling = state.detections.filter((d) => d.price.sellable && d.included);
  const low = selling.reduce((s, d) => s + d.price.low, 0);
  const high = selling.reduce((s, d) => s + d.price.high, 0);

  // Time saved: minutes/day lost per cluttered item, projected over a year
  const hoursPerYear = Math.round((selling.length * MINUTES_LOST_PER_ITEM_PER_DAY * 365) / 60);

  $("sum-items").textContent = selling.length;
  $("sum-value").textContent = low === high ? `$${low}` : `$${low}–$${high}`;
  $("sum-time").textContent = `${hoursPerYear}h`;
  // Honest labeling: static table ranges are estimates, not "live comps".
  $("sum-value-label").textContent = selling.some((d) => d.price.live)
    ? "resale · live eBay comps"
    : "est. resale value · rough estimate";
}

$("btn-back").addEventListener("click", () => {
  showScreen("home");
  renderLifetimeStats();
});

$("btn-pro").addEventListener("click", () => {
  alert("Pro subscriptions coming soon! (Wire this to RevenueCat / Stripe.)");
});

// ---------- Scan history (localStorage) ----------
function scanHistoryEntry() {
  const selling = state.detections.filter((d) => d.price.sellable);
  return {
    date: new Date().toISOString(),
    items: selling.length,
    valueLow: selling.reduce((s, d) => s + d.price.low, 0),
    valueHigh: selling.reduce((s, d) => s + d.price.high, 0),
    clutterScore: state.clutterScore ?? null,
  };
}

function saveScanToHistory() {
  const history = JSON.parse(localStorage.getItem("cluttersnap_history") || "[]");
  history.push(scanHistoryEntry());
  localStorage.setItem("cluttersnap_history", JSON.stringify(history));
}

// Recompute the latest entry after a late deep-scan merge so history (and the
// free-scan counter) reflects the full AI-augmented results.
function refreshHistoryEntry() {
  const history = JSON.parse(localStorage.getItem("cluttersnap_history") || "[]");
  if (!history.length) return;
  history[history.length - 1] = scanHistoryEntry();
  localStorage.setItem("cluttersnap_history", JSON.stringify(history));
  renderLifetimeStats();
}

function renderLifetimeStats() {
  const history = JSON.parse(localStorage.getItem("cluttersnap_history") || "[]");
  if (history.length === 0) return;
  $("lifetime-stats").classList.remove("hidden");
  $("stat-scans").textContent = history.length;
  $("stat-items").textContent = history.reduce((s, h) => s + h.items, 0);
  const mid = history.reduce((s, h) => s + (h.valueLow + h.valueHigh) / 2, 0);
  $("stat-value").textContent = `$${Math.round(mid)}`;
}

renderLifetimeStats();
// Resolves once we know which server features are on (deep scan, live pricing).
// runScan awaits this before deciding its detection strategy.
const servicesReady = PricingService.init();

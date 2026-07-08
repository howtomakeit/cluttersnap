/**
 * ClutterSnap — main app logic.
 * Flow: Camera/Upload → COCO-SSD detection (on-device) → price lookup →
 *       time-savings calc → results with before/after visualization.
 */

const MIN_CONFIDENCE = 0.35;
const MINUTES_LOST_PER_ITEM_PER_DAY = 2.5; // avg time lost searching/shuffling per cluttered item
const FREE_SCANS = 5; // free tier: 5 scans, then Pro ($2.99/mo)

const state = {
  model: null,
  image: null,       // HTMLImageElement of the current scan
  detections: [],    // [{ class, score, bbox, price, included }]
  view: "before",
};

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
    const model = await modelReady;
    const raw = await detectThoroughly(model, img);

    $("analyzing-status").textContent = "Pricing your items…";
    state.detections = raw.map((d) => ({
      class: d.class,
      score: d.score,
      bbox: d.bbox, // [x, y, width, height] in image pixels
      price: lookupPrice(d.class),
      included: true,
    }));
    // Sellable, highest-value items first
    state.detections.sort(
      (a, b) => (b.price.sellable - a.price.sellable) || (b.price.high - a.price.high)
    );

    renderResults();
    saveScanToHistory();
    showScreen("results");
    applyLivePrices(); // upgrades static estimates to live eBay comps (async, no await)
    applyDeepScan(img); // AI finds items beyond the on-device model's 80 classes (async)
  } catch (err) {
    console.error("Scan failed:", err);
    alert("Something went wrong analyzing the photo. Please try again.");
    showScreen("home");
  }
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

async function applyDeepScan(img) {
  if (!Features.deepscan) return;
  const scanImage = state.image;
  $("deepscan-status").classList.remove("hidden");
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
    if (!data.items || state.image !== scanImage) return;

    // Merge items the on-device model didn't already find
    const known = new Set(state.detections.map((d) => d.class.toLowerCase()));
    for (const item of data.items) {
      if (!item.sellable) continue;
      const name = String(item.name || "").toLowerCase().trim();
      if (!name || known.has(name)) continue;
      if ([...known].some((k) => name.includes(k) || k.includes(name))) continue;
      known.add(name);
      state.detections.push({
        class: name,
        score: null,   // no confidence score — found by AI, not the detector
        bbox: null,    // no bounding box — appears in the list, not on the canvas
        price: {
          low: Math.max(1, Math.round(item.resale_low)),
          high: Math.max(1, Math.round(item.resale_high)),
          sellable: true,
          deep: true,
        },
        included: true,
      });
    }
    renderItemList();
    renderSummary();
  } catch (err) {
    console.warn("Deep scan failed:", err);
  } finally {
    $("deepscan-status").classList.add("hidden");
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
}

function renderClutterLevel() {
  const { score, level, blurb } = analyzeClutter(state.image, state.detections);
  state.clutterScore = score;
  $("clutter-score").textContent = score;
  $("clutter-level").textContent = level;
  $("clutter-blurb").textContent = blurb;
  const fill = $("clutter-fill");
  fill.style.width = `${Math.max(3, score)}%`;
  fill.className = score <= 24 ? "calm" : score <= 49 ? "mild" : score <= 74 ? "busy" : "chaos";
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
      : "";
    const deepTag = det.price.deep
      ? ` <span class="live-tag" title="Found by AI deep scan">AI</span>`
      : "";
    const priceHtml = det.price.sellable
      ? `<span class="item-price">~$${det.price.low}–$${det.price.high}${liveTag}${deepTag}</span>`
      : `<span class="item-price no-value">not sellable</span>`;
    const confLine = det.score === null
      ? "found by AI deep scan"
      : `${Math.round(det.score * 100)}% confidence`;

    li.innerHTML = `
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
  $("sum-value-label").textContent = selling.some((d) => d.price.live)
    ? "resale · live eBay comps"
    : "est. resale value";
}

$("btn-back").addEventListener("click", () => {
  showScreen("home");
  renderLifetimeStats();
});

$("btn-pro").addEventListener("click", () => {
  alert("Pro subscriptions coming soon! (Wire this to RevenueCat / Stripe.)");
});

// ---------- Scan history (localStorage) ----------
function saveScanToHistory() {
  const selling = state.detections.filter((d) => d.price.sellable);
  const history = JSON.parse(localStorage.getItem("cluttersnap_history") || "[]");
  history.push({
    date: new Date().toISOString(),
    items: selling.length,
    valueLow: selling.reduce((s, d) => s + d.price.low, 0),
    valueHigh: selling.reduce((s, d) => s + d.price.high, 0),
    clutterScore: state.clutterScore ?? null,
  });
  localStorage.setItem("cluttersnap_history", JSON.stringify(history));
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
PricingService.init();

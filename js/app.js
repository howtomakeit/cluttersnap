/**
 * ClutterSnap — main app logic.
 * Flow: Camera/Upload → COCO-SSD detection (on-device) → price lookup →
 *       time-savings calc → results with before/after visualization.
 */

const MIN_CONFIDENCE = 0.45;
const MINUTES_LOST_PER_ITEM_PER_DAY = 2.5; // avg time lost searching/shuffling per cluttered item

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

// ---------- Photo intake ----------
$("btn-upload").addEventListener("click", () => $("file-input").click());

$("file-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  loadImageAndScan(url, () => URL.revokeObjectURL(url));
  e.target.value = "";
});

$("btn-sample").addEventListener("click", () => loadImageAndScan("assets/sample.jpg"));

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
async function runScan(img) {
  state.image = img;
  showScreen("analyzing");
  $("analyzing-status").textContent = "Scanning for clutter…";

  try {
    const model = await modelReady;
    const raw = await model.detect(img, 20, MIN_CONFIDENCE);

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
    const priceHtml = det.price.sellable
      ? `<span class="item-price">~$${det.price.low}–$${det.price.high}${liveTag}</span>`
      : `<span class="item-price no-value">not sellable</span>`;

    li.innerHTML = `
      <input type="checkbox" ${det.included && det.price.sellable ? "checked" : ""}
             ${det.price.sellable ? "" : "disabled"} data-index="${i}" />
      <span class="item-name">${det.class}
        <span class="item-conf">${Math.round(det.score * 100)}% confidence</span>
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

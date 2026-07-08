/**
 * Resale price estimates for COCO-SSD object classes (USD, typical used-market range).
 *
 * MVP: static ranges based on typical eBay/Facebook Marketplace sold prices.
 * PRO UPGRADE PATH: replace lookupPrice() with a call to your backend, which
 * queries the eBay Browse/Finding API for sold-listing comps by keyword.
 * Keep the same return shape: { low, high, sellable }.
 */
const PRICE_TABLE = {
  // Electronics
  "laptop":         { low: 120, high: 450 },
  "tv":             { low: 40,  high: 300 },
  "cell phone":     { low: 40,  high: 200 },
  "keyboard":       { low: 10,  high: 45 },
  "mouse":          { low: 5,   high: 25 },
  "remote":         { low: 5,   high: 15 },
  "microwave":      { low: 30,  high: 80 },
  "toaster":        { low: 10,  high: 30 },
  "oven":           { low: 100, high: 400 },
  "refrigerator":   { low: 150, high: 550 },
  "hair drier":     { low: 8,   high: 25 },
  "clock":          { low: 10,  high: 35 },

  // Furniture
  "chair":          { low: 25,  high: 90 },
  "couch":          { low: 100, high: 400 },
  "bed":            { low: 80,  high: 300 },
  "dining table":   { low: 60,  high: 250 },
  "bench":          { low: 30,  high: 100 },
  "potted plant":   { low: 5,   high: 20 },
  "vase":           { low: 8,   high: 30 },

  // Bags & accessories
  "backpack":       { low: 15,  high: 60 },
  "handbag":        { low: 20,  high: 120 },
  "suitcase":       { low: 25,  high: 90 },
  "umbrella":       { low: 5,   high: 15 },
  "tie":            { low: 3,   high: 12 },

  // Sports & hobbies
  "bicycle":        { low: 60,  high: 250 },
  "skateboard":     { low: 25,  high: 80 },
  "surfboard":      { low: 80,  high: 300 },
  "skis":           { low: 50,  high: 200 },
  "snowboard":      { low: 60,  high: 220 },
  "tennis racket":  { low: 15,  high: 60 },
  "baseball glove": { low: 10,  high: 40 },
  "baseball bat":   { low: 10,  high: 45 },
  "sports ball":    { low: 3,   high: 10 },
  "frisbee":        { low: 2,   high: 8 },
  "kite":           { low: 4,   high: 15 },

  // Kitchen & misc
  "book":           { low: 2,   high: 8 },
  "wine glass":     { low: 2,   high: 6 },
  "cup":            { low: 2,   high: 6 },
  "bowl":           { low: 2,   high: 8 },
  "bottle":         { low: 1,   high: 4 },
  "scissors":       { low: 2,   high: 6 },
  "teddy bear":     { low: 5,   high: 20 },
};

// Classes we detect but never suggest selling (people, pets, food, fixtures, vehicles…)
const NOT_SELLABLE = new Set([
  "person", "cat", "dog", "bird", "horse", "sheep", "cow", "elephant",
  "bear", "zebra", "giraffe",
  "banana", "apple", "sandwich", "orange", "broccoli", "carrot",
  "hot dog", "pizza", "donut", "cake", "fork", "knife", "spoon",
  "sink", "toilet", "toothbrush", "fire hydrant", "stop sign",
  "parking meter", "traffic light", "car", "truck", "bus", "train",
  "motorcycle", "airplane", "boat",
]);

// Friendlier labels where the detector's class name is misleading.
// The on-device model has one class for all screens, so "tv" covers monitors too.
const DISPLAY_NAMES = {
  "tv": "TV or monitor",
  "cell phone": "phone",
  "potted plant": "houseplant",
  "sports ball": "ball",
  "hair drier": "hair dryer",
};

function displayName(className) {
  return DISPLAY_NAMES[className] || className;
}

function lookupPrice(className) {
  if (NOT_SELLABLE.has(className)) return { low: 0, high: 0, sellable: false };
  const entry = PRICE_TABLE[className];
  if (!entry) return { low: 0, high: 0, sellable: false };
  return { ...entry, sellable: true, live: false };
}

/**
 * Live pricing via the local server's /api/price endpoint (eBay Browse API,
 * used listings, 25th–75th percentile). Falls back to the static table when
 * the server has no eBay credentials or the query returns too few listings.
 */
const PricingService = {
  mode: "static", // flips to "live" if the server has eBay credentials
  cache: new Map(),

  async init() {
    try {
      const res = await fetch("/api/health");
      const health = await res.json();
      this.mode = health.ebay ? "live" : "static";
      Features.deepscan = Boolean(health.deepscan); // Features defined in app.js; init() runs after all scripts load
    } catch { /* server without API (e.g. plain static host) — stay static */ }
    return this.mode;
  },

  async getLive(className) {
    if (this.mode !== "live") return null;
    if (this.cache.has(className)) return this.cache.get(className);
    try {
      const res = await fetch(`/api/price?q=${encodeURIComponent(className)}`);
      const data = await res.json();
      const result = data.live
        ? { low: data.low, high: data.high, sellable: true, live: true, sampleSize: data.sampleSize }
        : null;
      this.cache.set(className, result);
      return result;
    } catch {
      return null;
    }
  },
};

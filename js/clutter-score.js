/**
 * Clutter level analysis — runs on-device, instantly, from the same photo.
 *
 * Blends three signals into a 0–100 score:
 *  - item count      (what the detector found)
 *  - frame coverage  (how much of the photo those items occupy)
 *  - edge density    (visual busyness — cluttered scenes are noisy even
 *                     where the detector can't name anything)
 */

const CLUTTER_LEVELS = [
  { max: 24,  level: "Serene",      blurb: "A place for everything, and everything in its place." },
  { max: 49,  level: "Lived-in",    blurb: "Comfortable — a gentle edit would go a long way." },
  { max: 74,  level: "Cluttered",   blurb: "Real money and calm are hiding in this room." },
  { max: 100, level: "Overflowing", blurb: "Deep breath. We'll do this one shelf at a time." },
];

/** Pure scoring from pre-computed metrics — unit-testable in Node. */
function clutterScoreFrom(itemCount, coverage, edgeDensity) {
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const countScore = clamp01(itemCount / 25);           // 25+ items = saturated
  const coverageScore = clamp01(coverage / 0.7);        // 70%+ of frame covered = saturated
  const edgeScore = clamp01((edgeDensity - 5) / 25);    // avg gradient: ~5 smooth, ~30 chaotic

  const score = Math.round(100 * (0.45 * countScore + 0.25 * coverageScore + 0.3 * edgeScore));
  const { level, blurb } = CLUTTER_LEVELS.find((l) => score <= l.max);
  return { score, level, blurb };
}

/** Mean absolute gray-level gradient of a downscaled copy of the image. */
function edgeDensityOf(image) {
  const w = 160;
  const h = Math.max(1, Math.round((image.height / image.width) * w));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;

  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    gray[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  }

  let sum = 0;
  let n = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      sum += Math.abs(gray[i] - gray[i + 1]) + Math.abs(gray[i] - gray[i + w]);
      n += 2;
    }
  }
  return n ? sum / n : 0;
}

/** Full analysis from the scanned image + detections. */
function analyzeClutter(image, detections) {
  const boxed = detections.filter((d) => d.bbox);
  const imageArea = image.width * image.height;
  const coverage = Math.min(1,
    boxed.reduce((s, d) => s + d.bbox[2] * d.bbox[3], 0) / imageArea
  );
  return clutterScoreFrom(detections.length, coverage, edgeDensityOf(image));
}

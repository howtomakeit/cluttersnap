/**
 * Clutter level analysis — runs on-device, instantly, from the photo itself.
 *
 * Deliberately INDEPENDENT of the object detector: the score measures visual
 * mess directly from the image, so a packed room scores high even when the
 * detector can't name a single item. (Previously the score was driven by
 * detection count/coverage, so zero detections ⇒ a bogus ~"Serene".)
 *
 * Three image signals, blended into a 0–100 score:
 *  - non-background coverage — fraction of the frame occupied by "stuff"
 *    (pixels far from the dominant background color)
 *  - edge density            — mean absolute gray gradient (busyness)
 *  - texture variance        — variance of per-pixel saturation+luminance
 *                              (visual chaos; a clean wall is uniform)
 */

const CLUTTER_LEVELS = [
  { max: 24,  level: "Serene",      blurb: "A place for everything, and everything in its place." },
  { max: 49,  level: "Lived-in",    blurb: "Comfortable — a gentle edit would go a long way." },
  { max: 74,  level: "Cluttered",   blurb: "Real money and calm are hiding in this room." },
  { max: 100, level: "Overflowing", blurb: "Deep breath. We'll do this one shelf at a time." },
];

const clamp01 = (x) => Math.max(0, Math.min(1, x));

/**
 * Pure scoring from pre-computed image metrics — unit-testable in Node.
 * m = { coverage: 0..1, edgeDensity: ~0+, textureVariance: ~0+ }
 */
function clutterScoreFrom(m) {
  const coverageScore = clamp01(m.coverage / 0.7);            // 70%+ of frame is "stuff" = saturated
  const edgeScore     = clamp01((m.edgeDensity - 5) / 25);    // avg gradient: ~5 smooth, ~30 chaotic
  const textureScore  = clamp01((m.textureVariance - 0.01) / 0.05);

  const score = Math.round(
    100 * (0.40 * coverageScore + 0.35 * edgeScore + 0.25 * textureScore)
  );
  const { level, blurb } = CLUTTER_LEVELS.find((l) => score <= l.max);
  return { score, level, blurb };
}

/**
 * One downscaled pass over the image → all metrics. No detector involved.
 * Returns { coverage, edgeDensity, textureVariance, meanLuminance }.
 */
function imageMetrics(image) {
  const w = 160;
  const h = Math.max(1, Math.round((image.height / image.width) * w));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;

  // Coarse 4x4x4 RGB histogram → the dominant (background) color.
  const BINS = 4;
  const hist = new Uint32Array(BINS * BINS * BINS);
  const binOf = (v) => Math.min(BINS - 1, (v * BINS) | 0);
  const rN = new Float32Array(n), gN = new Float32Array(n), bN = new Float32Array(n);
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255;
    rN[i] = r; gN[i] = g; bN[i] = b;
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    hist[(binOf(r) * BINS + binOf(g)) * BINS + binOf(b)]++;
  }
  let bgBin = 0;
  for (let i = 1; i < hist.length; i++) if (hist[i] > hist[bgBin]) bgBin = i;
  const bb = bgBin % BINS;
  const gb = ((bgBin / BINS) | 0) % BINS;
  const rb = ((bgBin / (BINS * BINS)) | 0) % BINS;
  const bgR = (rb + 0.5) / BINS, bgG = (gb + 0.5) / BINS, bgB = (bb + 0.5) / BINS;

  let foreground = 0, lumSum = 0, edgeSum = 0, edgeN = 0;
  let vSum = 0, vSum2 = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const dr = rN[i] - bgR, dg = gN[i] - bgG, db = bN[i] - bgB;
      if (dr * dr + dg * dg + db * db > 0.25 * 0.25) foreground++; // far from background color
      const mx = Math.max(rN[i], gN[i], bN[i]);
      const mn = Math.min(rN[i], gN[i], bN[i]);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      const v = (sat + gray[i]) / 2;
      vSum += v;
      vSum2 += v * v;
      lumSum += gray[i];
      if (x < w - 1 && y < h - 1) {
        edgeSum += Math.abs(gray[i] - gray[i + 1]) + Math.abs(gray[i] - gray[i + w]);
        edgeN += 2;
      }
    }
  }
  const meanV = vSum / n;
  return {
    coverage: foreground / n,
    edgeDensity: edgeN ? edgeSum / edgeN : 0,
    textureVariance: Math.max(0, vSum2 / n - meanV * meanV),
    meanLuminance: lumSum / n,
  };
}

// Below this average brightness the photo is too dark/blurry to judge honestly.
const TOO_DARK_LUMINANCE = 0.12;

/**
 * Full analysis from the scanned image. Detections are intentionally NOT an
 * input — the score is the same whether the detector found 0 or 30 items.
 * Returns { score, level, blurb, metrics }; score is null when the photo
 * can't be assessed (rendered as a "Couldn't assess" guidance state, never
 * as a misleading "Serene").
 */
function analyzeClutter(image) {
  const metrics = imageMetrics(image);
  if (metrics.meanLuminance < TOO_DARK_LUMINANCE) {
    return {
      score: null,
      level: "Couldn't assess",
      blurb: "This photo is too dark or blurry to judge — try a closer, well-lit shot.",
      metrics,
    };
  }
  return { ...clutterScoreFrom(metrics), metrics };
}

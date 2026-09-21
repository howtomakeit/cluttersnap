/**
 * "Decluttered" visualization — MVP version.
 *
 * For each sellable item's bounding box we paint over it with a heavily
 * blurred, slightly darkened copy of the scene, so items visibly "fade away".
 * Runs entirely on-device, instant, free.
 *
 * PRO UPGRADE PATH: send the photo + boxes to an inpainting API
 * (e.g. OpenAI images/edits with a mask, or LaMa/Stable Diffusion inpainting)
 * for photorealistic removal, then display the returned image here instead.
 */
function renderDecluttered(canvas, image, detections) {
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

  const scaleX = canvas.width / image.width;
  const scaleY = canvas.height / image.height;

  for (const det of detections) {
    if (!det.bbox || !det.price.sellable || !det.included) continue;

    // Expand the box slightly so edges of the object don't peek out
    const pad = 8;
    const x = Math.max(0, det.bbox[0] * scaleX - pad);
    const y = Math.max(0, det.bbox[1] * scaleY - pad);
    const w = Math.min(canvas.width - x, det.bbox[2] * scaleX + pad * 2);
    const h = Math.min(canvas.height - y, det.bbox[3] * scaleY + pad * 2);

    ctx.save();
    const r = Math.min(16, w / 4, h / 4);
    roundedRectPath(ctx, x, y, w, h, r);
    ctx.clip();
    // Blur strength scales with box size so big items smear convincingly
    const blur = Math.max(18, Math.min(w, h) / 3);
    ctx.filter = `blur(${blur}px) saturate(0.75) brightness(0.96)`;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  }
}

/** Original photo with labeled bounding boxes.
 *  Box numbers (#n) match the numbered rows in the "What we found" list. */
function renderBefore(canvas, image, detections) {
  const ctx = canvas.getContext("2d");
  ctx.filter = "none";
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

  const scaleX = canvas.width / image.width;
  const scaleY = canvas.height / image.height;
  const fontSize = Math.max(13, canvas.width / 42);
  ctx.font = `600 ${fontSize}px -apple-system, "Segoe UI", sans-serif`;
  ctx.lineWidth = Math.max(2, canvas.width / 300);

  detections.forEach((det, i) => {
    if (!det.bbox) return; // deep-scan items have no bounding box
    const [bx, by, bw, bh] = det.bbox;
    const x = bx * scaleX, y = by * scaleY, w = bw * scaleX, h = bh * scaleY;
    const color = det.price.sellable ? "#5c7a5e" : "#a39f92";

    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, w, h);

    const label = det.price.sellable
      ? `#${i + 1} ${displayName(det.class)} · ~$${det.price.low}–$${det.price.high}`
      : `#${i + 1} ${displayName(det.class)}`;
    const tw = ctx.measureText(label).width + 12;
    const th = fontSize + 10;
    const ty = y > th ? y - th : y;
    ctx.fillStyle = color;
    ctx.fillRect(x, ty, tw, th);
    ctx.fillStyle = "#fdfcf9";
    ctx.fillText(label, x + 6, ty + fontSize + 1);
  });
}

function roundedRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

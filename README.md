# 📸 ClutterSnap — Declutter with just a photo

Snap a photo of a cluttered space. ClutterSnap detects the items, estimates
their resale value, calculates the time you'd save, and shows you an AI
preview of the room *without* the clutter.

## Run it

```
npx serve -l 5173 .
```

Then open http://localhost:5173. On your phone (same Wi-Fi), open
`http://<your-pc-ip>:5173` — the **Use camera** button works there.

No build step, no API keys, no backend. Object detection (TensorFlow.js +
COCO-SSD) runs entirely on-device — photos never leave the browser.

## How it works

```
Camera/Upload → COCO-SSD detection → price lookup → time calc → before/after view
   app.js           app.js           pricing-data.js   app.js      declutter.js
```

- **Detection** — `@tensorflow-models/coco-ssd` (80 object classes, free, offline after first load). Mobile-app equivalent: Google ML Kit.
- **Pricing** — static used-market ranges per class in `js/pricing-data.js`.
- **Time saved** — items × 2.5 min/day lost to clutter, projected per year.
- **Decluttered view** — canvas blur-fill over each item's bounding box (`js/declutter.js`).
- **History** — scans persist in `localStorage`, shown as lifetime stats on home.

## Upgrade roadmap (in priority order)

1. **Live pricing (Pro feature)** — small backend (Firebase Cloud Function) that
   hits the eBay Browse API for sold-listing comps by detected class + user-added
   keywords. Swap `lookupPrice()` in `pricing-data.js` to call it; the return
   shape `{ low, high, sellable }` stays the same.
2. **Photorealistic removal (Pro feature)** — send photo + bounding-box mask to an
   inpainting API (OpenAI `images/edits`, or self-hosted LaMa ≈ free). Replace the
   blur-fill in `declutter.js` with the returned image.
3. **Payments** — RevenueCat (mobile) or Stripe Checkout (web) behind the Pro
   button in `app.js`. Free tier: 3 scans/month (count is already in localStorage).
4. **Accounts & sync** — Firebase Auth + Firestore to replace localStorage.
5. **App stores** — wrap this exact codebase with Capacitor, or port the UI to
   Flutter and keep the same architecture (ML Kit + same pricing backend).
6. **"List it" flow** — one tap to draft an eBay/Facebook Marketplace listing from
   the detected item + cropped photo. This is the killer retention feature.

## Known MVP limits

- COCO-SSD knows 80 object classes — it will miss clothes, toys, tools, etc.
  Upgrade path: a custom-trained model or a cloud vision API for Pro users.
- Price ranges are static estimates, not live comps.
- The decluttered view is a blur effect, not true inpainting.

# 📸 ClutterSnap — Declutter with just a photo

Snap a photo of a cluttered space. ClutterSnap detects the items, estimates
their resale value, calculates the time you'd save, and shows you an AI
preview of the room *without* the clutter.

## Run it

```
node server.js
```

Then open http://localhost:5173. On your phone (same Wi-Fi), open
`http://<your-pc-ip>:5173` — the **Use camera** button works there.

No build step, no dependencies. Object detection (TensorFlow.js + COCO-SSD)
runs entirely on-device — photos never leave the browser. Without eBay keys
the app uses static price estimates (demo mode).

## Enable live eBay pricing

1. Sign up free at https://developer.ebay.com and create an app
   (production keyset) — takes ~5 minutes.
2. `copy ebay.config.example.json ebay.config.json` and paste your
   **Client ID** and **Client Secret**. (`ebay.config.json` is gitignored.)
3. Restart `node server.js` — it will log "Live eBay pricing ON".

Prices then come from the eBay Browse API: up to 50 active **used** fixed-price
listings per item, with the 25th–75th percentile shown as the range. Results are
cached in memory for 6 hours. Items priced live show an "eBay" tag in the list.

Note: true *sold*-listing comps require eBay's restricted Marketplace Insights
API. If you get approved for it, swap the search URL in `server.js`.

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

1. ~~**Live pricing**~~ — ✅ done: `server.js` + eBay Browse API (see above).
   Next refinement: let users edit the search query per item (e.g. "MacBook
   Pro 2020" instead of "laptop") for tighter comps.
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

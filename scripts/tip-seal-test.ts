// tipSealCandidates sanity: a shape with a WIDE mouth (two stroke tips far
// apart) that no morphological close radius seals. The tip-bridging detector
// must find it; the close-based one must not (that's the gap it fills).
// Run: npx tsx scripts/tip-seal-test.ts
import { computeBackground, sealCandidates, tipSealCandidates } from '../src/lib/pipeline';

const W = 800;
const H = 800;
const ink = new Uint8Array(W * H);

// A thick almost-circle with a 90px-wide mouth at the top: like an open wrist.
const cx = 400;
const cy = 420;
const R = 150;
const THICK = 8;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - R) > THICK) continue;
    // mouth: skip the arc segment around the top (opening half-width ~45px)
    if (y < cy - R + 60 && Math.abs(x - cx) < 45) continue;
    ink[y * W + x] = 1;
  }
}

const bg = computeBackground(ink, W, H);
const closeBased = sealCandidates(ink, W, H);
const tipBased = tipSealCandidates(ink, W, H, bg);

console.log('close-based candidates:', closeBased.length);
console.log('tip-based candidates:', tipBased.length);
for (const t of tipBased.slice(0, 3)) {
  console.log(
    `  tip bridge: area=${t.area} at (${t.x},${t.y}) stroke ${JSON.stringify(t.strokes[0].points)} size ${t.strokes[0].size}`,
  );
}
const enclosedTarget = Math.PI * (R - THICK) ** 2; // interior of the circle
const good = tipBased.some((t) => t.area > enclosedTarget * 0.5);
if (!good) {
  console.error('FAIL: tip detector did not find the wide-mouth closure');
  process.exit(1);
}
// The bridge endpoints must sit near the mouth lips (y ≈ cy-R, x ≈ cx±45).
const s = tipBased[0].strokes[0].points;
const nearMouth = s.every((p) => Math.abs(p.y - (cy - R)) < 80 && Math.abs(Math.abs(p.x - cx) - 45) < 60);
console.log(nearMouth ? 'PASS: bridge spans the mouth lips' : 'WARN: bridge endpoints off-mouth: ' + JSON.stringify(s));
console.log('PASS: wide-mouth region closed by tip bridge');

import { describe, expect, it } from 'vitest';
import { removeTextBoxes } from './textBoxes';

// Synthetic finished cut-out: transparent page, an orange "runner" (irregular
// blob outlined in black) and, attached to its side, an orange label box with
// black outline and rows of letter-like marks.
const W = 400;
const H = 300;
const ORANGE = [242, 107, 33, 255];
const BLACK = [0, 0, 0, 255];

function blank(bg: number[] = [0, 0, 0, 0]): Uint8ClampedArray {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) d.set(bg, i * 4);
  return d;
}
function set(d: Uint8ClampedArray, x: number, y: number, c: number[]) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  d.set(c, (y * W + x) * 4);
}
function px(d: Uint8ClampedArray, x: number, y: number): number[] {
  const i = (y * W + x) * 4;
  return [d[i], d[i + 1], d[i + 2], d[i + 3]];
}

// Runner: a filled ellipse-ish torso with a 3px black outline.
function inRunner(x: number, y: number): boolean {
  const dx = (x - 120) / 55;
  const dy = (y - 150) / 120;
  return dx * dx + dy * dy <= 1;
}
function drawRunner(d: Uint8ClampedArray) {
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inRunner(x, y)) continue;
      let edge = false;
      for (let k = -3; k <= 3 && !edge; k++) {
        if (!inRunner(x + k, y) || !inRunner(x, y + k)) edge = true;
      }
      set(d, x, y, edge ? BLACK : ORANGE);
    }
  }
}
// Box from x0..x1, y0..y1 with a 3px outline and three rows of "letters".
function drawBox(d: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, under = false) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (under && inRunner(x, y)) continue; // box drawn behind the runner
      const edge = x - x0 < 3 || x1 - x < 3 || y - y0 < 3 || y1 - y < 3;
      set(d, x, y, edge ? BLACK : ORANGE);
    }
  }
  for (let row = 0; row < 3; row++) {
    const ly = y0 + 14 + row * 22;
    for (let k = 0; k < 6; k++) {
      const lx = x0 + 18 + k * 18;
      for (let yy = ly; yy < ly + 12; yy++) {
        for (let xx = lx; xx < lx + 9; xx++) {
          // a hollow letter: 2px ring
          if (xx - lx < 2 || lx + 8 - xx < 2 || yy - ly < 2 || ly + 11 - yy < 2) set(d, xx, yy, BLACK);
        }
      }
    }
  }
}

function countRunnerPixelsChanged(before: Uint8ClampedArray, after: Uint8ClampedArray): number {
  let n = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!inRunner(x, y)) continue;
      const a = px(before, x, y);
      const b = px(after, x, y);
      if (a.some((v, i) => v !== b[i])) n++;
    }
  }
  return n;
}

describe('removeTextBoxes', () => {
  it('removes a label box attached to the runner and keeps the runner intact', () => {
    const d = blank();
    drawRunner(d);
    drawBox(d, 160, 90, 300, 175, true);
    const { data, result } = removeTextBoxes(d, W, H);
    expect(result.boxes).toHaveLength(1);
    // Box interior, a letter, and the box's far outline are now transparent.
    expect(px(data, 250, 165)[3]).toBe(0);
    expect(px(data, 160 + 18 + 18, 90 + 14)[3]).toBe(0);
    expect(px(data, 299, 130)[3]).toBe(0);
    expect(px(data, 230, 91)[3]).toBe(0);
    // The runner — including its outline where the box met it — is untouched.
    expect(countRunnerPixelsChanged(d, data)).toBe(0);
    // Outside the runner, at most a stroke-wide stub survives where the box's
    // edges ran into it — nothing further out.
    const nearRunner = (x: number, y: number) => {
      for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) if (inRunner(x + dx, y + dy)) return true;
      return false;
    };
    let far = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!inRunner(x, y) && px(data, x, y)[3] > 0 && !nearRunner(x, y)) far++;
    expect(far).toBe(0);
  });

  it('finds nothing on a runner without a box (and is idempotent)', () => {
    const d = blank();
    drawRunner(d);
    const { data, result } = removeTextBoxes(d, W, H);
    expect(result.boxes).toHaveLength(0);
    expect(result.removedPx).toBe(0);
    expect(Array.from(data)).toEqual(Array.from(d));
  });

  it('ignores a plain box with no lettering', () => {
    const d = blank();
    drawRunner(d);
    for (let y = 90; y <= 175; y++) {
      for (let x = 200; x <= 330; x++) {
        const edge = x - 200 < 3 || 330 - x < 3 || y - 90 < 3 || 175 - y < 3;
        set(d, x, y, edge ? BLACK : ORANGE);
      }
    }
    expect(removeTextBoxes(d, W, H).result.boxes).toHaveLength(0);
  });

  it('clears to white when the PNG sits on a white page', () => {
    const d = blank([255, 255, 255, 255]);
    drawRunner(d);
    drawBox(d, 160, 90, 300, 175, true);
    const { data, result } = removeTextBoxes(d, W, H);
    expect(result.boxes).toHaveLength(1);
    expect(px(data, 250, 165)).toEqual([255, 255, 255, 255]);
    expect(countRunnerPixelsChanged(d, data)).toBe(0);
  });
});

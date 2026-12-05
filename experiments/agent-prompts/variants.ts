// Prompt-variant definitions for the agent-prompt experiment.
// The 'priors' and 'example' texts are distilled from a real expert session:
// ~/Downloads/inkfill-trace-2026-07-04-07-06-40 (8 images, 40 actions total).
// See make-exemplar.ts for the rendered before/after PNGs used by 'example-images'.
import * as path from 'node:path';

export interface Variant {
  name: string;
  systemExtra?: string;
  exampleParts?: { caption: string; imagePath: string }[];
}

const PRIORS = [
  'HOW A HUMAN EXPERT WORKS',
  'These priors are distilled from recorded expert sessions on scans exactly like this one:',
  '- Sessions are SHORT: 2-8 actions per image, typically 4-5. The expert makes a handful of targeted fixes, verifies, and accepts. Never dozens of edits.',
  '- Tool mix: reopening wrongly-orange pockets dominates (about a third of all actions -> reopen). Next most common is deleting stray marks (remove_stray for compact marked blobs; erase_region for larger scribbles or crossed-out text). Then sealing openings so regions fill (close_gap, or close_gap_manual where no marker exists). Occasionally, when one region has many hairline openings at once, the expert applies a bulk seal (close_gap on several markers together, or a small set_seal_gaps).',
  '- Global settings are almost never touched: across all recorded sessions the contrast threshold was changed ZERO times, edge cleanup stayed at its default, and seal-gaps radius stayed 0. Fix defects locally with the marker tools instead of retuning set_contrast / set_edge_cleanup / set_clear_stray_bits.',
  '- Several scans need NO fixes at all — the auto pass was already correct. If you genuinely see no defects, say so and call finish promptly; do not invent work.',
  '- Verify every change. When a stray-removal took out more than intended, the expert undid it and redid the deletion with a tighter erase_region. If your last action did not do what you expected, refine it — never blindly repeat it.',
  '- Minimal intervention is the ethos: fix exactly the visible defects, touch nothing else.',
].join('\n');

const EXAMPLE = [
  PRIORS,
  '',
  'WORKED EXAMPLE',
  'How an expert fixed a similar scan (a runner, mid-stride, with a label box): the auto pass left two unfilled regions and a few stray marks near the top of the figure. The expert:',
  '1. Drew a short closing stroke across a small opening at the trailing foot (close_gap_manual) — the leg region filled solid.',
  '2. Tapped the unfilled region by the raised arm — the equivalent of close_gap on its green marker — which auto-sealed the small openings around the hand and filled it.',
  '3. Drew one more short closing stroke across a second opening near the other hand.',
  '4. Removed the strays: a first quick removal deleted more than intended, so the expert UNDID it and instead erased each stray with a tight erase_region lasso — two small scribbles gone, the figure untouched.',
  'Seven actions in total, checking the rendered result after each one. Contrast and other global settings were never touched. Then the expert accepted the image.',
].join('\n');

const EXEMPLAR_DIR = path.join(__dirname, 'out', 'exemplar');

export function getVariants(): Variant[] {
  return [
    { name: 'baseline' },
    { name: 'priors', systemExtra: PRIORS },
    { name: 'example', systemExtra: EXAMPLE },
    {
      name: 'example-images',
      systemExtra: EXAMPLE,
      exampleParts: [
        {
          caption: 'WORKED EXAMPLE — BEFORE: the auto-pass of a similar scan, before the expert fixed it. Note the unfilled regions and stray marks.',
          imagePath: path.join(EXEMPLAR_DIR, 'mary-start.png'),
        },
        {
          caption: 'WORKED EXAMPLE — AFTER: the same scan after the expert applied the fixes described in the worked example. This is the quality bar.',
          imagePath: path.join(EXEMPLAR_DIR, 'mary-final.png'),
        },
      ],
    },
  ];
}

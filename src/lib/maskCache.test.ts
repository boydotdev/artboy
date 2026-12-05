import { describe, expect, it } from 'vitest';
import { defaultEdits } from '../types';
import { pipelineKey } from './maskCache';

describe('pipelineKey', () => {
  it('separates masks for replaced or rotated source pixels', () => {
    const edits = defaultEdits(128);
    expect(pipelineKey(edits, 'source-before')).not.toBe(pipelineKey(edits, 'source-after'));
  });

  it('still ignores render-only color and crop changes', () => {
    const edits = defaultEdits(128);
    const renderOnly = { ...edits, color: '#112233', cropRect: { x: 2, y: 3, w: 40, h: 50 } };
    expect(pipelineKey(edits, 'same-source')).toBe(pipelineKey(renderOnly, 'same-source'));
  });
});

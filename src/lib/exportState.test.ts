import { describe, expect, it } from 'vitest';
import { receiptMemberMatches, type ExportMember } from './exportState';

const member: ExportMember = {
  imageId: 'image-1',
  filename: 'Ada Lovelace.png',
  sourceFingerprint: 'source-a',
  editFingerprint: 'edits-a',
  assetFingerprint: 'assets-a',
  renderFingerprint: 'render-a',
  imageFingerprint: 'image-a',
};

describe('receiptMemberMatches', () => {
  it('accepts an unchanged receipt member', () => {
    expect(receiptMemberMatches(member, { ...member })).toBe(true);
  });

  it.each([
    ['filename', 'Grace Hopper.png'],
    ['sourceFingerprint', 'source-b'],
    ['editFingerprint', 'edits-b'],
    ['assetFingerprint', 'assets-b'],
    ['renderFingerprint', 'render-b'],
    ['imageFingerprint', 'image-b'],
  ] as const)('rejects a changed %s', (key, value) => {
    expect(receiptMemberMatches(member, { ...member, [key]: value })).toBe(false);
  });
});

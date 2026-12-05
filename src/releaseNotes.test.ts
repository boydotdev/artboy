import { describe, expect, it, vi } from 'vitest';
import {
  LATEST_RELEASE,
  RELEASE_NOTES,
  RELEASE_NOTES_STORAGE_KEY,
  hasUnseenRelease,
  markReleaseSeen,
  readSeenRelease,
} from './releaseNotes';

describe('release notes', () => {
  it('keeps the latest release first and gives every release a unique id', () => {
    expect(LATEST_RELEASE).toBe(RELEASE_NOTES[0]);
    expect(new Set(RELEASE_NOTES.map((release) => release.id)).size).toBe(RELEASE_NOTES.length);
  });

  it('shows the card until the latest release has been seen', () => {
    expect(hasUnseenRelease(null)).toBe(true);
    expect(hasUnseenRelease(RELEASE_NOTES[1].id)).toBe(true);
    expect(hasUnseenRelease(LATEST_RELEASE.id)).toBe(false);
  });

  it('reads and records the seen release through the stable storage key', () => {
    const getItem = vi.fn(() => 'an-older-release');
    const setItem = vi.fn();
    const storage = { getItem, setItem };

    expect(readSeenRelease(storage)).toBe('an-older-release');
    markReleaseSeen(LATEST_RELEASE.id, storage);

    expect(getItem).toHaveBeenCalledWith(RELEASE_NOTES_STORAGE_KEY);
    expect(setItem).toHaveBeenCalledWith(RELEASE_NOTES_STORAGE_KEY, LATEST_RELEASE.id);
  });

  it('fails open when browser storage is unavailable', () => {
    const storage = {
      getItem: vi.fn(() => { throw new Error('blocked'); }),
      setItem: vi.fn(() => { throw new Error('blocked'); }),
    };

    expect(readSeenRelease(storage)).toBeNull();
    expect(() => markReleaseSeen(LATEST_RELEASE.id, storage)).not.toThrow();
  });
});

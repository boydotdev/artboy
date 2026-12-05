import { describe, expect, it } from 'vitest';
import { isTextEntryTarget, normalizeShortcutKey, shouldPreserveControlKey } from './shortcuts';

describe('normalizeShortcutKey', () => {
  it('keeps one-hand shortcuts working through Shift and Caps Lock', () => {
    expect(normalizeShortcutKey('F')).toBe('f');
    expect(normalizeShortcutKey('Q')).toBe('q');
    expect(normalizeShortcutKey('a')).toBe('a');
  });

  it('preserves named keys and Space', () => {
    expect(normalizeShortcutKey('ArrowLeft')).toBe('ArrowLeft');
    expect(normalizeShortcutKey('Enter')).toBe('Enter');
    expect(normalizeShortcutKey(' ')).toBe(' ');
  });

  it('blocks typing fields without disabling shortcuts after other controls are used', () => {
    expect(isTextEntryTarget({ tagName: 'INPUT', type: 'text' } as unknown as EventTarget)).toBe(true);
    expect(isTextEntryTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isTextEntryTarget({ tagName: 'INPUT', type: 'range' } as unknown as EventTarget)).toBe(false);
    expect(isTextEntryTarget({ tagName: 'INPUT', type: 'color' } as unknown as EventTarget)).toBe(false);
    expect(isTextEntryTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false);
  });

  it('leaves slider arrows native while allowing letter shortcuts after a slider change', () => {
    const slider = { tagName: 'INPUT', type: 'range' } as unknown as EventTarget;
    expect(shouldPreserveControlKey(slider, 'ArrowLeft')).toBe(true);
    expect(shouldPreserveControlKey(slider, 'f')).toBe(false);
  });

  it('lets Enter activate a focused button without also accepting the image', () => {
    const button = { tagName: 'BUTTON' } as unknown as EventTarget;
    expect(shouldPreserveControlKey(button, 'Enter')).toBe(true);
    expect(shouldPreserveControlKey(button, 'a')).toBe(false);
  });
});

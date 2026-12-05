/**
 * KeyboardEvent.key follows Shift and Caps Lock for printable characters.
 * Artboy's one-hand shortcuts are physical gestures, so treat letter case as
 * irrelevant while preserving named keys such as Enter and ArrowLeft.
 */
export function normalizeShortcutKey(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);

/**
 * Keep shortcuts out of actual typing fields, but do not let a range, color,
 * checkbox, or clicked button retain focus and silently disable the workflow.
 */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as (HTMLElement & { type?: string }) | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((el.type ?? 'text').toLowerCase());
}

/** Arrow keys still nudge a focused slider; letter shortcuts work immediately. */
export function shouldPreserveControlKey(target: EventTarget | null, key: string): boolean {
  const el = target as (HTMLElement & { type?: string }) | null;
  if (el?.tagName === 'BUTTON' && key === 'Enter') return true;
  return el?.tagName === 'INPUT' && el.type === 'range' && key.startsWith('Arrow');
}

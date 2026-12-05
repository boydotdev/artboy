/// <reference types="vite/client" />

// Optional book telemetry, with a local log and a copyable feedback fallback.
type Umami = { track?: (name: string, data?: Record<string, unknown>) => Promise<unknown> | void };
const umami = (): Umami | undefined => (window as Window & { umami?: Umami }).umami;

const UMAMI_ORIGIN = import.meta.env.VITE_UMAMI_ORIGIN?.trim().replace(/\/+$/, '');
const UMAMI_WEBSITE = import.meta.env.VITE_UMAMI_WEBSITE_ID?.trim();

export function installAnalytics(): void {
  if (!UMAMI_ORIGIN || !UMAMI_WEBSITE) return;
  const script = document.createElement('script');
  script.src = `${UMAMI_ORIGIN}/script.js`;
  script.async = true;
  script.dataset.websiteId = UMAMI_WEBSITE;
  document.head.appendChild(script);
}
const SESSION = Math.random().toString(36).slice(2, 10);
const LOG_KEY = 'artboy:book:log';
const LOG_MAX = 80;
const FIELD = 480;

interface LogEntry {
  t: number;
  e: string;
  d?: Record<string, unknown>;
}

function remember(e: string, d?: Record<string, unknown>): void {
  try {
    const log: LogEntry[] = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    log.push({ t: Date.now(), e, d });
    localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-LOG_MAX)));
  } catch {
    /* storage blocked — telemetry is best effort */
  }
}

export function recentActions(n = 30): LogEntry[] {
  try {
    return (JSON.parse(localStorage.getItem(LOG_KEY) || '[]') as LogEntry[]).slice(-n);
  } catch {
    return [];
  }
}

const pending: [string, Record<string, unknown>][] = [];
let flushTimer = 0;

function flush(): void {
  const u = umami();
  if (!u?.track) return;
  while (pending.length) {
    const [name, data] = pending.shift()!;
    try {
      void u.track(name, data);
    } catch {
      /* ignore */
    }
  }
}

/** Fire-and-forget usage event. Values are clipped to fit Umami's columns. */
export function bookEvent(name: string, data: Record<string, string | number | boolean | null | undefined> = {}): void {
  const clean: Record<string, unknown> = { sid: SESSION };
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    clean[k] = typeof v === 'string' ? v.slice(0, FIELD) : typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
  }
  remember(name, clean);
  if (!UMAMI_ORIGIN || !UMAMI_WEBSITE) return;
  pending.push([`book-${name}`, clean]);
  if (umami()?.track) flush();
  else if (!flushTimer) {
    // Umami's script loads deferred; try again shortly.
    flushTimer = window.setTimeout(() => {
      flushTimer = 0;
      flush();
    }, 4000);
  }
}

export function chunk(text: string, size = FIELD): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

export interface FeedbackResult {
  ok: boolean;
  id: string;
  /** Everything that would have been sent, for copy/paste when sending fails. */
  plain: string;
}

const MAX_TEXT_FIELDS = 8; // ~3,800 characters of note
const MAX_CTX_FIELDS = 12; // ~5,700 characters of context

/** Send a feedback note with its context. Resolves ok=false if analytics is blocked/unreachable. */
export async function sendFeedback(text: string, context: Record<string, unknown>): Promise<FeedbackResult> {
  const id = `${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 7)}`;
  const ctx = JSON.stringify({ ...context, actions: recentActions(25) });
  const plain = `Artboy Book feedback ${id}\n\n${text}\n\n--- context ---\n${ctx}`;
  const textParts = chunk(text).slice(0, MAX_TEXT_FIELDS);
  let ctxParts = chunk(ctx).slice(0, MAX_CTX_FIELDS);
  if (chunk(ctx).length > MAX_CTX_FIELDS) {
    // Too long: drop the action log first, keep the spread snapshot.
    ctxParts = chunk(JSON.stringify(context)).slice(0, MAX_CTX_FIELDS);
  }
  const data: Record<string, unknown> = { sid: SESSION, fid: id, parts: textParts.length, cparts: ctxParts.length };
  textParts.forEach((p, i) => (data[`t${i}`] = p));
  ctxParts.forEach((p, i) => (data[`c${String(i).padStart(2, '0')}`] = p));
  remember('feedback', { fid: id, len: text.length });
  try {
    localStorage.setItem(`artboy:book:feedback:${id}`, plain.slice(0, 20000));
  } catch {
    /* ignore */
  }
  if (!UMAMI_ORIGIN || !UMAMI_WEBSITE) return { ok: false, id, plain };
  // Post straight to Umami's collector (what umami.track does internally) so a
  // blocked or failed send is visible here instead of silently swallowed.
  try {
    const res = await fetch(`${UMAMI_ORIGIN}/api/send`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'event',
        payload: {
          website: UMAMI_WEBSITE,
          hostname: location.hostname,
          screen: `${screen.width}x${screen.height}`,
          language: navigator.language,
          title: document.title,
          url: location.pathname + location.hash,
          referrer: '',
          name: 'book-feedback',
          data,
        },
      }),
    });
    return { ok: res.ok, id, plain };
  } catch {
    return { ok: false, id, plain };
  }
}

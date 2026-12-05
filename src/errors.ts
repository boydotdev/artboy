// Lightweight client-error reporting. There is no backend, so crashes are sent
// as Umami custom events ("client-error") — queryable from the analytics API —
// and stashed in localStorage as a last-resort local artifact.

type UmamiWin = Window & { umami?: { track?: (name: string, data?: unknown) => void } };

export interface ErrorInfo {
  where: 'window' | 'promise' | 'react';
  message: string;
  stack?: string;
  componentStack?: string;
}

const trunc = (s: unknown, n = 480): string => (s == null ? '' : String(s)).slice(0, n);
const queue: Record<string, unknown>[] = [];

function sendToUmami(data: Record<string, unknown>): boolean {
  const u = (window as UmamiWin).umami;
  if (u && typeof u.track === 'function') {
    try {
      u.track('client-error', data);
      return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function flush(): void {
  while (queue.length && sendToUmami(queue[0])) queue.shift();
}

export function reportClientError(info: ErrorInfo): void {
  try {
    const payload = {
      where: info.where,
      message: trunc(info.message, 200),
      stack: trunc(info.stack, 480),
      component: trunc(info.componentStack, 300),
      path: trunc(location.pathname + location.hash, 120),
      ua: trunc(navigator.userAgent, 200),
      ts: new Date().toISOString(),
    };
    // eslint-disable-next-line no-console
    console.error('[artboy] client-error', payload);
    try {
      localStorage.setItem('artboy:lastError', JSON.stringify(payload));
    } catch {
      /* storage full/blocked — ignore */
    }
    if (!sendToUmami(payload)) {
      queue.push(payload);
      // umami loads deferred; retry shortly and on window load.
      setTimeout(flush, 1500);
      setTimeout(flush, 5000);
      window.addEventListener('load', flush, { once: true });
    }
  } catch {
    /* never let the reporter itself throw */
  }
}

export function installGlobalErrorHandlers(): void {
  window.addEventListener('error', (e) => {
    reportClientError({
      where: 'window',
      message: e.message || 'Error',
      stack: e.error?.stack || `${e.filename}:${e.lineno}:${e.colno}`,
    });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    reportClientError({
      where: 'promise',
      message: (r && (r.message || String(r))) || 'Unhandled rejection',
      stack: r && r.stack,
    });
  });
}

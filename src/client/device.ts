import { useEffect } from 'react';

const isIOS =
  typeof navigator !== 'undefined' &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

let switchLabel: HTMLLabelElement | null = null;

/**
 * Safari on iPhone has no vibration API. Toggling a native switch control does
 * give a small system tick, so a hidden one stands in for a single short buzz.
 * It only fires while handling a touch; anything else is silently ignored.
 */
function iosTick() {
  if (!switchLabel) {
    switchLabel = document.createElement('label');
    switchLabel.setAttribute('aria-hidden', 'true');
    switchLabel.style.cssText = 'position:fixed;left:-200px;top:0;opacity:0;pointer-events:none';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    input.tabIndex = -1;
    switchLabel.appendChild(input);
    document.body.appendChild(switchLabel);
  }
  switchLabel.click();
}

/** Short haptic feedback: a real vibration where supported, a system tick on iPhone. */
export function buzz(ms: number | number[]) {
  try {
    if (typeof navigator.vibrate === 'function') navigator.vibrate(ms);
    else if (isIOS) iosTick();
  } catch {
    /* unsupported */
  }
}

/** Keep the screen from dimming and locking while `active` (for example during a game). */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const l = await navigator.wakeLock.request('screen');
        if (cancelled) void l.release();
        else lock = l;
      } catch {
        /* low battery or denied: nothing to do */
      }
    };
    // The lock is dropped whenever the page is hidden, so take it again on return.
    const onVisible = () => void acquire();
    void acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

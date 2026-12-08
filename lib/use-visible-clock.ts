import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from 'expo-router';

/** Display clock only; never use this timer as a background tracking guarantee. */
export function useVisibleClock(): number {
  const focused = useIsFocused();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!focused) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = (state: string | null | undefined) => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (state === 'active') {
        setNow(Date.now());
        timer = setInterval(() => setNow(Date.now()), 30_000);
      }
    };
    update(AppState.currentState);
    const listener = AppState.addEventListener('change', update);
    return () => { if (timer !== undefined) clearInterval(timer); listener.remove(); };
  }, [focused]);
  return now;
}

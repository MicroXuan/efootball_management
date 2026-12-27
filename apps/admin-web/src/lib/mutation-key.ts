import { useRef } from 'react';

export const createKey = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

export function useMutationKey() {
  const key = useRef<string | null>(null);
  return {
    current: () => key.current ??= createKey(),
    reset: () => { key.current = null; }
  };
}

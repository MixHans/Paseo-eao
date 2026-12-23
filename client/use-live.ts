import { useLayoutEffect, useRef } from "react";

// Parent components key each screen by host and, for pills, by the original target.
export function useLive() {
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return live;
}

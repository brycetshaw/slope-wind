/**
 * Numbers requests so that only the newest one's answer counts: `const current = opens()` when one starts,
 * `if (!current()) return` when its answer arrives. Calling it alone (closing a view) makes everything pending stale.
 */
export function latestOnly(): () => () => boolean {
  let n = 0;
  return () => {
    const id = ++n;
    return () => id === n;
  };
}

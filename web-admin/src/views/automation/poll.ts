/**
 * Runs `fn` every `ms` while the page is visible and returns the cleanup for an `$effect`.
 * A hidden tab pauses the timer; coming back runs `fn` once right away, then resumes.
 */
export function whileVisible(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => { timer ??= setInterval(fn, ms); };
  const stop = () => { clearInterval(timer); timer = undefined; };
  const onVisibility = () => {
    if (document.hidden) stop();
    else { fn(); start(); }
  };
  if (!document.hidden) start();
  document.addEventListener("visibilitychange", onVisibility);
  return () => { stop(); document.removeEventListener("visibilitychange", onVisibility); };
}

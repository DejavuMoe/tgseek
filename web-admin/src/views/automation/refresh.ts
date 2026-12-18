import { onMount } from "svelte";
import { createPoller } from "../../lib/poller";
import { latest, type RequestTicket } from "../../lib/request-guard";
import { documentVisibility } from "../../lib/ui.svelte";

export function pollList(load: (ticket: RequestTicket) => Promise<void>, fast: () => boolean, fastEvery: number) {
  const guard = latest();
  const poller = createPoller({
    ...documentVisibility(), every: 30_000, fastEvery, fast,
    run: () => load(guard.begin()),
  });
  onMount(() => {
    poller.start();
    return () => { guard.cancel(); poller.stop(); };
  });
  return () => {
    // Invalidate the pre-mutation snapshot before queuing a trailing refresh.
    guard.cancel();
    return poller.poke({ force: true });
  };
}

export function tick(every: number, update: (now: number) => void) {
  const clock = createPoller({ ...documentVisibility(), every, run: async () => update(Date.now()) });
  clock.start();
  return () => clock.stop();
}

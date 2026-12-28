/**
 * One rule for "must someone still log a technician?", used by the screens, the status and the
 * escalations. A completed dispatch counts as done, even while the site is still down (decided
 * 28 Dec 2026): another technician can be logged, but nobody is chased for one. Only a cancelled
 * dispatch counts as if it was never logged.
 */
type Dispatch = { status: string };

export const dispatchMissing = (all: Dispatch[]) => all.every((d) => d.status === "cancelled");
export const isOpenDispatch = (d: Dispatch) => !["cancelled", "completed"].includes(d.status);

import { useEffect, useState } from "react";
import { OS_USES_FIXTURES } from "@/lib/api";
import { subscribeLiveChanges, throttledNotices } from "@/lib/live-changes";

/** The screen has just read when it joins or reopens the stream. */
const JUST_READ_MS = 10_000;

/**
 * The time a report counts up to. It moves on when Work changes or the
 * connection comes back, at most once every `gapMs`, and stands still while
 * nothing happens, so an idle report is not read again.
 */
export function useWorkChangeTime(gapMs: number): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (OS_USES_FIXTURES) return;
		const openedAt = Date.now();
		const changes = throttledNotices(async () => setNow(Date.now()), gapMs);
		const unsubscribe = subscribeLiveChanges({
			onNotice: (notice) => {
				if (
					notice === "changed" ||
					(notice === "connected" && Date.now() - openedAt >= JUST_READ_MS)
				)
					changes.add(notice);
			},
		});
		return () => {
			unsubscribe();
			changes.stop();
		};
	}, [gapMs]);
	return now;
}

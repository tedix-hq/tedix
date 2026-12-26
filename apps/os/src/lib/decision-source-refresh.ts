import type { QueryClient } from "@tanstack/react-query";
import { osApi, OS_USES_FIXTURES } from "@/lib/api";
import { subscribeLiveChanges } from "@/lib/live-changes";
import { osQuery } from "@/lib/os-query-options";

/** A busy organization changes all the time; one refresh covers two minutes of it. */
const REFRESH_GAP_MS = 120_000;
/** Opening or returning to the tab refreshes and connects in the same moment. */
const JUST_REFRESHED_MS = 10_000;
const refreshes = new WeakMap<
	QueryClient,
	{
		users: number;
		lastRun: number;
		pending: boolean;
		stop?: () => void;
	}
>();

/**
 * The document's query client owns one recipient-wide source refresh. It runs
 * when the tab opens or comes back, and after Work or an approval changes.
 */
export function subscribeDecisionSourceRefresh(client: QueryClient) {
	let shared = refreshes.get(client);
	if (!shared) {
		shared = { users: 0, lastRun: -Infinity, pending: false };
		refreshes.set(client, shared);
	}
	const state = shared;
	const refresh = async () => {
		if (
			document.hidden ||
			state.pending ||
			Date.now() - state.lastRun < REFRESH_GAP_MS
		)
			return;
		state.pending = true;
		state.lastRun = Date.now();
		try {
			const result = await osApi.workInteractions.refreshDecisionSources({});
			if (result.created || result.superseded)
				await Promise.all([
					client.invalidateQueries({
						queryKey: osQuery.workInteractions.listInbox.key(),
					}),
					client.invalidateQueries({
						queryKey: osQuery.attention.listDeckCards.key(),
					}),
				]);
		} catch {
			// Retain the inbox; the next change or return to the tab tries again.
		} finally {
			state.pending = false;
		}
	};
	if (state.users++ === 0) {
		const run = () => void refresh();
		let timer: ReturnType<typeof setTimeout> | undefined;
		run();
		document.addEventListener("visibilitychange", run);
		const unsubscribe = OS_USES_FIXTURES
			? undefined
			: subscribeLiveChanges({
					onNotice: (notice) => {
						const age = Date.now() - state.lastRun;
						if (
							notice === "changed" ||
							notice === "approvals" ||
							(notice === "connected" && age >= JUST_REFRESHED_MS)
						)
							timer ??= setTimeout(
								() => {
									timer = undefined;
									run();
								},
								Math.max(0, REFRESH_GAP_MS - age),
							);
					},
				});
		state.stop = () => {
			clearTimeout(timer);
			unsubscribe?.();
			document.removeEventListener("visibilitychange", run);
		};
	}
	return () => {
		if (--state.users === 0) {
			state.stop?.();
			state.stop = undefined;
		}
	};
}

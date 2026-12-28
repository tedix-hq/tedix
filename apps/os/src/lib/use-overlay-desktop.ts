import { useSyncExternalStore } from "react";
const DESKTOP_QUERY = "(min-width: 640px)";

function subscribeDesktop(notify: () => void) {
	const query = window.matchMedia?.(DESKTOP_QUERY);
	query?.addEventListener("change", notify);
	return () => query?.removeEventListener("change", notify);
}

export function useIsDesktop() {
	return useSyncExternalStore(
		subscribeDesktop,
		() => window.matchMedia?.(DESKTOP_QUERY).matches ?? true,
		() => true,
	);
}

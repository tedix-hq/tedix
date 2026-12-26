import "@/lib/zod-jitless";
import { focusManager, QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { OsRouteError, OsRoutePending } from "@/components/os-route-boundaries";
import {
	isCoolingDown,
	retryWorkRead,
	workRetryDelay,
} from "@/lib/work-refresh";
import { routeTree } from "@/routeTree.gen";

// Query v5 observes visibility by default; also reconcile on native window focus.
focusManager.setEventListener((setFocused) => {
	const update = () => setFocused();
	window.addEventListener("focus", update);
	document.addEventListener("visibilitychange", update);
	return () => {
		window.removeEventListener("focus", update);
		document.removeEventListener("visibilitychange", update);
	};
});

export const osQueryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 30_000,
			retry: retryWorkRead,
			retryDelay: workRetryDelay,
			refetchOnWindowFocus: (query) =>
				!query.meta?.live && !isCoolingDown(query),
			refetchOnReconnect: (query) => !query.meta?.live && !isCoolingDown(query),
			refetchOnMount: (query) => !isCoolingDown(query),
		},
	},
});

export const osRouter = createRouter({
	routeTree,
	context: { queryClient: osQueryClient },
	defaultPreload: "intent",
	defaultPendingComponent: OsRoutePending,
	defaultErrorComponent: OsRouteError,
	defaultPendingMs: 300,
	// A page that is ready replaces its placeholder at once. Holding the
	// placeholder for 200 ms made every 300 to 500 ms read take 500 ms.
	defaultPendingMinMs: 0,
	scrollRestoration: true,
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof osRouter;
	}
}

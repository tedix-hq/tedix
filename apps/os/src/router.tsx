import "@/lib/zod-jitless";
import { focusManager, QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { OsRouteError, OsRoutePending } from "@/components/os-route-boundaries";
import { canMoveFrames, saveBeforeNavigation } from "@/lib/open-frames";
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

let openedNewPage = false;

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
	// Pages scroll inside the shell, not the window. A new page starts at the
	// top; a changed filter or tab keeps the place.
	scrollToTopSelectors: [
		() =>
			openedNewPage
				? document.querySelector('.route-content [data-slot="page"]')
				: null,
	],
});

osRouter.subscribe("onBeforeNavigate", (event) => {
	openedNewPage = event.pathChanged;
});

if (!canMoveFrames())
	osRouter.history.block({
		blockerFn: saveBeforeNavigation,
		enableBeforeUnload: false,
	});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof osRouter;
	}
}

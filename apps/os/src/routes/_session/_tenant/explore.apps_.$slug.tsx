import { createFileRoute } from "@tanstack/react-router";
import {
	AppStoreDetailNotFound,
	AppStoreDetailPage,
	AppStoreDetailPending,
	AppStoreDetailRouteError,
} from "@/components/app-store-detail-page";
import { prefetchCatalogDetailRoute } from "@/lib/os-route-loaders";

export const Route = createFileRoute("/_session/_tenant/explore/apps_/$slug")({
	loader: ({ context, params }) =>
		prefetchCatalogDetailRoute(context.queryClient, params.slug),
	component: () => <AppStoreDetailPage slug={Route.useParams().slug} />,
	pendingComponent: AppStoreDetailPending,
	notFoundComponent: AppStoreDetailNotFound,
	errorComponent: AppStoreDetailRouteError,
});

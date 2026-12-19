import { createFileRoute } from "@tanstack/react-router";
import { AppStoreDetailPage } from "@/components/app-store-detail-page";
import {
	AppStoreDetailNotFound,
	AppStoreDetailPending,
	AppStoreDetailRouteError,
} from "@/components/app-store-detail-states";
import { prefetchCatalogDetailRoute } from "@/lib/os-route-loaders";

export const Route = createFileRoute("/_session/_tenant/explore/apps_/$slug")({
	loader: ({ context, params }) =>
		prefetchCatalogDetailRoute(context.queryClient, params.slug),
	component: () => <AppStoreDetailPage slug={Route.useParams().slug} />,
	pendingComponent: AppStoreDetailPending,
	notFoundComponent: AppStoreDetailNotFound,
	errorComponent: AppStoreDetailRouteError,
});

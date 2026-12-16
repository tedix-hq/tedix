import { createFileRoute } from "@tanstack/react-router";
import { TediAuthority } from "@/components/tedi-authority";

export const Route = createFileRoute(
	"/_session/_tenant/team_/$tediId/authority",
)({
	loader: ({ context, params }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTediAuthorityRoute }) =>
			prefetchTediAuthorityRoute(context.queryClient, params.tediId),
		),
	component: AuthorityRoute,
});

function AuthorityRoute() {
	return <TediAuthority tediId={Route.useParams().tediId} />;
}

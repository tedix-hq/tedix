import { createFileRoute } from "@tanstack/react-router";
import { TediMailbox } from "@/components/tedi-mailbox";

export const Route = createFileRoute("/_session/_tenant/team_/$tediId/mailbox")(
	{
		loader: ({ context, params }) =>
			import("@/lib/tedi-route-loaders").then(({ prefetchTediMailboxRoute }) =>
				prefetchTediMailboxRoute(context.queryClient, params.tediId),
			),
		component: MailboxRoute,
	},
);

function MailboxRoute() {
	return <TediMailbox tediId={Route.useParams().tediId} />;
}

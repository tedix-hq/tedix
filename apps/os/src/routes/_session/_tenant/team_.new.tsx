import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod";
import type { CreateTediChannel } from "@/components/create-tedi-form";
import { CreateTediPage } from "@/components/create-tedi-page";
import { OsRouteError } from "@/components/os-route-boundaries";
import { DetailPending } from "@/routes/-pending";

const searchSchema = z.object({
	channel: z.enum(["none", "telegram", "webchat"]).optional().catch(undefined),
	mode: z.enum(["basic", "advanced"]).catch("basic"),
	from: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/_session/_tenant/team_/new")({
	validateSearch: searchSchema,
	loaderDeps: ({ search }) => search,
	loader: ({ context }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchCreateTediRoute }) =>
			prefetchCreateTediRoute(context.queryClient),
		),
	component: CreateTediRoute,
	pendingComponent: DetailPending,
	errorComponent: OsRouteError,
});

function CreateTediRoute() {
	const { channel, mode, from } = Route.useSearch();
	const navigate = Route.useNavigate();
	const update = (patch: {
		channel?: CreateTediChannel;
		mode?: "basic" | "advanced";
	}) => void navigate({ search: (previous) => ({ ...previous, ...patch }) });

	return (
		<CreateTediPage
			channel={channel}
			duplicateFrom={from}
			advanced={mode === "advanced"}
			onChannelChange={(next) => update({ channel: next })}
			onAdvancedChange={(open) => update({ mode: open ? "advanced" : "basic" })}
		/>
	);
}

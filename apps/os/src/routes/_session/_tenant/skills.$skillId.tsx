import {
	createFileRoute,
	type SearchSchemaInput,
} from "@tanstack/react-router";
import * as z from "zod/mini";
import { SkillDetailLayout } from "@/components/skill-detail-layout";
import { SkillDetailPending } from "@/components/skill-detail-pending";
import { OsRouteError } from "@/components/os-route-boundaries";
import { prefetchSkillDetailRoute } from "@/lib/os-route-loaders";

const skillDetailSearchSchema = z.object({
	/** Set by a list row's Run action: open the run dialog once. */
	run: z.catch(z.optional(z.boolean()), undefined),
});

export const Route = createFileRoute("/_session/_tenant/skills/$skillId")({
	validateSearch: (
		search: z.infer<typeof skillDetailSearchSchema> & SearchSchemaInput,
	) => skillDetailSearchSchema.parse(search),
	loader: ({ context, params }) =>
		prefetchSkillDetailRoute(context.queryClient, params.skillId),
	component: SkillDetailLayout,
	pendingComponent: SkillDetailPending,
	errorComponent: OsRouteError,
});

import { WorkRulesSchema } from "@tedix/api-contract/schemas/work-rules";
import { matchWorkRules } from "@tedix/context-core/work-rules";
import { listActiveProjectsForOrganization } from "@tedix/db/queries/projects/crud";
import { withAuthorization } from "../../orpc-authorization";
import { assertWorkItemAccess } from "./access-guards";
import { authOs } from "./work-authorization";

const readerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Rule matching reads one Work Item in the caller's organization and that organization's area rules",
		},
		"mcp:work.read",
	),
);

/**
 * Rules live in each active area's metadata and apply organization-wide: a
 * change filed under one area can still touch what another area's rule guards.
 * A malformed list in one area is skipped rather than hiding every other rule.
 */
export const matchRulesProcedure = readerOs.matchRules.handler(
	async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const projects = await listActiveProjectsForOrganization(
			context.db,
			item.orgId,
		);
		const rules = projects.flatMap((project) => {
			const parsed = WorkRulesSchema.safeParse(project.metadata?.workRules);
			return parsed.success
				? parsed.data.map((rule) => ({
						...rule,
						area: { id: project.id, name: project.name },
					}))
				: [];
		});
		const active = rules.filter((rule) => rule.state === "active");
		const matched = matchWorkRules(active, {
			kind: item.workKind ?? undefined,
			text: [
				item.title,
				item.description ?? "",
				item.acceptanceContract?.doneLooksLike ?? "",
			].join("\n"),
			changes: input.changes,
			tools: input.tools,
		});
		return {
			workItemId: item.id,
			checked: active.length,
			rules: matched.map(({ rule, reasons }) => ({
				id: rule.id,
				area: rule.area,
				appliesWhen: rule.appliesWhen,
				check: rule.check,
				sources: rule.sources,
				reasons,
			})),
		};
	},
);

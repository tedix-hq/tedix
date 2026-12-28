import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	RepositoryEventSchema,
	RepositoryObserverConfigSchema,
	RepositoryReviewSchema,
} from "../schemas/repository-observer";
const receipt = z.strictObject({
	observationId: z.uuid(),
	workItemId: z.uuid(),
	status: z.string(),
});
export const repositoryObserverContract = oc.errors(baseErrors).router({
	configure: oc
		.route({
			mcp: { tool: "configure_repository_observer", kind: "write" },
			method: "POST",
			summary: "Configure an advisory repository commit and Ship observer",
		})
		.input(
			z.strictObject({
				projectId: z.uuid(),
				config: RepositoryObserverConfigSchema,
			}),
		)
		.output(z.strictObject({ projectId: z.uuid() })),
	observe: oc
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "observe_repository_event",
				kind: "write",
			},
			method: "POST",
			summary: "Wake the configured owner for a repository push or Ship event",
		})
		.input(RepositoryEventSchema)
		.output(receipt),
	report: oc
		.route({
			mcp: { tool: "report_repository_observation", kind: "write" },
			method: "POST",
			summary:
				"Record one lesson application comment and the current diagnosis",
		})
		.input(RepositoryReviewSchema)
		.output(receipt),
	repair: oc
		.route({
			mcp: { tool: "dispatch_repository_repair", kind: "write" },
			method: "POST",
			summary:
				"Request one configured safe source repair or unchanged-candidate retry",
		})
		.input(
			z.strictObject({
				observationId: z.uuid(),
				lessonId: z.uuid(),
				paths: z.array(z.string()).max(100).default([]),
			}),
		)
		.output(z.strictObject({ runId: z.string(), status: z.string() })),
	pending: oc
		.route({
			mcp: { tool: "list_repository_observations", kind: "read" },
			method: "GET",
			summary: "List repository observations awaiting diagnosis",
		})
		.input(z.strictObject({ projectId: z.uuid() }))
		.output(
			z.array(
				z.strictObject({
					observationId: z.uuid(),
					workItemId: z.uuid(),
					deadline: z.string().nullable(),
					summary: z.string(),
				}),
			),
		),
});

import * as z from "zod";
import { PaginationMetaSchema } from "./common";
import { WorkAttemptSummarySchema } from "./work-attempts";
import { WorkCaseSchema } from "./work-cases";
import { WorkItemSchema } from "./work-item-record";
import {
	WorkListReadinessCountsSchema,
	WorkListReadinessSchema,
} from "./work-readiness";

/**
 * A list row is a Work Item plus the Attempt currently holding it, when one
 * exists. Kept separate from `WorkItemSchema` on purpose: `create` and
 * `getById` return a Work Item as it is stored, and holding is a property of
 * the moment, not of the record.
 *
 * `null` means there is no canonical Attempt.
 */
export const WorkItemListRowSchema = WorkItemSchema.extend({
	attemptGrantCount: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe(
			"Owner-granted Attempt retries. Always present on `dispatchReadyOnly` rows; omitted otherwise.",
		),
	readiness: WorkListReadinessSchema.nullable().optional(),
	epics: z.array(WorkCaseSchema.pick({ id: true, title: true })).optional(),
	blockers: z.array(WorkItemSchema.pick({ id: true, title: true })).optional(),
	firstAttemptStartedAt: z.string().nullable().optional(),
	reviewExecutorId: z.string().nullable().optional(),
	projectName: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Name of the row's project. Null when the row has no project or its project is not in this organization.",
		),
	runCost: z
		.object({
			usd: z
				.number()
				.nonnegative()
				.nullable()
				.describe(
					"The runners' estimates added up. Null when no finished run reported one.",
				),
			runs: z.number().int().nonnegative(),
			unreported: z
				.number()
				.int()
				.nonnegative()
				.describe("Finished runs that reported no cost; the total is a floor."),
		})
		.optional()
		.describe(
			"What this Work Item's finished runs cost together. Present when includeCost is set; runs still in progress are not counted.",
		),
	latestAttempt: WorkAttemptSummarySchema.nullable().describe(
		"Latest canonical Attempt summary. Null means no Attempt. A succeeded Attempt is not Work completion.",
	),
	activeAttempt: z
		.object({
			attemptId: z.string(),
			executorType: z.string(),
			executorId: z.string(),
			agentSession: z
				.string()
				.nullable()
				.describe(
					"External coding-harness session key (`codex:…`, `claude-code:…`). Null when the holder is not an external agent: a tedi and a service-binding executor hold an Attempt under their own identity and mint no session key, so `external_session_key` is null for them by design.",
				),
			startedAt: z.string(),
			heartbeatAt: z.string(),
			expiresAt: z
				.string()
				.nullable()
				.describe(
					"When this Attempt's lease lapses. Null for an Attempt that carries no expiry — the column is nullable and a lease is stamped at admission, so a queued Attempt can be live and unexpiring. Absence is not an expired lease; compare `heartbeatAt` instead.",
				),
		})
		.nullable()
		.optional()
		.describe(
			"The Attempt currently holding this Work Item, or null when none does. Live means runtime state queued, running, waiting or retrying.",
		),
});

export const ListWorkItemsResultSchema = z.object({
	data: z.array(WorkItemListRowSchema),
	pagination: PaginationMetaSchema,
	readinessCounts: WorkListReadinessCountsSchema.optional(),
	readyByProject: z
		.array(
			z.object({
				projectId: z.uuid().nullable(),
				ready: z.number().int().positive(),
			}),
		)
		.optional()
		.describe(
			"The ready count broken down by project from the same readiness scan.",
		),
});

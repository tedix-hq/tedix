import * as z from "zod";

export const WorkItemReadinessStateSchema = z.enum([
	"ready",
	"landed_verifying",
	"not_accepted",
	"purpose_blocked",
	"dependencies_blocked",
	"capability_blocked",
	"approval_blocked",
	"budget_blocked",
	"resource_blocked",
	"task_contract_blocked",
	"evaluation_required",
	"already_running",
	"not_before",
	"terminal",
]);

/**
 * Why `startAttempt` refused admission. Carried as the `data` of its typed
 * CONFLICT error so a caller can branch on the code instead of the message.
 */
export const WorkAdmissionRejectionSchema = z
	.object({
		rejectionCode: z.enum([
			"not_accepted",
			"purpose_blocked",
			"dependencies_blocked",
			"capability_blocked",
			"approval_blocked",
			"resource_blocked",
			"task_contract_blocked",
			"budget_blocked",
			"already_running",
			"evaluation_required",
			"stale_specification",
		]),
		reason: z.string().min(1).max(2_000),
	})
	.strict();
export type WorkAdmissionRejection = z.infer<
	typeof WorkAdmissionRejectionSchema
>;

/** `replaceAdmissionSpecification` names resource keys that have no enabled pool. */
export const WorkAdmissionSpecificationRejectionSchema = z
	.object({
		missingResourceKeys: z.array(z.string().min(1).max(300)).min(1).max(100),
	})
	.strict();

export const WorkItemReadinessSchema = z.object({
	workItemId: z.uuid(),
	state: WorkItemReadinessStateSchema,
	ready: z.boolean(),
	reassignmentWait: z.string().optional(),
	attemptLimitReached: z.literal(true).optional(),
	laneRetry: z
		.object({
			workItemVersion: z.number().int().positive(),
			attemptId: z.uuid(),
			summary: z.string().nullable(),
		})
		.optional(),
	runLimit: z
		.object({
			workItemVersion: z.number().int().positive(),
			used: z.number().int().nonnegative(),
			limit: z.number().int().nonnegative(),
		})
		.optional()
		.describe(
			"Present when this Work cannot start because it reached the run limit it shares with its parent and child Work. An owner can grant one more run.",
		),
	reasons: z.array(
		z.object({
			code: WorkItemReadinessStateSchema.exclude(["ready"]),
			detail: z.string().min(1).max(2_000),
		}),
	),
	derivedAt: z.iso.datetime(),
	gates: z.array(
		z.object({
			gate: z.enum([
				"disposition",
				"purpose",
				"dependencies",
				"capabilities",
				"approvals",
				"risk",
				"budget",
				"resources",
				"task_contract",
				"attempt",
				"not_before",
			]),
			evaluation: z.enum(["passed", "failed", "unknown"]),
			detail: z.string().min(1).max(2_000),
		}),
	),
});

export const WorkResourceReadGrantSchema = z.strictObject({
	kind: z.enum(["skill", "workspace", "skill_run"]),
	id: z.uuid(),
});
export type WorkResourceReadGrant = z.infer<typeof WorkResourceReadGrantSchema>;

const WorkResourceReadGrantsSchema = z
	.array(WorkResourceReadGrantSchema)
	.max(25)
	.refine(
		(grants) =>
			new Set(grants.map(({ kind, id }) => `${kind}:${id}`)).size ===
			grants.length,
		"Each resource can be granted only once",
	);

export const WorkAdmissionSpecificationSchema = z
	.object({
		readGrants: WorkResourceReadGrantsSchema.optional().describe(
			"Resources approved for reading by a live, admitted runner on this Work. Omit to keep existing grants or pass an empty list to revoke them.",
		),
		resources: z
			.array(
				z
					.object({
						resourceKey: z.string().trim().min(1).max(300),
						quantity: z.number().int().positive(),
					})
					.strict(),
			)
			.max(100),
		budget: z
			.object({
				limitMicros: z.number().int().nonnegative(),
				reservationMicros: z.number().int().nonnegative(),
			})
			.refine(
				(value) => value.reservationMicros <= value.limitMicros,
				"reservation must fit the envelope",
			)
			.nullable()
			.describe(
				"Nullable when the Work Item has no item-specific budget reservation requirement.",
			),
	})
	.strict();

/** A normalized admission specification together with both optimistic-lock
 * coordinates required to replace it without losing a concurrent update. */
export const WorkAdmissionSpecificationReceiptSchema = z
	.object({
		workItemId: z.uuid(),
		workItemVersion: z.number().int().positive(),
		admissionSpecRevision: z.string().trim().min(1).max(200),
		resources: WorkAdmissionSpecificationSchema.shape.resources,
		budget: WorkAdmissionSpecificationSchema.shape.budget,
		readGrants: WorkResourceReadGrantsSchema.optional(),
	})
	.strict();

export const WorkResourcePoolSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	resourceKey: z.string(),
	allocationMode: z.enum(["exclusive", "capacity"]),
	capacity: z.number().int().positive(),
	ownerRef: z
		.string()
		.nullable()
		.describe(
			"Nullable when the resource pool has no external owner reference.",
		),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso
		.datetime()
		.nullable()
		.describe("Nullable until the resource pool is changed after creation."),
	version: z.number().int().positive(),
});
export const WorkBudgetEnvelopeSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	scopeType: z.enum([
		"organization",
		"project",
		"case",
		"work_item",
		"objective",
	]),
	scopeId: z.uuid(),
	currency: z
		.enum(["USD", "credits"])
		.describe(
			"credits: a Tedix credit budget the organization wallet enforces as Code Mode runs and model calls spend; limitMicros is millionths of a credit. USD: the per-Attempt reservation budget.",
		),
	mode: z
		.enum(["stop", "alert"])
		.describe(
			"stop: enforce the limit. alert: continue spending and notify when the limit is exceeded.",
		),
	alertedPercent: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Highest notice (80 or 100) already sent for the current limit; 0 after the limit changes.",
		),
	limitMicros: z.number().int().nonnegative(),
	reservationMicros: z.number().int().nonnegative(),
	enabled: z
		.boolean()
		.describe("false when the budget was turned off and no longer applies."),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso
		.datetime()
		.nullable()
		.describe("Nullable until the budget envelope is changed after creation."),
	version: z.number().int().positive(),
});
export const WorkResourcePoolProjectionSchema = z.object({
	pool: WorkResourcePoolSchema,
	activeReserved: z.number().int().nonnegative(),
	effectiveAvailable: z.number().int().nonnegative(),
	holders: z
		.array(
			z.object({
				attemptId: z.uuid(),
				workItemId: z.uuid(),
				workTitle: z.string(),
				executorType: z.enum(["human", "tedi", "external_agent"]),
				executorId: z.string(),
				externalSessionKey: z.string().nullable(),
				quantity: z.number().int().positive(),
				expiresAt: z.iso.datetime(),
			}),
		)
		.max(8)
		.optional(),
	holdersTruncated: z.boolean().optional(),
});
export const WorkBudgetEnvelopeProjectionSchema = z.object({
	envelope: WorkBudgetEnvelopeSchema,
	committedMicros: z.number().int().nonnegative(),
	availableMicros: z.number().int().nonnegative(),
	workCost: z
		.object({
			expectedMicros: z.number().int().nonnegative().nullable(),
			actualMicros: z.number().int().nonnegative().nullable(),
			variance: z.number().nonnegative().nullable(),
		})
		.optional(),
});

/**
 * One accepted Work Item's readiness in a list: the result `work readiness`
 * and runner admission give, not the internal dispatch column.
 */
export const WorkWaitKindSchema = z.enum([
	"capability",
	"person",
	"start_date",
	"check",
	"failure_limit",
	"other",
]);
export type WorkWaitKind = z.infer<typeof WorkWaitKindSchema>;

export const WorkListReadinessSchema = z
	.strictObject({
		state: WorkItemReadinessStateSchema,
		ready: z.boolean(),
		waitingFor: WorkWaitKindSchema.optional(),
		reason: z
			.string()
			.max(2_000)
			.nullable()
			.describe("Why it cannot start yet, in one line; null when ready."),
	})
	.describe(
		"Readiness of accepted Work, from the same check `work readiness` and runners use. Null for Work that is not accepted.",
	);
export const WorkListReadinessFilterSchema = z
	.enum(["ready", "not_ready"])
	.describe(
		"Keep only accepted Work whose readiness is ready, or only accepted Work that cannot start yet. Evaluates at most 500 accepted Work Items.",
	);
const WorkCapabilityBlockerSchema = z.strictObject({
	capability: z.string(),
	count: z.number().int().positive(),
	oldestWaitSince: z.iso.datetime().nullable(),
	workItemId: z.uuid(),
	grantPath: z.string(),
});
export const WorkListReadinessCountsSchema = z
	.strictObject({
		ready: z.number().int().nonnegative(),
		notReady: z.number().int().nonnegative(),
		capabilityBlockers: z
			.array(WorkCapabilityBlockerSchema)
			.optional()
			.describe(
				"Accepted coding Work grouped by its recorded primary capability blocker. The linked item has the oldest recorded wait, or is an example if no wait timestamp was recorded.",
			),
		notReadyByReason: z
			.record(z.string(), z.number().int().positive())
			.optional()
			.describe(
				"Each not-ready item is counted once under its readiness.state, so a bucket equals the number of listed items with that state.",
			),
		truncated: z
			.boolean()
			.describe(
				"More than 500 accepted Work Items matched; the counts cover the first 500 in list order.",
			),
	})
	.describe(
		"Accepted Work the filters select, counted by readiness. Present on the first page of an accepted or readiness-filtered list.",
	);

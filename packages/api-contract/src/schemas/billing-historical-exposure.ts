/**
 * Historical exposure records and finite fresh-execution permission events.
 */

import * as z from "zod";
import {
	CutoverInspectionHopSchema,
	type CutoverInspectionHop,
} from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";

// Records only: these facts do not settle UNKNOWN liability or authorize execution.
const HistoricalHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const HistoricalObjectSchema = z.string().regex(/^[a-f0-9]{64}$/);
function historicalSelection(
	value: {
		rootObjectId: string;
		objectId: string;
		targetPath: CutoverInspectionHop[];
		rootObjectName?: string;
		objectName?: string;
		className?: string;
	},
	ctx: z.RefinementCtx,
) {
	const leaf = value.targetPath.at(-1);
	if (
		(leaf
			? leaf.objectId !== value.objectId ||
				value.objectId === value.rootObjectId
			: value.objectId !== value.rootObjectId) ||
		value.targetPath.some((hop) => hop.objectId === value.rootObjectId) ||
		new Set(value.targetPath.map((hop) => hop.objectId)).size !==
			value.targetPath.length
	)
		ctx.addIssue({
			code: "custom",
			message: "Historical selection and registered path disagree",
			path: ["targetPath"],
		});
	if (
		value.className !== undefined &&
		(value.className !== (leaf?.className ?? "AgentTediDO") ||
			value.objectName !==
				(leaf ? (leaf.identityName ?? leaf.name) : value.rootObjectName))
	)
		ctx.addIssue({
			code: "custom",
			message: "Historical selected identity disagrees",
			path: ["className"],
		});
}
const HistoricalSelection = {
	rootObjectId: HistoricalObjectSchema,
	objectId: HistoricalObjectSchema,
	targetPath: z.array(CutoverInspectionHopSchema).max(16),
};
export const HistoricalExposureInputSchema = z
	.strictObject({
		tediId: z.uuid(),
		operationId: z.string().min(1).max(256),
		...HistoricalSelection,
		expectedGeneration: z.number().int().positive().safe(),
		snapshotId: HistoricalHashSchema,
		sourceHash: HistoricalHashSchema,
	})
	.superRefine(historicalSelection)
	.describe(
		"Record one server-audited physical object under canonical root custody; an empty path selects the root. This does not establish complete graph, historical financial or execution coverage.",
	);
export type HistoricalExposureInput = z.infer<
	typeof HistoricalExposureInputSchema
>;
export const HistoricalExposureSchema = z
	.strictObject({
		id: z.uuid(),
		organizationId: z.uuid(),
		tediId: z.uuid(),
		rootObjectName: z.string().min(1),
		...HistoricalSelection,
		objectName: z.string().min(1),
		className: z.string().min(1).max(128),
		generation: z.number().int().positive().safe(),
		snapshotId: HistoricalHashSchema,
		sourceHash: HistoricalHashSchema,
		manifestHash: z.null(),
		originalRunId: z.null(),
		originalWorkId: z.null(),
		originalPeriod: z.null(),
		usage: z.null(),
		costMicros: z.null(),
		effects: z.literal("UNKNOWN"),
		exposure: z.literal("UNKNOWN"),
		workflowCount: z.number().int().nonnegative().safe(),
		fiberCount: z.number().int().nonnegative().safe(),
		identityCount: z.number().int().nonnegative().safe(),
		observedBy: z.string().min(1),
		observedUserId: z.string().min(1),
		observedAt: z.iso.datetime(),
		requestHash: HistoricalHashSchema,
	})
	.superRefine(historicalSelection);
export type HistoricalExposure = z.infer<typeof HistoricalExposureSchema>;
export const HistoricalExposureSetSchema = z.strictObject({
	scope: z.literal("recorded_objects_only"),
	revision: z.number().int().nonnegative().safe(),
	hash: HistoricalHashSchema,
	exposures: z.array(HistoricalExposureSchema),
});
export const HistoricalFundingPinSchema = z.strictObject({
	accountId: z.uuid(),
	entitlementVersion: z.number().int().positive().safe(),
	settlementMode: z.enum(["managed", "external", "disabled"]),
	billingMode: z.enum(["trial", "stripe", "invoice", "internal"]),
	status: z.enum(["active", "trial"]),
	planVersionId: z.uuid(),
	planVersion: z.number().int().positive(),
	periodStart: z.iso.datetime(),
	periodEnd: z.iso.datetime(),
	stripeEnvironment: z.enum(["test", "live"]).nullable(),
});
export const HistoricalFreshDecisionInputSchema = z.strictObject({
	tediId: z.uuid(),
	operationId: z.string().min(1).max(256),
	objectId: HistoricalObjectSchema,
	expectedRevision: z.number().int().nonnegative().safe(),
	exposureSetHash: HistoricalHashSchema,
	permittedGeneration: z
		.number()
		.int()
		.positive()
		.safe()
		.describe(
			"Canonical root generation, greater than every recorded root archive generation. An audited root exposure is required; independent leaf generations do not establish the root epoch.",
		),
	permittedClasses: z
		.array(
			z.enum([
				"AgentTediDO",
				"ConversationFacet",
				"JudgeSessionFacet",
				"SynthesisSessionFacet",
			]),
		)
		.min(1)
		.refine((v) => new Set(v).size === v.length, "Classes must be unique"),
	funding: HistoricalFundingPinSchema,
	expiresAt: z.iso.datetime(),
	acknowledgeUnboundedUnknownExposure: z.literal(true),
});
export type HistoricalFreshDecisionInput = z.infer<
	typeof HistoricalFreshDecisionInputSchema
>;
export const HistoricalFreshRevocationInputSchema = z.strictObject({
	tediId: z.uuid(),
	operationId: z.string().min(1).max(256),
	expectedRevision: z.number().int().nonnegative().safe(),
	decisionId: z.uuid(),
});
export type HistoricalFreshRevocationInput = z.infer<
	typeof HistoricalFreshRevocationInputSchema
>;
export const HistoricalFreshDecisionSchema = z.strictObject({
	id: z.uuid(),
	organizationId: z.uuid(),
	tediId: z.uuid(),
	revision: z.number().int().positive().safe(),
	kind: z.enum(["decision", "revocation"]),
	decisionId: z.uuid().nullable(),
	recordedBy: z.string().min(1),
	recordedUserId: z.string().min(1),
	recordedAt: z.iso.datetime(),
	requestHash: HistoricalHashSchema,
	input: z.union([
		HistoricalFreshDecisionInputSchema,
		HistoricalFreshRevocationInputSchema,
	]),
	authority: z.literal("records_only"),
});
export type HistoricalFreshDecision = z.infer<
	typeof HistoricalFreshDecisionSchema
>;
export const HistoricalExposureListInputSchema = z.strictObject({
	tediId: z.uuid(),
});

// Explicit finite permission events; historical records_only outputs stay unchanged.
export const FiniteExecutionAuthorizationInputSchema = z
	.strictObject({
		kind: z.literal("authorize_fresh_execution"),
		tediId: z.uuid(),
		operationId: z.string().min(1).max(256),
		expectedRevision: z.number().int().nonnegative().safe(),
		exposureSetHash: HistoricalHashSchema,
		freshRootName: z.string().min(1).max(512),
		freshRootId: HistoricalObjectSchema,
		preparedGeneration: z.number().int().positive().safe(),
		executionGeneration: z.number().int().positive().safe(),
		leafScopes: z
			.array(
				z.strictObject({
					className: z.enum([
						"ConversationFacet",
						"JudgeSessionFacet",
						"SynthesisSessionFacet",
					]),
					generations: z
						.array(z.number().int().positive().safe())
						.min(1)
						.refine(
							(v) => new Set(v).size === v.length,
							"Generations must be unique",
						),
				}),
			)
			.refine(
				(v) => new Set(v.map((x) => x.className)).size === v.length,
				"Classes must be unique",
			),
		funding: HistoricalFundingPinSchema,
		maxSendDurationSeconds: z.number().int().positive().safe(),
		expiresAt: z.iso.datetime(),
		acknowledgeUnboundedUnknownExposure: z.literal(true),
		acknowledgeOutstandingSendWindowAfterRevocation: z.literal(true),
	})
	.superRefine((v, ctx) => {
		if (
			!Number.isSafeInteger(v.preparedGeneration + 1) ||
			v.executionGeneration !== v.preparedGeneration + 1
		)
			ctx.addIssue({
				code: "custom",
				message: "Execution epoch must be the prepared epoch plus one",
				path: ["executionGeneration"],
			});
		if (
			Date.parse(v.expiresAt) > Date.parse(v.funding.periodEnd) ||
			Date.parse(v.expiresAt) <= Date.parse(v.funding.periodStart)
		)
			ctx.addIssue({
				code: "custom",
				message: "Finite window must fit the existing funding period",
				path: ["expiresAt"],
			});
	})
	.describe(
		"Explicit human finite fresh-execution permission within existing funding. The prepared distinct root must be held or quarantined with positive custody; requested execution epoch is permission scope, not caller attestation. Future leaves require actual accepted origin matching class/positive epoch scope. Each later send window is clamped to maxSendDurationSeconds, expiry and funding period end; revocation stops new admission but an already admitted finite outstanding window may remain. UNKNOWN exposure is unbounded and unresolved. Recording alone does not enforce provider dispatch or release actors.",
	);
export type FiniteExecutionAuthorizationInput = z.infer<
	typeof FiniteExecutionAuthorizationInputSchema
>;
export const FiniteExecutionRevocationInputSchema = z.strictObject({
	kind: z.literal("revoke_fresh_execution"),
	tediId: z.uuid(),
	operationId: z.string().min(1).max(256),
	expectedRevision: z.number().int().nonnegative().safe(),
	authorizationId: z.uuid(),
});
export type FiniteExecutionRevocationInput = z.infer<
	typeof FiniteExecutionRevocationInputSchema
>;
const FiniteEventCommon = {
	id: z.uuid(),
	organizationId: z.uuid(),
	tediId: z.uuid(),
	revision: z.number().int().positive().safe(),
	recordedBy: z.string().min(1),
	recordedUserId: z.string().min(1),
	recordedAt: z.iso.datetime(),
	requestHash: HistoricalHashSchema,
	authority: z.literal("finite_execution_permit"),
};
export const FiniteExecutionAuthorizationSchema = z
	.strictObject({
		...FiniteEventCommon,
		kind: z.literal("decision"),
		decisionId: z.null(),
		input: FiniteExecutionAuthorizationInputSchema,
		preparation: z.strictObject({
			state: z.enum(["held", "quarantined"]),
			generation: z.number().int().positive().safe(),
			inspectionHash: HistoricalHashSchema,
			receiver: z.literal("raw-cutover-v1"),
		}),
		// Exact original immutable recorded set, not graph coverage or a numeric reserve.
		exposures: z.array(HistoricalExposureSchema).min(1),
		exposureOperations: z
			.array(
				z.strictObject({
					id: z.uuid(),
					operationId: z.string().min(1).max(256),
				}),
			)
			.min(1),
	})
	.superRefine((v, ctx) => {
		if (
			v.tediId !== v.input.tediId ||
			v.revision !== v.input.expectedRevision + 1 ||
			v.input.funding.accountId !== v.organizationId ||
			v.exposureOperations.length !== v.exposures.length ||
			v.exposureOperations.some((r, i) => r.id !== v.exposures[i]?.id) ||
			new Set(v.exposures.map((e) => e.id)).size !== v.exposures.length ||
			v.preparation.generation !== v.input.preparedGeneration ||
			v.exposures.some(
				(e) =>
					e.organizationId !== v.organizationId ||
					e.tediId !== v.tediId ||
					e.rootObjectId === v.input.freshRootId ||
					e.rootObjectName === v.input.freshRootName,
			) ||
			!v.exposures.some((e) => e.objectId === e.rootObjectId) ||
			Date.parse(v.recordedAt) >= Date.parse(v.input.expiresAt)
		)
			ctx.addIssue({
				code: "custom",
				message: "Finite authorization custody and recorded facts disagree",
			});
	});
export type FiniteExecutionAuthorization = z.infer<
	typeof FiniteExecutionAuthorizationSchema
>;
export const FiniteExecutionRevocationSchema = z
	.strictObject({
		...FiniteEventCommon,
		kind: z.literal("revocation"),
		decisionId: z.uuid(),
		input: FiniteExecutionRevocationInputSchema,
		freshRootName: z.string().min(1).max(512),
		freshRootId: HistoricalObjectSchema,
	})
	.superRefine((v, ctx) => {
		if (
			v.tediId !== v.input.tediId ||
			v.revision !== v.input.expectedRevision + 1 ||
			v.decisionId !== v.input.authorizationId
		)
			ctx.addIssue({
				code: "custom",
				message: "Finite revocation identity disagrees",
			});
	});
export type FiniteExecutionRevocation = z.infer<
	typeof FiniteExecutionRevocationSchema
>;
export const HistoricalDecisionEventSchema = z.union([
	HistoricalFreshDecisionSchema,
	FiniteExecutionAuthorizationSchema,
	FiniteExecutionRevocationSchema,
]);
export type HistoricalDecisionEvent = z.infer<
	typeof HistoricalDecisionEventSchema
>;

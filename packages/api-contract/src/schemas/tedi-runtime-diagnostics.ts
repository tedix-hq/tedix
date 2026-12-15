/**
 * Operator diagnostics for a tedi runtime: outbox, Pi recovery, Telegram
 * secret pilot, private delegation check and cutover inspection.
 */

import * as z from "zod";

/** Payload-free, exact-run Agent-runtime ledger delivery diagnostic. */
export const TediRuntimeOutboxSnapshotSchema = z.object({
	runId: z.string().min(1).max(512),
	observational: z.number().int().nonnegative(),
	terminal: z.number().int().nonnegative(),
	kinds: z.record(z.string(), z.number().int().nonnegative()),
	oldestPendingAgeMs: z
		.number()
		.nonnegative()
		.nullable()
		.describe("Null when this exact run has no queued outbox entry."),
	maxRedrives: z.number().int().nonnegative(),
	blockedPending: z.number().int().nonnegative(),
	blockedInMemory: z.boolean(),
	inFlight: z.number().int().nonnegative(),
	redriveActive: z.boolean(),
});
export const TediRuntimeOutboxDiagnosticResponseSchema = z.object({
	ok: z.literal(true),
	outbox: TediRuntimeOutboxSnapshotSchema,
});
export type TediRuntimeOutboxDiagnosticResponse = z.infer<
	typeof TediRuntimeOutboxDiagnosticResponseSchema
>;

/** Operator-only native Pi scheduling metadata. Never includes task or model payloads. */
export const TediRuntimeRecoveryQuerySchema = z.object({
	sessionKey: z
		.string()
		.min(1)
		.max(512)
		.refine((value) => value === value.trim()),
	operationId: z
		.string()
		.min(1)
		.max(512)
		.refine((value) => value === value.trim())
		.optional(),
});
const PiDiagnosticIdSchema = z.number().int().positive();
export const TediRuntimeRecoverySubmissionSchema = z.object({
	id: PiDiagnosticIdSchema,
	conversationId: PiDiagnosticIdSchema,
	operationId: z.string().min(1).max(512).nullable(),
	type: z.enum(["input", "write"]),
	status: z.enum(["queued", "placed", "done", "unanswered"]),
});
export const TediRuntimeRecoveryDiagnosticResponseSchema = z.object({
	ok: z.literal(true),
	runtime: z.literal("pi"),
	sessionKey: z.string().min(1).max(512),
	sampledAt: z.string().datetime(),
	conversationId: PiDiagnosticIdSchema,
	scheduling: z.enum(["paused", "running", "closing"]),
	operation: TediRuntimeRecoverySubmissionSchema.nullable(),
	tasks: z
		.array(
			z.object({
				id: PiDiagnosticIdSchema,
				conversationId: PiDiagnosticIdSchema,
				kind: z.string().min(1).max(128),
				owner: PiDiagnosticIdSchema.nullable(),
				background: z.boolean(),
				abortRequested: z.boolean(),
				status: z.enum([
					"pending",
					"running",
					"waiting",
					"sleeping",
					"completing",
					"terminal",
				]),
				view: z.enum([
					"running",
					"ready",
					"waiting",
					"sleeping",
					"completing",
					"blocked",
				]),
				blockedReason: z
					.enum([
						"missing_task",
						"task_too_old",
						"migration_failed",
						"restart_limit",
					])
					.nullable(),
				sleepUntil: z
					.number()
					.finite()
					.nonnegative()
					.max(8_640_000_000_000_000)
					.optional(),
				restarts: z
					.number()
					.int()
					.nonnegative()
					.max(Number.MAX_SAFE_INTEGER)
					.optional(),
				waitingOn: z.array(PiDiagnosticIdSchema).max(20),
				waitingOnTruncated: z.boolean(),
			}),
		)
		.max(50),
	submissions: z.array(TediRuntimeRecoverySubmissionSchema).max(50),
	taskCount: z.number().int().nonnegative(),
	submissionCount: z.number().int().nonnegative(),
	truncated: z.boolean(),
});
export type TediRuntimeRecoveryDiagnosticResponse = z.infer<
	typeof TediRuntimeRecoveryDiagnosticResponseSchema
>;
/**
 * One operator step of the owner-local Telegram token pilot. `migrate` copies
 * the token from the shared secret store into the tedi's own store, `retire`
 * removes the shared copy, and `rollback` puts the current token back.
 */
export const TelegramSecretPilotPhaseSchema = z.enum([
	"status",
	"migrate",
	"retire",
	"rotate",
	"verify",
	"rollback",
]);
const TelegramSecretPilotCodeSchema = z.string().regex(/^[a-z_]{1,64}$/);
/**
 * What the runtime reports for one step. `sharedCiphertext` is the token
 * encrypted the way `tedi_secrets` stores it; it stays inside the API.
 */
export const TelegramSecretPilotRuntimeReceiptSchema = z.object({
	ok: z.literal(true),
	objectId: z.string().min(1).max(128).optional(),
	deployedSha: z.string().min(1).max(64).optional(),
	revision: z.number().int().nonnegative().optional(),
	hasSecret: z.boolean().optional(),
	currentKeyOnly: z.boolean().nullable().optional(),
	denials: z.array(TelegramSecretPilotCodeSchema).max(16).optional(),
	restore: z
		.object({
			revision: z.number().int().positive(),
			matches: z.literal(true),
			staleCheckpoint: TelegramSecretPilotCodeSchema,
		})
		.optional(),
	sharedCiphertext: z.string().min(1).max(20_000).optional(),
});
/** Counters and denial codes only: never the token, its ciphertext or a hint. */
export const TelegramSecretPilotReceiptSchema =
	TelegramSecretPilotRuntimeReceiptSchema.omit({
		sharedCiphertext: true,
	}).extend({
		phase: TelegramSecretPilotPhaseSchema,
		/** Whether the shared secret store still holds a copy of the token. */
		sharedCopyPresent: z.boolean(),
	});
export type TelegramSecretPilotReceipt = z.infer<
	typeof TelegramSecretPilotReceiptSchema
>;
/** An owner-permission projection, as the dispatch read hands it on. */
const OwnerPermissionProjectionSchema = z.strictObject({
	grantId: z.string().min(1).max(200),
	grantRevision: z.number().int().positive(),
	decisionId: z.string().min(1).max(250),
	activityId: z.string().min(1).max(200),
	activityVersion: z.number().int().positive(),
	expiresAt: z.string().max(64).nullable(),
	level: z.string().min(1).max(64),
	tediId: z.string().min(1).max(200),
	taskFamily: z.string().min(1).max(200),
	riskLevel: z.string().min(1).max(64),
	actionPatterns: z.array(z.string().max(200)).max(64),
	activityToolIds: z.array(z.string().max(200)).max(64),
	scope: z.strictObject({
		actions: z.array(z.string().max(200)).max(64),
		toolIds: z.array(z.string().max(200)).max(64),
		environments: z.array(z.string().max(64)).max(16),
		spendPermission: z.enum(["none", "policy_bound"]),
		budgetPolicyId: z.string().max(200).nullable(),
		// An owner grant carries no constraints.
		constraints: z.strictObject({}),
	}),
});
/**
 * What the API asks the tedi runtime to check: one fixture envelope and the
 * projection a fresh dispatch read returns while the owner grant is on, after
 * it is removed (none), and after it is granted again (a new revision).
 */
export const PrivateDelegationCheckRuntimeRequestSchema = z.strictObject({
	envelope: z.strictObject({
		version: z.literal("earned-delegation.v1"),
		grantId: z.string().min(1).max(200),
		grantRevision: z.number().int().positive(),
		decisionId: z.string().min(1).max(250),
		activityId: z.string().min(1).max(200),
		activityVersion: z.number().int().positive(),
		taskFamily: z.string().min(1).max(200),
		riskLevel: z.enum(["low", "medium", "high", "critical"]),
		environment: z.string().min(1).max(64),
		allowedToolIds: z.array(z.string().min(1).max(200)).max(64),
		expiresAt: z.null(),
	}),
	projections: z.strictObject({
		granted: OwnerPermissionProjectionSchema,
		revoked: z.null(),
		regranted: OwnerPermissionProjectionSchema,
	}),
});
/** Whether the deployed private store accepted the envelope at each step. */
export const PrivateDelegationCheckRuntimeReceiptSchema = z.object({
	ok: z.literal(true),
	objectId: z.string().min(1).max(128),
	deployedSha: z.string().min(1).max(64).optional(),
	checkedAt: z.string().min(1).max(64),
	accepted: z.object({
		granted: z.boolean(),
		revoked: z.boolean(),
		regranted: z.boolean(),
	}),
});
/**
 * Receipt of one private delegation store check. It passes when the store
 * accepts the current owner grant and rejects it after removal and after a
 * new grant revision. The fixture grant is never written to the database.
 */
export const PrivateDelegationCheckReceiptSchema =
	PrivateDelegationCheckRuntimeReceiptSchema.extend({
		passed: z.boolean(),
		tediId: z.string().min(1),
		fixtureGrantId: z.string().min(1),
		activity: z.object({
			id: z.string().min(1),
			version: z.number().int().positive(),
		}),
	});
export type PrivateDelegationCheckReceipt = z.infer<
	typeof PrivateDelegationCheckReceiptSchema
>;
/** Fixed, payload-free reason the runtime gives when it cannot read the session. */
export const TediRuntimeRecoveryFailureCodeSchema = z.enum([
	"pi_recovery_invalid_query",
	"pi_recovery_session_unavailable",
	"pi_recovery_session_mismatch",
	"pi_recovery_operation_unavailable",
	"pi_recovery_conversation_unavailable",
	"pi_recovery_operation_mismatch",
	"pi_recovery_projection_invalid",
	"pi_recovery_unavailable",
]);
export type TediRuntimeRecoveryFailureCode = z.infer<
	typeof TediRuntimeRecoveryFailureCodeSchema
>;
export const TediRuntimeRecoveryFailureResponseSchema = z.object({
	ok: z.literal(false),
	error: TediRuntimeRecoveryFailureCodeSchema,
});

/** A Durable Object ID hop, kept for recorded historical billing exposure payloads. */
export const TediRuntimeCutoverObjectIdSchema = z
	.string()
	.regex(/^[0-9a-f]{64}$/);
export const CutoverInspectionHopSchema = z
	.strictObject({
		className: z.string().min(1).max(128),
		name: z.string().min(1).max(512),
		identityVersion: z.enum(["path-v2"]).nullable(),
		identityName: z.string().min(1).max(1024).nullable(),
		objectId: TediRuntimeCutoverObjectIdSchema,
		registryHash: z.string().regex(/^[a-f0-9]{64}$/),
		parentGeneration: z.number().int().nonnegative().safe(),
	})
	.refine(
		(value) =>
			value.identityVersion === "path-v2"
				? value.identityName !== null
				: value.identityName === null,
		{ message: "Inconsistent registered identity" },
	);
export type CutoverInspectionHop = z.infer<typeof CutoverInspectionHopSchema>;

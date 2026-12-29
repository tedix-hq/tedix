import {
	announceApprovalChange,
	announceRunChange,
} from "../core-store/work-change";
import { and, eq, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../client";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";
import {
	type KernelRuntimeRun,
	type KernelRuntimeRunUpdate,
} from "./kernel-runtime-runs";

function preserveStoredRunMetadata(patch: KernelRuntimeRunUpdate) {
	if (patch.metadata === undefined) return patch;
	const stored = kernelRuntimeRuns.metadata;
	const protectedKeys = sql`ARRAY['homeDelegationResume', 'homeDelegationResolutionClaim', 'pushRecipient']`;
	const replacement = sql.param(patch.metadata, stored);
	const metadata = sql`(
		SELECT COALESCE(
			(${replacement}::jsonb - ${protectedKeys}) || COALESCE(preserved, '{}'::jsonb),
			preserved,
			'null'::jsonb
		)
		FROM (
			SELECT jsonb_object_agg(key, ${stored} -> key) AS preserved
			FROM unnest(${protectedKeys}) AS protected(key)
			WHERE jsonb_typeof(${stored} -> key) = 'object'
		) AS evidence
	)`;
	return { ...patch, metadata };
}

export async function updateKernelRuntimeRunForOrg(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		patch: KernelRuntimeRunUpdate;
	},
): Promise<void> {
	await db
		.update(kernelRuntimeRuns)
		.set(preserveStoredRunMetadata(input.patch))
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
			),
		);
	announceRunChange(input.organizationId);
	// The database withdraws the open approval requests of an ended run.
	if (input.patch.status === "canceled" || input.patch.status === "failed")
		announceApprovalChange(input.organizationId);
}

export async function recordKernelRunWakeNotification(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		notification: {
			recipientId: string;
			recipientName: string | null;
			channel: "web_push";
			result: "accepted" | "not_sent" | "skipped" | "failed";
		};
	},
): Promise<void> {
	const { metadata } = kernelRuntimeRuns;
	await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: sql`jsonb_set(${metadata}, '{pushRecipient,notification}', ${sql.param(input.notification, metadata)}::jsonb, true)`,
		})
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				sql`${metadata} #>> '{pushRecipient,descopeUserId}' = ${input.notification.recipientId}`,
			),
		);
	announceRunChange(input.organizationId);
}

export interface TransitionKernelRuntimeRunStatusParams {
	id: string;
	organizationId: string;
	fromStatus: KernelRuntimeRun["status"];
	expectedUpdatedAt?: string;
	patch: KernelRuntimeRunUpdate;
}

/** Unexecuted conditional status patch, for `db.batch()` composition. */
export function buildTransitionKernelRuntimeRunStatusStatement(
	db: DbClient,
	input: TransitionKernelRuntimeRunStatusParams,
) {
	return db
		.update(kernelRuntimeRuns)
		.set(preserveStoredRunMetadata(input.patch))
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.status, input.fromStatus),
				...(input.expectedUpdatedAt === undefined
					? []
					: [eq(kernelRuntimeRuns.updatedAt, input.expectedUpdatedAt)]),
			),
		)
		.returning({ id: kernelRuntimeRuns.id });
}

export async function transitionKernelRuntimeRunStatus(
	db: DbClient,
	input: TransitionKernelRuntimeRunStatusParams,
): Promise<boolean> {
	const rows = await buildTransitionKernelRuntimeRunStatusStatement(db, input);
	if (rows.length) announceRunChange(input.organizationId);
	return rows.length > 0;
}

/** Keep the result handle independently of terminal status and events. */
export async function saveApprovedKernelWriteResultReference(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		writeClaimedAt: string;
		reference: Record<string, JsonValue>;
	},
): Promise<void> {
	const runs = kernelRuntimeRuns;
	await db
		.update(runs)
		.set({
			metadata: sql`jsonb_set(coalesce(${runs.metadata}, '{}'::jsonb), '{kernelToolResultReference}', ${sql.param(input.reference, runs.metadata)}::jsonb, true)`,
		})
		.where(
			and(
				eq(runs.id, input.id),
				eq(runs.organizationId, input.organizationId),
				sql`${runs.metadata} ->> 'kernelWriteExecutedAt' = ${input.writeClaimedAt}`,
			),
		);
}

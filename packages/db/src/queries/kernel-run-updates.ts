import { and, eq, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/cognitive-runtime";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType, jsonWrite } from "../core-store/dialect";
import {
	type StoreDb,
	jsonDocumentKind,
	emptyJsonDocument,
	jsonDocument,
	jsonLiteral,
	jsonSetPaths,
	jsonRemovePath,
} from "./kernel-run-json";
import { type KernelRuntimeRun, type KernelRuntimeRunUpdate } from "./kernel-runtime-runs";

function preserveStoredRunMetadata(db: StoreDb, patch: KernelRuntimeRunUpdate) {
	if (patch.metadata === undefined) return patch;
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	let metadata = jsonDocument(db, patch.metadata);
	for (const key of [
		"homeDelegationResume",
		"homeDelegationResolutionClaim",
		"pushRecipient",
	] as const) {
		const path = [key];
		metadata = sql`case when ${jsonType(db, kernelRuntimeRuns.metadata, path)} = 'object' then ${jsonSetPaths(db, sql`case when ${jsonDocumentKind(db, metadata)} = 'object' then ${metadata} else ${emptyJsonDocument(db)} end`, [[path, jsonRead(db, kernelRuntimeRuns.metadata, path, "json")]])} else ${jsonRemovePath(db, metadata, path)} end`;
	}
	return { ...patch, metadata };
}

export async function updateKernelRuntimeRun(
	db: DbClient,
	id: string,
	patch: KernelRuntimeRunUpdate,
): Promise<void> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(kernelRuntimeRuns)
		.set(preserveStoredRunMetadata(db, patch))
		.where(eq(kernelRuntimeRuns.id, id));
}

export async function updateKernelRuntimeRunForOrg(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		patch: KernelRuntimeRunUpdate;
	},
): Promise<void> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(kernelRuntimeRuns)
		.set(preserveStoredRunMetadata(db, input.patch))
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
			),
		);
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
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonSetPaths(db, kernelRuntimeRuns.metadata, [
				[
					["pushRecipient", "notification"],
					jsonLiteral(db, input.notification),
				],
			]),
		})
		.where(
			and(
				eq(kernelRuntimeRuns.id, input.id),
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["pushRecipient", "descopeUserId"])} = ${input.notification.recipientId}`,
			),
		);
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
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	return db
		.update(kernelRuntimeRuns)
		.set(preserveStoredRunMetadata(db, input.patch))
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
	const runs = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(runs)
		.set({
			metadata: jsonWrite(
				db,
				runs.metadata,
				["kernelToolResultReference"],
				input.reference,
			),
		})
		.where(
			and(
				eq(runs.id, input.id),
				eq(runs.organizationId, input.organizationId),
				eq(
					jsonRead(db, runs.metadata, ["kernelWriteExecutedAt"]),
					input.writeClaimedAt,
				),
			),
		);
}

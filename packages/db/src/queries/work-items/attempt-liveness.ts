import { and, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

/** A run is live while its Attempt has no outcome and its lease has not expired. */
export function isWorkAttemptLive(
	attempt: Pick<WorkAttempt, "runtimeState" | "outcome" | "expiresAt">,
	at: string,
): boolean {
	return (
		attempt.outcome === null &&
		(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(
			attempt.runtimeState,
		) &&
		attempt.expiresAt !== null &&
		attempt.expiresAt > at
	);
}

export async function findWorkAttemptForSteps(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; attemptId?: string },
): Promise<WorkAttempt | null> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				params.attemptId ? eq(workAttempts.id, params.attemptId) : undefined,
			),
		)
		.orderBy(desc(workAttempts.attemptNumber))
		.limit(1);
	return attempt ?? null;
}

/** True only while `attemptId` is still the newest, unreplaced, live Attempt. */
export async function isWorkAttemptCurrentAndLive(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		at?: string;
	},
): Promise<boolean> {
	const at = params.at ?? new Date().toISOString();
	const newest = await findWorkAttemptForSteps(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
	});
	return Boolean(
		newest && newest.id === params.attemptId && isWorkAttemptLive(newest, at),
	);
}

/** True only while this external-agent session holds the Work's newest, live Attempt. */
export async function externalSessionHoldsCurrentWorkAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		principalId: string;
		sessionId: string;
		at?: string;
	},
): Promise<boolean> {
	const newest = await findWorkAttemptForSteps(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
	});
	return Boolean(
		newest &&
		newest.executorType === "external_agent" &&
		newest.executorId === params.principalId &&
		newest.executorSessionId === params.sessionId &&
		isWorkAttemptLive(newest, params.at ?? new Date().toISOString()),
	);
}

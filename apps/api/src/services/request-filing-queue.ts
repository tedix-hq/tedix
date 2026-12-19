import { organizationModelEnv } from "./unrouted-model-egress";
import * as z from "zod";
import { hasPermission } from "@tedix/auth/rbac";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	getMemberByUserId,
	getMemberByCanonicalUserId,
} from "@tedix/db/queries/member-reads";

import { pendingFilingLessons } from "@tedix/db/queries/request-filings/events";
import {
	countUnfiledRequests,
	hasUnfiledRequests,
	nextRequestFilingRetryAt,
} from "@tedix/db/queries/request-filings/unfiled";
import {
	LEDGER_WORKERS_AI_SURFACES,
	workersAiLedgerModel,
} from "./agent-session-request-ledger";
import { requestFilingFitModel } from "./request-filing-fit";
import { requestFilingSettings } from "./request-filing-settings";
import { autoFileRequests } from "./request-auto-filing";

// Kept outside AutomationEventSchema: public automation producers cannot choose a private ledger owner.
export const RequestFilingQueueSchema = z.strictObject({
	kind: z.literal("request_filing"),
	organizationId: z.uuid(),
	userId: z.string().min(1),
	ownerSubject: z.string().min(1),
});
export async function enqueueRequestFiling(
	env: CloudflareEnv,
	owner: { organizationId: string; userId: string; ownerSubject: string },
	delaySeconds?: number,
) {
	if (!env.AUTOMATION_EVENTS)
		throw new Error("Request filing queue unavailable");
	await env.AUTOMATION_EVENTS.send(
		{
			kind: "request_filing",
			organizationId: owner.organizationId,
			userId: owner.userId,
			ownerSubject: owner.ownerSubject,
		},
		delaySeconds === undefined ? undefined : { delaySeconds },
	);
}
export async function processRequestFilingQueue(
	env: CloudflareEnv,
	owner: { organizationId: string; userId: string; ownerSubject: string },
	limit = 10,
) {
	const db = coreDb(env);
	const member =
		(await getMemberByCanonicalUserId(
			db,
			owner.organizationId,
			owner.userId,
		)) ??
		(await getMemberByUserId(db, owner.organizationId, owner.ownerSubject));
	if (member?.status !== "active") return { state: "inactive_owner" as const };
	const { recordFilingCorrectionLesson } =
		await import("./request-ledger-lessons");
	for (const event of await pendingFilingLessons(db, owner))
		await recordFilingCorrectionLesson(db, event);
	const settings = await requestFilingSettings(db, owner);
	if (!settings.enabled) return { state: "paused" as const };
	if (
		!hasPermission(
			{ roles: [member.role], permissions: member.customPermissions ?? [] },
			"tedis:update",
		)
	)
		return { state: "permission_denied" as const };
	const model = workersAiLedgerModel(
		organizationModelEnv(env, db, owner.organizationId, {
			billWorkersAiSurface: LEDGER_WORKERS_AI_SURFACES,
		}),
		owner.organizationId,
		owner.ownerSubject,
	);
	model.chooseProject = requestFilingFitModel(
		db,
		organizationModelEnv(env, db, owner.organizationId, {
			admittedElsewhere: true,
		}),
		owner.organizationId,
	);
	const now = new Date().toISOString();
	const { inventoryTruncated, failed } = await autoFileRequests(
		db,
		model,
		{
			...owner,
			learningOwnerId: owner.ownerSubject,
			intakeProjectId: settings.intakeProjectId,
			now,
		},
		limit,
	);
	const { materializeFilingReviews } =
		await import("./decision-filing-reviews");
	await materializeFilingReviews(db, owner);
	if (
		(!inventoryTruncated &&
			!failed &&
			(await hasUnfiledRequests(db, owner, now))) ||
		(await pendingFilingLessons(db, owner)).length
	) {
		await enqueueRequestFiling(env, owner);
	} else if (!inventoryTruncated) {
		// Wake the owner even when no further request is captured. Use the
		// same snapshot time as the eligibility check so a retry can't fall
		// between the two queries as its deadline passes.
		const retryAt = await nextRequestFilingRetryAt(db, owner, now);
		if (retryAt) {
			const delaySeconds = Math.max(
				1,
				Math.ceil((Date.parse(retryAt) - Date.now()) / 1000),
			);
			await enqueueRequestFiling(env, owner, delaySeconds);
		}
	}
	return {
		state: "processed" as const,
		pending: await countUnfiledRequests(db, owner),
	};
}

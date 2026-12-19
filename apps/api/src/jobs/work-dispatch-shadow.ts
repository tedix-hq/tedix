import { coreDb } from "@tedix/db/core-store/scope";
import {
	advancePlatformCronCheckpoint,
	getPlatformCronCheckpoint,
} from "@tedix/db/queries/platform-cron-executions/checkpoints";
import {
	dispatchShadowOrganizations,
	type DispatchShadowSummary,
	type OrganizationDispatchShadowRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

type Checkpoint = {
	observedAt: string;
	after: string;
	organizations: Record<
		string,
		{
			checkedAt: string;
			state: "matched" | "mismatch" | "truncated" | "unavailable";
			lastMatched: DispatchShadowSummary | null;
		}
	>;
};

/** Every configured tenant gets one turn per rotation, even when a tenant fails. */
export async function runWorkDispatchShadow(
	env: CloudflareEnv,
	scheduledTime: number,
): Promise<Record<string, number>> {
	const ids = dispatchShadowOrganizations(env);
	if (ids.length === 0) return {};
	const db = coreDb(env);
	const scheduleId = `work-dispatch-shadow:${env.ENVIRONMENT}`;
	const previous = await getPlatformCronCheckpoint(db, scheduleId);
	const checkpoint: Checkpoint = previous
		? JSON.parse(previous)
		: { observedAt: "", after: "", organizations: {} };
	const now = new Date(scheduledTime).toISOString();
	if (checkpoint.observedAt >= now) return { replayed: 1 };
	const orgId = ids.find((id) => id > checkpoint.after) ?? ids[0]!;
	const lastMatched = Object.hasOwn(checkpoint.organizations, orgId)
		? checkpoint.organizations[orgId]!.lastMatched
		: null;
	const { WORKSPACE_RUNTIME } = env as unknown as {
		WORKSPACE_RUNTIME?: OrganizationDispatchShadowRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw new Error("Organization dispatch shadow runtime is unavailable");
	const sample = await WORKSPACE_RUNTIME.organizationDispatchShadowSample({
		orgId,
		now,
		previous: lastMatched,
	}).catch((error: unknown) => {
		console.warn(
			JSON.stringify({
				event: "work_dispatch_shadow.sample_unavailable",
				orgId,
				exception: safeExceptionTopology(error),
			}),
		);
		return null;
	});

	const organizations = Object.fromEntries<Checkpoint["organizations"][string]>(
		[
			...Object.entries(checkpoint.organizations).filter(
				([id]) => ids.includes(id) && id !== orgId,
			),
			[
				orgId,
				{
					checkedAt: now,
					state: !sample
						? "unavailable"
						: sample.truncated
							? "truncated"
							: sample.summary
								? "matched"
								: "mismatch",
					lastMatched: sample?.summary ?? lastMatched,
				},
			],
		],
	);
	await advancePlatformCronCheckpoint(db, {
		scheduleId,
		through: JSON.stringify({
			observedAt: now,
			after: orgId,
			organizations,
		} satisfies Checkpoint),
		mode: "cas",
		previous,
	});
	return {
		orgsChecked: 1,
		orgsConfigured: ids.length,
		matched: Number(Boolean(sample?.summary)),
		mismatches: sample?.mismatches ?? 0,
		truncated: Number(Boolean(sample?.truncated)),
		unavailable: Number(!sample),
		restored: Number(Boolean(sample?.restored)),
		staleSummaryRefused: Number(Boolean(sample?.staleSummaryRefused)),
		previousCandidatesRefused: sample?.previousCandidatesRefused ?? 0,
	};
}

import { inventoryOwnerDeletion } from "../../../services/deletion-inventory";
import { requireTediDeleteAccess } from "./delete";
import {
	AUTHZ,
	authedTedisOs,
	type BaseContext,
	createError,
	ErrorCodes,
} from "./helpers";
import { assertPlatformAdminOrServiceBinding } from "./rebind";
import { agentAdminFetch } from "./runtime-admin";

const DECOMMISSION_ADMIN_TIMEOUT_MS = 10_000;

export const inventoryTediDeletion = authedTedisOs.inventoryDeletion
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertPlatformAdminOrServiceBinding(context);
		const tedi = await requireTediDeleteAccess(context, input.tediId);
		return inventoryOwnerDeletion(
			context,
			{ kind: "tedi", organizationId: tedi.organizationId, tediId: tedi.id },
			input.operationId,
			tedi,
		);
	});

export interface SchedulesStoppedResult {
	attempted: boolean;
	ok: boolean;
	canceledScheduleIds?: string[];
	detail?: string;
}

export async function stopTediSchedules(
	context: BaseContext,
	tedi: { slug: string | null },
): Promise<SchedulesStoppedResult> {
	const res = await agentAdminFetch(context, tedi, "/__admin/dequeue", {
		method: "POST",
		body: { cancelSchedules: true },
		timeoutMs: DECOMMISSION_ADMIN_TIMEOUT_MS,
	});
	if ("error" in res) {
		return { attempted: true, ok: false, detail: res.error };
	}
	const json = res.json as { canceledScheduleIds?: string[] } | null;
	return {
		attempted: true,
		ok: res.ok,
		canceledScheduleIds: json?.canceledScheduleIds ?? [],
		detail: res.ok ? undefined : `dequeue returned status ${res.status}`,
	};
}

export interface ResidualManualStep {
	step: string;
	reason: string;
	scope: string;
}

/** Report the cleanup steps that still require an operator. */
export function purgeResidualManualSteps(tediId: string): ResidualManualStep[] {
	return [
		{
			// Verified against the runtime R2 writers: the runtime keys per-tedi data
			// under `${tediId}/...` directly (not a `tedis/` wrapper). Each prefix
			// below is an actual write path; following the old `tedis/${tediId}/*`
			// instruction would leave all of this data behind.
			step:
				`Delete R2 objects for this tedi in the bucket configured by the TEDI_STORAGE binding. The runtime writes per-tedi data under the bare \`${tediId}/\` key prefix — delete every object under these prefixes: ` +
				[
					`${tediId}/objects/*  (object store)`,
					`${tediId}/tedi_shell_workspace/*  (shell/think workspace spillover)`,
					`${tediId}/harness/runs/*  (redacted trace bundles)`,
					`${tediId}/artifacts/turn_summary/*  (turn-summary artifacts)`,
				].join("; ") +
				`. Browser captures are the one exception and use a \`tedis/\` prefix: delete tedis/${tediId}/browser-* AND, for any org that ran this tedi, orgs/<orgId>/tedis/${tediId}/browser-* (browser-captures / browser-sessions / browser-actions).`,
			reason:
				"No programmatic delete-by-prefix exists for the per-tedi storage namespace; the D1 cascade does not touch R2. Runtime R2 keys are `<tediId>/...`, not `tedis/<tediId>/...` — only browser captures use the `tedis/`/`orgs/` prefix.",
			scope:
				"Cloudflare R2 object write/delete on the configured TEDI_STORAGE bucket",
		},
		{
			step: `Delete the tedi's artifacts repository in the namespace configured by the ARTIFACTS binding (one repo named after the tedi UUID ${tediId})`,
			reason:
				"No programmatic per-tedi artifact-repo teardown exists; the git-backed repo (SOUL/IDENTITY/MEMORY, daily logs, skills) is independent of R2 and D1.",
			scope: "Cloudflare Workers/Artifacts namespace admin",
		},
	];
}

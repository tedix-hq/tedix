import {
	pendingCheckHelp,
	recordCheckHelpDelivery,
} from "@tedix/db/queries/work-items/check-help";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "../jobs/tedi-context-wake";
import type { BaseContext } from "../rpc/orpc";

export async function notifyCheckHelpers(
	context: Pick<BaseContext, "db" | "env">,
	input: { orgId: string; workItemId?: string; deadlineMs: number },
) {
	const { db, env } = context;
	const rows = await pendingCheckHelp(db, input.orgId, input.workItemId);
	for (const row of rows) {
		if (Date.now() >= input.deadlineMs) break;
		const { orgId, interactionId, targetId } = row;
		const tedi =
			targetId && (await getTediByIdForOrganization(db, targetId, orgId));
		const service = env.TEDI_SERVICE;
		let failure: string | null = null;
		const available = Boolean(
			tedi && tedi.status === "active" && !tedi.retiredAt,
		);
		if (!tedi || !available)
			failure = "The assigned agent is no longer available";
		else if (!service) failure = "Agent notifications are unavailable";
		else {
			try {
				await deliverTediContextWake(db, {
					orgId,
					tediId: tedi.id,
					request: buildTediContextWakeRequest(tedi.slug, env, {
						session_key: `interaction:${interactionId}`,
						client_request_id: `check-help:${interactionId}:${row.requestVersion}`,
						metadata: { source: "check_help", interactionId },
						text: `A Check needs evidence. Read Work request ${interactionId} (version ${row.requestVersion}) in your own name. Only if it is still open and assigned to you, investigate with your existing read access. Reply with respond_work_interaction only when you can provide the missing evidence. Otherwise leave it unanswered. This request grants no approval or permission to change anything.`,
					}),
					send: (request) => service.fetch(request),
				});
			} catch {
				failure = "Tedix could not confirm delivery to the assigned agent";
			}
		}
		await recordCheckHelpDelivery(db, row, failure, available);
	}
}

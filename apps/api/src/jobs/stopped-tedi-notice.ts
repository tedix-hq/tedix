import { ownModelName } from "@tedix/api-contract/schemas/model-fallback";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	listTedisOnModels,
	modelsLeavingOwnProviders,
} from "@tedix/db/queries/own-model-choices";
import { listRunnerPolicyRevisions } from "@tedix/db/queries/runner-policy";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	openPersonChat,
	privateChatWorkspaceId,
} from "../services/person-chat";
import { deterministicUuid } from "../services/provisional-outcome-promotion";

/**
 * Tell each tedi's owner once that it stopped, because this change took away
 * the organization's own provider its model ran on. Its schedules fail until
 * someone chooses a model, so the owner hears it here and not at every run.
 */
export async function tellStoppedTediOwners(
	env: CloudflareEnv,
	organizationId: string,
	revision: number,
) {
	try {
		const db = coreDb(env);
		const [after, before] = await listRunnerPolicyRevisions(
			db,
			organizationId,
			2,
			revision + 1,
		);
		if (after?.revision !== revision) return;
		const stopped = await listTedisOnModels(
			db,
			organizationId,
			await modelsLeavingOwnProviders(db, before?.policy, after.policy),
		);
		const byOwner = Map.groupBy(stopped, (tedi) => tedi.ownerUserId);
		for (const [personId, tedis] of byOwner) {
			if (!personId) continue;
			const one = tedis.length === 1;
			await openPersonChat(env, {
				organizationId,
				workspaceId: await privateChatWorkspaceId(
					{ db },
					{ organizationId, personId },
				),
				chatId: await deterministicUuid(
					`stopped-tedis:${organizationId}:${revision}:${personId}`,
				),
				personId,
				tediId: null,
				title: one
					? `${tedis[0]!.name} needs another model`
					: `${tedis.length} tedis need another model`,
				notice: one
					? `${tedis[0]!.name} has stopped, together with its schedules. It used ${ownModelName(tedis[0]!.modelRef)} from your organization's own AI provider, which was turned off or removed. It did not switch to Tedix credits. Choose another model for it to continue.`
					: `These tedis have stopped, together with their schedules: ${tedis.map((tedi) => `${tedi.name} (${ownModelName(tedi.modelRef)})`).join(", ")}. They used your organization's own AI provider, which was turned off or removed. They did not switch to Tedix credits. Choose another model for each to continue.`,
				links: tedis.map((tedi) => ({
					label: one ? "Open its settings" : `Open ${tedi.name}`,
					href: `/team/${tedi.id}/settings`,
				})),
			});
		}
	} catch (error) {
		console.error(
			JSON.stringify({
				event: "stopped_tedi_notice.failed",
				organizationId,
				exception: safeExceptionTopology(error),
			}),
		);
	}
}

import { RepositoryEventSchema } from "@tedix/api-contract/schemas/repository-observer";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import {
	createRepositoryCiAlert,
	refreshRepositoryCiAlerts,
} from "@tedix/db/queries/work-items/interaction-ci-alerts";
import type { BaseContext } from "../rpc/orpc";
import { observerId } from "./repository-observer-config";

export async function escalateObserver(
	context: BaseContext,
	orgId: string,
	row: { id: string; title: string; metadata?: { event?: unknown } | null },
	config: { ownerTediId: string; escalationUserId: string },
	diagnosis: string,
) {
	const event = RepositoryEventSchema.safeParse(row.metadata?.event);
	const id = await observerId(`observer-escalation:${orgId}:${row.id}`);
	if (event.success && event.data.kind === "ci_red") {
		const alerts = await refreshRepositoryCiAlerts(context.db, {
			...event.data,
			...config,
			orgId,
			green: false,
			now: new Date().toISOString(),
		});
		if (alerts.length) return;
		await createRepositoryCiAlert(context.db, {
			...event.data,
			...config,
			orgId,
			id,
			workItemId: row.id,
			subject: row.title,
			prompt: diagnosis,
			now: new Date().toISOString(),
		});
		return;
	}
	try {
		await createWorkInteraction(context.db, {
			id,
			orgId,
			workItemId: row.id,
			kind: "coordination",
			subject: row.title,
			prompt: diagnosis,
			creator: { type: "tedi", id: config.ownerTediId },
			targetType: "user",
			targetId: config.escalationUserId,
			metadata: {
				reason:
					"Red Ship needs a decision after diagnosis or the single repair attempt",
			},
			now: new Date().toISOString(),
		});
	} catch (error) {
		// Never hide provider/DB failures; duplicate IDs alone are harmless.
		const { getWorkInteraction } =
			await import("@tedix/db/queries/work-items/interaction-reads");
		if (!(await getWorkInteraction(context.db, { orgId, interactionId: id })))
			throw error;
	}
}

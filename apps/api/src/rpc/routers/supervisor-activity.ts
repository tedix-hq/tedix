import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { listRecentRoutingDecisions } from "@tedix/db/queries/routing-mode/decisions";
import { listLiveWorkDeployments } from "@tedix/db/queries/work-items/events";
import { subscribeToChangeSignal } from "../../services/work-change-signal";
import { requireOrgId } from "../org-scope";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";

export const watchSupervisor = os.watchSupervisor
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async function* ({ context, signal }) {
		const subscription = await subscribeToChangeSignal(context.env, {
			supervisorOrgId: requireOrgId(context),
		});
		if (!subscription)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Live supervisor updates are unavailable",
			});
		try {
			yield "connected" as const;
			// Recheck session permissions periodically by letting the browser reconnect.
			const deadline = Date.now() + 120_000;
			while (Date.now() < deadline) {
				const wake = await subscription.next(
					Math.min(25_000, deadline - Date.now()),
					signal,
				);
				if (wake === "closed") return;
				yield wake === "changed"
					? ("changed" as const)
					: ("heartbeat" as const);
			}
		} finally {
			subscription.close();
		}
	});

export const getSupervisorActivity = os.getSupervisorActivity
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context, input }) => {
		const now = new Date();
		const until = now.toISOString();
		const sinceMs = Date.parse(
			input.since ?? `${until.slice(0, 10)}T00:00:00.000Z`,
		);
		const nowMs = now.getTime();
		if (sinceMs < nowMs - 48 * 60 * 60_000 || sinceMs > nowMs)
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Choose a start within the last 48 hours",
			});
		const since = new Date(sinceMs).toISOString();
		const organizationId = requireOrgId(context);
		const [deployments, decisions] = await Promise.all([
			listLiveWorkDeployments(context.db, organizationId, since, until),
			listRecentRoutingDecisions(context.db, {
				organizationId,
				limit: 30,
				workItemsOnly: true,
				since,
			}),
		]);
		return {
			...deployments,
			routing: decisions.flatMap((row) =>
				row.workItemId
					? [
							{
								id: row.id,
								at: row.createdAt,
								workItemId: row.workItemId,
								title: row.workTitle ?? "Work Item",
								decisionModel: row.model,
								executor: row.executor,
								likelihood: row.likelihood,
							},
						]
					: [],
			),
		};
	});

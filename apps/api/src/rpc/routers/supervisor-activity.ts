import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { LiveChangeNoticeSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { getMemberByIdForOrganization } from "@tedix/db/queries/member-reads";
import { listRecentRoutingDecisions } from "@tedix/db/queries/routing-mode/decisions";
import { listLiveWorkDeployments } from "@tedix/db/queries/work-items/events";
import { sleep } from "@tedix/worker-kit/sleep";
import { subscribeToChangeSignal } from "../../services/work-change-signal";
import { readMemberOverrides } from "../descope-rbac-role";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import { userHoldsPermission, withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";

/** Changes arriving closer together than this go out as one set of notices. */
const NOTICE_GAP_MS = 1_000;
const HEARTBEAT_MS = 25_000;
/** A member is rechecked on every notice, so their stream can stay open. */
const MEMBER_STREAM_MS = 10 * 60_000;
/** Without a membership row to recheck, sign-in is verified again sooner. */
const STREAM_MS = 120_000;

/**
 * May this signed-in caller still hear about the organization's changes?
 * Sign-in was checked when the stream opened; this reads what can change while
 * it stays open: the session's end and the caller's membership.
 *
 * The request's database client closes once the stream's response has started,
 * so each check reads through a client of its own.
 */
async function mayStillFollow(
	context: BaseContext,
	organizationId: string,
): Promise<boolean> {
	const expiresAt = context.user?.exp;
	if (expiresAt && expiresAt * 1000 <= Date.now()) return false;
	const memberId = context.organizationMembership?.id;
	if (!memberId) return true;
	const member = await withCoreStore(
		context.env,
		() =>
			getMemberByIdForOrganization(coreDb(context.env), {
				organizationId,
				memberId,
			}),
		undefined,
		0,
		"watchSupervisor.member",
		true,
	);
	return (
		member?.status === "active" &&
		userHoldsPermission(
			{
				...context,
				userRole: member.role,
				userPermissionOverrides: readMemberOverrides(member),
			},
			"tedis:read",
		)
	);
}

export const watchSupervisor = os.watchSupervisor
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async function* ({ context, signal }) {
		if (context.authType !== "user")
			throw baseErrorConstructors.FORBIDDEN({
				message: "Live updates are for signed-in people",
			});
		const organizationId = requireOrgId(context);
		// Subscribe before "connected", so a screen that reads after it cannot
		// miss a change made between its read and the subscription.
		const subscription = await subscribeToChangeSignal(context.env, {
			supervisorOrgId: organizationId,
		});
		if (!subscription)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Live updates are unavailable",
			});
		try {
			if (!(await mayStillFollow(context, organizationId))) return;
			yield "connected" as const;
			const deadline =
				Date.now() +
				(context.organizationMembership?.id ? MEMBER_STREAM_MS : STREAM_MS);
			let sentAt = 0;
			while (Date.now() < deadline) {
				const wake = await subscription.next(
					Math.min(HEARTBEAT_MS, deadline - Date.now()),
					signal,
				);
				if (wake === "closed") return;
				if (wake === "timeout") {
					yield "heartbeat" as const;
					continue;
				}
				const wait = sentAt + NOTICE_GAP_MS - Date.now();
				if (wait > 0) await sleep(wait, signal);
				sentAt = Date.now();
				const topics = subscription.takeTopics();
				if (!(await mayStillFollow(context, organizationId))) return;
				for (const topic of topics) {
					const notice = LiveChangeNoticeSchema.safeParse(topic).data;
					yield notice ?? ("changed" as const);
				}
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

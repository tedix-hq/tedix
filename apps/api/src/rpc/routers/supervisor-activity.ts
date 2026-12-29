import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	type LiveChangeNotice,
	LiveChangeNoticeSchema,
	type RecentLiveChanges,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { createCoreStore } from "@tedix/db/core-store/client";
import { getMemberByIdForOrganization } from "@tedix/db/queries/member-reads";
import { listRecentRoutingDecisions } from "@tedix/db/queries/routing-mode/decisions";
import { listLiveWorkDeployments } from "@tedix/db/queries/work-items/events";
import { hasWorkspaceReadMarker } from "@tedix/db/queries/workspace-unread";
import { sleep } from "@tedix/worker-kit/sleep";
import {
	splitUnreadSignals,
	subscribeToChangeSignal,
} from "../../services/work-change-signal";
import type { RecentChanges } from "../../services/work-change-protocol";
import { readMemberOverrides } from "../descope-rbac-role";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import { userHoldsPermission, withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";

/** Changes arriving closer together than this go out as one set of notices. */
const NOTICE_GAP_MS = 1_000;
const HEARTBEAT_MS = 25_000;
/**
 * A member is rechecked on every notice, so their stream can stay open. Every
 * screen reads again when it reconnects, so a short stream would be a timer.
 */
const MEMBER_STREAM_MS = 60 * 60_000;
/** Without a membership row to recheck, sign-in is verified again sooner. */
const STREAM_MS = 120_000;

type WatchMembership = Awaited<ReturnType<typeof createCoreStore>> & {
	memberId: string;
};

/**
 * May this signed-in caller still hear about the organization's changes?
 * Sign-in was checked when the stream opened; this reads what can change while
 * it stays open: the session's end and the caller's membership.
 */
async function mayStillFollow(
	context: BaseContext,
	organizationId: string,
	membership: WatchMembership | undefined,
): Promise<boolean> {
	const expiresAt = context.user?.exp;
	if (expiresAt && expiresAt * 1000 <= Date.now()) return false;
	if (!membership) return true;
	const member = await getMemberByIdForOrganization(membership.db, {
		organizationId,
		memberId: membership.memberId,
	});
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

/** May this caller's own unread counts have moved? Nobody hears about others' reading. */
async function unreadConcerns(
	context: BaseContext,
	organizationId: string,
	membership: WatchMembership | undefined,
	signals: { workspaceIds: string[]; userIds: string[] },
): Promise<boolean> {
	const { userId } = context;
	if (!userId) return false;
	// Chat stores name a person by their sign-in subject, not their user id.
	const subject = context.user?.sub;
	if (signals.userIds.some((id) => id === userId || id === subject))
		return true;
	if (!signals.workspaceIds.length) return false;
	return membership
		? hasWorkspaceReadMarker(
				membership.db,
				{ organizationId, userId },
				signals.workspaceIds,
			)
		: true;
}

/** What changed shortly before the subscription, in the words of the notices. */
async function recentNotices(
	context: BaseContext,
	organizationId: string,
	membership: WatchMembership | undefined,
	{ coveredMs, ages }: RecentChanges,
): Promise<RecentLiveChanges> {
	const changes = new Map<LiveChangeNotice, number>();
	const add = (notice: LiveChangeNotice, ageMs: number) =>
		changes.set(notice, Math.min(ageMs, changes.get(notice) ?? ageMs));
	const { topics, ...unread } = splitUnreadSignals(Object.keys(ages));
	const unreadMoved = await unreadConcerns(
		context,
		organizationId,
		membership,
		unread,
	);
	for (const [signal, ageMs] of Object.entries(ages)) {
		if (topics.includes(signal))
			add(LiveChangeNoticeSchema.safeParse(signal).data ?? "changed", ageMs);
		else if (unreadMoved) add("unread", ageMs);
	}
	return {
		coveredMs,
		changes: [...changes].map(([notice, ageMs]) => ({ notice, ageMs })),
	};
}

export const watchSupervisor = os.watchSupervisor
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async function* ({ context, input, signal }) {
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
		let membership: WatchMembership | undefined;
		try {
			// The request's store closes after response headers. Reuse a stream-owned
			// pool so each recheck sees current permissions without opening a new pool.
			const memberId = context.organizationMembership?.id;
			if (memberId)
				membership = { ...(await createCoreStore(context.env)), memberId };
			if (!(await mayStillFollow(context, organizationId, membership))) return;
			const only = input?.only;
			if (subscription.recent && !only)
				yield await recentNotices(
					context,
					organizationId,
					membership,
					subscription.recent,
				);
			yield "connected" as const;
			const deadline = Date.now() + (membership ? MEMBER_STREAM_MS : STREAM_MS);
			let sentAt = 0;
			let heardAt = Date.now();
			while (Date.now() < deadline) {
				const wake = await subscription.next(
					Math.min(HEARTBEAT_MS, deadline - Date.now()),
					signal,
				);
				if (wake === "closed") return;
				if (wake === "timeout") {
					yield "heartbeat" as const;
					heardAt = Date.now();
					continue;
				}
				const wait = sentAt + NOTICE_GAP_MS - Date.now();
				if (wait > 0) await sleep(wait, signal);
				sentAt = Date.now();
				const { topics, ...unread } = splitUnreadSignals(
					subscription.takeTopics(),
				);
				if (only && !topics.includes(only)) {
					// Changes left out must not make the stream look dead.
					if (Date.now() - heardAt >= HEARTBEAT_MS) {
						yield "heartbeat" as const;
						heardAt = Date.now();
					}
					continue;
				}
				if (!(await mayStillFollow(context, organizationId, membership)))
					return;
				heardAt = Date.now();
				if (only) {
					yield only;
					continue;
				}
				for (const topic of topics) {
					const notice = LiveChangeNoticeSchema.safeParse(topic).data;
					yield notice ?? ("changed" as const);
				}
				if (await unreadConcerns(context, organizationId, membership, unread))
					yield "unread" as const;
			}
		} finally {
			subscription.close();
			await membership?.close();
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

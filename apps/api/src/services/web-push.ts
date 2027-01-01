import { runAskedChat } from "./asked-chat";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";
import { buildPushPayload } from "@block65/webcrypto-web-push";
import {
	activeWorkspaceMutes,
	codingApprovalPushPayload,
	WebPushPreferencesSchema,
	WebPushSubscriptionSchema,
	webPushTemplate,
	type WebPushKind,
} from "@tedix/api-contract/schemas/web-push";
import {
	deletePushConfig,
	hasVisiblePushConversation,
	listPushConfigs,
} from "@tedix/db/queries/web-push";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { recordKernelRunWakeNotification } from "@tedix/db/queries/kernel-run-updates";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { listOsWorkspaceProjects } from "@tedix/db/queries/os-workspaces/projects";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { resolveKernelConversationAccess } from "../kernel/conversation-access";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import type { BaseContext } from "../rpc/context";
import { sha256Hex } from "@tedix/worker-kit/crypto";

// Optional installation secrets. Their absence never prevents API startup or a run.
interface WebPushEnv {
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	VAPID_SUBJECT?: string;
}
export function webPushKeys(env: WebPushEnv) {
	return env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
		? {
				publicKey: env.VAPID_PUBLIC_KEY,
				privateKey: env.VAPID_PRIVATE_KEY,
				subject: env.VAPID_SUBJECT,
			}
		: null;
}
export async function pushEndpointKey(endpoint: string) {
	return `subscription:${await sha256Hex(endpoint)}`;
}
function pushKind(
	event: Pick<KernelRuntimeEvent, "kind" | "payload" | "runtimeMetadata">,
): WebPushKind | null {
	if (event.kind === "approval.requested") return "approval";
	if (event.kind === "message.completed")
		return event.runtimeMetadata?.childRunStatus === "completed"
			? "finished"
			: null;
	if (event.kind !== "run.completed") return null;
	if (
		event.payload?.status === "needs_delegation" &&
		(event.payload?.route as { routeKind?: string } | undefined)?.routeKind ===
			"ask_human"
	)
		return "needs_input";
	return event.payload?.status === "completed" ? "finished" : null;
}
function shouldPush(input: {
	kind: WebPushKind;
	personStarted: boolean;
	visible: boolean;
	projectIds: string[];
	mutedProjectIds: string[];
	workspaceId: string | null;
	mutedWorkspaceIds: string[];
}) {
	if (input.visible) return false;
	if (input.kind === "finished" && !input.personStarted) return false;
	if (input.kind === "approval") return true;
	if (input.workspaceId && input.mutedWorkspaceIds.includes(input.workspaceId))
		return false;
	return !input.projectIds.some((id) => input.mutedProjectIds.includes(id));
}

export async function deliverWebPush(
	context: BaseContext,
	event: KernelRuntimeEvent,
) {
	const kind = pushKind(event);
	if (!kind || !event.runId) return;
	const keys = context.env ? webPushKeys(context.env) : null;
	if (!keys && kind !== "finished") return;
	const run = await getKernelRuntimeRun(context.db, {
		organizationId: event.organizationId,
		id: event.runId,
	});
	const stamp = run?.metadata?.pushRecipient;
	const recipient =
		stamp && typeof stamp === "object" && !Array.isArray(stamp) ? stamp : null;
	const subject = recipient?.descopeUserId;
	if (
		kind === "finished" &&
		recipient?.platformWake === true &&
		typeof subject === "string"
	) {
		let recipientName: string | null = null;
		let result: "accepted" | "not_sent" | "skipped" | "failed" = "skipped";
		try {
			const member = await getMemberByUserId(
				context.db,
				event.organizationId,
				subject,
			);
			if (
				member?.status === "active" &&
				member.userId &&
				member.descopeUserId
			) {
				recipientName = member.name?.trim() || null;
				if (keys) {
					const accepted = await deliverToMember(
						context,
						event,
						kind,
						member.descopeUserId,
						member.userId,
						true,
						keys,
					);
					if (accepted !== undefined)
						result = accepted > 0 ? "accepted" : "not_sent";
				}
			}
		} catch (error) {
			result = "failed";
			throw error;
		} finally {
			await recordKernelRunWakeNotification(context.db, {
				id: event.runId,
				organizationId: event.organizationId,
				notification: {
					recipientId: subject,
					recipientName,
					channel: "web_push",
					result,
				},
			});
		}
		return;
	}
	if (!keys || event.kind === "message.completed") return;
	const member =
		typeof subject === "string"
			? await getMemberByUserId(context.db, event.organizationId, subject)
			: undefined;
	const recipients = member
		? [member]
		: kind === "approval" && !recipient
			? (
					await Promise.all(
						(["owner", "admin"] as const).map((role) =>
							getMembersByOrganization(context.db, event.organizationId, {
								status: "active",
								role,
							}),
						),
					)
				).flat()
			: [];
	for (const member of recipients) {
		if (member.status !== "active" || !member.userId || !member.descopeUserId)
			continue;
		await deliverToMember(
			context,
			event,
			kind,
			member.descopeUserId,
			member.userId,
			recipient?.personStarted === true,
			keys,
			kind === "approval" && runAskedChat(run?.metadata) !== null,
		);
	}
}

async function deliverToMember(
	context: BaseContext,
	event: KernelRuntimeEvent,
	kind: WebPushKind,
	subject: string,
	userId: string,
	personStarted: boolean,
	keys: NonNullable<ReturnType<typeof webPushKeys>>,
	/** The run was asked in a private chat; approvers need not see that chat. */
	askedApproval = false,
) {
	if (!askedApproval) {
		const access = await resolveKernelConversationAccess(context.db, {
			organizationId: event.organizationId,
			conversationId: event.conversationId,
			descopeUserId: subject,
			required: "read",
		});
		if (!access.allowed) return;
	}
	const scope = { organizationId: event.organizationId, userId };
	const conversation = await getKernelConversation(context.db, {
		organizationId: event.organizationId,
		conversationId: event.conversationId,
	});
	// Only an older Home chat has a row. A workspace chat reports the result
	// itself and a run without a chat has nowhere to open it, so only the
	// questions someone must answer are sent for those.
	const chatWorkspace = chatWorkspaceId(event.conversationId);
	if (!conversation && kind === "finished") return;
	if (conversation?.deletedAt) return;
	const workspaceId = conversation?.workspaceId ?? chatWorkspace;
	if (workspaceId && !askedApproval) {
		const workspace = await getOsWorkspace(context.db, {
			organizationId: event.organizationId,
			workspaceId,
		});
		if (
			!workspace ||
			!isOsWorkspaceVisibleTo(workspace, { userIds: [subject, userId] })
		)
			return;
	}
	const projects = workspaceId
		? await listOsWorkspaceProjects(context.db, {
				organizationId: event.organizationId,
				workspaceId,
				status: "active",
			})
		: [];
	const preferences = WebPushPreferencesSchema.safeParse(
		(await listPushConfigs(context.db, scope, "preferences"))[0]?.value,
	);
	if (
		!shouldPush({
			kind,
			personStarted,
			visible: await hasVisiblePushConversation(
				context.db,
				scope,
				event.conversationId,
				Date.now(),
			),
			projectIds: projects.map((project) => project.projectId),
			mutedProjectIds: preferences.success
				? preferences.data.mutedProjectIds
				: [],
			workspaceId,
			mutedWorkspaceIds: preferences.success
				? activeWorkspaceMutes(preferences.data, Date.now()).mutedWorkspaceIds
				: [],
		})
	)
		return;
	const template = webPushTemplate(kind);
	const approvalId =
		kind === "approval" &&
		typeof event.payload?.approvalId === "string" &&
		/^[0-9a-f-]{36}$/i.test(event.payload.approvalId)
			? event.payload.approvalId
			: null;
	return sendPushToDevices(context, scope, keys, {
		title: template.title ?? "",
		body: template.body ?? "",
		url: approvalId
			? codingApprovalPushPayload({ approvalId }).url
			: template.url,
		conversationId: approvalId
			? codingApprovalPushPayload({ approvalId }).conversationId
			: event.conversationId,
		tag: event.id,
	});
}

/** What a push message carries; never chat or file content. */
export interface WebPushPayload {
	title: string;
	body: string;
	/** Where a click on the notification opens Tedix. */
	url: string;
	/** A tab showing this already answers for it, so no notification appears. */
	conversationId: string;
	tag: string;
}

/** Send one message to every device the person subscribed; forget devices that are gone. Returns how many push services accepted it. */
export async function sendPushToDevices(
	context: Pick<BaseContext, "db">,
	scope: { organizationId: string; userId: string },
	keys: NonNullable<ReturnType<typeof webPushKeys>>,
	payload: WebPushPayload,
): Promise<number> {
	let delivered = 0;
	for (const row of await listPushConfigs(context.db, scope, "subscription:")) {
		const parsed = WebPushSubscriptionSchema.safeParse(row.value);
		if (!parsed.success) continue;
		if (
			parsed.data.expirationTime &&
			parsed.data.expirationTime <= Date.now()
		) {
			await deletePushConfig(context.db, scope, row.key);
			continue;
		}
		try {
			const request = await buildPushPayload(
				{ data: JSON.stringify(payload), options: { ttl: 300 } },
				{ ...parsed.data, expirationTime: parsed.data.expirationTime ?? null },
				keys,
			);
			const response = await fetch(parsed.data.endpoint, {
				...request,
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			});
			if (response.status === 404 || response.status === 410)
				await deletePushConfig(context.db, scope, row.key);
			else if (!response.ok)
				console.warn("web_push_rejected", { status: response.status });
			else delivered += 1;
		} catch {
			console.warn("web_push_failed");
		}
	}
	return delivered;
}

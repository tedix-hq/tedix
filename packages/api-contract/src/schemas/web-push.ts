import * as z from "zod";

// Only browser push providers may receive subscription credentials or VAPID tokens.
export function isPushEndpoint(endpoint: string): boolean {
	try {
		const url = new URL(endpoint);
		return (
			url.protocol === "https:" &&
			!url.username &&
			!url.password &&
			!url.port &&
			(url.hostname === "fcm.googleapis.com" ||
				url.hostname === "updates.push.services.mozilla.com" ||
				url.hostname === "web.push.apple.com" ||
				url.hostname.endsWith(".notify.windows.com"))
		);
	} catch {
		return false;
	}
}

export const WebPushSubscriptionSchema = z
	.object({
		endpoint: z.string().max(2048).refine(isPushEndpoint),
		expirationTime: z.number().nullable().optional(),
		keys: z
			.object({
				p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
				auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
			})
			.strict(),
	})
	.strict();
export const WebPushPreferencesSchema = z.object({
	mutedProjectIds: z.array(z.string().uuid()).max(100),
	// Optional so stored rows and stale clients without the field parse, and an
	// omitted write keeps the muted workspaces already saved.
	mutedWorkspaceIds: z.array(z.string().uuid()).max(100).optional(),
	// When a muted workspace turns itself back on, by workspace id. A muted
	// workspace with no entry here stays muted until the person unmutes it.
	mutedWorkspaceUntil: z
		.record(z.string().uuid(), z.iso.datetime())
		.refine((value) => Object.keys(value).length <= 100)
		.optional(),
});
export type WebPushPreferences = z.infer<typeof WebPushPreferencesSchema>;

type WorkspaceMutes = Pick<
	WebPushPreferences,
	"mutedWorkspaceIds" | "mutedWorkspaceUntil"
>;

/**
 * The workspaces that are muted at `now`. A timed mute ends by itself: its
 * time is compared here on every read, so nothing has to run when it passes.
 */
export function activeWorkspaceMutes(
	preferences: WorkspaceMutes,
	now: number,
): {
	mutedWorkspaceIds: string[];
	mutedWorkspaceUntil: Record<string, string>;
} {
	const until = preferences.mutedWorkspaceUntil ?? {};
	const mutedWorkspaceUntil: Record<string, string> = {};
	const mutedWorkspaceIds = (preferences.mutedWorkspaceIds ?? []).filter(
		(id) => {
			const end = until[id];
			if (end === undefined) return true;
			if (!(Date.parse(end) > now)) return false;
			mutedWorkspaceUntil[id] = end;
			return true;
		},
	);
	return { mutedWorkspaceIds, mutedWorkspaceUntil };
}

/** Whether one workspace is muted at `now`, and until when (null: until unmuted). */
export function workspaceMuteState(
	preferences: WorkspaceMutes | undefined,
	workspaceId: string | undefined,
	now: number,
): { muted: boolean; until: string | null } {
	if (!preferences || !workspaceId) return { muted: false, until: null };
	const active = activeWorkspaceMutes(preferences, now);
	return {
		muted: active.mutedWorkspaceIds.includes(workspaceId),
		until: active.mutedWorkspaceUntil[workspaceId] ?? null,
	};
}
export type WebPushKind = "approval" | "needs_input" | "finished";

export function webPushTemplate(kind: WebPushKind) {
	const text = {
		approval: ["Approval needed", "A decision is waiting for you in Tedix."],
		needs_input: ["Your input is needed", "Open Tedix to help a run continue."],
		finished: ["Your run finished", "Open Tedix to see the result."],
	}[kind];
	return {
		title: text[0],
		body: text[1],
		url: "/work?tab=needs-you&type=decisions",
	};
}

/**
 * Relative repository file path safe to carry in a deep-link query parameter.
 * Rejects absolute paths, traversal segments, backslashes, and control chars.
 */
export function isSafeAttemptFilePath(path: string): boolean {
	if (!path || path.length > 500) return false;
	if (path.startsWith("/") || path.includes("\\")) return false;
	if (/[\u0000-\u001f\u007f]/.test(path)) return false;
	const segments = path.split("/");
	return segments.every(
		(segment) => segment.length > 0 && segment !== "." && segment !== "..",
	);
}

export interface CodingPushMessage {
	title: string;
	body: string;
	url: string;
	conversationId: string;
	tag: string;
}

/**
 * Private push payload for a coding approval. Never carries titles, prompts,
 * commands, arguments, or repository content in the visible notification text.
 */
export function codingApprovalPushPayload(
	target:
		| { proposalId: string }
		| { interactionId: string }
		| { approvalId: string },
): CodingPushMessage {
	if ("interactionId" in target) {
		return {
			title: "Approval needed",
			body: "A coding approval is waiting for you in Tedix.",
			url: `/work/interactions/${target.interactionId}`,
			conversationId: `work-interaction:${target.interactionId}`,
			tag: `work-interaction:${target.interactionId}`,
		};
	}
	if ("proposalId" in target) {
		return {
			title: "Approval needed",
			body: "A decision is waiting for you in Tedix.",
			url: `/work?tab=needs-you&type=approvals&proposal=${encodeURIComponent(target.proposalId)}`,
			conversationId: `work-approval:${target.proposalId}`,
			tag: `work-approval:${target.proposalId}`,
		};
	}
	return {
		title: "Approval needed",
		body: "A decision is waiting for you in Tedix.",
		url: `/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(target.approvalId)}`,
		conversationId: `work-approval:${target.approvalId}`,
		tag: `work-approval:${target.approvalId}`,
	};
}

/**
 * Private push payload for a coding question. Never carries the question text
 * or Work Item title.
 */
export function codingQuestionPushPayload(
	target: { interactionId: string } | { workItemId: string; attemptId: string },
): CodingPushMessage {
	if ("interactionId" in target) {
		return {
			title: "Your input is needed",
			body: "Open Tedix to answer a coding question.",
			url: `/work/interactions/${target.interactionId}`,
			conversationId: `work-interaction:${target.interactionId}`,
			tag: `work-interaction:${target.interactionId}`,
		};
	}
	return {
		title: "Your input is needed",
		body: "Open Tedix to answer a question on this run.",
		url: `/work/items/${target.workItemId}?attempt=${encodeURIComponent(target.attemptId)}`,
		conversationId: `work-item:${target.workItemId}`,
		tag: `work-attempt-question:${target.workItemId}:${target.attemptId}`,
	};
}

/**
 * Private push payload for a changed file on an Attempt. Never carries file
 * contents, diffs, file paths, or Work Item titles in visible notification text.
 */
export function codingChangedFilePushPayload(input: {
	workItemId: string;
	attemptId: string;
	filePath?: string;
}): CodingPushMessage {
	const fileParam =
		input.filePath && isSafeAttemptFilePath(input.filePath)
			? `&file=${encodeURIComponent(input.filePath)}`
			: "";
	return {
		title: "Changes ready to review",
		body: "Open Tedix to review a changed file on this run.",
		url: `/work/items/${input.workItemId}?attempt=${encodeURIComponent(input.attemptId)}${fileParam}`,
		conversationId: `work-item:${input.workItemId}`,
		tag: `work-attempt-file:${input.workItemId}:${input.attemptId}`,
	};
}

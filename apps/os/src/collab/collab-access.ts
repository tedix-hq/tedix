/**
 * The per-socket state a collaboration room keeps across hibernation, and the
 * parsers that read it back. Everything here is validated on the way in: an
 * attachment or access header that does not match its shape reads as absent.
 */
import {
	RepositoryCandidateDescriptorSchema,
	type RepositoryCandidateDescriptor,
} from "@tedix/api-contract/schemas/repository-candidate";
import type { CountedStorage } from "@tedix/api-contract/utils/billing-read-counts";
import type { OtAuthorityStorage } from "./ot/ot-authority-types";
import {
	type CollabVerifiedIdentity,
	parseCollabVerifiedIdentity,
} from "./presence";

export interface CollabSocket {
	send(data: ArrayBuffer | Uint8Array | string): void;
	close(code?: number, reason?: string): void;
	serializeAttachment(value: unknown): void;
	deserializeAttachment(): unknown;
}

/** OT storage plus durable access-check alarms. */
export type CollabStorage = OtAuthorityStorage & {
	getAlarm?(): Promise<number | null>;
	setAlarm?(at: number): Promise<void>;
	/** The Durable Object's own stores, read only by the operator count. */
	sql?: CountedStorage["sql"];
	kv?: CountedStorage["kv"];
};

export interface CollabRoomState {
	readonly storage: CollabStorage;
	acceptWebSocket(ws: CollabSocket): void;
	getWebSockets(): CollabSocket[];
}

/**
 * What survives hibernation per socket: the peer id its presence is filed
 * under, and the Worker-verified identity every frame from it is attributed to.
 * The identity must be durable — a wake must not have to re-derive a principal
 * it can no longer authenticate, and it is what `sanitizeCollabPresenceState`
 * overwrites `user` with on every presence frame.
 */
export interface DocumentRoomScope {
	organizationId: string;
	outputId: string;
}

export interface TaskRoomScope {
	organizationId: string;
	workItemId: string;
}

export interface SocketAttachment {
	peerId: number;
	identity: CollabVerifiedIdentity | null;
	repositoryAccess?: {
		descriptor: RepositoryCandidateDescriptor;
		userId: string;
	};
	access?: {
		workspaceId: string;
		userId: string;
		role?: "use" | "build";
		suggestionAuthorName?: string;
		document?: DocumentRoomScope;
		task?: TaskRoomScope;
		appDraft?: { gadgetId: string; proposalId: string; baseRevisionId: string };
	};
	/** Files this socket follows live; see `CollabRoomContext.live`. */
	live?: string[];
	/** When this tab last said something, to about half a minute. */
	heardAt?: number;
}

export function parseAccess(value: unknown): SocketAttachment["access"] {
	if (typeof value !== "object" || value === null) return undefined;
	const scope = value as Record<string, unknown>;
	if (
		scope.appDraft !== undefined &&
		(typeof scope.appDraft !== "object" || scope.appDraft === null)
	)
		return undefined;
	const document = scope.document as Partial<DocumentRoomScope> | undefined;
	const task = scope.task as Partial<TaskRoomScope> | undefined;
	if (
		scope.task !== undefined &&
		(!task ||
			typeof task.organizationId !== "string" ||
			typeof task.workItemId !== "string" ||
			scope.document !== undefined ||
			scope.appDraft !== undefined)
	)
		return undefined;
	if (
		scope.document !== undefined &&
		(!document ||
			typeof document.organizationId !== "string" ||
			typeof document.outputId !== "string" ||
			scope.appDraft !== undefined)
	)
		return undefined;
	const appDraft = scope.appDraft as Record<string, unknown> | undefined;
	const name =
		typeof scope.suggestionAuthorName === "string"
			? scope.suggestionAuthorName.trim()
			: "";
	if (
		appDraft &&
		(typeof appDraft.gadgetId !== "string" ||
			typeof appDraft.proposalId !== "string" ||
			typeof appDraft.baseRevisionId !== "string")
	)
		return undefined;
	return typeof scope.workspaceId === "string" &&
		scope.workspaceId.length > 0 &&
		typeof scope.userId === "string" &&
		scope.userId.length > 0
		? {
				workspaceId: scope.workspaceId,
				userId: scope.userId,
				role: scope.role === "use" ? "use" : "build",
				...(task && {
					task: {
						organizationId: task.organizationId!,
						workItemId: task.workItemId!,
					},
				}),
				...(document && {
					document: {
						organizationId: document.organizationId!,
						outputId: document.outputId!,
					},
				}),
				...(name && !name.includes("@") ? { suggestionAuthorName: name } : {}),
				...(appDraft
					? {
							appDraft: {
								gadgetId: appDraft.gadgetId as string,
								proposalId: appDraft.proposalId as string,
								baseRevisionId: appDraft.baseRevisionId as string,
							},
						}
					: {}),
			}
		: undefined;
}

export function parseRepositoryAccess(
	value: unknown,
): SocketAttachment["repositoryAccess"] {
	if (!value || typeof value !== "object") return undefined;
	const input = value as Record<string, unknown>;
	const descriptor = RepositoryCandidateDescriptorSchema.safeParse(
		input.descriptor,
	);
	return descriptor.success &&
		typeof input.userId === "string" &&
		input.userId.length > 0
		? { descriptor: descriptor.data, userId: input.userId }
		: undefined;
}

export function readAttachment(ws: CollabSocket): SocketAttachment {
	try {
		const value = ws.deserializeAttachment();
		if (typeof value === "object" && value !== null) {
			const attachment = value as Record<string, unknown>;
			return {
				peerId:
					Number.isSafeInteger(attachment.peerId) &&
					(attachment.peerId as number) >= 0
						? (attachment.peerId as number)
						: 0,
				identity: parseCollabVerifiedIdentity(attachment.identity),
				access: parseAccess(attachment.access),
				repositoryAccess: parseRepositoryAccess(attachment.repositoryAccess),
				...(Number.isSafeInteger(attachment.heardAt)
					? { heardAt: attachment.heardAt as number }
					: {}),
				...(Array.isArray(attachment.live)
					? {
							live: attachment.live.filter(
								(id): id is string => typeof id === "string",
							),
						}
					: {}),
			};
		}
	} catch {
		// A socket without an attachment yet; fall through to the empty shape.
	}
	return { peerId: 0, identity: null };
}

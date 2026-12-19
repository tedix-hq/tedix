import { asRecord } from "@tedix/api-contract/utils/is-record";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { AudioAttachment } from "@tedix/voice/stt";
import type { SessionMessage } from "agents/sessions";
import type {
	AcpConnection,
	AcpIdentity,
	NativeAcpHost,
	NativeAcpTurnInput,
} from "./acp-connection";

const MAX_CHAT_ATTACHMENTS = 8;

export async function admitAcpChatRequest(
	host: Pick<NativeAcpHost, "identity" | "storage">,
	connection: AcpConnection,
	requestId: string,
	rawBody: string | undefined,
): Promise<NativeAcpTurnInput> {
	const body: unknown = JSON.parse(rawBody ?? "{}");
	const input = asRecord(body);
	if (!input || !Array.isArray(input.messages))
		throw new Error("ACP request requires messages");
	const messages = input.messages
		.map(asRecord)
		.filter((message): message is Record<string, unknown> => message !== null);
	const user = messages
		.slice()
		.reverse()
		.find((message) => message.role === "user");
	if (!user || typeof user.id !== "string" || !Array.isArray(user.parts))
		throw new Error("ACP input requires an exact user-message id");
	const parts = user.parts
		.map(asRecord)
		.filter((part): part is Record<string, unknown> => part !== null);
	const attachments: AudioAttachment[] = [];
	for (const part of parts) {
		if (part.type === "text") continue;
		if (
			part.type !== "file" ||
			typeof part.url !== "string" ||
			typeof part.mediaType !== "string"
		)
			throw new Error("Unsupported ACP user input part");
		const data = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(part.url);
		if (!data || data[1] !== part.mediaType || !data[2])
			throw new Error("ACP file input requires matching base64 data URL");
		attachments.push({
			content: data[2],
			mimeType: part.mediaType,
			fileName:
				typeof part.filename === "string" ? part.filename : "attachment",
			type: part.mediaType.startsWith("image/")
				? "image"
				: part.mediaType.startsWith("audio/")
					? "audio"
					: "file",
		});
	}
	if (attachments.length > MAX_CHAT_ATTACHMENTS)
		throw new Error("ACP attachment count exceeded");
	const text = parts
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("");
	const sessionKey =
		typeof input.sessionKey === "string" && input.sessionKey.trim()
			? input.sessionKey
			: DEFAULT_SESSION_KEY;
	const identity = await host.storage.get<AcpIdentity>(
		`pi:acp:identity:${connection.id}`,
	);
	if (
		!identity?.subject ||
		identity.orgId !== host.identity().orgId ||
		identity.tediId !== host.identity().tediId
	)
		throw new Error("Authenticated ACP connection identity required");
	const messengerMetadata = {
		source: "acp",
		subject: identity.subject,
		orgId: identity.orgId,
		tediId: identity.tediId,
	};
	const originalUiMessage: SessionMessage = {
		id: user.id,
		role: "user",
		parts: parts.map((part) =>
			part.type === "text"
				? {
						type: "text",
						text: typeof part.text === "string" ? part.text : "",
					}
				: {
						type: "file",
						url: String(part.url),
						mediaType: String(part.mediaType),
						...(typeof part.filename === "string"
							? { filename: part.filename }
							: {}),
					},
		),
	};
	if (
		input.clientTools !== undefined &&
		(!Array.isArray(input.clientTools) || input.clientTools.length !== 0)
	)
		throw new Error("This runtime exposes server-resolved tools only");
	const trigger =
		input.trigger === "regenerate-message"
			? "regenerate-message"
			: "submit-message";
	const operationId = `tedix:acp:${trigger}:${requestId}:${user.id}`;
	const attachmentFingerprints = await Promise.all(
		attachments.map(async (attachment) => {
			const digest = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(attachment.content),
			);
			return {
				type: attachment.type,
				mimeType: attachment.mimeType,
				fileName: attachment.fileName,
				sha256: Array.from(new Uint8Array(digest), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join(""),
			};
		}),
	);
	const claim = {
		sessionKey,
		userId: user.id,
		text,
		attachmentFingerprints,
		trigger,
		operationId,
	};
	const claimKey = `pi:acp:request:${encodeURIComponent(identity.subject)}:${encodeURIComponent(requestId)}`;
	const priorClaim = await host.storage.get<typeof claim>(claimKey);
	if (priorClaim && JSON.stringify(priorClaim) !== JSON.stringify(claim))
		throw new Error("ACP request id was reused with different immutable input");
	const userClaimKey = `pi:acp:user:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}:${encodeURIComponent(user.id)}`;
	let regenerationOf: string | undefined;
	if (trigger === "regenerate-message") {
		const original = await host.storage.get<{
			text: string;
			attachmentFingerprints: typeof attachmentFingerprints;
			operationId?: string;
		}>(userClaimKey);
		if (original) {
			if (
				original.text !== text ||
				JSON.stringify(original.attachmentFingerprints) !==
					JSON.stringify(attachmentFingerprints)
			)
				throw new Error("Regeneration cannot alter original user input");
			regenerationOf = original.operationId;
			if (!regenerationOf)
				throw new Error("Regeneration has no owned native operation");
		} else {
			throw new Error(
				"Regeneration requires a server-owned native user operation",
			);
		}
	} else {
		const existing = await host.storage.get<{
			text: string;
			attachmentFingerprints: typeof attachmentFingerprints;
		}>(userClaimKey);
		if (
			existing &&
			(existing.text !== text ||
				JSON.stringify(existing.attachmentFingerprints) !==
					JSON.stringify(attachmentFingerprints))
		)
			throw new Error("ACP user id reused with different immutable input");
		if (!existing)
			await host.storage.put(userClaimKey, {
				text,
				attachmentFingerprints,
				operationId,
			});
	}
	if (!priorClaim) await host.storage.put(claimKey, claim);
	await host.storage.put({
		[`pi:acp:${connection.id}:${requestId}`]: {
			sessionKey,
			clientRequestId: operationId,
		},
		[`pi:acp:active:${connection.id}`]: {
			sessionKey,
			clientRequestId: operationId,
		},
		[`pi:acp:session:${connection.id}`]: sessionKey,
		[`pi:acp:owned:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}`]:
			{ sessionKey, clientRequestId: operationId, requestId },
	});
	return {
		sessionKey,
		text,
		actingUserId: identity.actingUserId,
		messengerMetadata,
		originalUiMessage,
		regenerationOf,
		attachments: attachments.length ? attachments : undefined,
		clientRequestId: operationId,
		durableSubmissionId: operationId,
	};
}

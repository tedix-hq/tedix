import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { joinToolAddress } from "@tedix/mcp-shared/tool-address";
import {
	boundMcpResponse,
	ResponseTooLargeError,
} from "@tedix/mcp-shared/bounded-mcp-response";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";
import type { ConnectionCredentialReceipt } from "./types";

import { ExternalRequestInputError } from "./handler-external-request";
import type { ExternalTransportTarget } from "./external-transport-target";

// Gmail RFC 5322 encoding transform — supports send, reply, reply_all, forward.
// For reply/reply_all/forward: auto-resolves To, Subject, threadId, In-Reply-To,
// and References by fetching the original message when params.messageId is set.
export async function executeGmailRfc2822(
	{ endpoint, params, headers }: ExternalTransportTarget,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	method: string,
	signal: AbortSignal,
	timer: ReturnType<typeof setTimeout>,
	credentialReceipt: ConnectionCredentialReceipt | undefined,
): Promise<RpcToolResult> {
	const isDraft = Boolean(params.draft);
	const isHtml = Boolean(params.html);
	const inputMessageId = params.messageId ? String(params.messageId) : null;
	const authHeader = headers.Authorization ?? "";

	let toAddr = String(params.to ?? "");
	let ccAddr = params.cc ? String(params.cc) : null;
	const bcc = params.bcc ? String(params.bcc) : null;
	const fromAddr = params.from ? String(params.from) : null;
	let subject = String(params.subject ?? "");
	for (const [field, value] of Object.entries({
		to: toAddr,
		cc: ccAddr,
		bcc,
		from: fromAddr,
		subject,
	})) {
		if (value !== null && /[\r\n]/.test(value)) {
			throw new ExternalRequestInputError(
				`Gmail "${field}" must not contain line breaks.`,
			);
		}
	}

	let inReplyTo: string | null = null;
	let references: string | null = null;
	let threadId = params.threadId ? String(params.threadId) : null;

	let lookupFailure: string | null = null;

	if (inputMessageId) {
		// Fetch original message metadata to auto-populate reply headers
		try {
			const metadataResp = await globalThis.fetch(
				`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(inputMessageId)}?format=metadata&metadataHeaders=From,To,Cc,Subject,Message-ID,References,Reply-To`,
				{
					headers: { Authorization: authHeader },
					signal,
				},
			);
			if (metadataResp.ok) {
				const msgData = (await (
					await boundMcpResponse(metadataResp)
				).json()) as {
					threadId?: string;
					payload?: { headers?: Array<{ name: string; value: string }> };
				};
				// Normalize headers to lowercase map
				const hdrs: Record<string, string> = {};
				for (const h of msgData.payload?.headers ?? []) {
					hdrs[h.name.toLowerCase()] = h.value;
				}

				// Thread ID
				if (!threadId && msgData.threadId) threadId = msgData.threadId;

				// Reply target: prefer Reply-To, fall back to From
				if (!toAddr) toAddr = hdrs["reply-to"] ?? hdrs.from ?? "";

				// Subject: add Re: prefix if not already present
				if (!subject && hdrs.subject) {
					const orig = hdrs.subject;
					subject = /^re:\s/i.test(orig) ? orig : `Re: ${orig}`;
				}

				// In-Reply-To + References chain
				const origMsgId = hdrs["message-id"] ?? "";
				if (origMsgId) {
					inReplyTo = origMsgId;
					const origRefs = hdrs.references ?? "";
					references = origRefs ? `${origRefs} ${origMsgId}` : origMsgId;
				}

				// gmail_reply_all: include original To + Cc in recipient list
				if (ctx.toolId === "gmail_reply_all") {
					const origTo = hdrs.to ?? "";
					const origCc = hdrs.cc ?? "";
					const combined = [toAddr, origTo, origCc, ccAddr]
						.filter(Boolean)
						.join(", ");
					// Deduplicate by lowercased address
					const seen = new Set<string>();
					const deduped = combined.split(/,\s*/).filter((addr) => {
						const norm = addr.trim().toLowerCase();
						if (!norm || seen.has(norm)) return false;
						seen.add(norm);
						return true;
					});
					toAddr = deduped.join(", ");
					ccAddr = null; // merged into To
				}
			} else {
				lookupFailure = `original message lookup failed with status ${metadataResp.status}`;
			}
		} catch (error) {
			if (error instanceof ResponseTooLargeError) throw error;
			lookupFailure = `original message lookup failed: ${
				error instanceof Error ? error.message : String(error)
			}`;
		}
		if (lookupFailure) {
			console.warn(
				`[external-handler] ${ctx.toolId} ${lookupFailure}; ${
					toAddr
						? "sending without threading headers"
						: "refusing to send without a recipient"
				}`,
			);
			if (!toAddr) {
				clearTimeout(timer);
				return {
					data: {
						error: `Could not ${isDraft ? "save the draft" : "send the reply"}: ${lookupFailure}, and no "to" was given. Nothing was sent to Gmail.`,
					},
					status: 502,
				};
			}
		}
	}

	const body = String(params.body ?? "");

	const lines: string[] = [
		...(fromAddr ? [`From: ${fromAddr}`] : []),
		`To: ${toAddr}`,
		`Subject: ${subject}`,
		`MIME-Version: 1.0`,
		`Content-Type: ${isHtml ? "text/html" : "text/plain"}; charset=UTF-8`,
	];
	if (ccAddr) lines.push(`Cc: ${ccAddr}`);
	if (bcc) lines.push(`Bcc: ${bcc}`);
	if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
	if (references) lines.push(`References: ${references}`);
	lines.push("", body);

	const raw = btoa(unescape(encodeURIComponent(lines.join("\r\n"))))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

	let gmailUrl: string;
	let gmailBody: string;
	if (method === "PUT" && endpoint.includes("/drafts/")) {
		gmailUrl = joinToolAddress(config.baseUrl ?? "", endpoint);
		gmailBody = JSON.stringify({
			message: { raw, ...(threadId ? { threadId } : {}) },
		});
	} else if (isDraft) {
		gmailUrl = joinToolAddress(
			config.baseUrl ?? "",
			"gmail/v1/users/me/drafts",
		);
		gmailBody = JSON.stringify({
			message: { raw, ...(threadId ? { threadId } : {}) },
		});
	} else {
		gmailUrl = joinToolAddress(
			config.baseUrl ?? "",
			"gmail/v1/users/me/messages/send",
		);
		gmailBody = JSON.stringify({ raw, ...(threadId ? { threadId } : {}) });
	}

	const resp = await globalThis
		.fetch(gmailUrl, {
			method:
				method === "PUT" && endpoint.includes("/drafts/") ? "PUT" : "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: gmailBody,
			signal,
		})
		.then((response) => boundMcpResponse(response));
	const respData = await resp.json().catch((error: unknown) => {
		if (error instanceof ResponseTooLargeError) throw error;
		return {};
	});
	const providerMessageId =
		ctx.toolId === "gmail_send" &&
		!isDraft &&
		resp.ok &&
		respData !== null &&
		typeof respData === "object" &&
		!Array.isArray(respData) &&
		typeof (respData as Record<string, unknown>).id === "string" &&
		/^[A-Za-z0-9_-]{1,128}$/.test(
			(respData as Record<string, unknown>).id as string,
		)
			? ((respData as Record<string, unknown>).id as string)
			: null;
	return {
		data: respData,
		status: resp.status,
		...(credentialReceipt ? { credentialReceipt } : {}),
		...(providerMessageId
			? { providerConfirmation: `gmail-message:${providerMessageId}` }
			: {}),
	};
}

// Gmail draft send — POSTs {id} in body alongside path param.
// The drafts.send endpoint requires Content-Type: application/json
// with {"id": draftId} in the body; pure path-param POST returns 404.
export async function executeGmailDraftSend(
	{ params, headers }: ExternalTransportTarget,
	config: ToolConfig,
	signal: AbortSignal,
	timer: ReturnType<typeof setTimeout>,
	credentialReceipt: ConnectionCredentialReceipt | undefined,
): Promise<RpcToolResult> {
	// Gmail drafts.send: POST to /gmail/v1/users/me/drafts/send with {"id": draftId} body.
	// The Discovery spec has no path param — id goes in body only.
	const draftId = String(params.id ?? "");
	if (!draftId) {
		clearTimeout(timer);
		return {
			data: { error: "Missing required parameter: id" },
			status: 400,
		};
	}
	const sendUrl = joinToolAddress(
		config.baseUrl ?? "",
		"gmail/v1/users/me/drafts/send",
	);
	const sendResp = await globalThis
		.fetch(sendUrl, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ id: draftId }),
			signal,
		})
		.then((response) => boundMcpResponse(response));
	const sendStatus = sendResp.status;
	const sendContentType = sendResp.headers.get("content-type") ?? "";
	let sendData: unknown;
	if (sendContentType.includes("application/json")) {
		sendData = await sendResp.json().catch((error: unknown) => {
			if (error instanceof ResponseTooLargeError) throw error;
			return {};
		});
	} else {
		// Return status + raw text snippet for debugging non-JSON responses
		const text = await sendResp.text().catch((error: unknown) => {
			if (error instanceof ResponseTooLargeError) throw error;
			return "";
		});
		sendData = {
			error: `HTTP ${sendStatus}`,
			contentType: sendContentType,
			snippet: text.slice(0, 300),
		};
	}
	return {
		data: sendData,
		status: sendStatus,
		...(credentialReceipt ? { credentialReceipt } : {}),
	};
}

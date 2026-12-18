import { callRpc } from "@tedix/api-client/internal";
import type { TediMessage } from "@tedix/api-contract/schemas/cognitive-runtime";
import { type ReadMessagesOutput } from "@tedix/api-contract/schemas/cognitive-runtime-inputs";
import { DescopeAccessKeyExchange } from "@tedix/auth/access-key-exchange";
import type { TediSessionDurableState } from "@tedix/tedi-session/session-harness";
import {
	ledgerReadToDurableState,
	type LedgerConversationRead,
} from "./compaction-ledger";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { loadTediSecrets } from "./platform-client-factory";

/** Keep canonical outcome evidence when exposing the simpler MCP transcript. */
export function ledgerMessageForRead(message: TediMessage) {
	const ts = Date.parse(message.createdAt) || Date.now();
	return {
		role: message.role,
		content: message.content,
		text: message.content,
		ts,
		timestamp: ts,
		...(message.runId ? { runId: message.runId } : {}),
		status: message.status,
		...(typeof message.metadata?.error === "string"
			? { error: message.metadata.error.slice(0, 2000) }
			: {}),
	};
}

interface LedgerReaderExchange {
	descopeAccessKey: string;
	exchange: DescopeAccessKeyExchange;
}

// Module scope is per isolate, not per DO. Key by tedi so one tedi's JWT can
// never be replayed with another tedi's identity header.
const readerExchanges = new Map<string, LedgerReaderExchange>();

async function getReaderJwt(
	env: Cloudflare.Env,
	tediId: string,
): Promise<string | null> {
	if (!env.DESCOPE_PROJECT_ID) return null;
	const { descopeAccessKey } = await loadTediSecrets(env, tediId);
	let reader = readerExchanges.get(tediId);
	if (!reader || reader.descopeAccessKey !== descopeAccessKey) {
		reader = {
			descopeAccessKey,
			exchange: new DescopeAccessKeyExchange({
				descopeAccessKey,
				descopeProjectId: env.DESCOPE_PROJECT_ID,
				descopeBaseUrl: env.DESCOPE_BASE_URL || "https://auth.tedix.dev",
			}),
		};
		readerExchanges.set(tediId, reader);
	}
	return reader.exchange.getToken();
}

/**
 * Read durable ledger messages for one conversation.
 * Returns null if the call fails (caller falls back to DO state). A successful
 * empty transcript still carries the typed nullable compaction field.
 */
export async function readLedgerConversation(opts: {
	env: Cloudflare.Env;
	tediId: string;
	conversationId: string;
	limit?: number;
}): Promise<LedgerConversationRead | null> {
	if (!opts.env.API_URL) return null;
	try {
		const jwt = await getReaderJwt(opts.env, opts.tediId);
		if (!jwt) return null;
		const data = await callRpc<ReadMessagesOutput>(
			"cognitiveRuntime/readMessages",
			{
				tediId: opts.tediId,
				conversationId: opts.conversationId,
				limit: opts.limit ?? 50,
			},
			{
				apiUrl: opts.env.API_URL,
				headers: {
					Accept: "application/json",
					"Accept-Encoding": "identity",
					Authorization: `Bearer ${jwt}`,
					"X-Tedix-Tedi-Id": opts.tediId,
				},
			},
		);
		return {
			messages: data.messages,
			compaction: data.compaction,
		};
	} catch (err) {
		console.warn("[isolate-ledger-mirror] readMessages error", {
			exception: exceptionTopology(err),
		});
		return null;
	}
}

/** One-RPC canonical D1 read mapped into the body-neutral session port. */
export async function readDurableLedgerState(opts: {
	env: Cloudflare.Env;
	tediId: string;
	conversationId: string;
	sessionKey: string;
	limit?: number;
}): Promise<TediSessionDurableState> {
	return ledgerReadToDurableState(
		opts.sessionKey,
		await readLedgerConversation(opts),
	);
}

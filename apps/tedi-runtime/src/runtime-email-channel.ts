import { coreQueryDb } from "@tedix/db/core-store/scope";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import type { AgentEmail } from "agents/email";
import { jsonSchema, tool } from "ai";
import { tedixMcpAITools } from "./mcp-ai-tools";
import type { RecentTurn } from "./bridge-turn-input";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { parseInboundEmailMime } from "./email-mime-parser";
import { recordEmailRuntimeOutcome } from "./email-outcome-receipt";
import {
	AUTO_SUBMITTED_HEADER,
	AUTO_SUBMITTED_VALUE,
} from "./email-sender-policy";
import {
	emailTurnMemoryEffects,
	emailTurnSystemAddendum,
	type InboundEmailTrust,
	inboundEmailTrust,
	selectEmailTurnTools,
} from "./email-turn-tools";
import { CODE_MODE_BATCHING_NOTE } from "./facet-turn-context";
import { buildRunId } from "./ledger-turn-identity";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { ActiveTurnBinding } from "./runtime-state";
import { WORKSPACE_TOOLS_NOTE } from "./runtime-tool-guidance";
import type { FacetTurnUsage } from "./step-telemetry";
import { createWebSearchAiTools } from "./web-search-tool";

export interface InboundEmailPayload {
	tediId: string;
	orgId: string;
	from: string;
	to: string;
	subject: string;
	textBody: string;
	htmlBody?: string;
	threadId: string;
	messageId: string;
	inReplyTo?: string;
	references?: string[];
	receivedAt?: string;
}

/** Bare address from `Name <a@b>` or `a@b`. */
function emailAddressOf(value: string): string {
	const angle = /<([^<>]+)>\s*$/.exec(value);
	return (angle?.[1] ?? value).trim();
}

/**
 * Synthetic tool spec for the email-turn `reply_to_email` tool. Injected by
 * {@link AgentTediDO.completeEmailTurn} alongside the aggregator's MCP tools
 * and scoped to email turns. The handler replies from the tedi's address
 * so the next message routes through that mailbox.
 */
function buildReplyToEmailToolSpec() {
	return {
		type: "function" as const,
		function: {
			name: "reply_to_email",
			description:
				"Reply in-thread to the inbound email that triggered this turn. " +
				"Prefer this over `email_send` for in-thread replies.",
			parameters: {
				type: "object",
				properties: {
					text: {
						type: "string",
						description: "Reply body (plain text).",
					},
					subject: {
						type: "string",
						description:
							"Optional reply subject. Defaults to `Re: <original subject>`.",
					},
				},
				required: ["text"],
				additionalProperties: false,
			},
		},
	};
}

export const runtimeEmailChannel = {
	/**
	 * Agents SDK inbound email callback. Fires when `routeAgentEmail()` (called
	 * in email-ingress.ts) resolves a `{slug}@tedix.tech` recipient to this DO
	 * instance. The flow mirrors a chat turn — system prompt + recent turns +
	 * the email body — but channel-tagged so the ledger conversation stays
	 * distinct from Tedix OS chat:
	 *
	 *   conversationId = `email:{threadId}`
	 *
	 * Threading IDs come from the parsed message headers (Message-Id /
	 * In-Reply-To / References). The Agents SDK doesn't pass tediId/orgId so
	 * we hydrate identity via `this.state` and `this.name` (the slug-derived
	 * DO name).
	 *
	 * Persists via:
	 *   - {@link mirrorTurnToLedger} → tedi_runtime_events (channel-tagged)
	 *   - {@link onBridgeTurn} → brain + rationale + artifact bridges
	 *   - {@link enqueueDailyLogPair} → daily-log CF Artifacts repo
	 *
	 * Fail-soft: any failure logs but does not throw — the durable mailbox row
	 * is already persisted by apps/api's tediEmail/inboundEmail handler before
	 * we get here, so this handler is best-effort for the agent reply path.
	 */
	async onEmail(this: RuntimeChannelsHost, email: AgentEmail): Promise<void> {
		const outcomeStartedAt = Date.now();
		await this.ensureIdentity({
			slug: this.state.slug || this.name || undefined,
		});
		// Parse the raw email body into structured text/html via postal-mime —
		// matches the example-email-agent reference. The SDK gives us from/to/
		// headers eagerly, but body content + Message-Id headers come from the
		// parsed MIME tree.
		const raw = await email.getRaw();
		const parsedMime = await parseInboundEmailMime(raw);
		const subject =
			parsedMime.subject?.trim() ||
			email.headers.get("subject") ||
			"(no subject)";
		const textBody = parsedMime.text?.trim() || "";
		const messageIdHeader = email.headers.get("message-id");
		const messageId =
			parsedMime.messageId || messageIdHeader || crypto.randomUUID();
		const inReplyTo = email.headers.get("in-reply-to") || undefined;
		const referencesHeader = email.headers.get("references") || "";
		const references = referencesHeader
			.split(/\s+/)
			.map((s) => s.trim())
			.filter(Boolean);
		// Thread correlation: prefer In-Reply-To (root of the conversation),
		// then the first References entry, then our own Message-Id (kicks off
		// a new thread). Matches the threadId apps/api computes for the
		// durable mailbox row.
		const threadId = inReplyTo || references[0] || messageId;

		const payload: InboundEmailPayload = {
			tediId: this.state.tediId,
			orgId: this.state.orgId,
			from: email.from,
			to: email.to,
			subject,
			textBody,
			htmlBody:
				typeof parsedMime.html === "string" ? parsedMime.html : undefined,
			threadId,
			messageId,
			inReplyTo,
			references,
			receivedAt: new Date().toISOString(),
		};

		// Thread headers are sender-written, so an unverified sender must never
		// select the conversation a verified correspondent's turns live on: its
		// turn runs on its own untrusted session for that thread, never hydrating
		// or appending to the trusted one. Decided here from the ingress stamp.
		const trust = inboundEmailTrust(email.headers);
		const sessionKey =
			trust === "trusted"
				? `email:${payload.threadId}`
				: `email:untrusted:${payload.threadId}`;
		const channelPreamble = [
			"[INBOUND EMAIL]",
			`From: ${payload.from}`,
			`To: ${payload.to}`,
			`Subject: ${payload.subject}`,
			`Thread-ID: ${payload.threadId}`,
			`Message-ID: ${payload.messageId}`,
			payload.inReplyTo ? `In-Reply-To: ${payload.inReplyTo}` : null,
			"---",
			payload.textBody,
			"[/INBOUND EMAIL]",
		]
			.filter(Boolean)
			.join("\n");

		const emailSystemAddendum = [
			"",
			"",
			"## Email Channel",
			`You are receiving this turn via the email channel (thread ${payload.threadId}).`,
			`Sender: ${payload.from}. Subject: ${payload.subject}.`,
			"To reply in-thread, call the `reply_to_email` tool with your reply text.",
			"This is the preferred reply path — it preserves the original thread for the",
			"sender and signs the outbound headers so their next message routes back to",
			"this exact agent instance.",
			"If you need to send an unrelated outbound email (different recipient, new",
			"thread), use `email_send` from the aggregator namespace instead.",
			"If no reply is required (notification, FYI, automated bounce, etc.), respond",
			"with a short acknowledgement only — passive receive is OK and you do not need",
			"to invoke any tool.",
		].join("\n");

		const userTurn: RecentTurn = {
			role: "user",
			content: channelPreamble,
			sessionKey,
			ts: Date.now(),
		};
		// Stage 3: key the email user turn on the deterministic `{runId}:0`. The
		// turnKey is the inbound MIME Message-ID (stable across redelivery), so a
		// re-delivered email dedups to the same runId and the user/assistant pair
		// shares it. `sanitizeTurnKey` strips the angle brackets in `buildRunId`.
		const emailRunId = buildRunId(this.state.tediId, messageId, "chat");
		await this.sessionHarness.appendTurn(
			sessionKey,
			userTurn,
			deriveIdempotencyKey(emailRunId, "user"),
		);

		// We need the email-channel system addendum on this turn only, so we
		// temporarily compose a system prompt without persisting it. Mirrors the
		// MCP runtime augmentation pattern shared by the chat paths.
		const baseSystemPrompt = this.state.systemPrompt;
		const augmentedSystem = `${baseSystemPrompt}${emailSystemAddendum}${emailTurnSystemAddendum(trust)}`;

		// The turn runs on the email conversation's own
		// ConversationFacet, which owns its history; the inbound body is
		// wrapped as untrusted for the MODEL only — harness/ledger keep the raw
		// preamble appended above, matching the MCP path's guard convention.
		let result: Awaited<ReturnType<typeof this.completeEmailTurn>>;
		try {
			result = await this.completeEmailTurn({
				guardedUserText: wrapUntrustedInput(channelPreamble, "email"),
				inboundEmail: email,
				payload,
				runId: emailRunId,
				sessionKey,
				system: augmentedSystem,
				trust,
				userTs: userTurn.ts,
			});
		} catch (error) {
			this.ctx.waitUntil(
				recordEmailRuntimeOutcome(this.env, {
					tediId: this.state.tediId,
					messageIdHeader,
					runId: emailRunId,
					result: "failed",
					elapsedMs: Date.now() - outcomeStartedAt,
					replied: null,
				}),
			);
			throw error;
		}
		const assistantTurn: RecentTurn = {
			role: "assistant",
			content: result.text,
			sessionKey,
			ts: Date.now(),
		};
		await this.sessionHarness.appendTurn(
			sessionKey,
			assistantTurn,
			deriveIdempotencyKey(emailRunId, "assistant"),
		);
		this.ctx.waitUntil(
			recordEmailRuntimeOutcome(this.env, {
				tediId: this.state.tediId,
				messageIdHeader,
				runId: emailRunId,
				result: "completed",
				elapsedMs: Date.now() - outcomeStartedAt,
				replied: result.replied,
			}),
		);

		// Mirror to ledger via queue (ASAP, FIFO, retried) — same fan-out as the
		// chat path so we reuse the same dedup/idempotency story.
		void this.queue(
			"onLedgerMirror",
			{
				sessionKey,
				user: userTurn,
				assistant: assistantTurn,
				runId: emailRunId,
				origin: "chat",
				...(result.usage ? { facetUsage: result.usage } : {}),
			},
			{ retry: { maxAttempts: 5 } },
		).catch((e) => {
			logTediRuntimeFailure("tedi.runtime.email_ledger_mirror_queue_failed", e);
		});

		// Brain + rationale + artifact bridge + daily log. An untrusted sender's
		// turn is never learned from (`emailTurnMemoryEffects`); compaction is
		// session-size management only and stays on for every email.
		await this.dispatchTurnMemoryEffects({
			user: userTurn,
			assistant: assistantTurn,
			runId: emailRunId,
			origin: "chat",
			sessionKey,
			...emailTurnMemoryEffects(trust),
		});
		await this.enqueueCompaction(sessionKey);

		const replied = result.replied;
		console.log(`[isolate.email] onEmail completed replied=${replied}`);
	},

	/**
	 * Email-channel turn.
	 * The turn runs IN-BAND on the email conversation's OWN ConversationFacet
	 * via Pi's native submission task: the parent blocks here until the facet
	 * turn completes, so the `reply_to_email` tool — served PARENT-side through
	 * the per-runId proxy registry — executes while the live `AgentEmail`
	 * RpcTarget is still valid and sends the reply before
	 * `onEmail` returns. The shared-session-tree confidentiality leak is
	 * structurally impossible: the facet's session tree
	 * holds ONLY this email thread, never Tedix OS-visible history.
	 */
	async completeEmailTurn(
		this: RuntimeChannelsHost,
		input: {
			system: string;
			sessionKey: string;
			runId: string;
			inboundEmail: AgentEmail;
			payload: InboundEmailPayload;
			guardedUserText: string;
			trust: InboundEmailTrust;
			userTs: number;
		},
	): Promise<{ text: string; replied: boolean; usage?: FacetTurnUsage }> {
		// Parent-side reply closure over the live AgentEmail bridge. The facet
		// proxies `reply_to_email` back into this registry entry in-band, so the
		// bridge is alive for exactly as long as this method is on the stack.
		let replied = false;
		const runReplyToEmail = async (args: {
			text?: unknown;
			subject?: unknown;
		}): Promise<unknown> => {
			const text = typeof args.text === "string" ? args.text : "";
			if (!text.trim()) {
				throw new Error("reply_to_email: `text` is required");
			}
			const subject =
				typeof args.subject === "string" && args.subject.trim().length > 0
					? args.subject
					: undefined;
			const fromName =
				this.state.slug || this.name || this.state.tediId || "tedi";
			await this.replyToEmail(input.inboundEmail, {
				fromName,
				body: text,
				...(subject ? { subject } : {}),
				headers: { [AUTO_SUBMITTED_HEADER]: AUTO_SUBMITTED_VALUE },
			});
			replied = true;
			return {
				ok: true,
				to: input.payload.from,
				threadId: input.payload.threadId,
				subject: subject ?? `Re: ${input.payload.subject}`,
			};
		};
		const replyToolSpec = buildReplyToEmailToolSpec();
		const replyTool = tool({
			description: replyToolSpec.function.description,
			inputSchema: jsonSchema(
				replyToolSpec.function.parameters as Parameters<typeof jsonSchema>[0],
			),
			execute: async (args) =>
				runReplyToEmail(args as { text?: unknown; subject?: unknown }),
		});

		const mcpRuntime = await this.getMcpRuntime();
		const platform = await this.getPlatformClient();
		const conversationId = buildTediConversationId({
			tediRef: this.state.slug || this.state.tediId,
			sessionKey: input.sessionKey,
		});
		let turnBinding: ActiveTurnBinding | null = null;
		if (mcpRuntime && platform) {
			mcpRuntime.bindTurn({
				platform,
				conversationId,
				runId: input.runId,
				traceId: input.runId,
			});
			turnBinding = {
				platform,
				conversationId,
				runId: input.runId,
				sessionKey: input.sessionKey,
				traceId: input.runId,
			};
		}
		const computerScope = computerWorkspaceScope(input);
		// Same facet tool surface as the MCP/mesh turn plus the
		// email-only reply tool — one ToolSet composition for every facet turn
		// host, so the surfaces never drift apart again.
		const tools = selectEmailTurnTools({
			trust: input.trust,
			full: {
				...this.workspaceAiTools(computerScope, turnBinding),
				...(mcpRuntime ? tedixMcpAITools(mcpRuntime, turnBinding) : {}),
				...this.browserAiTools(computerScope, turnBinding),
				...this.skillReadTool(turnBinding),
				...this.durableCodemodeAiTools(computerScope, turnBinding),
				...this.cronAiTool(input.sessionKey),
				...this.workstationAiTool(computerScope, turnBinding),
				...this.objectStoreAiTools(turnBinding),
				...this.r2SqlAiTool(),
				...createWebSearchAiTools({
					ai: this.env.AI,
					organizationWebSearch: this.state.organizationWebSearch,
					toolPolicy: this.state.toolPolicy,
					runId: turnBinding?.runId,
					getPlatform: () => this.getPlatformClient(),
				}),
				...createPoppyAgentAiTools({
					enabled: this.state.poppyAgentEnabled,
					db: coreQueryDb(this.env),
					masterKey: this.env.SECRETS_MASTER_KEY,
					apiBaseUrl: this.env.API_URL,
					tediId: this.state.tediId,
					slug: this.state.slug,
				}),
			},
			replyTool,
		});
		const system = mcpRuntime
			? `${input.system}\n\n${mcpRuntime.getSystemInstructions()}\n\n${WORKSPACE_TOOLS_NOTE}\n\n${CODE_MODE_BATCHING_NOTE}`
			: `${input.system}\n\n${WORKSPACE_TOOLS_NOTE}\n\n${CODE_MODE_BATCHING_NOTE}`;
		// The reply goes to the inbound sender; the approval gate reads it here,
		// never from the model's arguments, to apply the trusted-recipient rule.
		this.activeEmailReplyRecipients.set(
			input.runId,
			emailAddressOf(input.payload.from),
		);
		try {
			const facetTurn = await this.runConversationFacetTurn({
				guardedUserText: input.guardedUserText,
				maxSteps: this.effectiveStepCeiling(),
				runId: input.runId,
				sessionKey: input.sessionKey,
				surface: "email",
				trigger: "email",
				system,
				tools,
				userTs: input.userTs,
			});
			if (facetTurn.turnError) {
				// Throw out of onEmail: the durable mailbox row (persisted upstream
				// before onEmail runs) keeps the email; nothing is silently dropped.
				throw new Error(facetTurn.turnError);
			}
			return {
				text: facetTurn.assistantText,
				replied,
				...(facetTurn.usage ? { usage: facetTurn.usage } : {}),
			};
		} finally {
			this.activeEmailReplyRecipients.delete(input.runId);
			try {
				mcpRuntime?.clearTurn();
			} catch {
				/* defensive */
			}
		}
	},
};

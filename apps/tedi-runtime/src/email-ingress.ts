/**
 * Tedi runtime inbound email ingress
 *
 * Inbound: Routes emails addressed to {slug}@tedix.tech to the correct tedi.
 * Messages are persisted via apps/api `tediEmail/inboundEmail` (durable mailbox
 * row), then handed to the AgentTediDO using the Agents SDK `routeAgentEmail()`
 * primitive (DO namespace binding, not a custom service-binding hop).
 *
 * Uses Cloudflare Email Routing (GA, free) on tedix.tech domain.
 */

import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { getTediEmailIngressRouteBySlug } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { routeAgentEmail } from "agents";
import { durableObjectNamespace } from "@tedix/worker-kit/durable-objects";
import { logInboundEmailPersistenceFailure } from "./email-ingress-failure-log";
import {
	createEmailHeaderReader,
	decodeMimeHeader,
	extractEmailRecipient,
	extractEmailRecipients,
	normaliseEmail,
	parseRawPart,
	parseReferences,
} from "./email-ingress-headers";
import {
	parseInboundEmail,
	type ParsedEmailAttachment,
	type ParsedInboundEmail,
} from "./email-ingress-mime";
import {
	type InboundTrust,
	parseAuthenticationResults,
	stampInboundTrustOnHeaders,
	stampInboundTrustOnRawBytes,
	isAutoSubmittedEmail,
} from "./email-sender-policy";

interface Env {
	API_SERVICE: Fetcher;
	DB: D1Database;
	TEDI_AGENT?: DurableObjectNamespace;
	TEDI_STORAGE: R2Bucket;
}

function optionalNumber(value: number): number | undefined {
	return Number.isFinite(value) ? value : undefined;
}

function trimHyphens(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && value[start] === "-") start += 1;
	while (end > start && value[end - 1] === "-") end -= 1;
	return value.slice(start, end);
}

function safeObjectSegment(value: string): string {
	return (
		trimHyphens(
			value
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9._-]+/g, "-"),
		).slice(0, 100) || "item"
	);
}

function todayPrefix(): string {
	return new Date().toISOString().slice(0, 10);
}

async function storeInboundEmailObjects(
	env: Env,
	input: {
		slug: string;
		parsed: ParsedInboundEmail;
		rawBytes: Uint8Array;
	},
): Promise<{
	rawR2Key?: string;
	htmlR2Key?: string;
	attachments: ParsedEmailAttachment[];
}> {
	const bucket = env.TEDI_STORAGE;
	if (!bucket) {
		console.warn("[Email] TEDI_STORAGE binding missing; storing metadata only");
		return { attachments: input.parsed.attachments };
	}

	const prefix = [
		"email",
		safeObjectSegment(input.slug),
		todayPrefix(),
		crypto.randomUUID(),
	].join("/");
	const rawR2Key = `${prefix}/raw.eml`;
	await bucket.put(rawR2Key, input.rawBytes, {
		httpMetadata: { contentType: "message/rfc822" },
	});

	let htmlR2Key: string | undefined;
	if (input.parsed.html) {
		htmlR2Key = `${prefix}/body.html`;
		await bucket.put(htmlR2Key, input.parsed.html, {
			httpMetadata: { contentType: "text/html; charset=utf-8" },
		});
	}

	const attachments: ParsedEmailAttachment[] = [];
	for (const [index, attachment] of input.parsed.attachmentParts.entries()) {
		const filename = attachment.filename
			? safeObjectSegment(attachment.filename)
			: `attachment-${index + 1}`;
		const r2Key = `${prefix}/attachments/${String(index + 1).padStart(3, "0")}-${filename}`;
		await bucket.put(r2Key, attachment.bytes, {
			httpMetadata: {
				contentType: attachment.contentType ?? "application/octet-stream",
			},
		});
		attachments.push({
			filename: attachment.filename,
			contentType: attachment.contentType,
			size: attachment.bytes.byteLength,
			contentId: attachment.contentId,
			disposition: attachment.disposition,
			r2Key,
		});
	}

	return { rawR2Key, htmlR2Key, attachments };
}

async function deleteInboundEmailObjects(
	env: Env,
	objects: {
		rawR2Key?: string;
		htmlR2Key?: string;
		attachments: ParsedEmailAttachment[];
	},
): Promise<void> {
	const bucket = env.TEDI_STORAGE;
	if (!bucket) return;
	const keys = [
		objects.rawR2Key,
		objects.htmlR2Key,
		...objects.attachments.map((attachment) => attachment.r2Key),
	].filter((key): key is string => Boolean(key));
	if (keys.length === 0) return;
	await bucket.delete(keys);
}

/**
 * For Agent-runtime tedis, route the email to the AgentTediDO via the SDK's
 * `routeAgentEmail()` primitive. The resolver maps `{slug}@tedix.tech →
 * { agentName: "TEDI_AGENT", agentId: <isolateAgentId|slug> }`.
 *
 * `agentName` matches the DO namespace env binding name (the SDK walks env for
 * any object exposing `idFromName`). `agentId` becomes the DO instance name
 * (`idFromName(agentId)`), which we set to the resolved tedi's
 * `isolate_agent_id` (defaults to slug). This mirrors the existing forwarding
 * path that apps/tedi-runtime's parent Worker uses for HTTP routes.
 *
 * Fail-soft: the durable mailbox row is already written by apps/api before we
 * get here, so a routing failure logs and returns rather than rejecting the
 * message (the tedi can still triage via mailbox tools).
 */
/**
 * Wrap a {@link ForwardableEmailMessage} so {@link routeAgentEmail}'s
 * internal `EmailBridge.getRaw()` can re-read the body even though we
 * already drained `message.raw` earlier in the handler (we needed the
 * bytes to MIME-parse and persist to R2 + apps/api).
 *
 * Cloudflare's `message.raw` is a single-consumer `ReadableStream` and
 * cannot be re-read. The SDK's `EmailBridge` calls `email.raw.getReader()`
 * inside `Agent._onEmail`, which throws `This ReadableStream is currently
 * locked to a reader.` when the upstream stream has already been consumed.
 *
 * The proxy delegates every field/method (from, to, setReject, forward,
 * reply) to the original message and overrides `raw`, `rawSize` and
 * `headers` with the buffered bytes stamped with the apps/api sender
 * verdict: any sender-supplied `x-tedix-inbound-trust` is stripped first, so
 * the DO reads one unforgeable value whether it uses `headers.get()` or
 * parses the MIME bytes. Reply/forward still hit the live connection.
 */
export function rawReplayableEmailMessage(
	message: ForwardableEmailMessage,
	rawBytes: Uint8Array,
	trust: InboundTrust,
): ForwardableEmailMessage {
	const stampedBytes = stampInboundTrustOnRawBytes(rawBytes, trust);
	const stampedHeaders = stampInboundTrustOnHeaders(message.headers, trust);
	// Host objects like `ForwardableEmailMessage` carry getters/methods that
	// only work when invoked with the original host object as `this`. A naive
	// Proxy with `Reflect.get(target, prop, receiver)` forwards `this = Proxy`
	// into those getters and crashes with `Illegal invocation`. Read every
	// non-`raw` property directly off the original message and re-bind methods
	// to the host object, so the SDK's downstream code (`email.headers.get`,
	// `email.setReject`, `email.forward`, `email.reply`) keeps working.
	return new Proxy(message, {
		get(target, prop) {
			if (prop === "raw") {
				return new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(stampedBytes);
						controller.close();
					},
				});
			}
			if (prop === "rawSize") return stampedBytes.byteLength;
			if (prop === "headers") return stampedHeaders;
			const value = (target as unknown as Record<string | symbol, unknown>)[
				prop as string
			];
			return typeof value === "function"
				? (value as (...args: unknown[]) => unknown).bind(target)
				: value;
		},
	});
}

async function maybeRouteToAgent(
	message: ForwardableEmailMessage,
	env: Env,
	input: { slug: string; rawBytes: Uint8Array; senderTrust: InboundTrust },
): Promise<"sdk_returned" | "no_route" | "skipped" | "failed"> {
	let route: { agentId: string } | null;
	try {
		route = await readRuntimeReplicaFirst(env, (db) =>
			getTediEmailIngressRouteBySlug(db, input.slug),
		);
	} catch {
		console.warn("[Email] active tedi lookup failed");
		return "failed";
	}
	if (!route) return "skipped";
	if (!env.TEDI_AGENT) {
		console.warn(
			"[Email] TEDI_AGENT DO binding missing; skipping inbound hook",
		);
		return "skipped";
	}

	try {
		// Route to the active body for the envelope recipient. Mail clients
		// carry threading headers into replies, but omit SDK routing headers.
		const agentId = route.agentId;

		const replayableMessage = rawReplayableEmailMessage(
			message,
			input.rawBytes,
			input.senderTrust,
		);
		let noRoute = false;
		await routeAgentEmail(
			replayableMessage,
			{
				...(env as unknown as Cloudflare.Env),
				TEDI_AGENT: durableObjectNamespace(
					env.TEDI_AGENT as unknown as Cloudflare.Env["TEDI_AGENT"],
					env,
				),
			},
			{
				resolver: async () => ({ agentName: "TEDI_AGENT", agentId }),
				onNoRoute: () => {
					noRoute = true;
					console.warn("[Email] routeAgentEmail found no route");
				},
			},
		);
		return noRoute ? "no_route" : "sdk_returned";
	} catch {
		console.warn("[Email] routeAgentEmail failed");
		return "failed";
	}
}

export async function handleInboundEmail(
	message: ForwardableEmailMessage,
	env: Env,
	_ctx: ExecutionContext,
): Promise<void> {
	const ingressStartedAt = Date.now();
	const recipient = message.to;
	const rawBuffer = await new Response(message.raw).arrayBuffer();
	const rawBytes = new Uint8Array(rawBuffer);
	const rawBody = new TextDecoder("utf-8").decode(rawBytes);
	const parsed = parseInboundEmail(rawBody);
	const getMessageHeader = createEmailHeaderReader(message.headers, rawBody);
	const subject = decodeMimeHeader(
		getMessageHeader("subject") || "(no subject)",
	);
	const from = extractEmailRecipient(getMessageHeader("from") || message.from);
	const replyTo = extractEmailRecipients(getMessageHeader("reply-to"))[0];
	const cc = extractEmailRecipients(getMessageHeader("cc"));
	const bcc = extractEmailRecipients(getMessageHeader("bcc"));
	const headerTo = extractEmailRecipients(getMessageHeader("to"))[0];
	const to = headerTo?.name
		? { email: normaliseEmail(recipient), name: headerTo.name }
		: { email: normaliseEmail(recipient) };

	// The slug names the R2 prefix and the DO route; delivery itself requires an
	// active address row in apps/api (no implicit `{slug}@tedix.tech` fallback).
	const slug = recipient.match(/^(.+)@tedix\.tech$/)?.[1];
	const authResults = parseAuthenticationResults(
		parseRawPart(rawBody).headers.get("authentication-results") ?? [],
	);
	const storedObjects = await storeInboundEmailObjects(env, {
		slug: slug ?? recipient,
		parsed,
		rawBytes,
	});

	let result:
		| {
				delivered?: boolean;
				threadId?: string;
				messageId?: string;
				senderTrust?: InboundTrust;
				ingressDecision?: "deliver" | "quarantine";
		  }
		| undefined;
	try {
		result = await callRpc(
			"tediEmail/inboundEmail",
			{
				slug,
				from,
				to,
				...(cc.length ? { cc } : {}),
				...(bcc.length ? { bcc } : {}),
				...(replyTo ? { replyTo } : {}),
				subject,
				body: parsed.text,
				attachments: storedObjects.attachments,
				rawR2Key: storedObjects.rawR2Key,
				htmlR2Key: storedObjects.htmlR2Key,
				rawSize: rawBytes.byteLength || message.rawSize,
				spamScore: optionalNumber(
					Number.parseFloat(getMessageHeader("x-cf-spamh-score") ?? ""),
				),
				...(authResults ? { authResults } : {}),
				messageId: getMessageHeader("message-id") ?? undefined,
				inReplyTo: getMessageHeader("in-reply-to") ?? undefined,
				references: parseReferences(getMessageHeader("references")),
			},
			{
				apiUrl: "http://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: { "X-Service-Binding": "true" },
			},
		);
	} catch (error) {
		logInboundEmailPersistenceFailure(error);
		await deleteInboundEmailObjects(env, storedObjects);
		return;
	}
	if (result?.delivered === false) {
		await deleteInboundEmailObjects(env, storedObjects);
		message.setReject("Unknown tedi email recipient");
		return;
	}

	// apps/api `tediEmail/inboundEmail` already persisted the durable mailbox
	// row. Route the original ForwardableEmailMessage to the AgentTediDO via
	// the Agents SDK `routeAgentEmail()` primitive. The SDK uses the DO
	// namespace binding (`TEDI_AGENT`) and invokes `Agent.onEmail()` directly.
	// No /hooks/email round-trip.
	if (result?.messageId) {
		// A quarantined or machine-generated message is persisted for triage but
		// never wakes the model: tedi replies carry `Auto-Submitted`, so two
		// mailboxes cannot answer each other in a loop.
		const dispatchResult =
			slug &&
			result.threadId &&
			result.ingressDecision !== "quarantine" &&
			!isAutoSubmittedEmail(getMessageHeader)
				? await maybeRouteToAgent(message, env, {
						slug,
						rawBytes,
						senderTrust: result.senderTrust ?? "untrusted",
					})
				: "skipped";
		try {
			// Capture elapsed time before the receipt RPC so it measures inbound
			// persistence and SDK dispatch, not the observation write itself.
			await callRpc(
				"tediEmail/recordOutcome",
				{
					kind: "worker_dispatch",
					messageId: result.messageId,
					result: dispatchResult,
					elapsedMs: Math.min(
						86_400_000,
						Math.max(0, Date.now() - ingressStartedAt),
					),
				},
				{
					apiUrl: "http://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: { "X-Service-Binding": "true" },
				},
			);
		} catch {
			// This is observational only. The durable mailbox already exists;
			// receipt failure must not change delivery or trigger another send.
			console.warn("[Email] dispatch outcome receipt failed");
		}
	}
}

import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { McpWebhookEventNameSchema } from "@tedix/api-contract/schemas/mcp-events";
import { sleep } from "@tedix/worker-kit/sleep";
import * as z from "zod";
import { normalizeCodeResult } from "./code-result";
import { credentialDirectory } from "./credential-store";
import type { ReadHomeRunEventsInput } from "./home-client-home-api";
import { isSettledHomeStatus } from "./home-payload";
import {
	HOME_RUN_EVENTS_START,
	type HomeRunEvent,
	type HomeRunEventsPage,
	settledStatusFromTerminal,
} from "./home-run-events";
import { beginFileLock } from "./local-file-lock";
import type { RawMcpClient } from "./mcp-call";
import { parseServerResponse } from "./server-response";

const WebhookUrl = z.url({ protocol: /^https$/ }).refine((value) => {
	const url = new URL(value);
	return !url.username && !url.password && !url.hash && value.length <= 2048;
});
const WebhookTarget = z.object({
	url: WebhookUrl,
	name: McpWebhookEventNameSchema,
});
const WebhookOwner = z.object({
	organizationId: z.uuid(),
	actor: z.object({ userId: z.string().min(1) }),
});
const WebhookComplete = z.object({ resultType: z.literal("complete") });
const WebhookReceipt = WebhookComplete.extend({
	id: z.string().min(1),
	refreshBefore: z.iso.datetime(),
});
type WebhookTarget = z.infer<typeof WebhookTarget>;
type WebhookRequest =
	| { verb: "set"; targets: WebhookTarget[]; secret: string }
	| { verb: "delete" };

export function eventWebhookUsage(): string {
	return `tedix events webhook set <https-url> [--events <name[,name...]>] [--json]
tedix events webhook delete [--json]

Set or delete your webhook from this machine using a human OAuth sign-in.
Set reads TEDIX_EVENT_WEBHOOK_SECRET (the receiver's whsec_ signing secret).
The receiver must echo the signed verification challenge. Repeat set before
the reported refresh time to renew delivery. The default event is work.item.state_changed.
Supported events: ${McpWebhookEventNameSchema.options.join(", ")}.`;
}

export function parseEventWebhook(
	positionals: readonly string[],
	events?: readonly string[],
	secret = process.env.TEDIX_EVENT_WEBHOOK_SECRET,
): WebhookRequest {
	const [, verb, url, ...extra] = positionals;
	if (verb === "delete" && !url && !events) return { verb };
	if (verb !== "set" || !url || extra.length)
		throw new Error(eventWebhookUsage());
	if (!WebhookUrl.safeParse(url).success)
		throw new Error(
			"Provide a public HTTPS webhook URL without credentials or a fragment.",
		);
	const names = new Set(
		events?.flatMap((entry) => entry.split(",").map((name) => name.trim())) ?? [
			"work.item.state_changed",
		],
	);
	const targets = [...names].map((name) => {
		const event = McpWebhookEventNameSchema.safeParse(name);
		if (!event.success)
			throw new Error(`Unknown webhook event. ${eventWebhookUsage()}`);
		return { url: new URL(url).href, name: event.data };
	});
	const key = secret?.match(/^whsec_([A-Za-z0-9+/]+={0,2})$/)?.[1];
	const bytes = key ? Buffer.from(key, "base64").length : 0;
	if (
		!secret ||
		!key ||
		key.length % 4 === 1 ||
		(key.includes("=") && key.length % 4 !== 0) ||
		bytes < 24 ||
		bytes > 64
	)
		throw new Error(
			"Set TEDIX_EVENT_WEBHOOK_SECRET to the receiver's whsec_ signing secret (24–64 base64-encoded bytes).",
		);
	return { verb, targets, secret };
}

function readWebhookTargets(path: string): WebhookTarget[] {
	try {
		return WebhookTarget.array().parse(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export async function runEventWebhook(
	client: RawMcpClient & { runCode(source: string): Promise<unknown> },
	request: WebhookRequest,
	options: { mcpUrl: string; configDir?: string; signal?: AbortSignal },
) {
	const runtime = normalizeCodeResult(
		await client.runCode(
			"async () => { const { organizationId, actor } = await codemode.__runtime(); return { organizationId, actor: { userId: actor.userId } }; }",
		),
	).value;
	const { organizationId, actor } = parseServerResponse(
		WebhookOwner,
		runtime,
		"The webhook owner and organization",
	);
	const scope = createHash("sha256")
		.update(JSON.stringify([options.mcpUrl, organizationId, actor.userId]))
		.digest("hex");
	const dir = join(credentialDirectory(options), "event-webhooks");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${scope}.json`);
	const lock = beginFileLock(join(dir, `${scope}.lock`));
	try {
		if (!lock.ready())
			throw new Error(
				"Another webhook command is running. Retry after it finishes.",
			);
		const previous = readWebhookTargets(path);
		const desired = request.verb === "set" ? request.targets : [];
		const matchesDesired = (target: WebhookTarget) =>
			desired.some(
				({ url, name }) => target.url === url && target.name === name,
			);
		const obsolete = previous.filter((target) => !matchesDesired(target));
		const save = (targets: WebhookTarget[]) => {
			if (targets.length === 0) {
				rmSync(path, { force: true });
				return;
			}
			const temp = `${path}.${randomUUID()}.tmp`;
			try {
				writeFileSync(temp, JSON.stringify(targets), {
					mode: 0o600,
					flag: "wx",
				});
				renameSync(temp, path);
			} finally {
				rmSync(temp, { force: true });
			}
		};
		const call = (
			method: string,
			{ name, url }: WebhookTarget,
			secret?: string,
		) =>
			client.rawRequest(
				method,
				{
					name,
					arguments: { organization_id: organizationId },
					delivery: { mode: "webhook", url, ...(secret ? { secret } : {}) },
				},
				{ signal: options.signal },
			);

		// Record both configurations before making requests so a later delete can
		// clean up a partial update or a request whose response was lost.
		if (request.verb === "set") save([...obsolete, ...desired]);
		const subscriptions = [];
		if (request.verb === "set") {
			for (const target of desired) {
				const { id, refreshBefore } = parseServerResponse(
					WebhookReceipt,
					await call("events/subscribe", target, request.secret),
					"The webhook subscription receipt",
				);
				subscriptions.push({ name: target.name, id, refreshBefore });
			}
		}
		for (const target of obsolete) {
			parseServerResponse(
				WebhookComplete,
				await call("events/unsubscribe", target),
				"The webhook removal receipt",
			);
		}
		save(desired);
		return { subscriptions, removed: obsolete.length };
	} finally {
		lock.release();
	}
}

// ---------------------------------------------------------------------------
// Source interface (structural, unit-testable with fakes)
// ---------------------------------------------------------------------------

export interface RunEventSource {
	readHomeRunEvents(
		input: ReadHomeRunEventsInput,
		signal?: AbortSignal,
	): Promise<HomeRunEventsPage>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TRANSIENT_RE =
	/network|timeout|terminated|closed|ECONN|socket|stream|503|502|429/i;

function isTransient(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return TRANSIENT_RE.test(msg);
}

function clampBackoff(attempt: number): number {
	// 500ms * 2^attempt, capped at 5000ms
	return Math.min(500 * 2 ** attempt, 5000);
}

// ---------------------------------------------------------------------------
// streamHomeRunEvents
// ---------------------------------------------------------------------------

export interface StreamHomeRunEventsInput {
	childRunId?: string;
	delegatedTediId?: string;
	homeRunId: string;
	offset?: string;
}

/**
 * Pause after a caught-up page that carried events. The gateway admits 100
 * requests per minute per identity (shared by every session on that token);
 * a page is re-read at this floor instead of at once because streamed
 * `message.delta` batches would otherwise drive several reads per second and
 * a 429 holds every read for 60s.
 */
export const ACTIVE_PAGE_PACE_MS = 2_000;

export interface StreamHomeRunEventsOptions {
	live: boolean;
	pollIntervalMs?: number;
	/** Override of ACTIVE_PAGE_PACE_MS (tests). */
	activePagePaceMs?: number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	signal?: AbortSignal;
	onConnectionChange?: (connected: boolean) => void;
}

export type HomeRunEventStream = AsyncIterable<HomeRunEvent> & {
	readonly status: string | undefined;
};

export function streamHomeRunEvents(
	source: RunEventSource,
	input: StreamHomeRunEventsInput,
	opts: StreamHomeRunEventsOptions,
): HomeRunEventStream {
	const pollIntervalMs = opts.pollIntervalMs ?? 2000;
	const activePagePaceMs = Math.min(
		opts.activePagePaceMs ?? ACTIVE_PAGE_PACE_MS,
		pollIntervalMs,
	);
	const wait = opts.sleep ?? sleep;
	const waitMs = opts.live ? 25_000 : 0;

	let nextOffset: string = input.offset ?? HOME_RUN_EVENTS_START;
	let currentStatus: string | undefined;

	const combinedSignal = opts.signal ?? new AbortController().signal;

	async function* generate(): AsyncGenerator<HomeRunEvent> {
		let attempt = 0;
		// Terminal state is reported by the run's receipt, not by the page, so it
		// arrives before the events it describes. Accumulate the signals needed to
		// name the outcome across however many pages the stream takes.
		let closed = false;
		let explicitStatus: string | undefined;
		let terminalEventId: string | undefined;
		let sawTerminalEvent = false;
		const terminalSignals: HomeRunEvent[] = [];

		while (true) {
			if (combinedSignal.aborted) return;

			let page: HomeRunEventsPage;
			try {
				page = await source.readHomeRunEvents(
					{
						homeRunId: input.homeRunId,
						offset: nextOffset,
						...(waitMs > 0 ? { waitMs } : {}),
						...(input.childRunId !== undefined
							? { childRunId: input.childRunId }
							: {}),
						...(input.delegatedTediId !== undefined
							? { delegatedTediId: input.delegatedTediId }
							: {}),
					},
					combinedSignal,
				);
				if (attempt > 0) opts.onConnectionChange?.(true);
				attempt = 0; // reset backoff on success
			} catch (err) {
				if (combinedSignal.aborted) return;
				if (!isTransient(err)) throw err;
				if (attempt === 0) opts.onConnectionChange?.(false);
				await wait(clampBackoff(attempt++), combinedSignal).catch(() => {});
				if (combinedSignal.aborted) return;
				continue;
			}

			// Advance offset and status from the page
			nextOffset = page.nextOffset;
			if (page.closed) closed = true;
			if (page.terminalEventId) terminalEventId = page.terminalEventId;
			if (page.explicitStatus !== undefined) {
				explicitStatus = page.explicitStatus;
			}
			if (page.status !== undefined) {
				currentStatus = page.status;
			}

			for (const event of page.events) {
				if (combinedSignal.aborted) return;
				if (event.id !== undefined && event.id === terminalEventId) {
					sawTerminalEvent = true;
					terminalSignals.push(event);
				} else if (
					/fail|error|cancel|approval|approve|await/i.test(event.kind ?? "")
				) {
					terminalSignals.push(event);
				}
				yield event;
			}

			// A full page is never caught up — keep draining at the new offset.
			if (!page.upToDate) continue;

			if (closed) {
				// Drained a terminal stream. The final page is EMPTY, so its own
				// derived status says nothing — resolve the outcome from the terminal
				// signals accumulated across every page instead.
				currentStatus =
					explicitStatus ??
					(terminalEventId && !sawTerminalEvent
						? "unknown"
						: settledStatusFromTerminal(terminalSignals, terminalEventId));
				return;
			}

			if (!opts.live) return;

			// FOLLOW: terminate when run is settled and we are caught up
			if (isSettledHomeStatus(currentStatus)) return;

			// Always pace the next poll. A page that carried events means the run
			// is active, so it is followed at the shorter active pace; an EMPTY page
			// waits the full interval — the server's `waitMs` holds it open as a
			// budget, not a guarantee. Polling as fast as the gateway answers is how
			// this loop used to rate-limit itself out of the run it was tailing.
			await wait(
				page.events.length > 0 ? activePagePaceMs : pollIntervalMs,
				combinedSignal,
			).catch(() => {});
			if (combinedSignal.aborted) return;
		}
	}

	const iter = generate();

	const stream: HomeRunEventStream = {
		[Symbol.asyncIterator]() {
			return iter;
		},
		get status() {
			return currentStatus;
		},
	};

	return stream;
}

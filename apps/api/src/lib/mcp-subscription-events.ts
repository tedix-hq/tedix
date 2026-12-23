import {
	McpServiceTimeoutError,
	withMcpServiceDeadline,
} from "./mcp-service-deadline";
import { safeExceptionTopology } from "./safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import { listMcpSubscriptionTargetsForCatalogApp } from "@tedix/db/queries/mcp-subscription-targets";

type InteractionResponseEvent = {
	kind: "interaction_response";
	organizationId: string;
	requestId: string;
	responseId: string;
	respondedAt: string;
};

/**
 * Publish a committed reply to its exact request subscription owner. Acceptance
 * is not webhook delivery. The D1 commit and this call are not atomic: failures
 * leave the reply readable from the canonical Interaction ledger.
 */
export async function publishMcpInteractionResponse(
	env: CloudflareEnv,
	input: Omit<InteractionResponseEvent, "kind">,
	options: { timeoutMs?: number } = {},
): Promise<"accepted" | "unavailable"> {
	if (!env.MCP_SERVICE) return "unavailable";
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		// Project each field explicitly: response text, metadata and caller
		// credentials must never leak into an event notification.
		const body: InteractionResponseEvent = {
			kind: "interaction_response",
			organizationId: input.organizationId,
			requestId: input.requestId,
			responseId: input.responseId,
			respondedAt: input.respondedAt,
		};
		const accepted = await Promise.race([
			(async () => {
				const response = await env.MCP_SERVICE.fetch(
					new Request("https://mcp/__internal/subscriptions/publish", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify(body),
						signal: controller.signal,
					}),
				);
				const result = (await response.json()) as { ok?: unknown };
				return response.ok && result?.ok === true;
			})(),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => {
					controller.abort();
					resolve(false);
				}, options.timeoutMs ?? 2_000);
			}),
		]);
		if (accepted) return "accepted";
	} catch {
		// Never turn a saved answer into an API error or log provider payloads.
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
	console.warn("[MCP events] committed reply notification unavailable", {
		event: "interaction_response.publish_unavailable",
	});
	return "unavailable";
}

const MCP_SUBSCRIPTION_PUBLISH_ATTEMPTS = 2;
// Jittered pause so a rate-limited or failing MCP Worker is not hit again at once.
const MCP_SUBSCRIPTION_RETRY_MIN_DELAY_MS = 200;
const MCP_SUBSCRIPTION_RETRY_MAX_DELAY_MS = 500;

type McpSubscriptionPublishInput = {
	appId?: string;
	appIds?: string[];
	organizationId?: string | null;
	method:
		| "notifications/tools/list_changed"
		| "notifications/prompts/list_changed"
		| "notifications/resources/list_changed"
		| "notifications/resources/updated"
		| "notifications/tasks";
	taskId?: string;
	state?: Record<string, unknown>;
	uri?: string;
	params?: Record<string, unknown>;
};

export async function publishMcpSubscriptionEvent(
	env: CloudflareEnv,
	input: McpSubscriptionPublishInput,
): Promise<void> {
	const service = env.MCP_SERVICE;
	if (!service) return;
	let failure:
		| { cause: "http_status"; status: number }
		| { cause: "timeout" }
		| {
				cause: "exception";
				exception: ReturnType<typeof safeExceptionTopology>;
		  }
		| undefined;
	let attempts = 0;
	while (attempts < MCP_SUBSCRIPTION_PUBLISH_ATTEMPTS) {
		if (attempts > 0) {
			const delayMs =
				MCP_SUBSCRIPTION_RETRY_MIN_DELAY_MS +
				Math.random() *
					(MCP_SUBSCRIPTION_RETRY_MAX_DELAY_MS -
						MCP_SUBSCRIPTION_RETRY_MIN_DELAY_MS);
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
		attempts++;
		try {
			const response = await withMcpServiceDeadline((signal) =>
				service.fetch(
					new Request("https://mcp/__internal/subscriptions/publish", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify(input),
						signal,
					}),
				),
			);
			await response.body?.cancel().catch(() => {});
			if (response.ok) return;
			failure = { cause: "http_status", status: response.status };
			if (response.status < 500 && response.status !== 429) break;
		} catch (error) {
			failure =
				error instanceof McpServiceTimeoutError
					? { cause: "timeout" }
					: { cause: "exception", exception: safeExceptionTopology(error) };
		}
	}
	console.warn("[MCP subscriptions] publish failed", {
		event: "mcp.subscription.publish_failed",
		method: input.method,
		appId: input.appId,
		appIds: input.appIds,
		attempts,
		...failure,
	});
}

export async function publishMcpCatalogInventoryEvents(input: {
	db: DbClient;
	env: CloudflareEnv;
	catalogAppId: string;
	resourceListChanged?: boolean;
	promptListChanged?: boolean;
}): Promise<void> {
	if (!input.resourceListChanged && !input.promptListChanged) return;
	const appRows = await listMcpSubscriptionTargetsForCatalogApp(
		input.db,
		input.catalogAppId,
	);
	if (appRows.length === 0) return;
	for (const row of appRows) {
		if (input.resourceListChanged) {
			await publishMcpSubscriptionEvent(input.env, {
				appId: row.id,
				organizationId: row.organizationId,
				method: "notifications/resources/list_changed",
			});
		}
		if (input.promptListChanged) {
			await publishMcpSubscriptionEvent(input.env, {
				appId: row.id,
				organizationId: row.organizationId,
				method: "notifications/prompts/list_changed",
			});
		}
	}
}

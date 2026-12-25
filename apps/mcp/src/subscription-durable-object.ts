import { checkStoreBaseline } from "@tedix/db/queries/durable-sqlite/store-baseline";
import { BillingWallet } from "./billing-wallet";
import { EventSubscriptionStreams } from "./event-subscription-streams";
import { InteractionEventSubscriptions } from "./interaction-event-subscriptions";
import { eventErrorPayload } from "./mcp-events-errors";
import type {
	EventStreamRequest,
	McpSubscriptionPublishEvent,
	SubscriptionRequest,
} from "./subscription-matching";
import { NotificationSubscriptions } from "./subscriptions";
import { handleToolCallCounts } from "./tool-call-counts";
import { pollEvent } from "./work-events";

export class McpSubscriptionDurableObject {
	readonly state: DurableObjectState;
	env: CloudflareEnv;
	#subscriptions = new NotificationSubscriptions();
	#eventStreams: EventSubscriptionStreams;
	#wallet: BillingWallet | undefined;

	constructor(
		state: DurableObjectState,
		env: CloudflareEnv,
		dependencies: { pollEvent?: typeof pollEvent } = {},
	) {
		this.state = state;
		this.env = env;
		const poll = dependencies.pollEvent ?? pollEvent;
		this.#eventStreams = new EventSubscriptionStreams((caller, params) =>
			poll(this.env, caller, params),
		);
	}

	async fetch(request: Request): Promise<Response> {
		if (
			request.method === "POST" &&
			request.url === "https://store-inspection.internal/check-wallet-baseline"
		)
			return Response.json(checkStoreBaseline(this.state.storage, "wallet"));
		// App notifications fan out to live streams without querying the core store.
		if (
			request.method === "POST" &&
			new URL(request.url).pathname === "/publish"
		)
			return this.handlePublish(request);
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		return withCoreStore(
			this.env,
			() => this.fetchInner(request),
			(promise) => this.state.waitUntil(promise),
		);
	}

	private async fetchInner(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/tool-counts/")) {
			return handleToolCallCounts(request, this.state.storage);
		}
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}
		if (url.pathname.startsWith("/wallet/")) {
			return this.#billingWallet().handle(request);
		}
		if (url.pathname === "/events/stream") {
			let input: EventStreamRequest;
			try {
				input = (await request.json()) as EventStreamRequest;
			} catch {
				return new Response("Bad Request", { status: 400 });
			}
			return this.#eventStreams.open(input, request.signal);
		}
		if (url.pathname.startsWith("/events/")) {
			try {
				const input = await request.json();
				const events = new InteractionEventSubscriptions(
					this.state.storage,
					this.env,
				);
				const result =
					url.pathname === "/events/subscribe"
						? await events.subscribe(
								input as Parameters<typeof events.subscribe>[0],
							)
						: url.pathname === "/events/unsubscribe"
							? await events.unsubscribe(
									input as Parameters<typeof events.unsubscribe>[0],
								)
							: url.pathname === "/events/publish"
								? {
										accepted: await events.publish(
											input as Parameters<typeof events.publish>[0],
										),
									}
								: null;
				return Response.json(
					result ?? {
						error: { code: -32601, message: "Unknown events route" },
					},
				);
			} catch (error) {
				return Response.json({ error: eventErrorPayload(error) });
			}
		}
		let input: SubscriptionRequest;
		try {
			input = (await request.json()) as SubscriptionRequest;
		} catch {
			return new Response("Bad Request", { status: 400 });
		}

		return this.#subscriptions.open(input, request.signal);
	}

	/** One wallet per object, so its pool snapshot cache survives between runs. */
	#billingWallet(): BillingWallet {
		this.#wallet ??= new BillingWallet(this.state.storage, this.env);
		return this.#wallet;
	}

	async alarm(): Promise<void> {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		await withCoreStore(
			this.env,
			() => this.alarmInner(),
			(promise) => this.state.waitUntil(promise),
		);
	}

	private async alarmInner(): Promise<void> {
		// Wallet objects (`wallet:v1:<org>`) never hold subscriptions.
		if (BillingWallet.isWallet(this.state.storage))
			return this.#billingWallet().alarm();
		await new InteractionEventSubscriptions(
			this.state.storage,
			this.env,
		).alarm();
	}

	private async handlePublish(request: Request): Promise<Response> {
		let event: McpSubscriptionPublishEvent;
		try {
			event = (await request.json()) as McpSubscriptionPublishEvent;
		} catch {
			return new Response(JSON.stringify({ ok: false, error: "Bad Request" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			});
		}
		const delivered = await this.#subscriptions.publish(event);
		return new Response(JSON.stringify({ ok: true, delivered }), {
			headers: { "Content-Type": "application/json" },
		});
	}
}

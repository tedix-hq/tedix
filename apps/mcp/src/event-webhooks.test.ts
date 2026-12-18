import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	deliverDueEventWebhooks,
	type EventWebhookDependencies,
	subscribeEventWebhook,
	unsubscribeEventWebhook,
} from "./event-webhooks";
import type { PollableEventName } from "./work-event-definitions";
import { EventAccessDeniedError } from "./interaction-event-auth";
import { sendInteractionWebhook } from "./interaction-webhook-delivery";

const ORG_A = "10000000-0000-4000-8000-00000000000a";
const ORG_B = "10000000-0000-4000-8000-00000000000b";
const ITEM = "20000000-0000-4000-8000-000000000001";
const CALLBACK = "https://hooks.example/tedix";
const SECRET_BYTES = "s".repeat(32);
const SECRET = `whsec_${btoa(SECRET_BYTES)}`;
const MCP_URL = "https://tedix.mcp.example/mcp";
const T0 = Date.parse("2026-10-15T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const env = {
	PLATFORM_SERVICE_TOKEN: "platform-service-token-for-tests",
} as unknown as CloudflareEnv;

type Row = {
	id: string;
	organizationId: string;
	ownerSubject: string;
	mcpUrl: string;
	eventName: PollableEventName;
	arguments: Record<string, string>;
	callbackUrl: string;
	sealedCredential: string;
	claimToken: string | null;
	cursor: string;
	status: "active" | "unhealthy";
	consecutiveFailures: number;
	nextAttemptAt: number;
	rateWindowStartedAt: string | null;
	rateWindowCount: number;
	expiresAt: string;
};

/**
 * One in-memory installation: an org-bound Work ledger, the API's
 * subscription store, a token table for the authorizer, a fake clock and a
 * webhook receiver behind the global fetch that `guardedFetch` uses.
 */
function installation() {
	let now = T0;
	let sequence = 100;
	const ledger: Array<{ org: string; sequence: number; change: string }> = [];
	const keysetLedger: Array<{
		name: PollableEventName;
		org: string;
		id: string;
		at: string;
		data: Record<string, unknown>;
	}> = [];
	const rows = new Map<string, Row>();
	const tokens = new Map([
		["Bearer alice", { owner: "alice", orgs: [ORG_A] }],
		["Bearer bob", { owner: "bob", orgs: [ORG_B] }],
	]);
	const received: Array<{ headers: Headers; body: string }> = [];
	let receiverStatus = 200;
	let accessCheckReachable = true;

	const keysetFeed = (organizationId: string, name: PollableEventName) =>
		vi.fn(
			async (input: {
				after: { at: string; id: string } | null;
				limit: number;
				workItemId?: string;
				authorType?: string;
				targetId?: string;
				kind?: string;
			}) => {
				const own = keysetLedger.filter(
					(row) => row.org === organizationId && row.name === name,
				);
				if (input.after === null) {
					const last = own.at(-1);
					return {
						events: [],
						after: last ? { at: last.at, id: last.id } : { at: "", id: "" },
						hasMore: false,
					};
				}
				const after = own.filter(
					(row) =>
						(row.at > input.after!.at ||
							(row.at === input.after!.at && row.id > input.after!.id)) &&
						(!input.workItemId || row.data.work_item_id === input.workItemId) &&
						(!input.authorType || row.data.author_type === input.authorType) &&
						(!input.targetId || row.data.target_id === input.targetId) &&
						(!input.kind || row.data.kind === input.kind),
				);
				const page = after.slice(0, input.limit);
				const last = page.at(-1);
				return {
					events: page.map((row) => ({
						eventId: `evt_${name === "work.item.commented" ? "comment" : "interaction"}_${row.id}`,
						timestamp: row.at,
						data: row.data,
					})),
					after: last ? { at: last.at, id: last.id } : input.after,
					hasMore: after.length > page.length,
				};
			},
		);
	const client = (organizationId: string, owner: string) => ({
		mcpEvents: {
			pollHomeRunFinished: keysetFeed(organizationId, "home.run.finished"),
			pollWorkComments: keysetFeed(organizationId, "work.item.commented"),
			pollWorkInteractionRequests: keysetFeed(
				organizationId,
				"work.interaction.requested",
			),
			pollWorkStateChanges: vi.fn(
				async (input: { afterSequence?: number | null; limit: number }) => {
					const own = ledger.filter((row) => row.org === organizationId);
					if (input.afterSequence == null)
						return { events: [], afterSequence: sequence, hasMore: false };
					const after = own.filter(
						(row) => row.sequence > input.afterSequence!,
					);
					const page = after.slice(0, input.limit);
					return {
						events: page.map((row) => ({
							eventId: `evt_work_${row.sequence}`,
							timestamp: new Date(now).toISOString(),
							data: {
								organization_id: row.org,
								work_item_id: ITEM,
								change: row.change,
								disposition: row.change,
								attempt_id: null,
								attempt_outcome: null,
							},
						})),
						afterSequence: page.at(-1)?.sequence ?? input.afterSequence,
						hasMore: after.length > page.length,
					};
				},
			),
			upsertWebhookSubscription: vi.fn(
				async (input: {
					id: string;
					eventName: PollableEventName;
					arguments: Record<string, string>;
					mcpUrl: string;
					callbackUrl: string;
					sealedCredential: string;
					cursor: string;
					keepCursor: boolean;
					expiresAt: string;
				}) => {
					const existing = rows.get(input.id);
					const cursor =
						input.keepCursor && existing?.status === "active"
							? existing.cursor
							: input.cursor;
					rows.set(input.id, {
						...input,
						organizationId,
						ownerSubject: owner,
						cursor,
						claimToken: null,
						status: "active",
						consecutiveFailures: 0,
						nextAttemptAt: now,
						rateWindowStartedAt: existing?.rateWindowStartedAt ?? null,
						rateWindowCount: existing?.rateWindowCount ?? 0,
					});
					return { id: input.id, cursor, expiresAt: input.expiresAt };
				},
			),
			deleteWebhookSubscription: vi.fn(async (input: { id: string }) => {
				const row = rows.get(input.id);
				const owned =
					row?.organizationId === organizationId && row.ownerSubject === owner;
				if (owned) rows.delete(input.id);
				return { deleted: owned };
			}),
		},
	});

	const authorize = vi.fn(
		async (
			_env: CloudflareEnv,
			credential: { authorization: string; organizationId: string },
		) => {
			if (!accessCheckReachable) throw new Error("Current consent unavailable");
			const grant = tokens.get(credential.authorization);
			if (!grant || !grant.orgs.includes(credential.organizationId))
				throw new EventAccessDeniedError("Current consent revoked");
			return {
				client: client(credential.organizationId, grant.owner),
				organizationId: credential.organizationId,
				owner: grant.owner,
				expiresAt: now + 24 * 60 * 60 * 1000,
			};
		},
	);

	const service = {
		claimDueWebhookSubscriptions: vi.fn(async (input: { limit: number }) => {
			for (const [id, row] of rows)
				if (Date.parse(row.expiresAt) <= now) rows.delete(id);
			const due = [...rows.values()]
				.filter((row) => row.status === "active" && row.nextAttemptAt <= now)
				.slice(0, input.limit);
			for (const row of due) {
				row.nextAttemptAt = now + 110_000;
				row.claimToken = crypto.randomUUID();
			}
			return {
				subscriptions: due.map(({ status: _s, nextAttemptAt: _n, ...row }) => ({
					...row,
				})),
			};
		}),
		recordWebhookDelivery: vi.fn(
			async (input: {
				id: string;
				claimToken: string;
				organizationId: string;
				cursor: string;
				status: "active" | "unhealthy";
				consecutiveFailures: number;
				nextAttemptAt: string;
				rateWindowStartedAt: string | null;
				rateWindowCount: number;
			}) => {
				const row = rows.get(input.id);
				if (
					!row ||
					row.organizationId !== input.organizationId ||
					row.claimToken !== input.claimToken
				)
					return { recorded: false };
				Object.assign(row, {
					claimToken: null,
					cursor: input.cursor,
					status: input.status,
					consecutiveFailures: input.consecutiveFailures,
					nextAttemptAt: Date.parse(input.nextAttemptAt),
					rateWindowStartedAt: input.rateWindowStartedAt,
					rateWindowCount: input.rateWindowCount,
				});
				return { recorded: true };
			},
		),
	};

	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const body = init.body as string;
			const parsed = JSON.parse(body) as { type?: string; challenge?: string };
			if (parsed.type === "verification")
				return Response.json({ challenge: parsed.challenge });
			received.push({ headers: new Headers(init.headers), body });
			return new Response(null, { status: receiverStatus });
		}),
	);

	const dependencies: EventWebhookDependencies = {
		authorize: authorize as unknown as EventWebhookDependencies["authorize"],
		send: sendInteractionWebhook,
		now: () => now,
	};
	return {
		keysetLedger,
		rows,
		tokens,
		received,
		service,
		dependencies,
		setReceiverStatus: (status: number) => {
			receiverStatus = status;
		},
		setAccessCheckReachable: (reachable: boolean) => {
			accessCheckReachable = reachable;
		},
		advance: (ms: number) => {
			now += ms;
		},
		change: (org: string, change = "completed") =>
			ledger.push({ org, sequence: ++sequence, change }),
		deliver: () =>
			deliverDueEventWebhooks(env, {
				service: service as never,
				dependencies,
			}),
	};
}

function subscribeParams(
	organizationId = ORG_A,
	extra: Record<string, unknown> = {},
) {
	return {
		name: "work.item.state_changed",
		arguments: { organization_id: organizationId },
		delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
		...extra,
	};
}

const alice = { authorization: "Bearer alice", mcpUrl: MCP_URL };

let f: ReturnType<typeof installation>;
beforeEach(() => {
	f = installation();
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("events/subscribe webhook delivery", () => {
	it("isolates organizations at subscribe and at delivery", async () => {
		await expect(
			subscribeEventWebhook(env, alice, subscribeParams(ORG_B), f.dependencies),
		).rejects.toMatchObject({ code: -32024 });
		await subscribeEventWebhook(env, alice, subscribeParams(), f.dependencies);
		await subscribeEventWebhook(
			env,
			{ authorization: "Bearer bob", mcpUrl: MCP_URL },
			subscribeParams(ORG_B),
			f.dependencies,
		);
		f.change(ORG_B, "cancelled");
		await f.deliver();
		expect(f.received).toHaveLength(1);
		expect(JSON.parse(f.received[0]!.body).data.organization_id).toBe(ORG_B);
		// Bob cannot remove Alice's lease even with her exact arguments.
		await unsubscribeEventWebhook(
			env,
			{ authorization: "Bearer bob", mcpUrl: MCP_URL },
			{
				name: "work.item.state_changed",
				arguments: { organization_id: ORG_B },
				delivery: { mode: "webhook", url: CALLBACK },
			},
			f.dependencies,
		);
		expect(
			[...f.rows.values()].filter((row) => row.organizationId === ORG_A),
		).toHaveLength(1);
	});

	it("returns a retryable error when the access check is unavailable, -32024 when denied", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const unsubscribeParams = {
			name: "work.item.state_changed",
			arguments: { organization_id: ORG_A },
			delivery: { mode: "webhook", url: CALLBACK },
		};
		f.setAccessCheckReachable(false);
		await expect(
			subscribeEventWebhook(env, alice, subscribeParams(), f.dependencies),
		).rejects.toMatchObject({ code: -32603 });
		await expect(
			unsubscribeEventWebhook(env, alice, unsubscribeParams, f.dependencies),
		).rejects.toMatchObject({ code: -32603 });
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: "mcp_event.authorization_unavailable" }),
		);
		f.setAccessCheckReachable(true);
		f.tokens.set("Bearer alice", { owner: "alice", orgs: [] });
		await expect(
			subscribeEventWebhook(env, alice, subscribeParams(), f.dependencies),
		).rejects.toMatchObject({ code: -32024 });
		await expect(
			unsubscribeEventWebhook(env, alice, unsubscribeParams, f.dependencies),
		).rejects.toMatchObject({ code: -32024 });
		warn.mockRestore();
	});

	it("counts acknowledged events toward the hourly cap when a batch fails", async () => {
		const { cursor } = await subscribeEventWebhook(
			env,
			alice,
			subscribeParams(),
			f.dependencies,
		);
		for (let i = 0; i < 5; i++) f.change(ORG_A);
		const send = vi
			.spyOn(f.dependencies, "send")
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockResolvedValueOnce(new Response(null, { status: 500 }));

		expect(await f.deliver()).toMatchObject({ failed: 1 });
		expect(send).toHaveBeenCalledTimes(3);
		expect([...f.rows.values()][0]).toMatchObject({
			cursor,
			rateWindowCount: 2,
		});
	});

	it("rechecks access at delivery and ends the lease once access is revoked", async () => {
		await subscribeEventWebhook(
			env,
			alice,
			subscribeParams(ORG_A, { ttlMs: DAY_MS }),
			f.dependencies,
		);
		// An unreachable access check discloses nothing and retries later.
		f.setAccessCheckReachable(false);
		f.change(ORG_A);
		expect(await f.deliver()).toMatchObject({ failed: 1 });
		expect(f.received).toHaveLength(0);
		f.setAccessCheckReachable(true);
		f.advance(31 * 60 * 1000);
		// Membership, grant or consent removed: the first pass ends the lease.
		f.tokens.set("Bearer alice", { owner: "alice", orgs: [] });
		expect(await f.deliver()).toMatchObject({ unhealthy: 1 });
		expect([...f.rows.values()][0]).toMatchObject({ status: "unhealthy" });
		// Access coming back does not revive it; only a new subscribe can.
		f.tokens.set("Bearer alice", { owner: "alice", orgs: [ORG_A] });
		f.advance(60 * 60 * 1000);
		f.change(ORG_A);
		expect(await f.deliver()).toMatchObject({ claimed: 0 });
		expect(f.received).toHaveLength(0);
	});
});

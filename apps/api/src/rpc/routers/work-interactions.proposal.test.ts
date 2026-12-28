import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { WORK_PROPOSAL_SCHEMA } from "@tedix/api-contract/schemas/work-proposals";
import { createRouterClient, ORPCError } from "@orpc/server";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedUnchecked,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";
import {
	type ProposalStartActions,
	proposalStartTestHooks,
} from "./work-items/proposal-start";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";
const PROJECT_ID = "00000000-0000-4000-8000-000000000003";

function metadata(children = true) {
	return {
		schema: WORK_PROPOSAL_SCHEMA,
		source: "test evidence",
		proposal: {
			key: "proposal-1",
			projectId: PROJECT_ID as string | undefined,
			item: {
				title: "Proposed epic",
				description: "Deliver the outcome",
				sourceIntentId: "proposal:epic",
			},
			children: children
				? [
						{ title: "First task", sourceIntentId: "proposal:first" },
						{ title: "Second task", sourceIntentId: "proposal:second" },
					]
				: [],
		},
	};
}

/** Input that accepts and resolves `request` as a handoff. */
function acceptInput(
	request: { id: string; version: number },
	extra: Record<string, unknown> = {},
) {
	return {
		requestId: request.id,
		expectedRequestVersion: request.version,
		responseKind: "handoff_accepted" as const,
		resolvesRequest: true,
		body: "Accepted",
		...extra,
	};
}

async function setup() {
	const core = await migratedCoreFixture();
	await core.engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Acme','acme')",
		[ORG_ID],
	);
	await core.engine.query(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,'test')",
		[WORK_ITEM_ID, ORG_ID, "Targeted interaction", "2026-08-21T00:00:00.000Z"],
	);
	for (const [id, userId, sub, email, role] of [
		["membership-owner", "owner-id", "owner-sub", "owner@tedix.test", "owner"],
		[
			"membership-target",
			"target-id",
			"target-sub",
			"target@tedix.test",
			"admin",
		],
		["membership-other", "other-id", "other-sub", "other@tedix.test", "member"],
	]) {
		await core.engine.query("INSERT INTO users (id,email) VALUES ($1,$2)", [
			userId,
			email,
		]);
		await core.engine.query(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members
		(id,organization_id,user_id,email,role,status)
		VALUES ($1,$2,$3,$5,$6,'active')`,
			[id, ORG_ID, userId, sub, email, role],
		);
	}
	await core.engine.query(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ($1,$2,$3,$4,'active')",
		["chat-tedi", ORG_ID, "Chat worker", "chat-worker"],
	);
	await core.engine.query(
		"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ($1,$2,$3,$4,$5)",
		[PROJECT_ID, ORG_ID, "PROPOSAL", "Proposal project", "2026-08-21"],
	);
	const query = async <T = Record<string, unknown>>(
		sql: string,
		params?: unknown[],
	) => (await core.engine.query<T>(sql, params)).rows;
	const clientFor = (identity: {
		userId: string;
		sub: string;
		role: "owner" | "admin" | "member";
		headers?: Headers;
	}) =>
		createRouterClient(workInteractionsContractRouter, {
			context: {
				authType: "user",
				db: core.db,
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				headers: identity.headers ?? new Headers(),
				organizationId: ORG_ID,
				url: new URL("https://api.tedix.test/rpc/work-interactions"),
				userId: identity.userId,
				userRole: identity.role,
				user: {
					aud: "test",
					dct: "tenant-1",
					exp: 2,
					iat: 1,
					iss: "https://auth.tedix.test",
					permissions: [],
					roles: [],
					sub: identity.sub,
				},
			} as BaseContext,
		});
	const owner = clientFor({
		userId: "owner-id",
		sub: "owner-sub",
		role: "owner",
	});
	const target = clientFor({
		userId: "target-id",
		sub: "target-sub",
		role: "admin",
	});
	return {
		core,
		query,
		owner,
		target,
		kernel: (approvingUserId?: string, actingUserId = approvingUserId) =>
			createRouterClient(workInteractionsContractRouter, {
				context: {
					authType: "service-binding",
					serviceBindingPrincipal: "mcp-edge",
					tediId: "chat-tedi",
					tediScopes: [
						"mcp:messaging.read",
						"mcp:messaging.write",
						"mcp:work.write",
					],
					db: core.db,
					env: { ENVIRONMENT: "test" } as CloudflareEnv,
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Kernel": "true",
						...(approvingUserId
							? {
									"X-Tedix-Approved-Work-Responder": approvingUserId,
									"X-Tedix-Acting-User": actingUserId!,
								}
							: {}),
					}),
					organizationId: ORG_ID,
					url: new URL("https://api.tedix.test/rpc/workInteractions/respond"),
				} as BaseContext,
			}),
		other: clientFor({ userId: "other-id", sub: "other-sub", role: "member" }),
		forged: clientFor({
			userId: "other-id",
			sub: "other-sub",
			role: "member",
			headers: new Headers({
				"X-Tedix-Acting-User": "target-sub",
				"X-Tedix-Approved-Work-Responder": "target-sub",
			}),
		}),
		propose: (value: Record<string, unknown> = metadata()) =>
			owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "handoff",
				subject: "Proposed Work",
				prompt: "Create this Work?",
				requestedFrom: { type: "user", id: "target-id" },
				metadata: value,
			}),
		accept: (request: { id: string; version: number }) =>
			target.respond(
				acceptInput(request, {
					metadata: { source: "user", workItemIds: ["untrusted"] },
				}),
			),
		setDelegation: (enabled: boolean) =>
			core.engine.query("UPDATE organizations SET metadata=$2 WHERE id=$1", [
				ORG_ID,
				JSON.stringify({ delegatedApprovals: { enabled, leadAgents: {} } }),
			]),
		/** Proposal-created Work rows; empty when nothing was created. */
		rows: () =>
			query(
				'SELECT id,title,description,source_intent_id,parent_work_item_id,project_id,work_kind,priority_level AS priority FROM work_items WHERE source_intent_id IS NOT NULL ORDER BY source_intent_id COLLATE "C"',
			),
		/** Asserts the request is still answerable and no response was stored. */
		expectUnanswered: async (request: { id: string; version: number }) => {
			expect(
				await query(
					"SELECT status,version FROM work_interactions WHERE id=$1",
					[request.id],
				),
			).toEqual([{ status: "open", version: request.version }]);
			expect(
				(
					await query(
						"SELECT COUNT(*)::int AS count FROM work_interaction_responses",
					)
				)[0]?.count,
			).toBe(0);
		},
	};
}

describe("Work interaction creation metadata", () => {
	it("rejects row-review metadata on a coordination update", async () => {
		const f = await setup();
		await expect(
			f.owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "coordination",
				subject: "Review rows",
				prompt: "Confirm or correct each row.",
				requestedFrom: { type: "user", id: "owner-id" },
				metadata: {
					schema: "tedix.row-review.v1",
					rowReview: {
						sheet: {
							outputId: "22222222-2222-4222-8222-222222222222",
							title: "Vouchers",
							revision: 3,
						},
						columns: { status: "Status", correction: "Correction" },
						rows: [{ row: 0, label: "Rewe", proposal: "Meal" }],
					},
				},
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
	});
});

describe("Work proposal acceptance", () => {
	it("puts a member's onboarding proposal in their inbox and lets only them accept it", async () => {
		const f = await setup();
		const request = await f.other.create({
			workItemId: WORK_ITEM_ID,
			kind: "handoff",
			subject: "Add to the board: fictional member task",
			prompt: "Accept or decline this task from your local sessions.",
			requestedFrom: { type: "user", id: "other-id" },
			metadata: metadata(false),
		});
		expect((await f.owner.listInbox({ states: ["open"] })).data).toEqual([]);
		const inbox = await f.other.listInbox({ states: ["open"] });
		expect(inbox.data).toEqual([
			expect.objectContaining({
				request: expect.objectContaining({ id: request.id }),
				canRespond: true,
			}),
		]);
		await expect(f.owner.respond(acceptInput(request))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await f.rows()).toEqual([]);
		await f.other.respond(acceptInput(request));
		expect(await f.rows()).toHaveLength(1);
	});

	it.each([false, true])(
		"creates Work in the chat tedi context and records the approving human response (delegation=%s)",
		async (enabled) => {
			const f = await setup();
			await f.setDelegation(enabled);
			const request = await f.propose();
			const result = await f.kernel("target-sub").respond(
				acceptInput(request, {
					metadata: { actor: { type: "user", id: "spoofed" } },
				}),
			);
			expect(
				await f.query(
					"SELECT actor_type,actor_id FROM work_events WHERE event_type='work.created' AND work_item_id IN (SELECT id FROM work_items WHERE source_intent_id IS NOT NULL)",
				),
			).toEqual(Array(3).fill({ actor_type: "tedi", actor_id: "chat-tedi" }));
			expect(result.request.state).toBe("resolved");
			expect(result.response).toMatchObject({
				respondedByType: "user",
				respondedById: "target-id",
				metadata: { actor: { type: "tedi", id: "chat-tedi" } },
			});
		},
	);

	it.each([
		[false, "other-sub"],
		[false, undefined],
		[true, "other-sub"],
		[true, undefined],
	] as const)(
		"rejects chat acceptance without the targeted human's approval (delegation=%s, approver=%s)",
		async (enabled, approver) => {
			const f = await setup();
			await f.setDelegation(enabled);
			const request = await f.propose();
			await expect(
				f.kernel(approver).respond(acceptInput(request)),
			).rejects.toThrow(
				approver || !enabled
					? "Responder is not the request target"
					: "This card requires its owner; no eligible standing delegation applies",
			);
			expect(await f.rows()).toEqual([]);
			await f.expectUnanswered(request);
		},
	);

	it.each([
		[
			"an inactive approver",
			"UPDATE organization_members SET status='inactive' WHERE user_id='target-id'",
			"target-sub",
			"target-sub",
			"Approved Work responder must be an active organization user",
		],
		[
			"a removed approver",
			"DELETE FROM organization_members WHERE user_id='target-id'",
			"target-sub",
			"target-sub",
			"Approved Work responder must be an active organization user",
		],
		[
			"an inactive acting member",
			"UPDATE organization_members SET status='inactive' WHERE user_id='other-id'",
			"target-sub",
			"other-sub",
			"Home Work creation requires an active contributing member",
		],
		["forged approval headers", undefined, "forged", undefined, undefined],
		[
			"policy metadata without approval",
			undefined,
			undefined,
			undefined,
			undefined,
		],
	] as const)(
		"rejects %s without recording a response or creating Work",
		async (_scenario, change, approver, actingUser, message) => {
			const f = await setup();
			const request = await f.propose();
			if (change) await f.core.engine.exec(change);
			const client =
				approver === "forged" ? f.forged : f.kernel(approver, actingUser);
			await expect(
				client.respond(
					acceptInput(request, {
						metadata: {
							source: "policy",
							actor: { type: "user", id: "target-id" },
						},
					}),
				),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				...(message ? { message } : {}),
			});
			expect(await f.rows()).toEqual([]);
			await f.expectUnanswered(request);
		},
	);

	it("creates an epic and two children, and stores their ids with response evidence", async () => {
		const f = await setup();
		const result = await f.accept(await f.propose());
		const ids = result.response.metadata.workItemIds as string[];
		expect(ids).toHaveLength(3);
		expect(await f.rows()).toEqual([
			expect.objectContaining({
				id: ids[0],
				title: "Proposed epic",
				description: "Deliver the outcome",
				parent_work_item_id: null,
				project_id: PROJECT_ID,
				work_kind: "other",
				priority: "normal",
			}),
			expect.objectContaining({
				id: ids[1],
				parent_work_item_id: ids[0],
				project_id: PROJECT_ID,
			}),
			expect.objectContaining({
				id: ids[2],
				parent_work_item_id: ids[0],
				project_id: PROJECT_ID,
			}),
		]);
		expect(result.response.metadata.source).toBe("user");
		const [stored] = await f.query<{ metadata: { workItemIds: string[] } }>(
			"SELECT metadata FROM work_interaction_responses WHERE id=$1",
			[result.response.id],
		);
		expect(stored!.metadata.workItemIds).toEqual(ids);
		expect(result.request.state).toBe("resolved");
	});

	it("reuses every source intent for concurrent and later accepts of fresh proposals", async () => {
		const f = await setup();
		// The concurrent pair races on the unique index; the later accept reuses rows.
		const [first, second] = [await f.propose(), await f.propose()];
		const results = await Promise.all([f.accept(first), f.accept(second)]);
		results.push(await f.accept(await f.propose()));
		const [ids] = results.map((r) => r.response.metadata.workItemIds);
		for (const result of results) {
			expect(result.response.metadata.workItemIds).toEqual(ids);
		}
		expect(await f.rows()).toHaveLength(3);
	});

	it("creates a single unfiled item without children", async () => {
		const f = await setup();
		const value = metadata(false);
		delete value.proposal.projectId;
		const result = await f.accept(await f.propose(value));
		expect(await f.rows()).toEqual([
			expect.objectContaining({ project_id: null, parent_work_item_id: null }),
		]);
		expect(result.response.metadata.workItemIds).toHaveLength(1);
	});

	it("nests the proposal item under an existing Work item", async () => {
		const f = await setup();
		const parent = (await f.accept(await f.propose(metadata(false)))).response
			.metadata.workItemIds as string[];
		const value = metadata(false);
		value.proposal.item.sourceIntentId = "proposal:nested";
		const result = await f.accept(
			await f.propose({
				...value,
				proposal: { ...value.proposal, parentWorkItemId: parent[0] },
			}),
		);
		expect(await f.rows()).toContainEqual(
			expect.objectContaining({
				id: (result.response.metadata.workItemIds as string[])[0],
				parent_work_item_id: parent[0],
			}),
		);
	});

	it("declines without creating Work", async () => {
		const f = await setup();
		const request = await f.propose();
		const result = await f.target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "handoff_declined",
			resolvesRequest: true,
			body: "Declined",
		});
		expect(result.response.responseKind).toBe("handoff_declined");
		expect(result.request.state).toBe("resolved");
		expect(await f.rows()).toEqual([]);
	});

	it.each([{}, { schema: WORK_PROPOSAL_SCHEMA, proposal: { key: "invalid" } }])(
		"leaves ordinary or malformed handoffs unchanged (%j)",
		async (value) => {
			const f = await setup();
			const result = await f.accept(await f.propose(value));
			expect(result.response.responseKind).toBe("handoff_accepted");
			expect(result.response.metadata.workItemIds).toEqual(["untrusted"]);
			expect(await f.rows()).toEqual([]);
		},
	);

	it("stores a non-resolving acceptance without creating Work", async () => {
		const f = await setup();
		const request = await f.propose();
		const result = await f.target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "handoff_accepted",
			resolvesRequest: false,
			body: "Acknowledged",
		});
		expect(result.request.state).toBe("open");
		expect(await f.rows()).toEqual([]);
	});

	it.each(["stale", "expired"])(
		"creates nothing for a %s request",
		async (state) => {
			const f = await setup();
			const request = await f.propose();
			if (state === "stale") request.version++;
			else {
				// Backdate the expiry in place; the guard only admits state changes.
				await seedUnchecked(
					f.core.engine,
					`UPDATE work_interactions SET expires_at='2000-01-01T00:00:00.000Z' WHERE id='${request.id}'`,
				);
			}
			await expect(f.accept(request)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(await f.rows()).toEqual([]);
		},
	);

	it("leaves a failed child create answerable and retries without duplicating partial Work", async () => {
		const f = await setup();
		const request = await f.propose();
		await f.core.engine.exec(`
			CREATE FUNCTION fail_child_fn() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'child create failed'; END $$;
			CREATE TRIGGER fail_child BEFORE INSERT ON work_items FOR EACH ROW
			WHEN (NEW.source_intent_id='proposal:second') EXECUTE FUNCTION fail_child_fn();
		`);
		await expect(
			f.accept(request).catch((error: Error) => {
				throw error.cause ?? error;
			}),
		).rejects.toThrow("child create failed");
		expect(await f.rows()).toHaveLength(2);
		await f.expectUnanswered(request);
		await f.core.engine.exec("DROP TRIGGER fail_child ON work_items");
		const result = await f.accept(request);
		expect(result.response.metadata.workItemIds).toHaveLength(3);
		expect(await f.rows()).toHaveLength(3);
	});
});

describe("Accepted proposal starts its first step", () => {
	async function started(delegate?: ProposalStartActions["delegate"]) {
		const calls: Array<[string, unknown]> = [];
		const contexts: BaseContext[] = [];
		const actions: ProposalStartActions = {
			delegate:
				delegate ??
				(async (_context, input) => {
					contexts.push(_context);
					calls.push(["delegate", input]);
					return {
						runId: input.idempotencyKey,
						status: "queued",
						conversationId: "ws:chats:run",
					};
				}),
			async planFactory(_context, input) {
				contexts.push(_context);
				calls.push(["factory", input]);
				return {
					name: input.name ?? "Weekly digest",
					slug: "weekly-digest",
					cron: "17 7 * * *",
					status: "planned",
				};
			},
			async createDocument(_context, input) {
				contexts.push(_context);
				calls.push(["doc", input]);
				return { outputId: "output-1" };
			},
		};
		proposalStartTestHooks.use(actions);
		onTestFinished(() => proposalStartTestHooks.reset());
		const f = await setup();
		await f.core.engine.query(
			"INSERT INTO tedis (id,organization_id,name,slug,status,mcp_capability_profile,created_at) VALUES ($1,$2,$3,$4,'active',$5,$6)",
			[
				"docs-tedi",
				ORG_ID,
				"Docs worker",
				"docs-worker",
				"tenant_default",
				"2026-09-01T00:00:00.000Z",
			],
		);
		const withStart = (start: Record<string, unknown>) => {
			const value = metadata(false);
			return { ...value, proposal: { ...value.proposal, start } };
		};
		return { ...f, calls, contexts, withStart };
	}

	it.each(["delegate", "factory", "doc"])(
		"starts an approved-chat %s as the approving member, preserving the tedi audit actor",
		async (kind) => {
			const f = await started();
			const request = await f.propose(
				f.withStart({
					kind,
					brief: "Collect the export requirements for the launch.",
				}),
			);
			const result = await f.kernel("target-sub").respond(acceptInput(request));
			expect(f.contexts).toHaveLength(1);
			const context = f.contexts[0]!;
			expect(context).toMatchObject({
				authType: "user",
				userId: "target-id",
				userRole: "admin",
				user: { sub: "target-sub" },
				organizationId: ORG_ID,
			});
			expect(context.tediId).toBeUndefined();
			expect(context.tediScopes).toBeUndefined();
			expect([...context.headers]).toEqual([]);
			expect(result.response).toMatchObject({
				respondedByType: "user",
				respondedById: "target-id",
				metadata: {
					actor: { type: "tedi", id: "chat-tedi" },
					started: { kind },
				},
			});
		},
	);

	it("delegates the new Work to the named tedi once, even when accepted again", async () => {
		const f = await started();
		const brief = "Reproduce the publish error and fix its validation.";
		const proposal = f.withStart({
			kind: "delegate",
			brief,
			tedi: "docs-worker",
		});
		const first = await f.accept(await f.propose(proposal));
		const [id] = first.response.metadata.workItemIds as string[];
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0]).toEqual([
			"delegate",
			expect.objectContaining({ tediId: "docs-tedi", workItemId: id }),
		]);
		expect((f.calls[0]![1] as { content: string }).content).toContain(brief);
		// The member who said yes answers for Work the proposal left unowned.
		expect(
			await f.query(
				"SELECT disposition, accountable_owner_type AS type, accountable_owner_id AS id FROM work_items WHERE id=$1",
				[id],
			),
		).toEqual([{ disposition: "accepted", type: "user", id: "target-id" }]);
		expect(first.response.metadata.started).toMatchObject({
			kind: "delegate",
			status: "started",
			tediName: "Docs worker",
			link: "/chat?conversation=ws%3Achats%3Arun",
		});
		expect(first.response.body).toContain(
			'Started: Docs worker is working on "Proposed epic"',
		);
		const second = await f.accept(await f.propose(proposal));
		expect(f.calls).toHaveLength(1);
		expect(second.response.metadata.started).toEqual(
			first.response.metadata.started,
		);
	});

	it("does not confirm or repeat a start when the saved receipt is missing", async () => {
		const f = await started();
		const proposal = f.withStart({
			kind: "doc",
			brief: "Outline the launch plan.",
		});
		await f.core.engine.exec(`
			CREATE FUNCTION fail_start_receipt_fn() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'receipt write failed'; END $$;
			CREATE TRIGGER fail_start_receipt BEFORE INSERT ON work_item_comments FOR EACH ROW
			WHEN (NEW.id LIKE '%:proposal-started') EXECUTE FUNCTION fail_start_receipt_fn();
		`);
		const first = await f.accept(await f.propose(proposal));
		expect(first.response.metadata.started).toMatchObject({
			status: "drafted",
		});
		await f.core.engine.exec(
			"DROP TRIGGER fail_start_receipt ON work_item_comments",
		);

		const retry = await f.accept(await f.propose(proposal));
		const [id] = first.response.metadata.workItemIds as string[];
		expect(retry.response.metadata.started).toMatchObject({
			status: "failed",
			link: `/work/items/${id}`,
			workItemId: id,
		});
		expect(retry.response.body).toContain(
			'Could not confirm the start for "Proposed epic". Ask Tedix in chat.',
		);
		expect(f.calls).toHaveLength(1);
	});

	it.each(["organization", "Work Item"])(
		"ignores a saved start receipt scoped to another %s",
		async (mismatch) => {
			const f = await started();
			const proposal = f.withStart({
				kind: "doc",
				brief: "Outline the launch plan.",
			});
			const first = await f.accept(await f.propose(proposal));
			const [id] = first.response.metadata.workItemIds as string[];
			// Another organization's receipt has no parent row here.
			await seedUnchecked(
				f.core.engine,
				`UPDATE work_item_comments SET org_id = '${
					mismatch === "organization"
						? "00000000-0000-4000-8000-000000000099"
						: ORG_ID
				}', work_item_id = '${
					mismatch === "Work Item" ? WORK_ITEM_ID : id
				}' WHERE id = '${id}:proposal-started'`,
			);

			const retry = await f.accept(await f.propose(proposal));
			expect(retry.response.metadata.started).toMatchObject({
				status: "failed",
				workItemId: id,
			});
			expect(f.calls).toHaveLength(1);
		},
	);

	it("plans a factory without switching it on", async () => {
		const f = await started();
		const result = await f.accept(
			await f.propose(
				f.withStart({
					kind: "factory",
					brief: "Summarise new support tickets every morning.",
					name: "Ticket digest",
				}),
			),
		);
		expect(f.calls).toEqual([
			[
				"factory",
				expect.objectContaining({
					goal: "Summarise new support tickets every morning.",
					name: "Ticket digest",
				}),
			],
		]);
		expect(result.response.metadata.started).toMatchObject({
			kind: "factory",
			status: "planned",
			command: expect.stringContaining("tedix factory create --goal"),
		});
	});

	it("drafts a document in the member's workspace", async () => {
		const f = await started();
		const workspaceId = "00000000-0000-4000-8000-000000000009";
		const result = await f.accept(
			await f.propose(
				f.withStart({
					kind: "doc",
					brief: "Outline the launch plan with owners and dates.",
					workspaceId,
				}),
			),
		);
		expect(f.calls[0]).toEqual([
			"doc",
			expect.objectContaining({ title: "Proposed epic", workspaceId }),
		]);
		expect(result.response.metadata.started).toMatchObject({
			status: "drafted",
			link: "/outputs/output-1",
		});
	});

	it.each([
		["ordinary", new Error("Private query details"), "Error"],
		[
			"internal oRPC",
			new ORPCError("INTERNAL_SERVER_ERROR", {
				message: "Private query details",
			}),
			"UnknownThrown",
		],
		[
			"user-facing oRPC",
			new ORPCError("CONFLICT", { message: "Choose another tedi" }),
			"UnknownThrown",
			"Choose another tedi",
		],
	] as const)(
		"keeps the accept and safely reports an %s delegate failure",
		async (_kind, error, exceptionType, publicMessage?: string) => {
			const f = await started(async () => {
				throw error;
			});
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			onTestFinished(() => warn.mockRestore());
			const result = await f.accept(
				await f.propose(
					f.withStart({
						kind: "delegate",
						brief: "Reproduce the publish error and fix its validation.",
					}),
				),
			);
			const [id] = result.response.metadata.workItemIds as string[];
			const failure = publicMessage
				? `starting it failed: ${publicMessage}`
				: "it could not be started";
			const summary = `Created "Proposed epic", but ${failure}. Ask Tedix in chat to start it.`;
			const link = `/work/items/${id}`;
			const receipt = {
				kind: "delegate",
				status: "failed",
				summary,
				link,
				workItemId: id,
				...(publicMessage ? { error: publicMessage } : {}),
			};
			expect(result.request.state).toBe("resolved");
			expect(result.response.metadata.started).toEqual(receipt);
			expect(result.response.body).toBe(`Accepted\n\n${summary} ${link}`);
			const [comment] = await f.query<{
				body: string;
				metadata: { receipt: unknown };
			}>("SELECT body, metadata FROM work_item_comments WHERE id=$1", [
				`${id}:proposal-started`,
			]);
			expect(comment?.body).toBe(`${summary} ${link}`);
			expect(comment?.metadata.receipt).toEqual(receipt);
			expect(warn).toHaveBeenCalledWith("[work-proposal] start failed", {
				workItemId: id,
				kind: "delegate",
				exception: { type: exceptionType },
			});
		},
	);

	it("keeps Home's returned failure details out of the receipt", async () => {
		const homeResult = {
			runId: "failed-run",
			status: "failed",
			error: "Private dispatch details",
		};
		const f = await started(async () => homeResult);
		const result = await f.accept(
			await f.propose(
				f.withStart({
					kind: "delegate",
					brief: "Collect export requirements.",
				}),
			),
		);
		const receipt = result.response.metadata.started;
		expect(receipt).toMatchObject({
			status: "failed",
			homeRunId: "failed-run",
			runStatus: "failed",
		});
		expect(receipt).not.toHaveProperty("error");
		expect(result.response.body).not.toContain(homeResult.error);
	});
});

describe("Answers take effect on the Work board", () => {
	const ask = (
		f: Awaited<ReturnType<typeof setup>>,
		where: { workItemId?: string; projectId?: string },
	) =>
		f.owner.create({
			...where,
			kind: "question",
			subject: "Keep rarely used recovery tools?",
			prompt: "Keep them available until evidence shows no use.",
			requestedFrom: { type: "user", id: "target-id" },
			reason: "Only the owner can set this priority.",
		});

	it("records one owner answer on running Work and lets its executor acknowledge it", async () => {
		const f = await setup();
		const now = new Date().toISOString();
		await f.core.engine.query(
			"UPDATE work_items SET disposition='accepted',accountable_owner_type='user',accountable_owner_id='target-id' WHERE id=$1",
			[WORK_ITEM_ID],
		);
		// Seed the live Attempt directly. Admission is outside this test.
		await seedUnchecked(
			f.core.engine,
			`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES ('${crypto.randomUUID()}','${WORK_ITEM_ID}','${ORG_ID}','tedi','chat-tedi','running',1,'${now}','${now}','${new Date(Date.now() + 60_000).toISOString()}')`,
		);
		const request = await ask(f, { workItemId: WORK_ITEM_ID });
		const { response } = await f.target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			resolvesRequest: true,
			body: "Keep them",
		});
		const updateId = `decision-answer:${request.id}:${response.id}`;
		const comments = await f.query(
			"SELECT id,author_type,author_id,body,metadata->>'schema' AS schema FROM work_item_comments WHERE work_item_id=$1",
			[WORK_ITEM_ID],
		);
		expect(comments).toEqual([
			{
				id: updateId,
				author_type: "user",
				author_id: "target-id",
				body: expect.stringContaining("answered: Keep them"),
				schema: "tedix.decision-answer.v1",
			},
		]);
		expect(
			await f.query(
				"SELECT count(*)::int AS n FROM work_events WHERE work_item_id=$1 AND event_type='comment'",
				[WORK_ITEM_ID],
			),
		).toEqual([{ n: 1 }]);
		const executor = f.kernel();
		const acknowledgment = await executor.respond({
			requestId: updateId,
			expectedRequestVersion: 1,
			responseKind: "coordination_update",
			body: "Read the owner's update.",
		});
		expect(await executor.get({ requestId: updateId })).toMatchObject({
			request: { id: updateId, state: "resolved" },
			responses: {
				data: [
					{
						id: acknowledgment.response.id,
						requestId: updateId,
						responseKind: "coordination_update",
					},
				],
			},
		});
	});

	it("creates one Work in the card's project for a card without Work", async () => {
		const f = await setup();
		const request = await ask(f, { projectId: PROJECT_ID });
		const { response } = await f.target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			resolvesRequest: true,
			body: "Yes, prioritise this",
			metadata: { decisionChoice: "approve" },
		});
		const created = await f.query<{ id: string }>(
			"SELECT id,project_id,title,description FROM work_items WHERE source_intent_id=$1",
			[`decision-card:${request.id}`],
		);
		expect(created).toEqual([
			{
				id: expect.any(String),
				project_id: PROJECT_ID,
				title: "Keep rarely used recovery tools?",
				description: expect.stringContaining("Yes, prioritise this"),
			},
		]);
		// The Yes also assigns an agent, which posts its own comments; the
		// answer itself is recorded once.
		expect(
			await f.query(
				"SELECT id,author_id,body FROM work_item_comments WHERE work_item_id=$1 AND metadata->>'schema'='tedix.decision-answer.v1'",
				[created[0]!.id],
			),
		).toEqual([
			{
				id: `decision-answer:${request.id}:${response.id}`,
				author_id: "target-id",
				body: expect.stringContaining("answered: Yes, prioritise this"),
			},
		]);
	});

	it("refuses an agent's re-ask of a card the person marked not needed", async () => {
		const f = await setup();
		await f.core.engine.query(
			`INSERT INTO work_interactions (id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,version,metadata)
				VALUES ('00000000-0000-4000-8000-0000000000aa',$1,$2,'question','open','Keep rarely used recovery tools?','x','tedi','chat-tedi','user','target-id',$3,1,$4)`,
			[
				ORG_ID,
				WORK_ITEM_ID,
				"2026-11-05T08:00:00.000Z",
				JSON.stringify({
					curation: { notUseful: { reason: "already_decided" } },
				}),
			],
		);
		await f.core.engine.query(
			"UPDATE work_interactions SET status='cancelled',cancelled_at=$1,resolution_fence='not-needed',version=2 WHERE id='00000000-0000-4000-8000-0000000000aa'",
			["2026-11-05T08:44:00.000Z"],
		);
		await expect(
			f.kernel().create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				subject: " keep rarely used recovery tools? ",
				prompt: "Asking again.",
				requestedFrom: { type: "user", id: "target-id" },
				reason: "Only the owner can set this priority.",
			}),
		).rejects.toThrow(/not needed \(already decided\)/);
	});
});

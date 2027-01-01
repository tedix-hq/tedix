import { createRouterClient } from "@orpc/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import {
	listDueWorkInteractionReviews,
	reviewWorkInteraction,
} from "@tedix/db/queries/work-items/interaction-reviews";
import { readWorkWaitPage } from "@tedix/db/queries/work-items/wait";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { deckCardHandled } from "@tedix/api-contract/utils/deck-ask";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import type { BaseContext } from "../rpc/orpc";
import { withdrawOutdatedQuestions } from "@tedix/db/queries/work-items/outdated-questions";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { refreshDecisionSourceCards } from "../services/decision-sources";
import { dispatchInteractionReviews } from "./interaction-follow-through";
import { dispatchWorkDue } from "./work-due";

const ORG = "00000000-0000-4000-8000-000000000001";
const WORK = "00000000-0000-4000-8000-000000000002";
const TEDI = "00000000-0000-4000-8000-000000000003";
const ASK = "00000000-0000-4000-8000-000000000004";
const ANSWER = "00000000-0000-4000-8000-000000000005";
const createdAt = "2026-10-13T10:00:00.000Z";
const now = "2026-10-17T10:00:00.000Z";

async function fixture({
	seed,
	ask,
}: {
	seed?: (
		engine: Awaited<ReturnType<typeof migratedCoreFixture>>["engine"],
	) => Promise<void>;
	ask?: Partial<Parameters<typeof createWorkInteraction>[1]>;
} = {}) {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG, "other-org");
	await engine.query(
		`INSERT INTO tedis(id,organization_id,name,slug,status)
		 VALUES ($1,$2,'River','river','active'),('other',$2,'Brook','brook','active')`,
		[TEDI, ORG],
	);
	await engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('member',$1,'person','person@example.test','owner','active')",
		[ORG],
	);
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,'Fictional review',$3,'test')",
		[WORK, ORG, createdAt],
	);
	await seed?.(engine);
	await createWorkInteraction(db, {
		id: ASK,
		orgId: ORG,
		workItemId: WORK,
		kind: "question",
		subject: "Choose a review date",
		prompt: "Which date?",
		creator: { type: "tedi", id: TEDI },
		targetType: "user",
		targetId: "person",
		now: createdAt,
		...ask,
	});
	const wake = vi.fn(async () =>
		Response.json({ accepted: true, run_id: "review-run" }),
	);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		ENVIRONMENT: "test",
		TEDI_SERVICE: { fetch: wake },
	} as CloudflareEnv;
	const client = (tediId = TEDI) =>
		createRouterClient(workInteractionsContractRouter, {
			context: {
				authType: "service-binding",
				tediId,
				tediScopes: ["mcp:messaging.write"],
				organizationId: ORG,
				env,
				db,
				headers: new Headers({ "X-Service-Binding": "true" }),
				url: new URL("https://api.example.test/rpc"),
			} as BaseContext,
		});
	const answer = () =>
		respondToWorkInteraction(db, {
			id: ANSWER,
			orgId: ORG,
			interactionId: ASK,
			expectedVersion: 1,
			responder: { type: "user", id: "person" },
			body: "Next Monday",
			responseKind: "answer",
			resolvesRequest: true,
			now,
		});
	const dispatch = (at: number) =>
		withCoreStore(env, () => dispatchInteractionReviews(env, at));
	const tick = (at: number) =>
		withCoreStore(env, () =>
			dispatchWorkDue(env, at, async (kind, run) => {
				if (kind === "interaction-review-dispatch") await run();
			}),
		);
	return { engine, db, env, dispatch, tick, client, answer, wake };
}

const agent = {
	type: "external_agent",
	id: "agent",
	sessionId: "session-one",
	externalSessionKey: "codex:session-one",
} as const;

async function seedAgent(
	engine: Awaited<ReturnType<typeof migratedCoreFixture>>["engine"],
) {
	await engine.query(
		"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES ('agent',$1,'fixture-agent','Fictional coding agent','api_key','fixture-key','user','person',$2,$2)",
		[ORG, createdAt],
	);
	for (const id of ["session-one", "session-two"])
		await engine.query(
			"INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES ($1,$2,'agent',$3,'codex','fixture','fixture','fixture','fixture','explicit',$4,$4)",
			[id, ORG, `codex:${id}`, createdAt],
		);
}

afterEach(() => vi.useRealTimers());

it("lets only the original Tedi re-ask, and only once", async () => {
	const { client } = await fixture();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	const reask = {
		requestId: ASK,
		expectedRequestVersion: 1,
		action: "reask",
		note: "Still needed for the current review.",
	} as const;
	await expect(client("other").review(reask)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const reasked = await client().review(reask);

	vi.setSystemTime(new Date("2026-10-21T10:00:00.000Z"));
	await expect(
		client().review({
			...reask,
			expectedRequestVersion: reasked.version,
			note: "Please reply again.",
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

it("requires evidence for the current answer and records a continuation only once", async () => {
	const { client, answer, engine } = await fixture();
	await answer();
	const insertEvent = (
		id: string,
		org: string,
		tedi: string,
		kind: string,
		at: string,
	) =>
		engine.query(
			"INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,run_id,runtime_backend,created_at,payload) VALUES ($1,$2,$3,$4,'continued-run','cloudflare-agents',$5,'{}')",
			[id, org, tedi, kind, at],
		);
	const review = client().review;
	const input = {
		requestId: ASK,
		expectedRequestVersion: 2,
		action: "continued",
		responseId: ANSWER,
		evidenceId: "action",
		note: "Updated the review and checked its saved date.",
	} as const;
	for (const event of [
		["old", ORG, TEDI, "tool.completed", createdAt],
		["foreign", "other-org", TEDI, "tool.completed", now],
		["other-owner", ORG, "other", "tool.completed", now],
		["queued", ORG, TEDI, "run.started", now],
	] as const) {
		await insertEvent(...event);
		await expect(
			review({ ...input, evidenceId: event[0] }),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
	}
	await insertEvent("action", ORG, TEDI, "tool.completed", now);
	await expect(
		review({
			...input,
			responseId: "00000000-0000-4000-8000-000000000099",
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	const continued = await review(input);
	expect((await review(input)).version).toBe(continued.version);
});

it("keeps external-agent ownership fenced to the original session and directs its review there", async () => {
	const { engine, db, dispatch } = await fixture({
		seed: seedAgent,
		ask: { creator: agent },
	});
	await dispatch(Date.parse(now));
	const [directed] = (
		await engine.query<{ metadata: unknown }>(
			"SELECT metadata FROM work_interactions WHERE target_type='external_agent' AND target_id='agent'",
		)
	).rows;
	expect(directed?.metadata).toMatchObject({
		sessionId: "codex:session-one",
		reviewRequestId: ASK,
	});
	const review = {
		orgId: ORG,
		interactionId: ASK,
		expectedVersion: 1,
		action: "close",
		note: "Rechecked the source; no decision remains.",
		now,
	} as const;
	await expect(
		reviewWorkInteraction(db, {
			...review,
			actor: {
				...agent,
				sessionId: "session-two",
				externalSessionKey: "codex:session-two",
			},
		}),
	).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	await expect(
		reviewWorkInteraction(db, { ...review, actor: agent }),
	).resolves.toMatchObject({
		status: "cancelled",
	});
});

it("does not wake the executor for an answered delete card whose Work changed since", async () => {
	const { db, engine, dispatch, answer, wake } = await fixture({
		ask: {
			subject: "Delete the paused copy?",
			prompt: "Delete before it resumes?",
			metadata: {
				decisionSources: [
					{ kind: "work", id: WORK, version: 1, commentCount: 0 },
				],
			},
		},
	});
	await answer();
	await engine.query(
		"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('credit',$1,$2,'user','Credits renewed; the instance is live production.',$3)",
		[ORG, WORK, now],
	);
	const dueAt = Date.parse(now) + 360_000;
	expect(
		await listDueWorkInteractionReviews(db, new Date(dueAt).toISOString()),
	).toMatchObject([{ id: ASK }]);
	await dispatch(dueAt);
	await dispatch(dueAt + 360_000);
	expect(wake).not.toHaveBeenCalled();
	expect(
		(
			await engine.query(
				"SELECT id FROM work_interactions WHERE metadata->>'replacesDecisionId'=$1",
				[ASK],
			)
		).rows,
	).toHaveLength(0);
});

it.each([
	{ asker: "agent session", creator: agent },
	{ asker: "tedi", creator: { type: "tedi", id: TEDI } as const },
])(
	"notes a withdrawn question on its Work and wakes the $asker that asked, once",
	async ({ creator }) => {
		const { db, engine, tick, wake } = await fixture({
			seed: seedAgent,
			ask: {
				creator,
				subject: "Delete the paused copy?",
				metadata: {
					decisionSources: [
						{ kind: "work", id: WORK, version: 1, commentCount: 0 },
					],
				},
			},
		});
		// The accountable tedi did not ask, so the news is not for it.
		await engine.query(
			"UPDATE work_items SET version=2, accountable_owner_type='tedi', accountable_owner_id='other' WHERE id=$1",
			[WORK],
		);
		const wait = { orgId: ORG, workItemId: WORK };
		const { cursor } = await readWorkWaitPage(db, wait);
		expect(await refreshDecisionSourceCards(db, ORG, "person")).toMatchObject({
			superseded: 1,
		});

		const notes = await engine.query<{ body: string }>(
			"SELECT body FROM work_item_comments WHERE work_item_id=$1",
			[WORK],
		);
		expect(notes.rows).toHaveLength(1);
		expect(notes.rows[0]?.body).toContain("Delete the paused copy?");
		expect(notes.rows[0]?.body).toContain("metadata.decisionSources");
		expect((await readWorkWaitPage(db, { ...wait, cursor })).changes).toEqual([
			expect.objectContaining({ kind: "event", type: "comment" }),
		]);
		const timer = () =>
			engine.query("SELECT 1 FROM work_due WHERE object_id=$1", [ASK]);
		expect((await timer()).rows).toHaveLength(1);

		const at = Date.now() + 1_000;
		// A failed wake keeps its timer and is tried again on the next tick.
		if (creator.type === "tedi") {
			wake.mockRejectedValueOnce(new Error("runtime unavailable"));
			await expect(tick(at)).rejects.toThrow();
			expect((await timer()).rows).toHaveLength(1);
			wake.mockClear();
		}
		await tick(at + 120_000);
		await tick(at + 240_000);
		expect((await timer()).rows).toHaveLength(0);
		const directed = await engine.query<{ prompt: string }>(
			"SELECT prompt FROM work_interactions WHERE target_type='external_agent' AND target_id='agent' AND metadata->>'reviewRequestId'=$1",
			[ASK],
		);
		const byInbox = creator.type === "external_agent";
		expect(directed.rows).toHaveLength(byInbox ? 1 : 0);
		expect(wake).toHaveBeenCalledTimes(byInbox ? 0 : 1);
	},
);

it("keeps a protected question open and answerable after its Work completes", async () => {
	const { db, engine, answer } = await fixture({
		seed: seedAgent,
		ask: {
			creator: agent,
			subject: "Cancel the duplicate question?",
			metadata: {
				protected: true,
				decisionSources: [
					{ kind: "work", id: WORK, version: 1, commentCount: 0 },
				],
			},
		},
	});
	await engine.query(
		"UPDATE work_items SET version=2, disposition='completed' WHERE id=$1",
		[WORK],
	);
	expect(await refreshDecisionSourceCards(db, ORG, "person")).toMatchObject({
		scanned: 1,
		superseded: 0,
	});
	const [row] = (
		await listWorkInteractionInbox(db, {
			orgId: ORG,
			targetType: "user",
			targetId: "person",
			states: ["open"],
			limit: 1,
			observedAt: now,
		})
	).data;
	expect(deckCardHandled(row!)).toBe(false);
	await answer();
});

it("keeps a captured session question's words off its Work when it is withdrawn", async () => {
	const { db, engine } = await fixture({
		seed: seedAgent,
		ask: {
			creator: agent,
			subject: "Delete the private draft?",
			metadata: { schema: "tedix.decision-capture.v1" },
		},
	});
	await refreshDecisionSourceCards(db, ORG, "person");
	const { rows } = await engine.query<{ body: string }>(
		"SELECT body FROM work_item_comments WHERE work_item_id=$1",
		[WORK],
	);
	expect(rows).toHaveLength(1);
	expect(rows[0]?.body).not.toContain("private draft");
});

it.each(["an edit", "a change without an edit"])(
	"shows the person who asked that %s ended their question, and why",
	async (change) => {
		const { db, engine, env } = await fixture({
			seed: async (engine) => {
				await engine.query(
					"INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('asker',$1,'asker','asker@example.test','member','active')",
					[ORG],
				);
			},
			ask: {
				creator: { type: "user", id: "asker" },
				subject: "Refund the deposit?",
				metadata: {
					decisionSources: [
						{ kind: "work", id: WORK, version: 1, commentCount: 0 },
					],
				},
			},
		});
		const asker = createRouterClient(workInteractionsContractRouter, {
			context: {
				authType: "user",
				userId: "asker",
				userRole: "member",
				user: {
					aud: "test",
					dct: ORG,
					exp: 2,
					iat: 1,
					iss: "https://auth.example.test",
					permissions: [],
					roles: [],
					sub: "asker",
				},
				organizationId: ORG,
				env,
				db,
				headers: new Headers(),
				url: new URL("https://api.example.test/rpc"),
			} as BaseContext,
		});
		const open = { states: ["open" as const], workItemId: WORK };
		expect((await asker.listOutbox(open)).data).toHaveLength(1);

		const pastWork = crypto.randomUUID();
		const olderWithdrawals = [crypto.randomUUID(), crypto.randomUUID()]
			.sort()
			.reverse();
		const oldWithdrawal = crypto.randomUUID();
		const yesterday = new Date(Date.now() - 86_400_000).toISOString();
		await engine.query(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,'Past requests',$3,'test')",
			[pastWork, ORG, createdAt],
		);
		await engine.query(
			`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			 SELECT md5('ordinary expiry' || n)::uuid::text,$1,$2,'question','Expired request','Any news?','user','asker','user','person',$3
			 FROM generate_series(1,50) n
			 UNION ALL
			 SELECT id,$1,$2,'question','Withdrawn request','Any news?','user','asker','user','person',$3
			 FROM unnest($4::text[]) AS withdrawals(id)`,
			[ORG, pastWork, now, [...olderWithdrawals, oldWithdrawal]],
		);
		await engine.query(
			`UPDATE work_interactions SET status='expired',version=version+1,resolution_fence=id,
				expired_at=CASE WHEN id=$3 THEN created_at ELSE $4 END
			 WHERE org_id=$1 AND work_item_id=$2`,
			[ORG, pastWork, oldWithdrawal, yesterday],
		);
		await engine.query(
			`INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,metadata,created_at)
			 SELECT id,org_id,work_item_id,'system','The task was completed.',
				jsonb_build_object('source','interaction-expiry','requestId',id,'cause','work_closed'),expired_at
			 FROM work_interactions WHERE org_id=$1 AND id=ANY($2::text[])`,
			[ORG, [...olderWithdrawals, oldWithdrawal]],
		);

		if (change === "an edit") {
			await updateWorkItemSpecification(db, {
				orgId: ORG,
				workItemId: WORK,
				actor: { type: "user", id: "person" },
				description: "The customer already has the deposit back.",
			});
			// Nobody has opened a list yet: the edit itself withdrew it.
			const { rows } = await engine.query(
				"SELECT status FROM work_interactions WHERE id=$1",
				[ASK],
			);
			expect(rows).toEqual([{ status: "expired" }]);
		} else
			await engine.query("UPDATE work_items SET version=2 WHERE id=$1", [WORK]);

		expect((await asker.listOutbox(open)).data).toEqual([]);
		const withdrawal = { cause: "changed_sources", at: expect.any(String) };
		const recent = { recentWithdrawals: true, limit: 1 };
		const first = await asker.listOutbox(recent);
		expect(first.data).toEqual([
			expect.objectContaining({
				effectiveState: "expired",
				request: expect.objectContaining({
					id: ASK,
					metadata: expect.objectContaining({ withdrawal }),
				}),
			}),
		]);
		expect(first.nextCursor).toEqual({ at: expect.any(String), id: ASK });
		const second = await asker.listOutbox({
			...recent,
			cursor: first.nextCursor!,
		});
		expect(second.data.map((row) => row.request.id)).toEqual([
			olderWithdrawals[0],
		]);
		expect(second.nextCursor).toEqual({
			at: yesterday,
			id: olderWithdrawals[0],
		});
		const last = await asker.listOutbox({
			...recent,
			cursor: second.nextCursor!,
		});
		expect(last.data.map((row) => row.request.id)).toEqual([
			olderWithdrawals[1],
		]);
		expect(last.nextCursor).toBeNull();
		expect(
			(await asker.get({ requestId: ASK })).request.metadata,
		).toMatchObject({ withdrawal });
		const notes = await engine.query<{ body: string }>(
			"SELECT body FROM work_item_comments WHERE work_item_id=$1",
			[WORK],
		);
		expect(notes.rows).toHaveLength(1);
		expect(notes.rows[0]?.body).toContain("changed after it was asked");
	},
);

it("keeps a question open when its task only gets a comment", async () => {
	const { db, engine } = await fixture({
		ask: {
			creator: { type: "user", id: "person" },
			subject: "Refund the deposit?",
			metadata: {
				decisionSources: [
					{ kind: "work", id: WORK, version: 1, commentCount: 0 },
				],
			},
		},
	});
	await engine.query(
		"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('late',$1,$2,'user','Any news?',$3)",
		[ORG, WORK, now],
	);
	expect(
		await withdrawOutdatedQuestions(db, { orgId: ORG, workItemId: WORK }),
	).toBe(0);
});

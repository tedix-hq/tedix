import { createRouterClient } from "@orpc/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import {
	listDueWorkInteractionReviews,
	reviewWorkInteraction,
} from "@tedix/db/queries/work-items/interaction-reviews";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import type { BaseContext } from "../rpc/orpc";
import { dispatchInteractionReviews } from "./interaction-follow-through";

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
		"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES ('member',$1,'person','person-sub','person@example.test','owner','active')",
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
	return { engine, db, dispatch, client, answer, wake };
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
	await expect(client("other").review(reask)).rejects.toThrow(
		"Only the original",
	);
	const reasked = await client().review(reask);

	vi.setSystemTime(new Date("2026-10-21T10:00:00.000Z"));
	await expect(
		client().review({
			...reask,
			expectedRequestVersion: reasked.version,
			note: "Please reply again.",
		}),
	).rejects.toThrow("only once");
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
		await expect(review({ ...input, evidenceId: event[0] })).rejects.toThrow(
			"evidence was not found",
		);
	}
	await insertEvent("action", ORG, TEDI, "tool.completed", now);
	const continued = await review(input);
	expect((await review(input)).version).toBe(continued.version);
	await expect(
		review({
			...input,
			expectedRequestVersion: continued.version,
			responseId: "00000000-0000-4000-8000-000000000099",
		}),
	).rejects.toThrow("current exact answer");
});

it("keeps external-agent ownership fenced to the original session and directs its review there", async () => {
	const owner = {
		type: "external_agent",
		id: "agent",
		sessionId: "session-one",
		externalSessionKey: "codex:session-one",
	} as const;
	const { engine, db, dispatch } = await fixture({
		seed: async (engine) => {
			await engine.query(
				"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES ('agent',$1,'fixture-agent','Fictional coding agent','api_key','fixture-key','user','person',$2,$2)",
				[ORG, createdAt],
			);
			for (const id of ["session-one", "session-two"])
				await engine.query(
					"INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES ($1,$2,'agent',$3,'codex','fixture','fixture','fixture','fixture','explicit',$4,$4)",
					[id, ORG, `codex:${id}`, createdAt],
				);
		},
		ask: { creator: owner },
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
				...owner,
				sessionId: "session-two",
				externalSessionKey: "codex:session-two",
			},
		}),
	).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	await expect(
		reviewWorkInteraction(db, { ...review, actor: owner }),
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

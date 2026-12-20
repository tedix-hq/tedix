import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interactions";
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
	seed?: (sqlite: DatabaseSync) => void;
	ask?: Partial<Parameters<typeof createWorkInteraction>[1]>;
} = {}) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES (?,?,'River','river','active')",
		)
		.run(TEDI, ORG);
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('other',?,'Brook','brook','active')",
		)
		.run(ORG);
	sqlite
		.prepare(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES ('member',?,'person','person-sub','person@example.test','owner','active')",
		)
		.run(ORG);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,'Fictional review',?,'test')",
		)
		.run(WORK, ORG, createdAt);
	seed?.(sqlite);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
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
		DB: facade,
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
	const answer = () => {
		sqlite
			.prepare(
				"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES (?,?,?,2,'answer-fence','user','person','Next Monday','answer',1,?)",
			)
			.run(ANSWER, ORG, ASK, now);
	};
	return { sqlite, db, env, client, answer, wake };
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
	const { client, answer, sqlite } = await fixture();
	answer();
	const insertEvent = sqlite.prepare(
		"INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,run_id,runtime_backend,created_at,payload) VALUES (?,?,?,?,'continued-run','cloudflare-agents',?,'{}')",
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
		insertEvent.run(...event);
		await expect(review({ ...input, evidenceId: event[0] })).rejects.toThrow(
			"evidence was not found",
		);
	}
	insertEvent.run("action", ORG, TEDI, "tool.completed", now);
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
	const { sqlite, db, env } = await fixture({
		seed: (sqlite) => {
			sqlite
				.prepare(
					"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES ('agent',?,'fixture-agent','Fictional coding agent','api_key','fixture-key','user','person',?,?)",
				)
				.run(ORG, createdAt, createdAt);
			for (const id of ["session-one", "session-two"])
				sqlite
					.prepare(
						"INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES (?,?,'agent',?,'codex','fixture','fixture','fixture','fixture','explicit',?,?)",
					)
					.run(id, ORG, `codex:${id}`, createdAt, createdAt);
		},
		ask: { creator: owner },
	});
	await dispatchInteractionReviews(env, Date.parse(now));
	const directed = sqlite
		.prepare(
			"SELECT metadata FROM work_interactions WHERE target_type='external_agent' AND target_id='agent'",
		)
		.get() as { metadata: string };
	expect(JSON.parse(directed.metadata)).toMatchObject({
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
	const { db, env, sqlite, answer, wake } = await fixture({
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
	answer();
	sqlite
		.prepare(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('credit',?,?,'user','Credits renewed; the instance is live production.',?)",
		)
		.run(ORG, WORK, now);
	const dueAt = Date.parse(now) + 360_000;
	expect(
		await listDueWorkInteractionReviews(db, new Date(dueAt).toISOString()),
	).toMatchObject([{ id: ASK }]);
	await dispatchInteractionReviews(env, dueAt);
	await dispatchInteractionReviews(env, dueAt + 360_000);
	expect(wake).not.toHaveBeenCalled();
	expect(
		sqlite
			.prepare(
				"SELECT id FROM work_interactions WHERE json_extract(metadata,'$.replacesDecisionId')=?",
			)
			.all(ASK),
	).toHaveLength(0);
});

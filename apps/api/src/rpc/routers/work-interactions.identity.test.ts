import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workspaceWorkInbox } from "./work-interactions-delegation";
import { workInteractionsContractRouter } from "./work-interactions";
import type { OrganizationInteractionRuntime } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import {
	getWorkInteraction,
	listWorkInteractionResponses,
	respondToWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import { getWorkRunBlockWait } from "@tedix/db/queries/work-items/run-block";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";

function fixture(
	publish?: (request: Request) => Promise<Response>,
	pilot?: OrganizationInteractionRuntime,
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,?,'test')",
		)
		.run(
			WORK_ITEM_ID,
			ORG_ID,
			"Targeted interaction",
			"2026-08-21T00:00:00.000Z",
		);
	const insertMember = sqlite.prepare(`INSERT INTO organization_members
		(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES (?,?,?,?,?,?,'active')`);
	insertMember.run(
		"membership-owner",
		ORG_ID,
		"owner-id",
		"owner-sub",
		"owner@tedix.test",
		"owner",
	);
	insertMember.run(
		"membership-target",
		ORG_ID,
		"target-id",
		"target-sub",
		"target@tedix.test",
		"admin",
	);
	insertMember.run(
		"membership-other",
		ORG_ID,
		"other-id",
		"other-sub",
		"other@tedix.test",
		"member",
	);
	const facade = createD1Facade(sqlite);
	const clientFor = (identity: {
		userId: string;
		sub: string;
		role: "owner" | "admin" | "member";
	}) =>
		createRouterClient(workInteractionsContractRouter, {
			context: {
				authType: "user",
				db: createDbClient(facade),
				env: {
					ENVIRONMENT: "test",
					DB: facade,
					...(publish ? { MCP_SERVICE: { fetch: publish } } : {}),
					...(pilot
						? {
								ORGANIZATION_INTERACTION_PILOT: ORG_ID,
								WORKSPACE_RUNTIME: pilot,
							}
						: {}),
				} as CloudflareEnv,
				headers: new Headers(),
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
	return {
		sqlite,
		kernel: (approver?: string) =>
			createRouterClient(workInteractionsContractRouter, {
				context: {
					db: createDbClient(facade),
					env: { ENVIRONMENT: "test", DB: facade },
					organizationId: ORG_ID,
					serviceBindingPrincipal: "mcp-edge",
					url: new URL("https://api.test/rpc/workInteractions/cancel"),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Acting-User": "owner-sub",
						"X-Tedix-Tedi-Scopes": "mcp:messaging.write",
						...(approver ? { "X-Tedix-Approved-Tool-User": approver } : {}),
					}),
				} as BaseContext,
			}),
		owner: clientFor({ userId: "owner-id", sub: "owner-sub", role: "owner" }),
		target: clientFor({
			userId: "target-id",
			sub: "target-sub",
			role: "admin",
		}),
		other: clientFor({ userId: "other-id", sub: "other-sub", role: "member" }),
	};
}

async function createTargetedInteraction(
	owner: ReturnType<typeof fixture>["owner"],
) {
	return owner.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Need an exact answer",
		prompt: "Review the admission evidence.",
		requestedFrom: { type: "user", id: "target-id" },
	});
}

describe("Work interaction canonical actor projections", () => {
	it("lets a private workspace answer only its owner's current, ordinary requests", async () => {
		const { sqlite, owner } = fixture();
		const db = createD1Facade(sqlite);
		const env = {
			DB: db,
			CORE_STORE: "d1",
			ENVIRONMENT: "test",
		} as CloudflareEnv;
		const workspaceId = crypto.randomUUID();
		const sender = {
			organizationId: ORG_ID,
			workspaceId,
			senderSubject: "target-sub",
		};
		const inbox = (input: Record<string, unknown>) =>
			withCoreStore(env, () =>
				workspaceWorkInbox(env, { ...sender, ...input }, () => {}),
			);
		try {
			await createOsWorkspace(createDbClient(db), {
				id: workspaceId,
				organizationId: ORG_ID,
				name: "Personal desk",
				visibility: "private",
				ownerUserId: sender.senderSubject,
				createdById: sender.senderSubject,
				createdByKind: "user",
			});
			const request = await createTargetedInteraction(owner);
			const other = await owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				reason: "Ask the other team member.",
				subject: "Another question",
				prompt: "What should we do next?",
				requestedFrom: { type: "user", id: "other-id" },
			});
			expect(await inbox({ action: "list", page: {} })).toMatchObject({
				requests: [
					{ id: request.id, version: request.version, canAnswer: true },
				],
			});
			await expect(
				inbox({ senderSubject: "other-sub", action: "list", page: {} }),
			).rejects.toThrow("own private workspace");
			const answer = {
				body: "The evidence is ready.",
				expectedRequestVersion: request.version,
			};
			await expect(
				inbox({ action: "answer", answer: { ...answer, requestId: other.id } }),
			).rejects.toThrow("cannot be answered");
			await expect(
				inbox({
					action: "answer",
					answer: {
						...answer,
						requestId: request.id,
						expectedRequestVersion: request.version + 1,
					},
				}),
			).rejects.toThrow();
			expect(
				await inbox({
					action: "answer",
					answer: { ...answer, requestId: request.id },
				}),
			).toMatchObject({ requestId: request.id });
			expect(await inbox({ action: "list", page: {} })).toMatchObject({
				requests: [],
			});
		} finally {
			sqlite.close();
		}
	});

	it("shows the Work held by an open question and its active dependency edges", async () => {
		const { sqlite, owner, target, other } = fixture();
		try {
			const request = await createTargetedInteraction(owner);
			const active = crypto.randomUUID();
			const finished = crypto.randomUUID();
			const reference = crypto.randomUUID();
			const contract = '{"version":1,"doneLooksLike":"Finish the Work"}';
			sqlite
				.prepare(
					"UPDATE work_items SET disposition='accepted', acceptance_contract=? WHERE id=?",
				)
				.run(contract, WORK_ITEM_ID);
			const insertWork = sqlite.prepare(
				"INSERT INTO work_items (id,org_id,title,disposition,acceptance_contract,created_at,admission_spec_revision) VALUES (?,?,?,?,?,?,'test')",
			);
			for (const [id, title, disposition, relation] of [
				[active, "Dependent Work", "accepted", "blocks"],
				[finished, "Completed Work", "completed", "blocks"],
				[reference, "Referenced Work", "accepted", "references"],
			] as const) {
				insertWork.run(
					id,
					ORG_ID,
					title,
					disposition,
					contract,
					request.requestedAt,
				);
				sqlite
					.prepare(
						"INSERT INTO work_item_relations (id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES (?,?,?,?,?,?)",
					)
					.run(
						crypto.randomUUID(),
						ORG_ID,
						WORK_ITEM_ID,
						id,
						relation,
						request.requestedAt,
					);
			}

			const read = async () =>
				(await target.listInbox({ states: ["open"] })).data.find(
					(row) => row.request.id === request.id,
				)?.blockedWorkItems;
			expect(await read()).toEqual([
				{ id: WORK_ITEM_ID, title: "Targeted interaction" },
				{ id: active, title: "Dependent Work" },
			]);
			expect((await other.listInbox({ states: ["open"] })).data).toEqual([]);

			sqlite
				.prepare("UPDATE work_items SET handed_in_at=? WHERE id=?")
				.run(request.requestedAt, WORK_ITEM_ID);
			expect(await read()).toEqual([
				{ id: WORK_ITEM_ID, title: "Targeted interaction" },
			]);
		} finally {
			sqlite.close();
		}
	});

	it("lists cards without writing when a blocker condition has cleared", async () => {
		const { sqlite, owner, target } = fixture();
		try {
			const request = await createTargetedInteraction(owner);
			// Rewrite the stored card directly; the interaction guards are not under test.
			sqlite.exec(
				"DROP TRIGGER work_interaction_update_guard; DROP TRIGGER work_interaction_delegation_guard",
			);
			sqlite
				.prepare(
					"UPDATE work_interactions SET creator_type='system', metadata=? WHERE id=?",
				)
				.run(
					JSON.stringify({
						resolveWhen: { kind: "blocker_resolved", workItemId: WORK_ITEM_ID },
					}),
					request.id,
				);
			sqlite
				.prepare("UPDATE work_items SET disposition='completed' WHERE id=?")
				.run(WORK_ITEM_ID);
			sqlite.exec("PRAGMA query_only = ON");
			const inbox = await target.listInbox({ states: ["open"] });
			expect(inbox.data.map((row) => row.request.id)).toContain(request.id);
			expect(
				sqlite
					.prepare("SELECT status FROM work_interactions WHERE id=?")
					.get(request.id),
			).toMatchObject({ status: "open" });
		} finally {
			sqlite.close();
		}
	});

	it("keeps pagination complete when a page contains only withheld legacy cards", async () => {
		const { sqlite, owner, target } = fixture();
		const stale = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Delete the paused copy?",
			prompt: "No credit reply has arrived.",
			reason: "Deletion requires its owner.",
			requestedFrom: { type: "user", id: "target-id" },
		});
		const current = await createTargetedInteraction(owner);
		// Rewrite the stored card directly; the interaction guards are not under test.
		sqlite.exec(
			"DROP TRIGGER work_interaction_update_guard; DROP TRIGGER work_interaction_delegation_guard",
		);
		sqlite
			.prepare("UPDATE work_interactions SET created_at=? WHERE id=?")
			.run("2026-01-02T00:00:00.000Z", stale.id);
		sqlite
			.prepare("UPDATE work_interactions SET created_at=? WHERE id=?")
			.run("2026-01-01T00:00:00.000Z", current.id);
		const first = await target.listInbox({ states: ["open"], limit: 1 });
		expect(first.data).toEqual([]);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).not.toBeNull();
		const next = await target.listInbox({
			states: ["open"],
			limit: 1,
			cursor: first.nextCursor!,
		});
		expect(next.data.map((row) => row.request.id)).toEqual([current.id]);
	});

	it.each(["listInbox", "listCliInboxProjection"] as const)(
		"%s pages past an invalid stored request without losing valid questions",
		async (method) => {
			const { sqlite, owner, target } = fixture();
			try {
				const create = (subject: string) =>
					owner.create({
						workItemId: WORK_ITEM_ID,
						kind: "question",
						reason: "Only the asked person can decide this.",
						subject,
						prompt: `Review: ${subject}`,
						requestedFrom: { type: "user", id: "target-id" },
					});
				const newer = await create("Newer question");
				const invalid = await create("Legacy question");
				const older = await create("Older question");
				sqlite.exec(
					"DROP TRIGGER work_interaction_update_guard; DROP TRIGGER work_interaction_delegation_guard",
				);
				const setCreatedAt = sqlite.prepare(
					"UPDATE work_interactions SET created_at=? WHERE id=?",
				);
				const legacyTimestamp = "2026-01-02 00:00:00";
				setCreatedAt.run("2026-01-03T00:00:00.000Z", newer.id);
				setCreatedAt.run(legacyTimestamp, invalid.id);
				setCreatedAt.run("2026-01-01T00:00:00.000Z", older.id);

				const list = target[method];
				const first = await list({ states: ["open"], limit: 1 });
				expect(first.data.map((row) => row.request.id)).toEqual([newer.id]);
				const second = await list({
					states: ["open"],
					limit: 1,
					cursor: first.nextCursor!,
				});
				expect(second).toMatchObject({
					data: [],
					hasMore: true,
					nextCursor: { at: legacyTimestamp, id: invalid.id },
				});
				const last = await list({
					states: ["open"],
					limit: 1,
					cursor: second.nextCursor!,
				});
				expect(last.data.map((row) => row.request.id)).toEqual([older.id]);
				expect(last).toMatchObject({ hasMore: false, nextCursor: null });

				const combined = await list({ states: ["open"], limit: 3 });
				expect(combined.data.map((row) => row.request.id)).toEqual([
					newer.id,
					older.id,
				]);
				const searched = await list({ subjectSearch: "OLDER", limit: 1 });
				expect(searched.data.map((row) => row.request.id)).toEqual([older.id]);
				expect(searched).toMatchObject({ hasMore: false, nextCursor: null });
			} finally {
				sqlite.close();
			}
		},
	);

	it("withholds a stale deletion card and refuses Yes after a credit reply arrives", async () => {
		const { sqlite, owner, target } = fixture();
		const tediId = "00000000-0000-4000-8000-000000000003";
		const before = "2026-10-21T17:16:00.000Z";
		sqlite
			.prepare(
				"INSERT INTO tedi_email_threads (id,organization_id,tedi_id,subject_norm,last_message_at,updated_at) VALUES (?,?,?,?,?,?)",
			)
			.run("credit-thread", ORG_ID, tediId, "credit request", before, before);
		const request = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Delete the paused database copy?",
			prompt: "No reply to the credit request. Delete the paused copy?",
			reason: "Deletion needs the owner.",
			requestedFrom: { type: "user", id: "target-id" },
			metadata: {
				decisionSources: [
					{
						kind: "email_thread",
						id: "credit-thread",
						tediId,
						updatedAt: before,
						lastMessageAt: before,
						messageCount: 0,
					},
				],
			},
		});
		expect(
			(await target.listInbox({ states: ["open"] })).data.map(
				(row) => row.request.id,
			),
		).toContain(request.id);
		// The vendor approves credits after the card is displayed; the resource can stay running.
		sqlite
			.prepare(
				"UPDATE tedi_email_threads SET last_message_at=?,updated_at=? WHERE id=?",
			)
			.run(
				"2026-10-21T19:35:00.000Z",
				"2026-10-21T19:35:00.000Z",
				"credit-thread",
			);
		expect(
			(await target.listInbox({ states: ["open"] })).data.map(
				(row) => row.request.id,
			),
		).not.toContain(request.id);
		expect((await target.get({ requestId: request.id })).canRespond).toBe(
			false,
		);
		await expect(
			target.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "answer",
				body: "Yes: Delete",
				resolvesRequest: true,
			}),
		).rejects.toThrow(/sources changed|cannot be verified/);
		expect(
			sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(request.id)?.status,
		).toBe("open");
		expect(
			sqlite
				.prepare(
					"SELECT id FROM work_interaction_responses WHERE interaction_id=?",
				)
				.all(request.id),
		).toEqual([]);
		const { refreshDecisionSourceCards } =
			await import("../../services/decision-sources");
		const db = createDbClient(createD1Facade(sqlite));
		expect(
			await refreshDecisionSourceCards(db, ORG_ID, "other-id"),
		).toMatchObject({ superseded: 0 });
		expect(
			await refreshDecisionSourceCards(db, ORG_ID, "target-id"),
		).toMatchObject({ superseded: 1 });
		expect(
			await refreshDecisionSourceCards(db, ORG_ID, "target-id"),
		).toMatchObject({ superseded: 0 });
		expect((await target.get({ requestId: request.id })).effectiveState).toBe(
			"expired",
		);
		expect(
			sqlite
				.prepare(
					"SELECT id FROM work_interaction_responses WHERE interaction_id=?",
				)
				.all(request.id),
		).toEqual([]);
	});

	it("answers same-subject Check questions independently", async () => {
		const { sqlite, target } = fixture();
		const db = createDbClient(createD1Facade(sqlite));
		const checks = [
			{
				workId: WORK_ITEM_ID,
				requestId: "00000000-0000-4000-8000-000000000011",
				askedAt: "2026-08-21T01:00:00.000Z",
				prompt:
					"Database verification credentials are missing. Reply once access is available.",
				answer: "The test database is now available to the verifier.",
			},
			{
				workId: "00000000-0000-4000-8000-000000000012",
				requestId: "00000000-0000-4000-8000-000000000013",
				askedAt: "2026-08-21T02:00:00.000Z",
				prompt:
					"Dashboard verification credentials are missing. Reply once access is available.",
				answer: "The test dashboard is now available to the verifier.",
			},
		] as const;
		const insertQuestion = sqlite.prepare(
			`INSERT INTO work_interactions
				(id, org_id, work_item_id, kind, subject, prompt, creator_type, creator_id, target_type, target_id, created_at, metadata)
			 VALUES (?, ?, ?, 'question', 'Decide on an independent Check', ?, 'system', 'tedix', 'user', 'target-id', ?, '{"source":"work-run-block"}')`,
		);
		const setBlock = sqlite.prepare(
			"UPDATE work_items SET metadata = ? WHERE org_id = ? AND id = ?",
		);
		sqlite
			.prepare(
				"INSERT INTO work_items (id, org_id, title, created_at, admission_spec_revision) VALUES (?, ?, 'Second Check', ?, 'test')",
			)
			.run(checks[1].workId, ORG_ID, checks[0].askedAt);
		const wait = "Waiting for the owner's answer";
		for (const check of checks) {
			setBlock.run(
				JSON.stringify({
					runBlock: {
						kind: "person",
						version: 1,
						interactionId: check.requestId,
						detail: wait,
					},
				}),
				ORG_ID,
				check.workId,
			);
			insertQuestion.run(
				check.requestId,
				ORG_ID,
				check.workId,
				check.prompt,
				check.askedAt,
			);
		}
		const waitFor = (workId: string) =>
			getWorkRunBlockWait(db, ORG_ID, workId, checks[1].askedAt);
		expect(await waitFor(checks[0].workId)).toBe(wait);
		expect(await waitFor(checks[1].workId)).toBe(wait);
		for (const check of checks) {
			const saved = await target.respond({
				requestId: check.requestId,
				expectedRequestVersion: 1,
				responseKind: "answer",
				body: check.answer,
				resolvesRequest: true,
			});
			expect(saved.request.workItemId).toBe(check.workId);
			expect(saved.response.body).toBe(check.answer);
			expect(await waitFor(check.workId)).toBeNull();
			if (check === checks[0])
				expect(await waitFor(checks[1].workId)).toBe(wait);
		}
	});

	it("keeps a card with new Work comments visible and requires reviewing them before answering", async () => {
		const { sqlite, owner, target } = fixture();
		const request = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Keep the draft?",
			prompt: "The draft needs your editorial choice.",
			reason: "Only you know the intended audience.",
			requestedFrom: { type: "user", id: "target-id" },
			metadata: {
				decisionSources: [
					{ kind: "work", id: WORK_ITEM_ID, version: 1, commentCount: 0 },
				],
			},
		});
		const through = new Date(
			Date.parse(request.requestedAt) + 1000,
		).toISOString();
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('new-fact',?,?,'user','The audience has changed.',?)",
			)
			.run(ORG_ID, WORK_ITEM_ID, through);
		expect(
			(await target.listInbox({ states: ["open"] })).data.map(
				(row) => row.request.id,
			),
		).toContain(request.id);
		expect((await target.get({ requestId: request.id })).canRespond).toBe(true);
		await expect(
			target.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "answer",
				body: "Keep it",
				resolvesRequest: true,
			}),
		).rejects.toThrow(
			"There is a newer note on the linked task since this was asked.",
		);
		const { refreshDecisionSourceCards } =
			await import("../../services/decision-sources");
		expect(
			await refreshDecisionSourceCards(
				createDbClient(createD1Facade(sqlite)),
				ORG_ID,
				"target-id",
			),
		).toMatchObject({ superseded: 0 });
		expect((await target.get({ requestId: request.id })).effectiveState).toBe(
			"open",
		);
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_interactions").get()?.n,
		).toBe(1);
		await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Keep it",
			resolvesRequest: true,
			reviewedChangesThrough: through,
		});
		expect((await target.get({ requestId: request.id })).effectiveState).toBe(
			"resolved",
		);
	});

	it.each([false, true])(
		"rechecks a saved Yes before hook delivery (stale=%s)",
		async (stale) => {
			const { sqlite, owner, target } = fixture();
			const request = await owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				subject: "Delete the paused copy?",
				prompt: "Delete before it resumes?",
				reason: "Deletion needs a decision.",
				requestedFrom: { type: "user", id: "target-id" },
				metadata: {
					sessionId: "00000000-0000-4000-8000-000000000009",
					decisionSources: [
						{ kind: "work", id: WORK_ITEM_ID, version: 1, commentCount: 0 },
					],
				},
			});
			await target.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "answer",
				body: "Yes: Delete",
				resolvesRequest: true,
			});
			if (stale)
				sqlite
					.prepare(
						"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('credits',?,?,'user','Credits renewed; production is live.',?)",
					)
					.run(ORG_ID, WORK_ITEM_ID, new Date(Date.now() + 1000).toISOString());
			const pending = await target.listUndelivered({});
			expect(pending.data).toHaveLength(1);
			expect(pending.data[0]!.body).toContain(
				stale ? "Do not act on the earlier answer" : "Yes: Delete",
			);
			if (stale) expect(pending.data[0]!.body).toContain("production is live");
		},
	);

	it("keeps a replacement review card out of the asking session's delivery feed", async () => {
		const { sqlite, other, target } = fixture();
		const request = await other.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Delete the paused copy?",
			prompt: "Delete before it resumes?",
			reason: "Deletion needs a decision.",
			requestedFrom: { type: "user", id: "target-id" },
			metadata: {
				sessionId: "00000000-0000-4000-8000-000000000009",
				decisionSources: [
					{ kind: "work", id: WORK_ITEM_ID, version: 1, commentCount: 0 },
				],
			},
		});
		await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Yes: Delete",
			resolvesRequest: true,
		});
		sqlite
			.prepare("UPDATE work_items SET disposition='completed' WHERE id=?")
			.run(WORK_ITEM_ID);

		const pending = await other.listUndelivered({});
		expect(pending.data).toHaveLength(1);
		const [review] = (await target.listInbox({ states: ["cancelled"] })).data;
		expect(review?.request.metadata.replacesDecisionId).toBe(request.id);
		expect(pending.data[0]?.body).toContain("Do not act on the earlier answer");
		expect(pending.data[0]?.body).not.toContain(review!.request.id);
		await expect(
			other.get({ requestId: review!.request.id }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("learns the canonical Work project while keeping the decision personal", async () => {
		const { sqlite, owner, target } = fixture();
		const projectId = "00000000-0000-4000-8000-000000000004";
		sqlite
			.prepare(
				"UPDATE work_items SET project_id=?, admission_spec_revision='moved', version=version+1 WHERE id=? AND org_id=?",
			)
			.run(projectId, WORK_ITEM_ID, ORG_ID);
		const request = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Keep the pilot priority?",
			prompt: "Review the canonical project context.",
			reason: "Only the pilot owner can set its priority.",
			requestedFrom: { type: "user", id: "target-id" },
			metadata: {
				decisionDeck: {
					version: 1,
					kind: "decision",
					classId: "pilot.priority",
					proposal: "Keep the pilot priority?",
					whyNow: "The pilot is due soon",
					recommendation: "Keep its agreed scope",
					reversibility: "two_way",
					tasteOrStrategy: true,
					protectedEffects: [],
					blastRadius: "The pilot team",
					confidence: 0.9,
					costOfWaiting: "The team cannot plan",
					reasoning: "The scope is already documented",
					lessons: [],
					options: [
						{
							id: "keep",
							label: "Keep",
							intent: "approve",
							consequence: "Keep the priority",
							cost: "None",
						},
						{
							id: "reconsider",
							label: "Reconsider",
							intent: "reject",
							consequence: "Review the priority",
							cost: "Another review",
						},
					],
				},
			},
		});
		expect(request.projectId).toBeNull();
		await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Keep it",
			resolvesRequest: true,
			metadata: {
				source: "os-decision-card",
				decisionChoice: "approve",
				feedbackSignal: "approve-as-is",
				projectId: "forged-project",
				decisionContext: { projectId: "forged-project" },
			},
		});
		const row = sqlite
			.prepare(
				"SELECT actor_id,scope_kind,scope_id,metadata FROM learning_interaction_events WHERE target_id=?",
			)
			.get(request.id);
		expect(row).toMatchObject({
			actor_id: "target-sub",
			scope_kind: "personal",
			scope_id: "target-sub",
		});
		expect(JSON.parse(String(row?.metadata))).toMatchObject({
			projectId,
			decisionContext: { projectId, workItemId: WORK_ITEM_ID },
		});
		sqlite.close();
	});

	it("allows only the live Attempt's session to read a linked answer as executor", async () => {
		const { sqlite, owner, target } = fixture();
		const db = createD1Facade(sqlite);
		const now = new Date();
		const startedAt = now.toISOString();
		const expires = new Date(now.getTime() + 60_000).toISOString();
		const credentialExpires = new Date(now.getTime() + 600_000).toISOString();
		const otherWorkId = crypto.randomUUID();
		const principalId = crypto.randomUUID();
		const activeSessionId = crypto.randomUUID();
		const otherSessionId = crypto.randomUUID();
		const runner = (sessionId: string) =>
			createRouterClient(workInteractionsContractRouter, {
				context: {
					db: createDbClient(db),
					env: { ENVIRONMENT: "test", DB: db },
					organizationId: ORG_ID,
					serviceBindingPrincipal: "mcp-edge",
					url: new URL("https://api.test/rpc/workInteractions/get"),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Caller-Type": "mcp-edge-external-agent",
						"X-Tedix-External-Agent-Principal-Id": principalId,
						"X-Tedix-External-Agent-Session-Id": sessionId,
						"X-Tedix-External-Agent-Client-Record-Id": `client-${sessionId}`,
						"X-Tedix-Tedi-Scopes": "mcp:messaging.read mcp:messaging.write",
					}),
				} as BaseContext,
			});
		try {
			sqlite.exec(`
				UPDATE work_items SET disposition='accepted' WHERE id='${WORK_ITEM_ID}';
				INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision)
					VALUES ('${otherWorkId}','${ORG_ID}','Unrelated Work','${startedAt}','test');
				INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
					VALUES ('${principalId}','${ORG_ID}','runner','Runner','aih_m2m','fixture','platform','fixture');
				INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
					VALUES ('${activeSessionId}','${ORG_ID}','${principalId}','codex:runner','codex','1','fixture','fixture','1','explicit','${startedAt}','${startedAt}'),
						('${otherSessionId}','${ORG_ID}','${principalId}','codex:other','codex','1','fixture','fixture','1','explicit','${startedAt}','${startedAt}');
				INSERT INTO external_agent_mcp_credentials (id,organization_id,principal_id,session_id,client_record_id,mcp_server_id,mcp_server_url,issued_at,expires_at)
					VALUES ('credential-1','${ORG_ID}','${principalId}','${activeSessionId}','client-${activeSessionId}','server','https://mcp.example.test','${startedAt}','${credentialExpires}'),
						('credential-2','${ORG_ID}','${principalId}','${otherSessionId}','client-${otherSessionId}','server','https://mcp.example.test','${startedAt}','${credentialExpires}');
			`);
			const request = await createTargetedInteraction(owner);
			const question = {
				kind: "question" as const,
				subject: "Need an answer",
				prompt: "What should we do next?",
				reason: "The recipient is responsible for this decision.",
				requestedFrom: { type: "user" as const, id: "target-id" },
			};
			const unrelated = await owner.create({
				...question,
				workItemId: otherWorkId,
			});
			const privateQuestion = await owner.create({
				...question,
				workItemId: WORK_ITEM_ID,
				metadata: {
					schema: "tedix.decision-capture.v1",
					triage: { status: "ok" },
				},
			});
			const body = "Continue with the reviewed plan.";
			await target.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "answer",
				body,
				resolvesRequest: true,
			});
			sqlite.exec(`
				INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
					SELECT 'admission',org_id,id,version,admission_spec_revision,'external_agent','${principalId}','${activeSessionId}','codex:runner','admitted','${startedAt}','${expires}','${startedAt}'
					FROM work_items WHERE id='${WORK_ITEM_ID}';
				INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at)
					VALUES ('attempt','admission','${ORG_ID}','${WORK_ITEM_ID}','external_agent','${principalId}','${activeSessionId}','codex:runner',1,'${startedAt}','${startedAt}','${expires}');
			`);

			const active = runner(activeSessionId);
			await expect(
				active.get({ requestId: request.id }),
			).resolves.toMatchObject({
				request: { id: request.id, workItemId: WORK_ITEM_ID },
				effectiveState: "resolved",
				canRespond: false,
				canCancel: false,
				responses: { data: [{ body, resolvesRequest: true }] },
			});
			for (const requestId of [unrelated.id, privateQuestion.id]) {
				await expect(active.get({ requestId })).rejects.toMatchObject({
					code: "FORBIDDEN",
				});
			}
			const warn = vi.spyOn(console, "warn");
			await expect(
				runner(otherSessionId).get({ requestId: request.id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(warn).toHaveBeenCalledWith(
				"[workInteractions] refused",
				expect.objectContaining({
					event: "work_interaction.refused",
					procedure: "get",
					callerType: "external_agent",
					callerRelation: "none",
					idSource: "work_unscoped_caller",
				}),
			);
			warn.mockRestore();
			const ownerUpdate = await owner.create({
				kind: "coordination",
				workItemId: WORK_ITEM_ID,
				subject: "Acknowledge this update",
				prompt: "Confirm that you received the update.",
				requestedFrom: { type: "external_agent", id: principalId },
			});
			const otherTarget = await owner.create({
				...question,
				workItemId: WORK_ITEM_ID,
			});
			const audited = await active.listAudit({
				workItemId: WORK_ITEM_ID,
				limit: 50,
			});
			expect(audited.data).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						request: expect.objectContaining({ id: ownerUpdate.id }),
						canRespond: true,
					}),
					expect.objectContaining({
						request: expect.objectContaining({ id: otherTarget.id }),
						canRespond: false,
					}),
					expect.objectContaining({
						request: expect.objectContaining({ id: request.id }),
						canRespond: false,
					}),
				]),
			);
			await expect(
				active.get({ requestId: ownerUpdate.id }),
			).resolves.toMatchObject({
				canRespond: true,
			});
			await expect(
				active.get({ requestId: otherTarget.id }),
			).resolves.toMatchObject({
				canRespond: false,
			});
			await expect(
				active.respond({
					requestId: otherTarget.id,
					expectedRequestVersion: otherTarget.version,
					responseKind: "answer",
					body: "This request is not mine.",
					resolvesRequest: false,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				active.respond({
					requestId: ownerUpdate.id,
					expectedRequestVersion: ownerUpdate.version,
					responseKind: "coordination_update",
					body: "Received.",
					resolvesRequest: false,
				}),
			).resolves.toMatchObject({
				response: {
					respondedByType: "external_agent",
					respondedById: principalId,
					respondedBySessionId: activeSessionId,
				},
			});
			expect(audited.data.map((row) => row.request.id)).not.toContain(
				privateQuestion.id,
			);
			for (const input of [
				{ limit: 50 },
				{ workItemId: otherWorkId, limit: 50 },
			])
				await expect(active.listAudit(input)).rejects.toMatchObject({
					code: "FORBIDDEN",
				});
			await expect(
				runner(otherSessionId).listAudit({
					workItemId: WORK_ITEM_ID,
					limit: 50,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			vi.setSystemTime(new Date(expires));
			await expect(active.get({ requestId: request.id })).rejects.toMatchObject(
				{
					code: "FORBIDDEN",
				},
			);
		} finally {
			vi.useRealTimers();
			sqlite.close();
		}
	});

	it("keeps captured messages out of other admins' detail and organization audit", async () => {
		const { owner, target } = fixture();
		const request = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Private session question",
			prompt: "Private message text",
			requestedFrom: { type: "user", id: "owner-id" },
			metadata: {
				schema: "tedix.decision-capture.v1",
				triage: { status: "ok" },
			},
		});
		expect((await owner.get({ requestId: request.id })).request.prompt).toBe(
			"Private message text",
		);
		await expect(target.get({ requestId: request.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const viewer of [owner, target]) {
			expect(
				(await viewer.listAudit({ limit: 50 })).data.map(
					(row) => row.request.id,
				),
			).not.toContain(request.id);
		}
	});
	it.each([
		["codex", "Codex"],
		["claude-code", "Claude Code"],
		["opencode", "OpenCode"],
		["devin", "Devin"],
	])(
		"attributes a %s lane ask separately from its user carrier",
		async (executor, label) => {
			const { owner, sqlite } = fixture();
			sqlite
				.prepare(
					"UPDATE work_items SET disposition='accepted', version=1, executor_type='external_agent', executor_id=? WHERE id=?",
				)
				.run(executor, WORK_ITEM_ID);
			const metadata = {
				source: "lane-dispatch-blocker",
				decisionClass: "lane-delegation",
				laneBlocker: { kind: "owner_delegation", executor, workVersion: 1 },
			};
			const created = await owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				subject: "Allow the runner to continue?",
				prompt: "Only the owner can allow this step.",
				reason: "Only the accountable owner can allow this reserved step.",
				requestedFrom: { type: "user", id: "owner-id" },
				metadata,
			});
			expect(created.expiresAt).toBeNull();
			expect(created).toMatchObject({
				creatorType: "user",
				creatorId: "owner-id",
				creatorSessionId: null,
				metadata,
			});
			const inbox = await owner.listInbox({ states: ["open"] });
			expect(
				inbox.data.find((row) => row.request.id === created.id)?.askedBy,
			).toBe(label);
			expect(
				(await owner.get({ requestId: created.id })).request.metadata,
			).toMatchObject(metadata);
		},
	);
	it("retains a harness requester under owner login and labels it as the agent", async () => {
		const { owner } = fixture();
		const session = "codex:fixture-session";
		const created = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			subject: "Owner: configure access",
			prompt: "Configure access",
			reason: "The owner must grant access.",
			requestedFrom: { type: "user", id: "owner-id" },
			metadata: { agentSession: session },
		});
		expect(created.creatorSessionId).toBe(session);
		const inbox = await owner.listInbox({ states: ["open"] });
		expect(inbox.data.find((r) => r.request.id === created.id)?.askedBy).toBe(
			"Codex session",
		);
	});
	it("resolves a legacy proposer UUID only from its own tenant and principal", async () => {
		const { sqlite, owner, target } = fixture();
		const request = await createTargetedInteraction(owner);
		const sessionId = "00000000-0000-4000-8000-000000000099";
		sqlite
			.prepare(
				`INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
			)
			.run(
				sessionId,
				ORG_ID,
				"fictional-principal",
				"codex:proposer",
				"codex",
				"1",
				"openai",
				"fictional",
				"1",
				"native",
				"2026-10-18T00:00:00Z",
				"2026-10-18T00:00:00Z",
			);
		// Rewrite the stored card directly; the interaction guards are not under test.
		sqlite.exec(
			"DROP TRIGGER work_interaction_update_guard; DROP TRIGGER work_interaction_delegation_guard",
		);
		sqlite
			.prepare(
				"UPDATE work_interactions SET creator_type='external_agent',creator_id=?,creator_session_id=? WHERE id=?",
			)
			.run("fictional-principal", sessionId, request.id);
		const proposer = async () =>
			(await target.listInbox({ states: ["open"] })).data.find(
				(row) => row.request.id === request.id,
			);
		expect(await proposer()).toMatchObject({
			askedBy: "Codex session",
			creatorHarness: "codex",
		});
		sqlite
			.prepare(
				"UPDATE external_agent_sessions SET organization_id=? WHERE id=?",
			)
			.run("fictional-other-org", sessionId);
		expect(await proposer()).toMatchObject({
			askedBy: "Your coding assistant",
			creatorHarness: null,
		});
		sqlite
			.prepare(
				"UPDATE external_agent_sessions SET organization_id=?,principal_id=? WHERE id=?",
			)
			.run(ORG_ID, "fictional-other-principal", sessionId);
		expect(await proposer()).toMatchObject({
			askedBy: "Your coding assistant",
			creatorHarness: null,
		});
	});
	it("refuses to address an unclassified captured turn to a human", async () => {
		const { owner } = fixture();
		await expect(
			owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				subject: "Build passed",
				prompt: "Build passed",
				requestedFrom: { type: "user", id: "owner-id" },
				metadata: {
					schema: "tedix.decision-capture.v1",
					triage: { status: "unavailable" },
				},
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
	});
	it("rejects row reviews for interaction kinds that cannot answer them", async () => {
		const { owner } = fixture();
		for (const kind of ["coordination", "handoff"] as const)
			await expect(
				owner.create({
					workItemId: WORK_ITEM_ID,
					kind,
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

	it("allows only the target human to delegate the existing question", async () => {
		const { owner, target, other, sqlite } = fixture();
		const tediId = "00000000-0000-4000-8000-000000000003";
		sqlite
			.prepare(
				"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES (?,?,?,'worker','active')",
			)
			.run(tediId, ORG_ID, "Worker");
		const request = await createTargetedInteraction(owner);
		const input = {
			requestId: request.id,
			expectedRequestVersion: request.version,
			tediId,
		};
		await expect(owner.delegate(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(other.delegate(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const delegated = await target.delegate(input);
		expect(delegated).toMatchObject({
			id: request.id,
			requestedFromType: "tedi",
			requestedFromId: tediId,
			version: request.version + 1,
			metadata: { delegation: { fromId: "target-id", toTediId: tediId } },
		});
		await expect(
			target.respond({
				requestId: request.id,
				expectedRequestVersion: delegated.version,
				responseKind: "answer",
				body: "A",
				resolvesRequest: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("returns the saved answer when notification publication fails", async () => {
		const { owner, target } = fixture(async () => {
			throw new Error("binding unavailable");
		});
		const request = await createTargetedInteraction(owner);
		const saved = await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Keep the canonical answer",
			resolvesRequest: true,
		});
		expect(saved.response.resolvesRequest).toBe(true);
		const readback = await owner.get({ requestId: request.id });
		expect(readback.responses.data).toContainEqual(saved.response);
	});
	it("routes plain pilot updates and history through the organization store after participant checks", async () => {
		const respond: OrganizationInteractionRuntime["organizationInteractionRespond"] =
			vi.fn(async (orgId, input) => {
				const db = createDbClient(createD1Facade(sqlite));
				const response = await respondToWorkInteraction(db, {
					...input,
					orgId,
					expectedVersion: input.expectedVersion,
					responder: { type: "user", id: input.responderId },
					responseKind: "coordination_update",
					metadata: { delivery: "none" },
				});
				const request = await getWorkInteraction(db, {
					orgId,
					interactionId: input.interactionId,
				});
				if (!request) throw new Error("Expected the request");
				return { request, response, replayed: false };
			});
		const read: OrganizationInteractionRuntime["organizationInteractionRead"] =
			vi.fn(async (orgId, id, page) => {
				const db = createDbClient(createD1Facade(sqlite));
				const request = await getWorkInteraction(db, {
					orgId,
					interactionId: id,
				});
				if (!request) throw new Error("Expected the request");
				const responses = await listWorkInteractionResponses(db, {
					orgId,
					interactionId: id,
					limit: page.limit,
					afterRespondedAt: page.after?.at,
					afterId: page.after?.id,
				});
				return {
					interaction: request,
					responses: responses.map((row) => ({
						...row,
						body: "History served by organization store",
					})),
					deliveries: [],
				};
			});
		const { owner, target, other, sqlite } = fixture(undefined, {
			organizationInteractionRead: read,
			organizationInteractionRespond: respond,
		});
		const request = await owner.create({
			kind: "coordination",
			subject: "Progress",
			prompt: "Record progress",
			workItemId: WORK_ITEM_ID,
			requestedFrom: { type: "user", id: "target-id" },
		});
		const input = {
			requestId: request.id,
			expectedRequestVersion: 1,
			responseId: "00000000-0000-4000-8000-000000000099",
			responseKind: "coordination_update" as const,
			body: "Ready",
			resolvesRequest: false,
			metadata: { delivery: "none" },
		};
		await expect(other.respond(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(respond).not.toHaveBeenCalled();
		expect((await target.respond(input)).response.id).toBe(input.responseId);
		// Clients that send no responseId keep working; the server picks one.
		const unnamed = await target.respond({
			...input,
			expectedRequestVersion: 2,
			responseId: undefined,
			body: "Still going",
		});
		expect(unnamed.response.id).not.toBe(input.responseId);
		expect(respond).toHaveBeenLastCalledWith(
			ORG_ID,
			expect.objectContaining({ id: unnamed.response.id, expectedVersion: 2 }),
		);
		expect(respond).toHaveBeenCalledWith(
			ORG_ID,
			expect.objectContaining({
				id: input.responseId,
				responderId: "target-id",
				expectedVersion: 1,
			}),
		);
		expect(
			(await target.get({ requestId: request.id })).responses.data[0]?.body,
		).toBe("History served by organization store");
		expect(read).toHaveBeenCalledWith(ORG_ID, request.id, {
			limit: 51,
			after: undefined,
		});
	});

	it("publishes saved answers only, suppressing coordination and denied writes", async () => {
		const events: unknown[] = [];
		const { owner, target, other, sqlite } = fixture(async (request) => {
			events.push(await request.json());
			return Response.json({ ok: true });
		});
		const request = await createTargetedInteraction(owner);
		await expect(
			other.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "answer",
				body: "Unauthorized",
				resolvesRequest: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(events).toEqual([]);
		// The insert trigger takes coordination_update only on a coordination request.
		await expect(
			target.respond({
				requestId: request.id,
				expectedRequestVersion: request.version,
				responseKind: "coordination_update",
				body: "Checking",
				resolvesRequest: false,
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		const coordination = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "coordination",
			subject: "Keep me posted",
			prompt: "Report progress on the admission evidence.",
			requestedFrom: { type: "user", id: "target-id" },
		});
		await target.respond({
			requestId: coordination.id,
			expectedRequestVersion: coordination.version,
			responseKind: "coordination_update",
			body: "Checking",
			resolvesRequest: false,
		});
		expect(events).toEqual([]);
		const saved = await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Private user answer",
			resolvesRequest: true,
		});
		expect(events).toEqual([
			{
				kind: "interaction_response",
				organizationId: ORG_ID,
				requestId: request.id,
				responseId: saved.response.id,
				respondedAt: saved.response.respondedAt,
			},
		]);
		expect(
			sqlite
				.prepare("SELECT body FROM work_interaction_responses WHERE id = ?")
				.get(saved.response.id),
		).toMatchObject({ body: "Private user answer" });
	});
	it("separates target inbox, creator outbox, and owner audit flags", async () => {
		const { owner, target } = fixture();
		const request = await createTargetedInteraction(owner);

		expect((await owner.listInbox({ limit: 50 })).data).toEqual([]);
		expect((await target.listOutbox({ limit: 50 })).data).toEqual([]);
		expect((await target.listInbox({ limit: 50 })).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: true,
			canCancel: false,
		});
		expect((await owner.listOutbox({ limit: 50 })).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: false,
			canCancel: true,
		});
		expect((await owner.listAudit({ limit: 50 })).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: false,
			canCancel: false,
		});
	});

	it("shows the replacement request without pointing its recipient at the withdrawn copy", async () => {
		const { sqlite, other } = fixture();
		try {
			const withdrawn = "00000000-0000-4000-8000-000000000081";
			const replacement = "00000000-0000-4000-8000-000000000082";
			const insert = sqlite.prepare(`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES (?,?,?,'question','Review a Work blocker','Decide','system','tedix','user',?,?,?)`);
			const createdAt = "2026-12-03T03:27:55.000Z";
			insert.run(withdrawn, ORG_ID, WORK_ITEM_ID, "owner-id", createdAt, "{}");
			insert.run(
				replacement,
				ORG_ID,
				WORK_ITEM_ID,
				"other-id",
				createdAt,
				JSON.stringify({
					source: "work-run-block",
					triage: { answerer: "delegate", reroutedFrom: withdrawn },
				}),
			);

			const inbox = await other.listInbox({ limit: 50 });
			expect(inbox.data.map((row) => row.request.id)).toEqual([replacement]);
			expect(inbox.data[0]?.request.metadata.triage).toEqual({
				answerer: "delegate",
			});
			expect(
				(await other.get({ requestId: replacement })).request.metadata.triage,
			).toEqual({ answerer: "delegate" });
			await expect(other.get({ requestId: withdrawn })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		} finally {
			sqlite.close();
		}
	});

	it("reads stored system question IDs and skips an unreadable row instead of failing the page", async () => {
		const { sqlite, owner } = fixture();
		const insert = sqlite.prepare(`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES (?,?,?,'question',?,'Decide','system','tedix','user','owner-id',?)`);
		const overdue = `review-overdue:${WORK_ITEM_ID}:2026-12-02T03:39:12.788Z`;
		const failing = `lane-failure-limit:${WORK_ITEM_ID}:3`;
		insert.run(
			overdue,
			ORG_ID,
			WORK_ITEM_ID,
			"Overdue",
			"2026-12-03T03:27:55.000Z",
		);
		insert.run(
			failing,
			ORG_ID,
			WORK_ITEM_ID,
			"Failing",
			"2026-12-03T03:27:56.000Z",
		);
		insert.run(
			"00000000-0000-4000-8000-000000000007",
			ORG_ID,
			WORK_ITEM_ID,
			"x".repeat(301),
			"2026-12-03T03:27:57.000Z",
		);
		for (const page of [
			await owner.listAudit({ limit: 50 }),
			await owner.listInbox({ limit: 50 }),
		])
			expect(page.data.map((row) => row.request.id)).toEqual([
				failing,
				overdue,
			]);
		expect(await owner.get({ requestId: overdue })).toMatchObject({
			request: { id: overdue },
		});
	});

	it("authorizes detail to creator or target and gives audit-only readers no action flags", async () => {
		const { owner, target, other } = fixture();
		const request = await createTargetedInteraction(owner);
		expect(await owner.get({ requestId: request.id })).toMatchObject({
			canRespond: false,
			canCancel: true,
		});
		expect(await target.get({ requestId: request.id })).toMatchObject({
			canRespond: true,
			canCancel: false,
		});
		await expect(other.get({ requestId: request.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(
				/neither the recipient nor the creator.*owner or admin/,
			),
		});
		await expect(other.listAudit({ limit: 50 })).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(/inbox.*outbox.*owner or admin/),
		});
	});

	it("projects the newest reply draft only to authorized detail readers", async () => {
		const { owner, target, other, sqlite } = fixture();
		const request = await createTargetedInteraction(owner);
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft: null,
		});
		// Seed drafts directly; the drafting guard is not under test.
		sqlite.exec("DROP TRIGGER work_interaction_reply_draft_insert_guard");
		const insertDraft = sqlite.prepare(
			"INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,created_at) VALUES (?,?,?,'tedi','drafter',?,'Board priority','approval',?)",
		);
		insertDraft.run(
			"00000000-0000-4000-8000-0000000000d1",
			ORG_ID,
			request.id,
			"First",
			"2026-08-21T01:00:00.000Z",
		);
		insertDraft.run(
			"00000000-0000-4000-8000-0000000000d2",
			ORG_ID,
			request.id,
			"Second",
			"2026-08-21T02:00:00.000Z",
		);
		const latestDraft = {
			id: "00000000-0000-4000-8000-0000000000d2",
			body: "Second",
			rationale: "Board priority",
			drafterId: "drafter",
			drafterName: null as string | null,
			createdAt: "2026-08-21T02:00:00.000Z",
			turnType: "approval",
			delivery: "review",
			gate: null as unknown,
		};
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft,
		});
		const insertTedi = sqlite.prepare(
			"INSERT INTO tedis (id,organization_id,name,display_name,slug) VALUES (?,?,?,?,?)",
		);
		insertTedi.run("drafter", "other-org", "Foreign", "Foreign", "foreign");
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft,
		});
		sqlite.exec("DELETE FROM tedis");
		insertTedi.run("drafter", ORG_ID, "cto", null, "cto");
		latestDraft.drafterName = "cto";
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft,
		});
		expect(await owner.get({ requestId: request.id })).toMatchObject({
			latestDraft,
		});
		// The delivery-gate audit is exposed for review; a malformed row reads null.
		const gate = {
			status: "fail",
			model: "@cf/cloudflare/clef-flash",
			checks: [{ id: "needs_human", p: 0.9, pass: false }],
			latencyMs: 40,
		};
		const insertGated = sqlite.prepare(
			"INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,gate,created_at) VALUES (?,?,?,'tedi','drafter','Third','Board priority','approval',?,?)",
		);
		insertGated.run(
			"00000000-0000-4000-8000-0000000000d3",
			ORG_ID,
			request.id,
			JSON.stringify(gate),
			"2026-08-21T03:00:00.000Z",
		);
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft: { body: "Third", gate },
		});
		insertGated.run(
			"00000000-0000-4000-8000-0000000000d4",
			ORG_ID,
			request.id,
			JSON.stringify({ status: "maybe" }),
			"2026-08-21T04:00:00.000Z",
		);
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft: { gate: null },
		});
		await expect(other.get({ requestId: request.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

it("ships the latest authorized draft with the inbox and never exposes it to another person", async () => {
	const { sqlite, owner, target, other } = fixture();
	const request = await createTargetedInteraction(owner);
	// Seed drafts directly; the drafting guard is not under test.
	sqlite.exec("DROP TRIGGER work_interaction_reply_draft_insert_guard");
	sqlite
		.prepare(
			"INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,created_at) VALUES (?,?,?,'tedi','drafter',?,'Fits the plan','reply',?)",
		)
		.run(
			"00000000-0000-4000-8000-0000000000d1",
			ORG_ID,
			request.id,
			"Tuesday works.",
			"2026-08-21T01:00:00.000Z",
		);
	const row = (await target.listInbox({ states: ["open"] })).data.find(
		(row) => row.request.id === request.id,
	);
	expect(row).toMatchObject({
		canRespond: true,
		request: { version: request.version },
		latestDraft: { body: "Tuesday works." },
	});
	expect((await other.listInbox({ states: ["open"] })).data).toEqual([]);
});

it("regenerates display copy only for the addressed person, preserving decisions and rejecting stale versions", async () => {
	const { owner, target, other, sqlite } = fixture();
	const request = await createTargetedInteraction(owner);
	const canonical = sqlite
		.prepare("SELECT * FROM work_interactions WHERE id=?")
		.get(request.id);
	expect(() =>
		sqlite
			.prepare(
				"UPDATE work_interactions SET metadata=json_set(metadata,'$.cardPresentation',json('{}')),version=version+1 WHERE id=?",
			)
			.run(request.id),
	).toThrow("invalid interaction delegation");
	await expect(
		other.regenerateCard({
			requestId: request.id,
			expectedRequestVersion: request.version,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const generator = await import("../../services/decision-card-generator");
	const spy = vi.spyOn(generator, "generateDecisionCard").mockResolvedValue({
		version: 1,
		title: "Keep the reviewed boundary?",
		body: "The reviewed boundary is ready for a decision.",
		recommendation:
			"Review the boundary because the source asks for an exact answer.",
		model: "fictional-small-model",
		generatedAt: "2026-10-18T11:00:00.000Z",
	});
	try {
		const saved = await target.regenerateCard({
			requestId: request.id,
			expectedRequestVersion: request.version,
		});
		expect(saved).toMatchObject({
			state: "open",
			kind: request.kind,
			prompt: request.prompt,
			subject: request.subject,
			version: request.version,
			metadata: { cardPresentation: { title: "Keep the reviewed boundary?" } },
		});
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_responses")
				.get(),
		).toEqual({ n: 0 });
		expect(
			sqlite
				.prepare("SELECT * FROM work_interactions WHERE id=?")
				.get(request.id),
		).toEqual(canonical);
		expect(
			(await target.get({ requestId: request.id })).request.metadata
				.cardPresentation,
		).toMatchObject({ title: "Keep the reviewed boundary?" });
		expect(
			(await target.listInbox({ states: ["open"] })).data[0]?.request.metadata
				.cardPresentation,
		).toMatchObject({ title: "Keep the reviewed boundary?" });
		expect(
			(await owner.get({ requestId: request.id })).request.metadata
				.cardPresentation,
		).toBeUndefined();
		await target.respond({
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseKind: "answer",
			body: "Keep the reviewed scope.",
			resolvesRequest: true,
		});
		expect(
			(await target.get({ requestId: request.id })).request.metadata
				.cardPresentation,
		).toBeUndefined();
		await expect(
			target.regenerateCard({
				requestId: request.id,
				expectedRequestVersion: request.version,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	} finally {
		spy.mockRestore();
	}
});

it.each<{
	dueAt: string | undefined;
	metadata: Record<string, string>;
	expected: string | null;
}>([
	{ dueAt: undefined, metadata: {}, expected: null },
	{
		dueAt: "2026-10-20T16:00:00Z",
		metadata: {
			deadlineBasis: "Owner triage/review target; the source has no deadline.",
		},
		expected: null,
	},
	{
		dueAt: "2027-11-14T12:00:00Z",
		metadata: { deadlineOrigin: "source" },
		expected: "2027-11-14T12:00:00Z",
	},
])(
	"persists only source deadlines, never a default or owner triage target: %j",
	async ({ dueAt, metadata, expected }) => {
		const { sqlite, owner } = fixture();
		try {
			const created = await owner.create({
				workItemId: WORK_ITEM_ID,
				kind: "question",
				reason: "The account owner must review the remaining steps.",
				subject: "Review account access?",
				prompt: "Check the access settings.",
				requestedFrom: { type: "user", id: "target-id" },
				dueAt,
				metadata,
			});
			expect(created.dueAt).toBe(expected);
			expect(
				sqlite
					.prepare("SELECT due_at FROM work_interactions WHERE id=?")
					.get(created.id)?.due_at,
			).toBe(expected);
		} finally {
			sqlite.close();
		}
	},
);

it("lets only the addressed person snooze an unchanged open card without answering it", async () => {
	const { sqlite, owner, target, other } = fixture();
	try {
		const request = await createTargetedInteraction(owner);
		const input = {
			requestId: request.id,
			expectedVersion: request.version,
			until: "2099-01-01T09:00:00.000Z",
		};
		await expect(owner.snooze(input)).rejects.toThrow();
		await expect(other.snooze(input)).rejects.toThrow();
		await expect(
			target.snooze({ ...input, expectedVersion: request.version + 1 }),
		).rejects.toThrow();
		const snoozed = await target.snooze(input);
		expect(snoozed.state).toBe("open");
		expect(snoozed.version).toBe(request.version);
		expect(snoozed.metadata.followThrough).toMatchObject({
			snoozedUntil: input.until,
		});
		expect((await target.listInbox({ states: ["open"] })).data).toEqual([]);
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_responses")
				.get()?.n,
		).toBe(0);
	} finally {
		sqlite.close();
	}
});

it.each(["owner-sub", "target-sub"])(
	"cancels an exact approved interaction as active approver %s",
	async (approver) => {
		const { sqlite, owner, kernel } = fixture();
		try {
			const request = await createTargetedInteraction(owner);
			const result = await kernel(approver).cancel({
				requestId: request.id,
				expectedRequestVersion: request.version,
			});
			expect(result.state).toBe("cancelled");
		} finally {
			sqlite.close();
		}
	},
);
it.each([undefined, "other-sub"])(
	"refuses cancellation without an active owner/admin grant (%s)",
	async (approver) => {
		const { sqlite, owner, kernel } = fixture();
		try {
			const request = await createTargetedInteraction(owner);
			await expect(
				kernel(approver).cancel({
					requestId: request.id,
					expectedRequestVersion: request.version,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		} finally {
			sqlite.close();
		}
	},
);

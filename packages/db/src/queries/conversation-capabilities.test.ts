import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { kernelConversationArtifactPins } from "../schema/conversation-artifact-pins";
import { kernelConversationCapabilities } from "../schema/conversation-capabilities";
import { kernelConversationSessionPolicies } from "../schema/conversation-session-policies";
import { orgCapabilities } from "../schema/capabilities";
import { organizations } from "../schema/organizations";
import { tediArtifacts } from "../schema/cognitive-runtime";
import { tedis } from "../schema/tedis";
import { createMigratedStore } from "../test/migrated-stores";
import {
	attachConversationCapability,
	ConversationCapabilityConflictError,
	detachConversationCapability,
	listConversationCapabilities,
} from "./conversation-capabilities";
import {
	attachConversationArtifactPin,
	ConversationArtifactPinConflictError,
	detachConversationArtifactPin,
	listConversationArtifactPins,
} from "./conversation-artifact-pins";
import {
	clearConversationSessionPolicies,
	conversationSessionPolicyId,
	grantConversationSessionPolicy,
	listConversationSessionPolicies,
} from "./conversation-session-policies";

describe.each(["d1", "postgres"] as const)(
	"conversation references and policies (%s)",
	(store) => {
		let db: DbClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db.insert(coreTable(db, organizations)).values([
				{ id: "org-1", name: "Org 1", slug: "org-1" },
				{ id: "org-2", name: "Org 2", slug: "org-2" },
			]);
		}, 30_000);

		afterAll(async () => {
			await close?.();
		});

		describe("capability references", () => {
			beforeAll(async () => {
				await db.insert(coreTable(db, orgCapabilities)).values([
					{
						id: "cap-a",
						organizationId: "org-1",
						name: "Cap A",
						slug: "cap-a",
						paceLayer: "record",
						status: "active",
						createdAt: "2026-09-01T00:00:00.000Z",
					},
					{
						id: "cap-b",
						organizationId: "org-1",
						name: "Cap B",
						slug: "cap-b",
						paceLayer: "record",
						status: "active",
						createdAt: "2026-09-01T00:00:00.000Z",
					},
					{
						id: "cap-c",
						organizationId: "org-1",
						name: "Cap C",
						slug: "cap-c",
						paceLayer: "record",
						status: "active",
						createdAt: "2026-09-01T00:00:00.000Z",
					},
					{
						id: "cap-d",
						organizationId: "org-2",
						name: "Cap D",
						slug: "cap-d",
						paceLayer: "record",
						status: "active",
						createdAt: "2026-09-01T00:00:00.000Z",
					},
				]);
			});

			beforeEach(async () => {
				await db.delete(coreTable(db, kernelConversationCapabilities));
			});

			it("lists only the exact tenant and conversation in replay-name order", async () => {
				for (const row of [
					["own-b", "org-1", "chat-1", "cap-b", "beta"],
					["own-a", "org-1", "chat-1", "cap-a", "alpha"],
					["other-chat", "org-1", "chat-2", "cap-c", "gamma"],
					["foreign", "org-2", "chat-1", "cap-d", "delta"],
				] as const) {
					await attachConversationCapability(db, {
						id: row[0],
						organizationId: row[1],
						conversationId: row[2],
						capabilityId: row[3],
						replayName: row[4],
						attachedByType: "user",
						attachedById: "user-1",
						createdAt: "2026-09-03T00:00:00.000Z",
					});
				}

				const rows = await listConversationCapabilities(db, {
					organizationId: "org-1",
					conversationId: "chat-1",
				});
				expect(rows.map((row) => row.id)).toEqual(["own-a", "own-b"]);
			});

			it("cannot detach a reference through another tenant or conversation", async () => {
				await attachConversationCapability(db, {
					id: "ref-1",
					organizationId: "org-1",
					conversationId: "chat-1",
					capabilityId: "cap-a",
					replayName: "deploy_release",
					attachedByType: "tedi",
					attachedById: "tedi-1",
					createdAt: "2026-09-03T00:00:00.000Z",
				});
				expect(
					await detachConversationCapability(db, {
						organizationId: "org-2",
						conversationId: "chat-1",
						referenceId: "ref-1",
					}),
				).toBeNull();
				expect(
					await detachConversationCapability(db, {
						organizationId: "org-1",
						conversationId: "chat-2",
						referenceId: "ref-1",
					}),
				).toBeNull();
				const detached = await detachConversationCapability(db, {
					organizationId: "org-1",
					conversationId: "chat-1",
					referenceId: "ref-1",
				});
				expect(detached?.id).toBe("ref-1");
			});

			it("is idempotent for the same name and target but rejects ambiguous replay names", async () => {
				const input = {
					id: "ref-1",
					organizationId: "org-1",
					conversationId: "chat-1",
					capabilityId: "cap-a",
					replayName: "deploy_release",
					attachedByType: "user" as const,
					attachedById: "user-1",
					createdAt: "2026-09-03T00:00:00.000Z",
				};
				expect((await attachConversationCapability(db, input)).id).toBe(
					"ref-1",
				);
				expect(
					(await attachConversationCapability(db, { ...input, id: "retry" }))
						.id,
				).toBe("ref-1");
				await expect(
					attachConversationCapability(db, {
						...input,
						id: "conflict",
						capabilityId: "cap-b",
					}),
				).rejects.toBeInstanceOf(ConversationCapabilityConflictError);
			});
		});

		describe("artifact pins", () => {
			const row = {
				id: "pin-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				artifactId: "artifact-1",
				replayName: "approved_report",
				revisionDigest: "a".repeat(64),
				artifactUri: "r2://bucket/report",
				artifactName: "Report",
				artifactKind: "file",
				mimeType: "text/plain",
				attachedByType: "user" as const,
				attachedById: "user-1",
				createdAt: "2026-09-03T00:00:00.000Z",
			};

			beforeAll(async () => {
				await db.insert(coreTable(db, tedis)).values([
					{
						id: "tedi-1",
						organizationId: "org-1",
						name: "Tedi 1",
						slug: "tedi-1",
					},
				]);
				await db.insert(coreTable(db, tediArtifacts)).values([
					{
						id: "artifact-1",
						organizationId: "org-1",
						tediId: "tedi-1",
						kind: "file",
						name: "Report",
					},
					{
						id: "artifact-2",
						organizationId: "org-1",
						tediId: "tedi-1",
						kind: "file",
						name: "Report 2",
					},
				]);
			});

			beforeEach(async () => {
				await db.delete(coreTable(db, kernelConversationArtifactPins));
			});

			it("scopes list and detach by tenant plus conversation", async () => {
				await attachConversationArtifactPin(db, row);
				expect(
					await listConversationArtifactPins(db, {
						organizationId: "org-2",
						conversationId: "chat-1",
					}),
				).toEqual([]);
				expect(
					await detachConversationArtifactPin(db, {
						organizationId: "org-1",
						conversationId: "chat-2",
						pinId: row.id,
					}),
				).toBeNull();
				expect(
					(
						await detachConversationArtifactPin(db, {
							organizationId: "org-1",
							conversationId: "chat-1",
							pinId: row.id,
						})
					)?.revisionDigest,
				).toBe(row.revisionDigest);
			});

			it("is idempotent for identical pin and rejects conflicting replay names", async () => {
				expect((await attachConversationArtifactPin(db, row)).id).toBe("pin-1");
				expect(
					(await attachConversationArtifactPin(db, { ...row, id: "pin-retry" }))
						.id,
				).toBe("pin-1");
				await expect(
					attachConversationArtifactPin(db, {
						...row,
						id: "pin-conflict",
						artifactId: "artifact-2",
					}),
				).rejects.toBeInstanceOf(ConversationArtifactPinConflictError);
			});
		});

		describe("session policies", () => {
			const scope = { organizationId: "org-1", conversationId: "chat-1" };

			beforeEach(async () => {
				await db.delete(coreTable(db, kernelConversationSessionPolicies));
			});

			it("grants once per scope and refreshes a repeat grant", async () => {
				const first = await grantConversationSessionPolicy(db, {
					...scope,
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
					reason: "target not active",
					now: "2026-11-04T10:00:00.000Z",
				});
				expect(first.id).toBe(
					conversationSessionPolicyId({
						...scope,
						scopeKey: "delegate:tedi-a",
					}),
				);
				const second = await grantConversationSessionPolicy(db, {
					...scope,
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-2",
					now: "2026-11-04T11:00:00.000Z",
				});
				expect(second.grantedById).toBe("user-2");
				const rows = await listConversationSessionPolicies(db, scope);
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					scopeKey: "delegate:tedi-a",
					effect: "allow",
					grantedById: "user-2",
					createdAt: "2026-11-04T11:00:00.000Z",
				});
			});

			it("lists only the exact conversation and drops expired rows", async () => {
				await grantConversationSessionPolicy(db, {
					...scope,
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
					now: "2026-11-04T10:00:00.000Z",
				});
				await grantConversationSessionPolicy(db, {
					...scope,
					scopeKey: "delegate:tedi-b",
					grantedByType: "user",
					grantedById: "user-1",
					now: "2026-11-04T10:01:00.000Z",
					expiresAt: "2026-11-04T10:30:00.000Z",
				});
				await grantConversationSessionPolicy(db, {
					organizationId: "org-1",
					conversationId: "chat-2",
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
				});
				await grantConversationSessionPolicy(db, {
					organizationId: "org-2",
					conversationId: "chat-1",
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
				});
				const live = await listConversationSessionPolicies(db, scope, {
					now: "2026-11-04T11:00:00.000Z",
				});
				expect(live.map((row) => row.scopeKey)).toEqual(["delegate:tedi-a"]);
				const earlier = await listConversationSessionPolicies(db, scope, {
					now: "2026-11-04T10:10:00.000Z",
				});
				expect(earlier.map((row) => row.scopeKey)).toEqual([
					"delegate:tedi-a",
					"delegate:tedi-b",
				]);
			});

			it("clears one conversation without touching another", async () => {
				await grantConversationSessionPolicy(db, {
					...scope,
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
				});
				await grantConversationSessionPolicy(db, {
					organizationId: "org-1",
					conversationId: "chat-2",
					scopeKey: "delegate:tedi-a",
					grantedByType: "user",
					grantedById: "user-1",
				});
				await clearConversationSessionPolicies(db, scope);
				expect(await listConversationSessionPolicies(db, scope)).toEqual([]);
				expect(
					await listConversationSessionPolicies(db, {
						organizationId: "org-1",
						conversationId: "chat-2",
					}),
				).toHaveLength(1);
			});
		});
	},
);

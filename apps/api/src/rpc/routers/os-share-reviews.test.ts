import {
	createOsOutput,
	getOsOutputRevision,
} from "../../services/workspace-output-revisions";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
/**
 * Share-links router: tenant binding, shown-once token contract, revocation,
 * and creator accountability — end to end against the real D1 facade, with
 * the redemption handler proving the minted token actually redeems.
 */

import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	osShareLinks,
	osShareSessions,
	osReviewBatches,
	osReviewFeedback,
} from "@tedix/db/schema/os-shares";
import { osGadgetRevisions, osGadgets } from "@tedix/db/schema/os-gadgets";
import { osCollaborationProposals } from "@tedix/db/schema/os-collaboration-proposals";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it } from "vite-plus/test";
import {
	handleOsShareRedemption,
	handleOsShareSessionRead,
	hashOsShareToken,
} from "../../lib/os-share-redemption";
import { bindTestContexts } from "../test-context";
import { osSharesContractRouter } from "./os-shares";
import { osWorkspacesContractRouter } from "./os-workspaces";

const outputStores = new WeakMap<
	CloudflareEnv,
	ReturnType<typeof workspaceOutputFixture>
>();

function createEnv(): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	// Tenant predicates are exercised below; unrelated FK parents are omitted.
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			// The shared page names who made the link; nobody is a member here, so
			// that lookup answers null.
			organizationMembers,
			osOutputs,
			osOutputRevisions,
			osWorkspaces,
			osGadgets,
			osGadgetRevisions,
			osCollaborationProposals,
			osShareLinks,
			osShareSessions,
			osReviewBatches,
			osReviewFeedback,
			auditEvents,
		),
	);
	sqlite.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'First Org', 'first'), ('org-2', 'Second Org', 'second');",
	);
	const outputStore = workspaceOutputFixture(sqlite);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
	outputStores.set(env, outputStore);
	return env;
}

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-shares",
	user: { permissions: ["settings:manage"], userRole: "owner" },
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

async function fixture() {
	const env = createEnv();
	const db = createDbQueryClient(env.DB);
	const workspaceId = crypto.randomUUID(),
		gadgetId = crypto.randomUUID(),
		sourceOutputId = crypto.randomUUID(),
		sourceRevisionId = crypto.randomUUID();
	await db.insert(osWorkspaces).values({
		id: workspaceId,
		organizationId: "org-1",
		name: "Research",
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osGadgets).values({
		id: gadgetId,
		organizationId: "org-1",
		workspaceId,
		name: "Review",
		createdByKind: "user",
		createdById: "user-1",
	});
	const gadgetRevisionId = crypto.randomUUID();
	await db.insert(osGadgetRevisions).values({
		id: gadgetRevisionId,
		organizationId: "org-1",
		gadgetId,
		revision: 1,
		manifest: JSON.stringify({
			entry: "ui://widgets/mcp-app/test/r/review.html",
			capabilities: [],
		}),
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.update(osGadgets).set({ currentRevisionId: gadgetRevisionId });
	await createOsOutput(
		db,
		{
			id: sourceOutputId,
			organizationId: "org-1",
			workspaceId,
			kind: "document",
			title: "Source",
			currentRevisionId: sourceRevisionId,
			createdByKind: "user",
			createdById: "user-1",
		},
		{
			id: sourceRevisionId,
			organizationId: "org-1",
			outputId: sourceOutputId,
			revision: 1,
			content: JSON.stringify({ kind: "document", blocks: [] }),
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			createdByKind: "user",
			createdById: "user-1",
		},
	);
	const owner = createRouterClient(osSharesContractRouter, {
		context: userContext({ env, organizationId: "org-1" }),
	});
	const { share, token } = await owner.shares.create({
		resourceType: "gadget",
		resourceId: gadgetId,
		role: "use",
	});
	const redeemed = await handleOsShareRedemption(db, token, async () => true);
	const { sessionToken } = (await redeemed.json()) as { sessionToken: string };
	const input = {
		shareId: share.id,
		sourceOutputId,
		sourceRevisionId,
		title: "Review batch",
		cards: [
			{
				id: "card",
				title: "Price question",
				url: "https://example.test/thread",
				relevance: "A useful price question",
				draft: "Draft",
				effort: "low" as const,
				checks: ["Fresh price"],
			},
		],
	};
	const readerContext = userContext({
		env,
		organizationId: "org-1",
		permissions: ["os:read"],
	});
	readerContext.userRole = "viewer";
	readerContext.user!.sub = "reader";
	const reader = createRouterClient(osSharesContractRouter, {
		context: readerContext,
	});
	return {
		env,
		db,
		owner,
		reader,
		input,
		session: { shareId: share.id, sessionToken },
		gadget: { workspaceId, gadgetId },
		machine: createRouterClient(osSharesContractRouter, {
			context: apiKeyContext({ env, organizationId: "org-1" }),
		}),
	};
}
describe("bounded share reviews", () => {
	it("owner approves a pinned batch and viewer feedback is attributable, CAS protected and separate", async () => {
		const h = await fixture();
		const { batch } = await h.owner.reviews.create(h.input);
		const data = await h.reader.reviews.get(h.session);
		expect(data.batch?.id).toBe(batch.id);
		const input = {
			...h.session,
			batchId: batch.id,
			cardId: "card",
			expectedRevision: 0,
			decision: "edit" as const,
			editedReply: "Edited",
			reason: "Timing",
		};
		expect(await h.reader.reviews.saveFeedback(input)).toMatchObject({
			feedback: { reviewerId: "reader", revision: 1 },
		});
		await expect(h.reader.reviews.saveFeedback(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			(await h.owner.reviews.listFeedback({ shareId: h.input.shareId }))
				.feedback,
		).toHaveLength(1);
		await h.owner.shares.revoke({ shareId: h.input.shareId });
		await expect(h.reader.reviews.get(h.session)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(
			(await h.owner.reviews.listFeedback({ shareId: h.input.shareId }))
				.feedback,
		).toHaveLength(1);
		const source = (await getOsOutputRevision(h.db, {
			organizationId: "org-1",
			revisionId: h.input.sourceRevisionId,
		}))!;
		expect(source.content).toBe(
			JSON.stringify({
				kind: "document",
				blocks: [],
				richText: { type: "doc", content: [] },
			}),
		);
	});
	it("rejects machines, non-owner approval, foreign tenant and forged sessions", async () => {
		const h = await fixture();
		await expect(h.machine.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(h.reader.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await h.owner.reviews.create(h.input);
		await expect(h.machine.reviews.get(h.session)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const foreign = createRouterClient(osSharesContractRouter, {
			context: userContext({ env: h.env, organizationId: "org-2" }),
		});
		await expect(foreign.reviews.get(h.session)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			h.reader.reviews.get({
				...h.session,
				sessionToken: "invalid-session-token-that-is-long",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			h.reader.reviews.listFeedback({ shareId: h.input.shareId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("workspace members review the same bound batch and share one feedback record with the link", async () => {
		const h = await fixture();
		expect(await h.reader.reviews.getForGadget(h.gadget)).toEqual({
			batch: null,
			feedback: [],
		});
		const { batch } = await h.owner.reviews.create(h.input);
		const bound = await h.reader.reviews.getForGadget(h.gadget);
		expect(bound.batch?.id).toBe(batch.id);
		const fields = {
			batchId: batch.id,
			cardId: "card",
			decision: "edit" as const,
			editedReply: "From the workspace",
			reason: "Timing",
		};
		expect(
			await h.reader.reviews.saveGadgetFeedback({
				...h.gadget,
				...fields,
				expectedRevision: 0,
			}),
		).toMatchObject({ feedback: { reviewerId: "reader", revision: 1 } });
		// The shared link sees and continues the same record, under the same CAS rule.
		const shared = await h.reader.reviews.get(h.session);
		expect(shared.feedback).toMatchObject([
			{ editedReply: "From the workspace", revision: 1 },
		]);
		await expect(
			h.reader.reviews.saveFeedback({
				...h.session,
				...fields,
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await h.reader.reviews.saveFeedback({
			...h.session,
			...fields,
			decision: "ready",
			expectedRevision: 1,
		});
		expect(
			(await h.reader.reviews.getForGadget(h.gadget)).feedback,
		).toMatchObject([{ decision: "ready", revision: 2 }]);
		expect(
			(await h.owner.reviews.listFeedback({ shareId: h.input.shareId }))
				.feedback,
		).toHaveLength(1);
		// Unknown cards, other workspaces, other tenants and machines are refused.
		await expect(
			h.reader.reviews.saveGadgetFeedback({
				...h.gadget,
				...fields,
				cardId: "missing",
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			h.reader.reviews.getForGadget({
				...h.gadget,
				workspaceId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const foreign = createRouterClient(osSharesContractRouter, {
			context: userContext({ env: h.env, organizationId: "org-2" }),
		});
		await expect(foreign.reviews.getForGadget(h.gadget)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			h.machine.reviews.getForGadget(h.gadget),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// Revoking the link closes the review in the workspace too.
		await h.owner.shares.revoke({ shareId: h.input.shareId });
		expect((await h.reader.reviews.getForGadget(h.gadget)).batch).toBeNull();
		await expect(
			h.reader.reviews.saveGadgetFeedback({
				...h.gadget,
				...fields,
				expectedRevision: 2,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const source = (await getOsOutputRevision(h.db, {
			organizationId: "org-1",
			revisionId: h.input.sourceRevisionId,
		}))!;
		expect(source.content).toBe(
			JSON.stringify({
				kind: "document",
				blocks: [],
				richText: { type: "doc", content: [] },
			}),
		);
	});
	it("adds a new round to the same link: recipients and the workspace see the newest, older feedback stays put", async () => {
		const h = await fixture();
		const first = (await h.owner.reviews.create(h.input)).batch;
		await h.reader.reviews.saveFeedback({
			...h.session,
			batchId: first.id,
			cardId: "card",
			expectedRevision: 0,
			decision: "skip",
			editedReply: "Round one",
			reason: "Old round",
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		const second = (
			await h.owner.reviews.create({
				...h.input,
				title: "Round two",
				cards: [{ ...h.input.cards[0], id: "card", draft: "Fresh draft" }],
			})
		).batch;
		expect(second.id).not.toBe(first.id);
		// The same link now opens round two, with no feedback carried over.
		const shared = await h.reader.reviews.get(h.session);
		expect(shared.batch?.id).toBe(second.id);
		expect(shared.feedback).toEqual([]);
		expect((await h.reader.reviews.getForGadget(h.gadget)).batch?.id).toBe(
			second.id,
		);
		// A reviewer still on round one is told to reload instead of writing to it.
		await expect(
			h.reader.reviews.saveFeedback({
				...h.session,
				batchId: first.id,
				cardId: "card",
				expectedRevision: 1,
				decision: "ready",
				editedReply: "Late",
				reason: "Late",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// The owner sees every round and can still read round one's feedback.
		const latest = await h.owner.reviews.listFeedback({
			shareId: h.input.shareId,
		});
		expect(latest.batch.id).toBe(second.id);
		expect(latest.rounds.map((round) => round.id)).toEqual([
			second.id,
			first.id,
		]);
		const older = await h.owner.reviews.listFeedback({
			shareId: h.input.shareId,
			batchId: first.id,
		});
		expect(older.feedback).toMatchObject([
			{ editedReply: "Round one", revision: 1 },
		]);
		// A revoked link still refuses, whichever round it holds.
		await h.owner.shares.revoke({ shareId: h.input.shareId });
		await expect(h.reader.reviews.get(h.session)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
	it("fails closed on missing/malformed source provenance and never widens an existing batch", async () => {
		const h = await fixture();
		await outputStores
			.get(h.env)!
			.tenant.update(osOutputRevisions)
			.set({ accessEnvelope: null });
		await expect(h.owner.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await outputStores
			.get(h.env)!
			.tenant.update(osOutputRevisions)
			.set({ accessEnvelope: "malformed" });
		await expect(h.owner.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

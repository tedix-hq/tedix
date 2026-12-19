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
import { osOutputRevisions } from "@tedix/db/tenant-store/outputs-schema";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { handleOsShareRedemption } from "../../lib/os-share-redemption";
import {
	createOsOutput,
	getOsOutputRevision,
} from "../../services/workspace-output-revisions";
import { bindTestContexts, type UserContextOptions } from "../test-context";
import { osSharesContractRouter } from "./os-shares";

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-shares",
	user: { permissions: ["settings:manage"], userRole: "owner" },
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

async function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	// Tenant predicates are exercised below; unrelated FK parents are omitted.
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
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
	const { tenant } = workspaceOutputFixture(sqlite);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
	const db = createDbQueryClient(env.DB);
	const workspaceId = crypto.randomUUID();
	const gadgetId = crypto.randomUUID();
	const sourceOutputId = crypto.randomUUID();
	const sourceRevisionId = crypto.randomUUID();
	const gadgetRevisionId = crypto.randomUUID();
	const creator = {
		organizationId: "org-1",
		createdByKind: "user" as const,
		createdById: "user-1",
	};
	await db.insert(osWorkspaces).values({
		...creator,
		id: workspaceId,
		name: "Research",
	});
	await db.insert(osGadgets).values({
		...creator,
		id: gadgetId,
		workspaceId,
		name: "Review",
	});
	await db.insert(osGadgetRevisions).values({
		...creator,
		id: gadgetRevisionId,
		gadgetId,
		revision: 1,
		manifest: JSON.stringify({
			entry: "ui://widgets/mcp-app/test/r/review.html",
			capabilities: [],
		}),
	});
	await db.update(osGadgets).set({ currentRevisionId: gadgetRevisionId });
	await createOsOutput(
		db,
		{
			...creator,
			id: sourceOutputId,
			workspaceId,
			kind: "document",
			title: "Source",
			currentRevisionId: sourceRevisionId,
		},
		{
			...creator,
			id: sourceRevisionId,
			outputId: sourceOutputId,
			revision: 1,
			content: JSON.stringify({ kind: "document", blocks: [] }),
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		},
	);
	const asUser = (options?: UserContextOptions) =>
		createRouterClient(osSharesContractRouter, {
			context: userContext({ env, ...options }),
		});
	const owner = asUser();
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
	return {
		tenant,
		db,
		asUser,
		owner,
		reader: asUser({
			permissions: ["os:read"],
			userRole: "viewer",
			sub: "reader",
		}),
		input,
		session: { shareId: share.id, sessionToken },
		gadget: { workspaceId, gadgetId },
		readSource: () =>
			getOsOutputRevision(db, {
				organizationId: "org-1",
				revisionId: sourceRevisionId,
			}),
		machine: createRouterClient(osSharesContractRouter, {
			context: apiKeyContext({ env }),
		}),
	};
}

const feedback = {
	cardId: "card",
	expectedRevision: 0,
	decision: "edit" as const,
	editedReply: "From the workspace",
	reason: "Timing",
};

describe("bounded share reviews", () => {
	it("pins the approved source and shares one attributed, revision-checked feedback record across entry points", async () => {
		const h = await fixture();
		const source = await h.readSource();
		expect(source?.content).toBeDefined();
		const { batch } = await h.owner.reviews.create(h.input);
		const fields = { ...feedback, batchId: batch.id };
		await h.reader.reviews.saveGadgetFeedback({ ...h.gadget, ...fields });
		expect(await h.reader.reviews.get(h.session)).toMatchObject({
			batch: { id: batch.id, sourceRevisionId: h.input.sourceRevisionId },
			feedback: [
				{ reviewerId: "reader", editedReply: fields.editedReply, revision: 1 },
			],
		});
		const sharedWrite = { ...h.session, ...fields };
		await expect(
			h.reader.reviews.saveFeedback(sharedWrite),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await h.reader.reviews.saveFeedback({
			...sharedWrite,
			decision: "ready",
			expectedRevision: 1,
		});
		const savedFeedback = [
			{ reviewerId: "reader", decision: "ready", revision: 2 },
		];
		expect(await h.reader.reviews.getForGadget(h.gadget)).toMatchObject({
			batch: { id: batch.id },
			feedback: savedFeedback,
		});
		await expect(
			h.reader.reviews.saveGadgetFeedback({
				...h.gadget,
				...fields,
				cardId: "missing",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await h.owner.shares.revoke({ shareId: h.input.shareId });
		await expect(h.reader.reviews.get(h.session)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await h.reader.reviews.getForGadget(h.gadget)).batch).toBeNull();
		await expect(
			h.reader.reviews.saveGadgetFeedback({
				...h.gadget,
				...fields,
				expectedRevision: 2,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			await h.owner.reviews.listFeedback({ shareId: h.input.shareId }),
		).toMatchObject({
			feedback: savedFeedback,
		});
		expect((await h.readSource())?.content).toBe(source?.content);
	});

	it("rejects machines, non-owner approval, foreign tenant and forged sessions", async () => {
		const h = await fixture();
		const admin = h.asUser({ userRole: "admin" });
		await expect(h.machine.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(admin.reviews.create(h.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await h.owner.reviews.create(h.input);
		await expect(h.machine.reviews.get(h.session)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const foreign = h.asUser({ organizationId: "org-2" });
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
		await h.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" });
		await expect(
			h.asUser({ userRole: "admin", sub: "outsider" }).reviews.listFeedback({
				shareId: h.input.shareId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await h.owner.reviews.listFeedback({ shareId: h.input.shareId });
		await expect(
			h.reader.reviews.getForGadget({
				...h.gadget,
				workspaceId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(foreign.reviews.getForGadget(h.gadget)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			h.machine.reviews.getForGadget(h.gadget),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("adds a new round to the same link: recipients and the workspace see the newest, older feedback stays put", async () => {
		const h = await fixture();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const now = Date.now();
		vi.setSystemTime(now);
		const first = (await h.owner.reviews.create(h.input)).batch;
		const firstRound = {
			...h.session,
			...feedback,
			batchId: first.id,
			editedReply: "Round one",
		};
		await h.reader.reviews.saveFeedback(firstRound);
		vi.setSystemTime(now + 1000);
		const second = (
			await h.owner.reviews.create({ ...h.input, title: "Round two" })
		).batch;
		expect(await h.reader.reviews.get(h.session)).toMatchObject({
			batch: { id: second.id },
			feedback: [],
		});
		expect((await h.reader.reviews.getForGadget(h.gadget)).batch?.id).toBe(
			second.id,
		);
		await expect(
			h.reader.reviews.saveFeedback({
				...firstRound,
				expectedRevision: 1,
				decision: "ready",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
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
			{ decision: "edit", editedReply: firstRound.editedReply, revision: 1 },
		]);
	});

	it.each([null, "malformed"])(
		"rejects approval when source provenance is %j",
		async (accessEnvelope) => {
			const h = await fixture();
			await h.tenant.update(osOutputRevisions).set({ accessEnvelope });
			await expect(h.owner.reviews.create(h.input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		},
	);
});

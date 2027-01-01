import { createRouterClient } from "@orpc/server";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { eq } from "drizzle-orm";
import {
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import {
	osShareLinks,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import { osOutputRevisions } from "@tedix/db/tenant-store/outputs-schema";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import {
	handleOsShareOpen,
	handleOsShareRedemption,
	handleOsShareSessionRead,
} from "../../lib/os-share-redemption";
import {
	handleGuestReviewComment,
	handleGuestReviewRead,
} from "../../lib/os-share-review-guest";
import {
	saveNewOutput,
	readFullOutputRevision,
} from "../../services/workspace-output-revisions";
import { bindTestContexts, type UserContextOptions } from "../test-context";
import { osSharesContractRouter } from "./os-shares";

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-shares",
	user: { permissions: ["os:read", "os:author"], userRole: "owner" },
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

async function fixture() {
	const { db, url } = await createWorkspaceTestCore("org-1", "org-2");
	const { tenant } = workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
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
	await db.insert(organizationMembers).values({
		id: "share-review-owner",
		organizationId: creator.organizationId,
		userId: creator.createdById,
		email: "owner@example.test",
		role: "owner",
		status: "active",
		kind: "human",
	});
	await db.insert(osWorkspaces).values({
		...creator,
		id: workspaceId,
		name: "Research",
	});
	const gadgets = osGadgets;
	await db.insert(gadgets).values({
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
	await db.update(gadgets).set({ currentRevisionId: gadgetRevisionId });
	await saveNewOutput(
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
	const client = (context: ReturnType<typeof userContext>) =>
		createRouterClient(osSharesContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
	const asUser = (options?: UserContextOptions) =>
		client(userContext({ env, db, ...options }));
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
			readFullOutputRevision(db, {
				organizationId: "org-1",
				revisionId: sourceRevisionId,
			}),
		machine: client(apiKeyContext({ env, db })),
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
	it("lets only live guest review sessions comment on the approved points, without editing the source", async () => {
		const h = await fixture();
		const source = await h.readSource();
		const newReviewLink = async () =>
			(
				await h.owner.shares.create({
					resourceType: "gadget",
					resourceId: h.gadget.gadgetId,
					role: "viewer",
					guestReview: true,
				})
			).share;
		const link = await newReviewLink();
		const open = (publicId: string) =>
			handleOsShareOpen(h.db, publicId, "org-1");
		expect((await open(link.publicId)).status).toBe(404);
		await expect(
			h.owner.reviews.create({ ...h.input, guestComments: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { batch } = await h.owner.reviews.create({
			...h.input,
			shareId: link.id,
			guestComments: true,
		});
		const opened = await open(link.publicId);
		expect(opened.status).toBe(200);
		const payload = await opened.json<{
			resource: unknown;
			sessionToken: string;
		}>();
		expect(payload.resource).toEqual({
			type: "review",
			batchId: batch.id,
			title: batch.title,
		});
		const read = (sessionToken: string, host = "org-1") =>
			handleGuestReviewRead(h.db, host, { sessionToken });
		const readBack = await read(payload.sessionToken);
		expect(readBack.status).toBe(200);
		const packet = await readBack.json<{
			batch: { cards: Array<Record<string, unknown>> };
			feedback: unknown[];
		}>();
		expect(packet.batch.cards[0]).toMatchObject({
			id: "card",
			title: "Price question",
		});
		expect(packet.batch.cards[0]).not.toHaveProperty("draft");
		expect(packet.batch).not.toHaveProperty("sourceOutputId");
		const fields = {
			sessionToken: payload.sessionToken,
			batchId: batch.id,
			cardId: "card",
			expectedRevision: 0,
			comment: "Make the price clearer.",
		};
		const save = (patch = {}, host = "org-1") =>
			handleGuestReviewComment(h.db, host, { ...fields, ...patch });
		expect((await save({ cardId: "not-shared" })).status).toBe(404);
		expect((await save({}, "org-2")).status).toBe(404);
		expect((await read(payload.sessionToken, "org-2")).status).toBe(404);
		expect((await save()).status).toBe(200);
		expect((await save()).status).toBe(409);
		expect(await (await read(payload.sessionToken)).json()).toMatchObject({
			feedback: [{ cardId: "card", reason: fields.comment }],
		});
		const secondGuest = await (
			await open(link.publicId)
		).json<{ sessionToken: string }>();
		expect(await (await read(secondGuest.sessionToken)).json()).toMatchObject({
			feedback: [],
		});
		expect(
			await h.owner.reviews.listFeedback({ shareId: link.id }),
		).toMatchObject({
			feedback: [{ cardId: "card", reason: fields.comment }],
		});
		expect(await h.reader.reviews.getForGadget(h.gadget)).toMatchObject({
			batch: { id: batch.id },
			feedback: [],
		});
		const file = (
			await h.owner.shares.create({
				resourceType: "output",
				resourceId: h.input.sourceOutputId,
				role: "viewer",
			})
		).share;
		const viewer = await (
			await open(file.publicId)
		).json<{ sessionToken: string }>();
		expect((await read(viewer.sessionToken)).status).toBe(404);
		expect((await save({ sessionToken: viewer.sessionToken })).status).toBe(
			404,
		);
		expect((await save({ sessionToken: h.session.sessionToken })).status).toBe(
			404,
		);
		expect((await h.readSource())?.content).toBe(source?.content);
		await h.owner.shares.revoke({ shareId: link.id });
		expect((await read(payload.sessionToken)).status).toBe(404);
		expect((await save({ expectedRevision: 1 })).status).toBe(404);
		expect((await open(link.publicId)).status).toBe(404);
		const expiring = await newReviewLink();
		const expiringBatch = await h.owner.reviews.create({
			...h.input,
			shareId: expiring.id,
			guestComments: true,
		});
		const expiryGuest = await (
			await open(expiring.publicId)
		).json<{ sessionToken: string }>();
		await h.db
			.update(osShareLinks)
			.set({ expiresAt: "2020-01-01T00:00:00.000Z" })
			.where(eq(osShareLinks.id, expiring.id));
		expect(
			(await handleOsShareSessionRead(h.db, expiryGuest.sessionToken)).status,
		).toBe(404);
		expect((await read(expiryGuest.sessionToken)).status).toBe(404);
		expect(
			(
				await save({
					sessionToken: expiryGuest.sessionToken,
					batchId: expiringBatch.batch.id,
				})
			).status,
		).toBe(404);
	});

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

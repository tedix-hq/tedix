import { coreTable } from "../../core-store/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { tediArtifacts } from "../../schema/tedi-artifacts";
import { tediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import {
	recordTediArtifactContributionReceipt,
	TediArtifactContributionReceiptConflictError,
} from "./contributions";

async function fixture(
	artifact: Partial<typeof tediArtifacts.$inferInsert> = {},
	eventPayload = producerPayload,
) {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1','One','one'), ('org-2','Two','two');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1','org-1','One','one'), ('tedi-2','org-2','Two','two');
	`);
	const { db } = fixture;
	await db.insert(coreTable(db, tediRuntimeEvents)).values({
		id: receipt.producerRuntimeEventId,
		organizationId: receipt.organizationId,
		tediId: receipt.tediId,
		kind: "tool.completed",
		conversationId: receipt.conversationId,
		runId: receipt.runId,
		payload: eventPayload,
		runtimeBackend: "cloudflare-agents",
		createdAt: receipt.createdAt,
	});
	await db.insert(coreTable(db, tediArtifacts)).values({
		id: receipt.artifactId,
		organizationId: receipt.organizationId,
		tediId: receipt.tediId,
		conversationId: receipt.conversationId,
		runId: receipt.runId,
		kind: "file",
		name: "private.txt",
		contentDigest: receipt.contentDigest,
		accessClassification: "runtime_private",
		publicationState: "ready",
		...artifact,
	});
	return db;
}

const digest = "a".repeat(64);
const observations = [{ source: "connector", ref: "item-1" }];
const producerPayload = {
	artifactContributionReceipt: {
		version: 1,
		artifactIds: ["artifact-1"],
		completeness: "observed_prefix",
		observations,
	},
};
const receipt = {
	id: "event-1:artifact-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	artifactId: "artifact-1",
	producerRuntimeEventId: "event-1",
	conversationId: "conversation-1",
	runId: "run-1",
	contentDigest: digest,
	observationDigest:
		"11dc693cd39da3f38508e1e6748aa93d9c3c533df16f7f03c377447b4f92e0a6",
	observations,
	completeness: "observed_prefix" as const,
	createdAt: "2026-09-23T00:00:00.000Z",
	producerEventPayload: producerPayload,
};

describe("artifact contribution receipts", () => {
	it("binds a null-conversation legacy claim only when the trusted caller explicitly authorizes it", async () => {
		const db = await fixture({
			conversationId: null,
			kind: "log",
			name: "workstation_process/job/stdout.log",
		});
		await expect(
			recordTediArtifactContributionReceipt(db, receipt),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
		await expect(
			recordTediArtifactContributionReceipt(db, {
				...receipt,
				allowLegacyNullConversation: true,
				runId: "different-run",
			}),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
		expect(
			(
				await recordTediArtifactContributionReceipt(db, {
					...receipt,
					allowLegacyNullConversation: true,
				})
			).created,
		).toBe(true);
	});

	it("leaves the receipt unclaimed after a bad digest and accepts only an exact replay", async () => {
		const db = await fixture();
		await expect(
			recordTediArtifactContributionReceipt(db, {
				...receipt,
				observationDigest: "f".repeat(64),
			}),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
		expect(
			(await recordTediArtifactContributionReceipt(db, receipt)).created,
		).toBe(true);
		expect(
			(await recordTediArtifactContributionReceipt(db, receipt)).created,
		).toBe(false);
		await expect(
			recordTediArtifactContributionReceipt(db, {
				...receipt,
				createdAt: "2026-09-23T00:00:01.000Z",
			}),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
	});

	it.each([
		["cross organization", { organizationId: "org-2" }],
		["cross tedi", { tediId: "tedi-2" }],
		["wrong conversation", { conversationId: "conversation-2" }],
		["wrong run", { runId: "run-2" }],
		["wrong digest", { contentDigest: "c".repeat(64) }],
	])("rejects %s claims", async (_name, patch) => {
		const db = await fixture();
		await expect(
			recordTediArtifactContributionReceipt(db, { ...receipt, ...patch }),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
	});

	it.each([
		["pending", "runtime_private"],
		["legacy", null],
		["explicit shareable", "explicit_shareable"],
		["source derived", "source_derived"],
	] as const)("rejects %s artifacts", async (state, classification) => {
		const db = await fixture({
			accessClassification: classification,
			publicationState: state === "pending" ? "pending" : "ready",
		});
		await expect(
			recordTediArtifactContributionReceipt(db, receipt),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
	});

	it.each([
		["missing artifact membership", { artifactIds: ["other"] }],
		["different completeness", { completeness: "unavailable" }],
		["different observations", { observations: [] }],
	])("rejects canonical event payloads with %s", async (_name, patch) => {
		const payload = {
			artifactContributionReceipt: {
				...producerPayload.artifactContributionReceipt,
				...patch,
			},
		};
		const db = await fixture({}, payload);
		await expect(
			recordTediArtifactContributionReceipt(db, {
				...receipt,
				producerEventPayload: payload,
			}),
		).rejects.toBeInstanceOf(TediArtifactContributionReceiptConflictError);
	});
});

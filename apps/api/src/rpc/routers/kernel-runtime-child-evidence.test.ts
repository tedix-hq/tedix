import * as pgTables from "@tedix/db/schema-pg/core";
import "./__tests__/kernel-runtime-work-mocks";
import { describe, expect, it, vi } from "vite-plus/test";
import { receiveKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import {
	ORG_ID,
	normalizeKernelRuntimeRunInsert,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
	grantRow,
} from "./__tests__/kernel-runtime-db";

const child = { childRunId: "child-run", delegatedTediId: "tedi-cpo" };
const artifact = {
	accessClassification: "runtime_private" as const,
	conversationId: "agent:main:main",
	createdAt: "2026-06-06T08:01:00.000Z",
	id: "artifact-1",
	kind: "document" as const,
	messageId: null,
	metadata: { source: "test" },
	mimeType: "text/markdown",
	name: "Evidence bundle",
	organizationId: ORG_ID,
	runId: child.childRunId,
	sizeBytes: 2048,
	tediId: child.delegatedTediId,
	uri: "r2://tedix/evidence.md",
};

async function createChildEvidenceFixture() {
	const db = await createKernelRuntimeDb();
	await db.seed(pgTables.kernelRuntimeRuns, [
		normalizeKernelRuntimeRunInsert({
			...child,
			id: "parent-run",
			organizationId: ORG_ID,
			conversationId: "home:test",
			status: "running",
			metadata: { workItemId: "wi-child-evidence" },
		}),
	]);
	await db.seed(pgTables.tediArtifacts, [artifact]);
	await db.seed(pgTables.tediRuntimeEvents, [
		childRuntimeEvent({
			id: "child-answer",
			kind: "message.completed",
			createdAt: "2026-06-06T08:01:00.000Z",
			payload: { role: "assistant", content: "Evidence bundle ready." },
			runId: child.childRunId,
			tediId: child.delegatedTediId,
		}),
		childRuntimeEvent({
			id: "child-completed",
			kind: "run.completed",
			createdAt: "2026-06-06T08:02:00.000Z",
			payload: { status: "completed" },
			runId: child.childRunId,
			tediId: child.delegatedTediId,
		}),
	]);
	return { db, client: createKernelRuntimeClient(createContext(db)) };
}

const transientReadFailure =
	"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.";

describe("kernel runtime router: child-evidence", () => {
	it("requires a parent conversation grant before serving evidence or history through the personal pilot", async () => {
		const conversationId = "home:private";
		const runId = "private-parent";
		const owner = { organizationId: ORG_ID, userId: "someone-else" };
		const now = "2026-06-06T08:00:00.000Z";
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({
					conversationId,
					userId: owner.userId,
					access: "owner",
				}),
				...Array.from({ length: 50 }, (_, index) =>
					grantRow({
						conversationId,
						userId: `guest-${index}`,
						access: "read",
					}),
				),
			],
		});
		await db.pg.insert(pgTables.kernelConversations).values({
			id: `${ORG_ID}:${conversationId}`,
			organizationId: ORG_ID,
			conversationId,
			lastMessageAt: now,
		});
		await db.seed(pgTables.kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: runId,
				organizationId: ORG_ID,
				conversationId,
				delegatedTediId: "tedi-cpo",
				childRunId: "private-child",
				metadata: { kernelRequestId: `home:${runId}` },
			}),
		]);
		await db.seed(pgTables.tediArtifacts, [
			{
				...artifact,
				conversationId,
				id: "private-artifact",
				runId: "private-child",
			},
		]);
		const refreshPersonalHomePage = vi.fn(
			async (_owner, _kind, _key, rows) => rows,
		);
		const context = {
			...createContext(db, { userSub: "member-1" }),
			apiKey: undefined,
			authType: "user" as const,
			userRole: "member" as const,
			permissions: ["tedis:read"],
		};
		await receiveKernelRequest(context.db, {
			id: `home:${runId}`,
			organizationId: ORG_ID,
			ownerUserId: owner.userId,
			sourceKind: "home",
			sourceId: runId,
			conversationId,
			nextOwner: "kernel",
			nextAction: "probe",
			nextDueAt: now,
			lastEventId: "request-received",
			createdAt: now,
			updatedAt: now,
			snapshot: {
				state: "received",
				workItemId: null,
				attemptId: null,
				briefRevision: 0,
				checks: [],
				acceptanceKey: null,
				observations: [],
				outcome: null,
				delivery: null,
				learning: null,
			},
		});
		const client = createKernelRuntimeClient({
			...context,
			env: {
				...context.env,
				ORGANIZATION_INTERACTION_PILOT: ORG_ID,
				WORKSPACE_RUNTIME: { refreshPersonalHomePage },
			} as unknown as typeof context.env,
		});
		const input = { childRunId: "private-child", delegatedTediId: "tedi-cpo" };
		await expect(client.readChildRunEvidence(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(client.readRunTrace({ runId })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(refreshPersonalHomePage).not.toHaveBeenCalled();
		await db.seed(pgTables.kernelConversationGrants, [
			grantRow({
				conversationId,
				userId: "member-1",
				access: "read",
			}),
		]);
		await expect(client.readChildRunEvidence(input)).resolves.toMatchObject({
			evidence: { artifacts: [{ id: "private-artifact" }] },
		});
		expect(refreshPersonalHomePage).toHaveBeenCalledWith(
			owner,
			"artifacts",
			'["tedi-cpo","private-child"]',
			[expect.objectContaining({ id: "private-artifact" })],
		);
		await expect(client.readRunTrace({ runId })).resolves.toMatchObject({
			trace: { request: { events: [{ id: "request-received" }] } },
		});
		expect(refreshPersonalHomePage).toHaveBeenCalledWith(
			owner,
			"requests",
			`home:${runId}`,
			[
				expect.objectContaining({ id: `home:${runId}` }),
				expect.objectContaining({ id: "request-received" }),
			],
		);
	});

	it("refuses child evidence without a parent run", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.readChildRunEvidence({
				childRunId: "orphan-child",
				delegatedTediId: "tedi-cpo",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("reads delegated child run evidence from the runtime owner ledger", async () => {
		const { client } = await createChildEvidenceFixture();
		const { evidence } = await client.readChildRunEvidence(child);

		expect(evidence).toMatchObject({
			workItemId: "wi-child-evidence",
			status: "completed",
			control: { canStop: false },
			events: [{ id: "child-completed" }, { id: "child-answer" }],
			artifacts: [{ id: "artifact-1" }],
		});
		expect(evidence.artifacts[0]?.uri).toBeUndefined();
		expect(evidence.artifacts[0]?.metadata).toBeUndefined();
	});

	it("does not expose child run evidence for a tedi outside the organization", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(pgTables.tedis, [
			{
				id: "tedi-outside",
				organizationId: "org-outside",
				name: "Outside",
				slug: "outside",
				runtimeKind: "agent",
			},
		]);

		await expect(
			client.readChildRunEvidence({
				childRunId: "outside-run",
				delegatedTediId: "tedi-outside",
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Delegated tedi not found",
		});
	});

	it("keeps child run evidence readable when runtime event reads flake", async () => {
		const { db, client } = await createChildEvidenceFixture();
		db.controls.childRuntimeSelectError = new Error(transientReadFailure);

		const { evidence } = await client.readChildRunEvidence(child);
		expect(evidence).toMatchObject({
			status: "queued",
			storeHealthy: false,
			events: [],
			artifacts: [{ id: "artifact-1" }],
		});
		expect(evidence).not.toHaveProperty("populated");
	});

	it("keeps child run evidence readable when artifact reads flake", async () => {
		const { db, client } = await createChildEvidenceFixture();
		db.controls.artifactSelectError = new Error(transientReadFailure);

		await expect(client.readChildRunEvidence(child)).resolves.toMatchObject({
			evidence: {
				status: "completed",
				events: expect.arrayContaining([
					expect.objectContaining({ id: "child-answer" }),
				]),
				artifacts: [],
			},
		});
	});
});

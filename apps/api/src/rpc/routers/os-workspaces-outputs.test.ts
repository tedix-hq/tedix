import {
	kernelRuntimeRuns,
	kernelConversationGrants,
} from "@tedix/db/schema/cognitive-runtime";
import { unzipSync } from "fflate";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { osCollaborationProposals } from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { env as workerEnv } from "cloudflare:workers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	storeOutputRevisionBody,
	outputRevisionBodyKey,
} from "../../services/os-output-revision-body-store";
import {
	workspaceActivity,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import { createDbClient } from "@tedix/db/client";
import { tedis } from "@tedix/db/schema/tedis";
import { skillRuns } from "@tedix/db/schema/cognitive";
import { osWorkspaceAccessEdges } from "@tedix/db/schema/os-collaborators";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { findWorkspaceOutputResource } from "../../services/workspace-resource-storage";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { and, eq } from "drizzle-orm";
import {
	type CreateSkillRunArgs,
	createSkillRun,
} from "@tedix/db/queries/skill-runs/create";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { OS_OUTPUT_NOT_FOUND_MESSAGE } from "./workspace-guards";

import {
	createEnv,
	userContext,
	apiKeyContext,
	clients,
	homeWorkspaceId,
} from "./__tests__/os-workspaces-env";

const mocks = vi.hoisted(() => ({
	authorizeDerivedOutputSources: vi.fn().mockResolvedValue(true),
}));

vi.mock(
	"../../services/os-derived-resource-access",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/os-derived-resource-access")
		>()),
		authorizeDerivedOutputSources: mocks.authorizeDerivedOutputSources,
	}),
);

// Syntax validation runs in the Tedi runtime, which these tests do not bind.
vi.mock("../../services/os-app-validation", () => ({
	validateAppSource: async () => {},
}));

async function current(
	client: ReturnType<typeof clients>["org1"],
	outputId: string,
) {
	return (await client.outputs.get({ outputId })).currentRevision;
}

describe("outputs", () => {
	it("refuses invalid document content without storing an empty body", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const row = "|" + " cell |".repeat(65);
		const separator = "|" + " --- |".repeat(65);
		await expect(
			c.org1.outputs.create({
				workspaceId,
				kind: "document",
				title: "Too wide",
				content: [row, separator, row].join("\n"),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.org1.outputs.create({
				workspaceId,
				kind: "document",
				title: "Evidence",
				content: {
					kind: "document",
					blocks: [],
					markdown: "# Lost",
				} as never,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await c.org1.outputs.list({ workspaceId })).items).toHaveLength(0);
	});

	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		mocks.authorizeDerivedOutputSources.mockReset().mockResolvedValue(true);
		c = clients();
	});

	it("rejects a folder rename that would make a descendant path too long without moving any files", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const outputs = c.org1.outputs;
		const from = "reports";
		const suffix = "/deep";
		const before = [];
		for (const folderPath of [from, `${from}${suffix}`]) {
			const { output } = await outputs.create({
				workspaceId,
				kind: "document",
				title: folderPath,
			});
			before.push(
				(await outputs.setFolder({ outputId: output.id, folderPath })).output,
			);
		}

		// Emoji count as two UTF-16 code units in the folder path schema.
		const boundary = `${"📁".repeat(97)}x`;
		await expect(
			outputs.renameFolder({ workspaceId, from, to: `${boundary}x` }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const output of before) {
			expect((await outputs.get({ outputId: output.id })).output).toEqual(
				output,
			);
		}

		await expect(
			outputs.renameFolder({ workspaceId, from, to: boundary }),
		).resolves.toEqual({ moved: 2 });
		expect(await outputs.listFolders({ workspaceId })).toEqual({
			items: [boundary, `${boundary}${suffix}`],
		});
	});

	it("reads the current Output directly in its workspace without a location index", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output, revision } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Working preferences",
		});
		await createDbClient(c.env.DB)
			.delete(workspaceOutputIndex)
			.where(eq(workspaceOutputIndex.outputId, output.id));
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.outputs.get({ outputId: output.id, workspaceId }),
		).resolves.toMatchObject({
			output: { id: output.id, workspaceId },
			currentRevision: { id: revision.id },
		});
		await expect(
			c.org2.outputs.get({ outputId: output.id, workspaceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("returns the same not-found error for unreadable current Output revisions", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Unreadable Output",
		});
		const { revision: otherRevision } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Another Output",
		});

		for (const currentRevisionId of [
			null,
			crypto.randomUUID(),
			otherRevision.id,
		]) {
			await c.outputDb
				.update(osOutputs)
				.set({ currentRevisionId })
				.where(eq(osOutputs.id, output.id));
			await expect(
				c.org1.outputs.get({ outputId: output.id, workspaceId }),
			).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: OS_OUTPUT_NOT_FOUND_MESSAGE,
			});
		}
	});

	it("lets a use-role workflow read and write only its granted sheet", async () => {
		await c.env.DB.exec(schemaDdl(tedis));
		const db = createDbClient(c.env.DB);
		const tediId = crypto.randomUUID();
		const runId = crypto.randomUUID();
		await db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Shopper",
			slug: "shopper",
			scope: "organization",
			status: "active",
		});
		const workspaceId = await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Offers",
			content: { kind: "sheet", columns: ["Result"], rows: [] },
		});
		const resource = await findWorkspaceOutputResource(db, {
			organizationId: "org-1",
			workspaceId,
			outputId: output.id,
		});
		if (!resource) throw new Error("Expected sheet resource");
		await db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			targetUserId: tediId,
			kind: "tedi",
			edgeKey: `tedi:${tediId}`,
			sharerUserId: "user-1",
			role: "use",
			createdAt: new Date().toISOString(),
		});
		const source = {
			workspaceId,
			workspaceResourceId: resource.id,
			providerId: "tedix",
			resourceType: "output",
			providerResourceId: output.id,
			connectionScope: "tenant" as const,
			requiredScopes: [],
			operations: ["outputs.read", "outputs.write"],
			toolIds: ["os.get_os_output", "os.set_os_sheet_range"],
		};
		const envelope = { version: 1 as const, sources: [source] };
		await createSkillRun(db, {
			id: runId,
			organizationId: "org-1",
			skillId: "shop-readiness",
			tediId,
			workflowInstanceId: `wf-${runId}`,
			runtimeEnvironment: c.env.ENVIRONMENT,
			status: "running",
			executionEpoch: 0,
			resourceAccessEnvelope: envelope,
		});
		const workflow = (toolId: string, epoch = "0") =>
			createRouterClient(osWorkspacesContractRouter, {
				context: {
					...apiKeyContext({ env: c.env, organizationId: "org-1" }),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": tediId,
						"X-Tedix-Tedi-Scopes": "apps:read apps:write",
						"X-Tedix-Skill-Run-Id": runId,
						"X-Tedix-Mcp-Tool-Id": toolId,
						"X-Tedix-Workflow-Execution-Epoch": epoch,
					}),
				},
			});
		const read = () =>
			workflow("get_os_output").outputs.get({ outputId: output.id });
		expect((await read()).currentRevision.content).toMatchObject({ rows: [] });
		expect(
			(
				await workflow("get_os_output").outputs.get({
					outputId: output.id,
					workspaceId,
				})
			).currentRevision.content,
		).toMatchObject({ rows: [] });
		await expect(
			workflow("get_os_output").outputs.get({
				outputId: output.id,
				workspaceId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const write = () =>
			workflow("set_os_sheet_range").outputs.setSheetRange({
				outputId: output.id,
				startRow: 0,
				startColumn: 0,
				cells: [["Ready"]],
				expectedRevision: 1,
			});
		const setRun = (values: Partial<typeof skillRuns.$inferInsert>) =>
			db.update(skillRuns).set(values).where(eq(skillRuns.id, runId));
		const only = (change: Partial<typeof source>) => ({
			resourceAccessEnvelope: {
				version: 1 as const,
				sources: [{ ...source, ...change }],
			},
		});
		await setRun(only({ operations: ["outputs.read"] }));
		await expect(write()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Missing outputs.write"),
		});
		await setRun(only({ operations: ["outputs.write"] }));
		await expect(write()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Missing outputs.read"),
		});
		await setRun({ resourceAccessEnvelope: envelope });
		expect((await write()).revision.revision).toBe(2);
		expect((await read()).currentRevision.content).toMatchObject({
			rows: [["Ready"]],
		});
		await expect(
			workflow("get_os_output", "1").outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setRun({ tediId: "another-tedi" });
		await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setRun({
			tediId,
			...only({ providerResourceId: crypto.randomUUID() }),
		});
		await expect(read()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Missing outputs.read"),
		});
		await setRun({ resourceAccessEnvelope: envelope });
		await db
			.delete(osWorkspaceAccessEdges)
			.where(eq(osWorkspaceAccessEdges.targetUserId, tediId));
		await expect(read()).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringContaining("list_os_outputs"),
		});
		await expect(
			workflow("get_os_output").outputs.get({
				outputId: output.id,
				workspaceId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	function skillRunProducer(runId: string) {
		const context = apiKeyContext({ env: c.env, organizationId: "org-1" });
		context.serviceAccount = { clientId: "skill-runtime" };
		context.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Scopes": "apps:write",
			"X-Tedix-Auth-Client-Id": "skill-runtime",
			"X-Tedix-Skill-Run-Id": runId,
		});
		return createRouterClient(osWorkspacesContractRouter, { context });
	}

	async function seedSkillRunWithoutGrants(runId: string) {
		await createSkillRun(createDbClient(c.env.DB), {
			id: runId,
			organizationId: "org-1",
			skillId: "skill-1",
			tediId: "tedi-1",
			workflowInstanceId: `wf-${runId}`,
			runtimeEnvironment: c.env
				.ENVIRONMENT as CreateSkillRunArgs["runtimeEnvironment"],
			status: "running",
		});
	}

	it("distinguishes known runs without grants from unverifiable runs", async () => {
		const runId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
		await seedSkillRunWithoutGrants(runId);
		const created = await skillRunProducer(runId).outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Internal drift report",
		});
		expect(created.revision.producedBy).toMatchObject({ skillRunId: runId });
		expect((await current(c.org1, created.output.id)).accessEnvelope).toEqual({
			version: 1,
			sources: [],
		});

		const unverifiable = await skillRunProducer(
			"2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d",
		).outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Unverifiable",
		});
		expect(unverifiable.revision.accessEnvelope).toBeNull();
		await expect(
			c.org1.outputs.get({ outputId: unverifiable.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("re-derives a legacy null envelope from the run that authored the revision", async () => {
		const knownRun = "3c4d5e6f-7081-4b9c-8d1e-2f3a4b5c6d7e";
		const unknownRun = "4d5e6f70-8192-4cad-9e2f-3a4b5c6d7e8f";
		await seedSkillRunWithoutGrants(knownRun);
		const readable = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Legacy readable",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "internal only" }],
			},
		});
		const closed = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Legacy closed",
		});
		const db = createDbClient(c.env.DB);
		// A legacy row predates envelopes in both the source table and the
		// projection the library reads (the migration copies what the source has).
		for (const [revisionId, skillRunId] of [
			[readable.revision.id, knownRun],
			[closed.revision.id, unknownRun],
		] as const) {
			await c.outputDb
				.update(osOutputRevisions)
				.set({ accessEnvelope: null, skillRunId, createdByKind: "tedi" })
				.where(eq(osOutputRevisions.id, revisionId));
			await db
				.update(workspaceOutputIndex)
				.set({
					accessEnvelope: null,
					skillRunId,
					revisionCreatedByKind: "tedi",
				})
				.where(eq(workspaceOutputIndex.revisionId, revisionId));
		}

		expect((await current(c.org1, readable.output.id)).content).toEqual(
			readable.revision.content,
		);
		await expect(
			c.org1.outputs.get({ outputId: closed.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const library = await c.org1.outputs.library({ limit: 20 });
		const previews = Object.fromEntries(
			library.items.map((item) => [item.output.id, item.preview.kind]),
		);
		expect(previews[readable.output.id]).not.toBe("unavailable");
		expect(previews[closed.output.id]).toBe("unavailable");

		const listed = await c.org1.outputs.list({});
		expect(listed.items.map((item) => item.id)).toEqual([readable.output.id]);

		await c.org1.outputs.pin({ outputId: closed.output.id, pinned: true });
		const workspaceId = await homeWorkspaceId(c.env);
		const first = await c.org1.outputs.list({ workspaceId, limit: 1 });
		expect(first).toEqual({ items: [], nextOffset: 1, truncated: true });
		const second = await c.org1.outputs.list({
			workspaceId,
			limit: 1,
			offset: first.nextOffset!,
		});
		expect(second.items.map((item) => item.id)).toEqual([readable.output.id]);
		expect(second.nextOffset).toBeNull();
	});

	it("denies direct reads, edits, and previews after source access is revoked", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Protected brief",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "protected source" }],
			},
		});
		expect((await current(c.org1, created.output.id)).content).toMatchObject({
			kind: "document",
		});

		mocks.authorizeDerivedOutputSources.mockResolvedValue(false);
		await expect(
			c.org1.outputs.get({ outputId: created.output.id }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringMatching(
				/not shared with you.*Ask the workspace owner/,
			),
			data: { reason: "output_source_access", retryable: false },
		});
		await expect(
			c.org1.outputs.revise({
				outputId: created.output.id,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org1.outputs.patchDocument({
				outputId: created.output.id,
				expectedRevision: 1,
				ops: [
					{
						op: "insert",
						index: 1,
						block: { type: "paragraph", text: "must not be appended" },
					},
				],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org1.outputs.export({ outputId: created.output.id, format: "docx" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.authorizeDerivedOutputSources.mockResolvedValue(true);
		expect((await current(c.org1, created.output.id)).revision).toBe(1);
	});

	it("checks history source access once per distinct envelope and still denies any unreadable version", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Long history",
			content: "Version 1",
		});
		let expectedRevisionId = created.revision.id;
		for (let version = 2; version <= 50; version++) {
			const revised = await c.org1.outputs.revise({
				outputId: created.output.id,
				content: `Version ${version}`,
				expectedRevisionId,
			});
			expectedRevisionId = revised.revision.id;
		}
		mocks.authorizeDerivedOutputSources.mockClear();
		const history = await c.org1.outputs.history({
			outputId: created.output.id,
		});
		expect(history.revisions).toHaveLength(50);
		expect(mocks.authorizeDerivedOutputSources).toHaveBeenCalledTimes(1);

		const sourced = {
			version: 1,
			sources: [
				{
					workspaceResourceId: "00000000-0000-4000-8000-000000000001",
					workspaceId: "00000000-0000-4000-8000-000000000002",
					providerId: "github",
					resourceType: "repository",
					providerResourceId: "example/repository",
					connectionScope: "tenant",
					requiredScopes: ["repo:read"],
					operations: ["read"],
				},
			],
		};
		await c.outputDb
			.update(osOutputRevisions)
			.set({ accessEnvelope: JSON.stringify(sourced) })
			.where(eq(osOutputRevisions.id, created.revision.id));
		mocks.authorizeDerivedOutputSources
			.mockClear()
			.mockImplementation(
				async (_context, input: { accessEnvelope: { sources: unknown[] } }) =>
					input.accessEnvelope.sources.length === 0,
			);
		await expect(
			c.org1.outputs.history({ outputId: created.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.authorizeDerivedOutputSources).toHaveBeenCalledTimes(2);
	});

	it("reveals a Home authoring link only with conversation read access", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Authored",
		});
		const db = createDbClient(c.env.DB);
		const readerContext = userContext({ env: c.env, organizationId: "org-1" });
		readerContext.user!.permissions.push("tedis:read");
		const reader = createRouterClient(osWorkspacesContractRouter, {
			context: readerContext,
		});
		await db.insert(kernelRuntimeRuns).values({
			id: "home-author",
			organizationId: "org-1",
			conversationId: "private-conversation",
			status: "completed",
			createdAt: "2026-09-20",
			updatedAt: "2026-09-20",
			metadata: {
				kernelEvidence: { toolName: "os.create_os_output" },
				kernelOutputReceipt: {
					outputId: created.output.id,
					revisionId: created.revision.id,
				},
			},
			outputRevisionId: created.revision.id,
		});
		expect(
			(await reader.outputs.get({ outputId: created.output.id }))
				.authoringHomeRun,
		).toEqual({ runId: "home-author" });
		expect(
			(await c.machine.outputs.get({ outputId: created.output.id }))
				.authoringHomeRun,
		).toBeNull();
		await db.insert(kernelConversationGrants).values({
			id: "grant-1",
			organizationId: "org-1",
			conversationId: "private-conversation",
			granteeDescopeUserId: "other-user",
			access: "owner",
			createdAt: "2026-09-20",
			updatedAt: "2026-09-20",
		});
		const denied = await reader.outputs.get({ outputId: created.output.id });
		expect(denied.authoringHomeRun).toBeNull();
		expect(denied.currentRevision.producedBy).toBeNull();
	});

	it("persists an approved Home agent as document creator on the service hop", async () => {
		const { workspace } = await c.org1.workspaces.create({ name: "Scratch" });
		const context = apiKeyContext({ env: c.env, organizationId: "org-1" });
		context.apiKey = undefined;
		context.authType = "service-binding";
		context.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": "org-1",
			"X-Tedix-Tedi-Scopes": "apps:write apps:read",
			"X-Tedix-Kernel": "true",
			"X-Tedix-Actor-Type": "external_agent",
			"X-Tedix-Actor-Id": "5eed0015-0000-4000-8000-000000000015",
		});
		const home = createRouterClient(osWorkspacesContractRouter, { context });
		const { output } = await home.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Welcome",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Hello" }],
			},
		});
		const saved = await c.org1.outputs.get({ outputId: output.id });
		expect(saved.output).toMatchObject({
			createdByKind: "external_agent",
			createdById: "5eed0015-0000-4000-8000-000000000015",
		});
	});

	it("creates each format with revision 1 and rejects a mismatched body", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		await expect(
			c.org1.outputs.create({
				workspaceId,
				kind: "presentation",
				title: "Mismatch",
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A workspaceId must exist in the caller's organization.
		await expect(
			c.org1.outputs.create({
				kind: "document",
				title: "Orphan",
				workspaceId: "0b90b0e2-14da-4a34-bd35-a416ab604f25",
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// Omitting the body creates the empty artifact of that kind.
		for (const [kind, empty] of [
			["document", { kind: "document", blocks: [] }],
			["sheet", { kind: "sheet", columns: ["A"], rows: [] }],
			["presentation", { kind: "presentation", slides: [] }],
		] as const) {
			const created = await c.org1.outputs.create({
				workspaceId,
				kind,
				title: `Empty ${kind}`,
			});
			expect(created.output).toMatchObject({
				kind,
				status: "active",
				currentRevisionId: created.revision.id,
			});
			expect(created.revision.revision).toBe(1);
			expect(created.revision.content).toMatchObject(empty);
		}
		// A video has no empty form: without a renderId it names nothing.
		await expect(
			c.org1.outputs.create({ workspaceId, kind: "video", title: "No render" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("runs chat file actions through the workspace author routes and undoes an archive with its editor", async () => {
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		const workspaceId = await homeWorkspaceId(c.env);
		const scope = { organizationId: "org-1", workspaceId, userId: "user-1" };
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Letter of interest",
		});
		const link = await findWorkspaceOutputResource(
			createDbQueryClient(c.env.DB),
			{
				organizationId: scope.organizationId,
				workspaceId,
				outputId: output.id,
			},
		);
		const gadgetId = JSON.parse(link!.metadata!).gadgetId as string;
		const editor = () => c.org1.gadgets.get({ workspaceId, gadgetId });
		const rename = {
			kind: "output",
			method: "rename",
			id: output.id,
			title: "LOI",
		} as const;
		const { item: expected } = await workspaceFileAction(c.env, {
			...scope,
			phase: "prepare",
			action: rename,
		});
		const apply = { ...scope, phase: "apply", turnId: "fixture-turn" };
		await expect(
			workspaceFileAction(c.env, { ...apply, action: rename, expected }),
		).resolves.toMatchObject({ item: { name: "LOI" } });
		await expect(
			workspaceFileAction(c.env, { ...apply, action: rename, expected }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const { undo } = await workspaceFileAction(c.env, {
			...apply,
			action: { kind: "output", method: "archive", id: output.id },
		});
		expect(await editor()).toMatchObject({ gadget: { status: "archived" } });
		await workspaceFileAction(c.env, { ...scope, phase: "undo", undo });
		expect(await editor()).toMatchObject({ gadget: { status: "active" } });
		expect(await c.org1.outputs.get({ outputId: output.id })).toMatchObject({
			output: {
				title: "LOI",
				status: "active",
				currentRevisionId: output.currentRevisionId,
			},
		});
	});

	it("revises with CAS, enforces kind stability, and archives in scope", async () => {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "presentation",
			title: "Board deck",
			content: {
				kind: "presentation",
				slides: [{ title: "Q3", bullets: ["Revenue"] }],
			},
		});

		const second = await c.org1.outputs.revise({
			outputId: output.id,
			content: {
				kind: "presentation",
				slides: [
					{ title: "Q3", bullets: ["Revenue", "Churn"] },
					{ title: "Q4 plan", bullets: [] },
				],
			},
			note: "added Q4",
			expectedRevision: 1,
		});
		expect(second.revision).toMatchObject({ revision: 2, note: "added Q4" });

		await expect(
			c.org1.outputs.revise({
				outputId: output.id,
				content: { kind: "presentation", slides: [] },
				expectedRevisionId: output.currentRevisionId,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 2, currentRevision: 2 },
		});

		// Stale CAS surfaces the typed conflict.
		await expect(
			c.org1.outputs.revise({
				outputId: output.id,
				content: { kind: "presentation", slides: [] },
				expectedRevision: 1,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});

		// A stale save that touched a different slide merges instead.
		const merged = await c.org1.outputs.revise({
			outputId: output.id,
			content: {
				kind: "presentation",
				slides: [{ title: "Q3 results", bullets: ["Revenue"] }],
			},
			expectedRevision: 1,
		});
		expect(merged.revision).toMatchObject({
			revision: 3,
			note: "Saved · merged with revision 2",
		});
		expect(merged.revision.content).toMatchObject({
			slides: [
				{ title: "Q3 results", bullets: ["Revenue", "Churn"] },
				{ title: "Q4 plan", bullets: [] },
			],
		});

		// The format is fixed at creation.
		await expect(
			c.org1.outputs.revise({
				outputId: output.id,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		// Another tenant can neither read nor change the file's state.
		for (const verb of ["get", "archive", "restore", "delete"] as const)
			await expect(
				c.org2.outputs[verb]({ outputId: output.id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		const archived = await c.org1.outputs.archive({ outputId: output.id });
		expect(archived.output.status).toBe("archived");
		const restored = await c.org1.outputs.restore({ outputId: output.id });
		expect(restored.output.status).toBe("active");
		expect(restored.output.currentRevisionId).toBe(
			archived.output.currentRevisionId,
		);
		await c.org1.outputs.archive({ outputId: output.id });
		await expect(
			c.org1.outputs.delete({ outputId: output.id }),
		).resolves.toEqual({ deleted: true });
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("lists safe previews and provenance, survives workspace archive, and renames without revising", async () => {
		const { workspace } = await c.org1.workspaces.create({
			name: "Q3 planning",
		});
		const document = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Launch brief",
			content: {
				kind: "document",
				blocks: [
					{ type: "heading", level: 1, text: "Launch plan" },
					{ type: "paragraph", text: "Ship the governed workspace." },
				],
			},
		});
		await c.machine.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Pipeline",
			content: {
				kind: "sheet",
				columns: ["Deal", "Value"],
				rows: [["Acme", 1200]],
			},
		});
		await c.org1.workspaces.archive({ workspaceId: workspace.id });

		const library = await c.org1.outputs.library({ status: "active" });
		expect(
			library.items.map((item) => [item.output.kind, item.scope]).sort(),
		).toEqual([
			["document", "mine"],
			["sheet", "organization"],
		]);
		expect(
			library.items.every((item) => item.workspace?.status === "archived"),
		).toBe(true);
		expect((await c.org2.outputs.library({})).items).toHaveLength(0);

		const renamed = await c.org1.outputs.rename({
			outputId: document.output.id,
			title: "Launch brief approved",
		});
		expect(renamed.output).toMatchObject({
			title: "Launch brief approved",
			currentRevisionId: document.revision.id,
		});
		expect((await current(c.org1, document.output.id)).revision).toBe(1);
		await expect(
			c.org2.outputs.rename({ outputId: document.output.id, title: "Nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("moves an output between workspaces keeping its id, revisions and creator", async () => {
		const { workspace: from } = await c.org1.workspaces.create({
			name: "Drafts",
		});
		const { workspace: to } = await c.org1.workspaces.create({
			name: "Launch",
		});
		const created = await c.machine.outputs.create({
			workspaceId: from.id,
			kind: "document",
			title: "Launch brief",
			content: "First draft",
		});
		const revised = await c.org1.outputs.revise({
			outputId: created.output.id,
			content: "Second draft",
			expectedRevisionId: created.revision.id,
		});
		const moved = await c.org1.outputs.move({
			outputId: created.output.id,
			workspaceId: to.id,
		});
		expect(moved).toMatchObject({
			previousWorkspaceId: from.id,
			output: {
				id: created.output.id,
				workspaceId: to.id,
				createdByKind: created.output.createdByKind,
				createdById: created.output.createdById,
				currentRevisionId: revised.revision.id,
			},
		});
		const pinned = await c.org1.outputs.history({
			outputId: created.output.id,
			revisionId: created.revision.id,
		});
		expect(pinned.revisions[0]?.content).toEqual(created.revision.content);
		const other = await c.org1.outputs.create({
			workspaceId: to.id,
			kind: "document",
			title: "Another file",
		});
		const mismatched = await c.org1.outputs.history({
			outputId: other.output.id,
			revisionId: created.revision.id,
		});
		expect(mismatched.revisions).toEqual([]);

		const audit = await createDbClient(c.env.DB)
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.action, "os.output.moved"));
		expect(audit.map((event) => event.resourceId)).toEqual([created.output.id]);
		// Another org's workspace and output stay hidden.
		const { workspace: foreign } = await c.org2.workspaces.create({
			name: "Elsewhere",
		});
		await expect(
			c.org1.outputs.move({
				outputId: created.output.id,
				workspaceId: foreign.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.outputs.move({
				outputId: created.output.id,
				workspaceId: foreign.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("keeps a copy behind the source access of the version it was made from", async () => {
		const runId = "7c1e2d3c-4b5a-4697-8899-aabbccddeeff";
		const accessEnvelope = {
			version: 1 as const,
			sources: [
				{
					workspaceResourceId: "00000000-0000-4000-8000-000000000001",
					workspaceId: "00000000-0000-4000-8000-000000000002",
					providerId: "github",
					resourceType: "repository",
					providerResourceId: "example/repository",
					connectionScope: "tenant" as const,
					requiredScopes: ["repo:read"],
					operations: ["read"],
				},
			],
		};
		await createOsGadgetExecution(createDbQueryClient(c.env.DB), {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: "00000000-0000-4000-8000-000000000002",
			gadgetId: crypto.randomUUID(),
			status: "running",
			grantedCapabilities: "[]",
			policyDecision: '{"allowed":true,"reasons":[]}',
			runId,
			resourceAccessEnvelope: JSON.stringify(accessEnvelope),
			createdByKind: "tedi",
			createdById: "tedi-1",
		});
		const { workspace } = await c.org1.workspaces.create({ name: "Derived" });
		// A governed run's output inherits the server-recorded envelope.
		const producer = skillRunProducer(runId);
		const derived = await producer.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Derived brief",
			content: "First",
		});
		expect(derived.revision.accessEnvelope).toEqual(accessEnvelope);
		const revised = await producer.outputs.revise({
			outputId: derived.output.id,
			expectedRevisionId: derived.revision.id,
			content: "Next",
		});

		const copy = await c.org1.outputs.duplicate({
			outputId: derived.output.id,
		});
		expect(copy.output.workspaceId).toBe(workspace.id);
		expect(copy.revision).toMatchObject({
			revision: 1,
			accessEnvelope,
			content: revised.revision.content,
		});
		expect((await current(c.org1, derived.output.id)).id).toBe(
			revised.revision.id,
		);
		const audit = await createDbClient(c.env.DB)
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.action, "os.output.duplicated"));
		expect(audit.map((event) => event.resourceId)).toEqual([copy.output.id]);
		await expect(
			c.org2.outputs.duplicate({ outputId: derived.output.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// Someone who may not read the sources cannot copy the file either.
		mocks.authorizeDerivedOutputSources.mockResolvedValue(false);
		await expect(
			c.org1.outputs.duplicate({ outputId: derived.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("lets a view-only person read versions but not restore, duplicate or move", async () => {
		const { workspace: from } = await c.org1.workspaces.create({
			name: "Drafts",
		});
		const { workspace: to } = await c.org1.workspaces.create({
			name: "Launch",
		});
		const created = await c.org1.outputs.create({
			workspaceId: from.id,
			kind: "document",
			title: "Launch brief",
			content: "First draft",
		});
		await c.org1.outputs.revise({
			outputId: created.output.id,
			content: "Second draft",
			expectedRevisionId: created.revision.id,
		});
		const base = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "reader-1",
		});
		const reader = createRouterClient(osWorkspacesContractRouter, {
			context: {
				...base,
				user: { ...base.user!, permissions: ["os:read"] },
			},
		});
		const history = await reader.outputs.history({
			outputId: created.output.id,
		});
		expect(history.revisions.map((item) => item.revision)).toEqual([2, 1]);
		const first = await reader.outputs.history({
			outputId: created.output.id,
			revision: 1,
		});
		const content = first.revisions[0]!.content!;
		await expect(
			reader.outputs.revise({ outputId: created.output.id, content }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.outputs.duplicate({ outputId: created.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.outputs.move({ outputId: created.output.id, workspaceId: to.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// Nothing changed: still two versions, one file, in the first workspace.
		const after = await c.org1.outputs.get({ outputId: created.output.id });
		expect(after.currentRevision.revision).toBe(2);
		expect(after.output.workspaceId).toBe(from.id);
	});

	it("requires external agents to name the output's workspace", async () => {
		await expect(
			c.machineAgent.outputs.create({ kind: "document", title: "Loose" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const { workspace } = await c.org1.workspaces.create({ name: "Agents" });
		const created = await c.machineAgent.outputs.create({
			kind: "document",
			title: "Grouped",
			workspaceId: workspace.id,
		});
		expect(created.output.workspaceId).toBe(workspace.id);
	});
	it("patches a presentation slide by slide and never drops its deck", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "presentation",
			title: "Deck patching",
		});
		const id = created.output.id;
		const artwork = {
			id: "card",
			type: "card" as const,
			x: 70,
			y: 200,
			width: 300,
			height: 200,
			style: {},
			props: { title: "Card", body: "Body", tone: "accent" as const },
		};
		const background = "linear-gradient(120deg, #123456, #abcdef)";
		const backgroundImage = "https://example.org/cover.png";

		// Insert a visual slide and a slide from an outline.
		const two = await c.org1.outputs.patchSlides({
			outputId: id,
			ops: [
				{
					op: "insert",
					index: 0,
					slide: {
						title: "Second",
						canvas: { background, dotGridOpacity: 0.2, elements: [artwork] },
					},
				},
				{
					op: "insert",
					index: 0,
					slide: { title: "First", bullets: ["alpha", "beta"], notes: "hello" },
				},
			],
		});
		const body = two.revision.content;
		if (body.kind !== "presentation") throw new Error("expected presentation");
		expect(body.slides.map((slide) => slide.title)).toEqual([
			"First",
			"Second",
		]);
		// The deck is the primary body and must exist; the outline is derived.
		expect(body.deck?.slides).toHaveLength(2);

		await c.org1.outputs.patchSlides({
			outputId: id,
			ops: [
				{ op: "move", from: 0, to: 1 },
				{
					op: "replace",
					index: 0,
					slide: {
						title: "Second edited",
						canvas: {
							backgroundImage,
							elements: [
								{ ...artwork, props: { ...artwork.props, title: "Changed" } },
							],
						},
					},
				},
			],
		});

		await expect(
			c.org1.outputs.patchSlides({
				outputId: id,
				expectedRevision: two.revision.revision,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const deleted = await c.org1.outputs.patchSlides({
			outputId: id,
			ops: [
				{ op: "delete", index: 1 },
				{
					op: "replace",
					index: 0,
					slide: { title: "Outline edit", notes: "Speaker note" },
				},
			],
		});
		const deletedBody = deleted.revision.content;
		if (deletedBody.kind !== "presentation") throw new Error("expected deck");
		expect(deletedBody.slides).toMatchObject([
			{ title: "Outline edit", notes: "Speaker note" },
		]);
		// Move, replace and delete addressed the evolving list in order; each
		// replace kept the slide's identity and canvas rather than minting a
		// new one.
		expect(deletedBody.deck?.slides).toMatchObject([
			{
				id: body.deck?.slides[1]?.id,
				background,
				backgroundImage,
				dotGridOpacity: 0.2,
				elements: expect.arrayContaining([
					expect.objectContaining({
						...artwork,
						props: expect.objectContaining({ title: "Changed" }),
					}),
				]),
			},
		]);
		// activeSlideId must still name a slide that exists.
		expect(
			deletedBody.deck?.slides.some(
				(slide) => slide.id === deletedBody.deck?.activeSlideId,
			),
		).toBe(true);

		// Out-of-range and wrong-kind both refuse.
		await expect(
			c.org1.outputs.patchSlides({
				outputId: id,
				ops: [{ op: "delete", index: 9 }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const doc = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Not a deck",
		});
		await expect(
			c.org1.outputs.patchSlides({
				outputId: doc.output.id,
				ops: [
					{ op: "insert", index: 0, slide: { title: "nope", bullets: [] } },
				],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("collaboration proposals", () => {
	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		c = clients();
	});

	async function outputFixture() {
		const { workspace } = await c.org1.workspaces.create({
			name: "Canvas room",
		});
		const created = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Launch brief",
			content: { kind: "document", blocks: [] },
		});
		return { workspace, ...created };
	}

	it("keeps streaming previews non-canonical until a separate accepted merge", async () => {
		const { workspace, output, revision } = await outputFixture();
		await expect(
			c.machine.collaboration.create({
				workspaceId: workspace.id,
				documentType: "output",
				documentId: output.id,
				sourceKind: "chat",
				sourceId: "caller-asserted-chat",
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const created = await c.machineAgent.collaboration.create({
			workspaceId: workspace.id,
			documentType: "output",
			documentId: output.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "first preview" }],
			},
		});
		expect(created.proposal).toMatchObject({
			baseRevisionId: revision.id,
			baseRevision: 1,
			status: "open",
			sequence: 0,
			createdByKind: "external_agent",
		});
		const otherProducer = createRouterClient(osWorkspacesContractRouter, {
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				externalAgentSessionId: "codex:other-session",
				externalAgentPrincipalId: "external-agent-2",
			},
		});
		await expect(
			otherProducer.collaboration.updatePreview({
				proposalId: created.proposal.id,
				expectedSequence: 0,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const preview = await c.machineAgent.collaboration.updatePreview({
			proposalId: created.proposal.id,
			expectedSequence: 0,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "final preview" }],
			},
		});
		expect(preview.proposal.sequence).toBe(1);
		await expect(
			c.machineAgent.collaboration.updatePreview({
				proposalId: created.proposal.id,
				expectedSequence: 0,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		await c.org1.collaboration.accept({
			proposalId: created.proposal.id,
			expectedSequence: 1,
			rationale: "Human reviewed the final streamed preview",
			evidenceRefs: ["canvas://review/session-1"],
		});
		expect((await current(c.org1, output.id)).revision).toBe(1);
		const merged = await c.org1.collaboration.merge({
			proposalId: created.proposal.id,
			expectedSequence: 1,
			rationale: "Approved for the immutable history",
			evidenceRefs: ["canvas://review/session-1"],
		});
		expect(merged).toMatchObject({
			proposal: { status: "merged", resultRevision: 2 },
			revision: { revision: 2 },
		});
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("audits rejection without changing the canonical revision and enforces tenant scope", async () => {
		const { workspace, output } = await outputFixture();
		const { proposal } = await c.machineAgent.collaboration.create({
			workspaceId: workspace.id,
			documentType: "output",
			documentId: output.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: { kind: "document", blocks: [] },
		});
		const rejected = await c.org1.collaboration.reject({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "The evidence did not support the edit",
			evidenceRefs: ["run://7/evidence"],
		});
		expect(rejected.proposal).toMatchObject({
			status: "rejected",
			decisionRationale: "The evidence did not support the edit",
			decisionEvidenceRefs: ["run://7/evidence"],
		});
		expect((await current(c.org1, output.id)).revision).toBe(1);
		await expect(
			c.org2.collaboration.get({ proposalId: proposal.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.org1.outputs.archive({ outputId: output.id });
		await expect(
			c.org1.outputs.delete({ outputId: output.id }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"Output has retained collaboration evidence and cannot be permanently deleted",
		});
	});

	it("rejects a merge if a human advanced the immutable base after acceptance", async () => {
		const { workspace, output } = await outputFixture();
		const { proposal } = await c.machineAgent.collaboration.create({
			workspaceId: workspace.id,
			documentType: "output",
			documentId: output.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "agent edit" }],
			},
		});
		await c.org1.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Preview accepted",
		});
		await c.org1.outputs.revise({
			outputId: output.id,
			expectedRevision: 1,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "human edit" }],
			},
		});
		await expect(
			c.org1.collaboration.merge({
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "stale merge attempt",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});
		expect(
			(await c.org1.collaboration.get({ proposalId: proposal.id })).proposal
				.status,
		).toBe("accepted");
	});
});

describe("output patch verbs", () => {
	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		c = clients();
	});

	it("applies ordered document edits without dropping rich writing", async () => {
		const untouched = {
			type: "paragraph",
			attrs: { textAlign: "right" },
			content: [
				{
					type: "text",
					text: "Keep the formatting",
					marks: [{ type: "bold" }],
				},
			],
		};
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Rich writing",
			content: {
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [{ type: "text", text: "Agent target" }],
						},
						untouched,
						{
							type: "paragraph",
							content: [{ type: "text", text: "Remove me" }],
						},
					],
				},
			},
		});
		const patched = await c.org1.outputs.patchDocument({
			outputId: output.id,
			expectedRevision: 1,
			ops: [
				{
					op: "replace",
					index: 0,
					block: { type: "paragraph", text: "Updated **body**." },
				},
				{ op: "delete", index: 2 },
				{ op: "insert", index: 2, block: { type: "quote", text: "Ship it." } },
			],
		});
		const currentRevision = await current(c.org1, output.id);
		expect(currentRevision).toMatchObject({
			id: patched.revision.id,
			revision: 2,
		});
		const content = currentRevision.content;
		if (content.kind !== "document") throw new Error("expected a document");
		expect(content.richText?.content[1]).toEqual(untouched);
		expect(content.richText?.content[0]?.content).toContainEqual({
			type: "text",
			text: "body",
			marks: [{ type: "bold" }],
		});
		expect(content.blocks).toEqual([
			{ type: "paragraph", text: "Updated **body**." },
			{ type: "paragraph", text: "**Keep the formatting**" },
			{ type: "quote", text: "Ship it." },
		]);
	});

	it("rejects out-of-range indices, non-document outputs, and stale CAS", async () => {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Bounds",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "only block" }],
			},
		});

		// insert may append at the end; replace and delete need an existing index.
		const block = { type: "paragraph" as const, text: "x" };
		for (const op of [
			{ op: "insert", index: 2, block },
			{ op: "replace", index: 1, block },
			{ op: "delete", index: 1 },
		] as const)
			await expect(
				c.org1.outputs.patchDocument({ outputId: output.id, ops: [op] }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A failed patch persisted nothing.
		const unchanged = await c.org1.outputs.get({ outputId: output.id });
		expect(unchanged.currentRevision.revision).toBe(1);

		const sheet = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Not a doc",
			content: { kind: "sheet", columns: ["A"], rows: [] },
		});
		await expect(
			c.org1.outputs.patchDocument({
				outputId: sheet.output.id,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await c.org1.outputs.revise({
			outputId: output.id,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "revision 2" }],
			},
		});
		await expect(
			c.org1.outputs.patchDocument({
				outputId: output.id,
				expectedRevision: 1,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});

		// Cross-tenant patching never resolves the output.
		await expect(
			c.org2.outputs.patchDocument({
				outputId: output.id,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("migrates a large sheet and keeps cell saves, history, restore and CSV export", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const content = {
			kind: "sheet" as const,
			columns: ["Name", "Description"],
			rows: Array.from({ length: 180 }, (_, row) => [
				`Row ${row}`,
				"Description ".repeat(650),
			]),
		};
		const { output, revision } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Migrated sheet",
			content,
		});
		// The first read rewrites the legacy body to the one content shape.
		const bytes = new TextEncoder().encode(JSON.stringify(content));
		const contentSha256 = await sha256Hex(bytes);
		const bodyR2Key = outputRevisionBodyKey("org-1", contentSha256);
		await workerEnv.R2_BUCKET.put(
			bodyR2Key,
			await new Response(
				new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
			).arrayBuffer(),
		);
		expect(
			await c.env.WORKSPACE_RUNTIME.outputQuery(
				{ organizationId: "org-1", workspaceId },
				{
					op: "rebody",
					revisionId: revision.id,
					previousSha256: (await c.env.WORKSPACE_RUNTIME.outputQuery(
						{ organizationId: "org-1", workspaceId },
						{ op: "revision", revisionId: revision.id },
					))!.contentSha256!,
					bodyR2Key,
					contentSha256,
					contentBytes: bytes.byteLength,
				},
			),
		).toBe(true);
		expect((await current(c.org1, output.id)).content).toEqual(
			canonicalizeOutputContent(content),
		);
		const cell = ["workbook", "sheets", { id: "sheet-1" }, "rows", 74, 0];
		const saved = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: {
				kind: "sheet",
				ops: [
					{
						op: "set",
						path: cell,
						value: { input: "Edited", value: "Edited" },
					},
				],
			},
		});
		expect(saved).toMatchObject({ revision: { revision: 2 }, catchUp: null });
		const indexed = await createDbQueryClient(c.env.DB)
			.select({ searchText: workspaceOutputIndex.searchText })
			.from(workspaceOutputIndex)
			.where(eq(workspaceOutputIndex.revisionId, saved.revision.id));
		expect(indexed[0]?.searchText).toContain("description");
		const changes = await c.org1.outputs.changes({
			outputId: output.id,
			sinceRevision: 1,
		});
		expect(changes.patch).toEqual({
			kind: "sheet",
			ops: ["input", "value"].map((part) => ({
				op: "set",
				path: [...cell, part],
				value: "Edited",
			})),
		});
		expect(
			(await c.org1.outputs.changes({ outputId: output.id, sinceRevision: 2 }))
				.patch,
		).toBeNull();
		const old = (
			await c.org1.outputs.history({ outputId: output.id, revision: 1 })
		).revisions[0]!;
		expect("content" in old && old.content).toEqual(
			canonicalizeOutputContent(content),
		);
		await c.org1.outputs.revise({
			outputId: output.id,
			expectedRevision: 2,
			content,
		});
		expect((await current(c.org1, output.id)).content).toEqual(
			canonicalizeOutputContent(content),
		);
		const edited = (
			await c.org1.outputs.history({ outputId: output.id, revision: 2 })
		).revisions[0]!;
		expect("content" in edited && edited.content).toMatchObject({
			rows: expect.arrayContaining([["Edited", content.rows[74]![1]]]),
		});
		c.env.R2_BUCKET = workerEnv.R2_BUCKET;
		const exported = await c.org1.outputs.export({
			outputId: output.id,
			format: "csv",
		});
		const csv = new TextDecoder().decode(
			await (await workerEnv.R2_BUCKET.get(exported.key))!.arrayBuffer(),
		);
		expect(csv).toContain(`Row 74,${content.rows[74]![1]}`);
		expect(csv).not.toContain("Edited");
	});

	it("migrates a v1 revision and keeps its history", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const content = {
			kind: "sheet" as const,
			columns: ["A"],
			rows: [[1], [2]],
		};
		const { output, revision } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Old block fixture",
			content,
		});
		const raws = [1, 2].map((value) =>
			JSON.stringify({ cells: { "column:0": value }, overflow: [] }),
		);
		const rows = await Promise.all(
			raws.map(async (raw, i) => ({
				id: `row:${i}`,
				digest: await sha256Hex(raw),
				bytes: new TextEncoder().encode(raw).byteLength,
				contentBytes: 3,
			})),
		);
		const legacy = {
			sheetBlocks: 1,
			content: { ...content, rows: [] },
			tables: [{ id: "flat", columns: ["column:0"], rows }],
		};
		const assemblyKey = `os-sheet-assemblies/v1/org-1/${await sha256Hex(JSON.stringify(["org-1", legacy]))}.gz`;
		await workerEnv.R2_BUCKET.put(
			assemblyKey,
			await new Response(
				new Blob([
					JSON.stringify(
						Object.fromEntries(rows.map((row, i) => [row.digest, raws[i]])),
					),
				])
					.stream()
					.pipeThrough(new CompressionStream("gzip")),
			).arrayBuffer(),
		);
		const body = await storeOutputRevisionBody(
			workerEnv.R2_BUCKET,
			"org-1",
			JSON.stringify(legacy),
		);
		const prior = await c.env.WORKSPACE_RUNTIME.outputQuery(
			{ organizationId: "org-1", workspaceId },
			{ op: "revision", revisionId: revision.id },
		);
		expect(
			await c.env.WORKSPACE_RUNTIME.outputQuery(
				{ organizationId: "org-1", workspaceId },
				{
					op: "rebody",
					revisionId: revision.id,
					previousSha256: prior!.contentSha256!,
					...body,
				},
			),
		).toBe(true);
		expect((await current(c.org1, output.id)).content).toEqual(
			canonicalizeOutputContent(content),
		);
		const migrated = await c.env.WORKSPACE_RUNTIME.outputQuery(
			{ organizationId: "org-1", workspaceId },
			{ op: "revision", revisionId: revision.id },
		);
		expect(migrated!.contentSha256).not.toBe(body.contentSha256);
		await workerEnv.R2_BUCKET.delete(assemblyKey);
		expect((await current(c.org1, output.id)).content).toEqual(
			canonicalizeOutputContent(content),
		);
		const history = await c.org1.outputs.history({
			outputId: output.id,
			revision: 1,
		});
		expect(history.revisions[0]).toMatchObject({ content });
	});

	it("extends a sheet rectangle without dropping workbook formatting", async () => {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Formatted workbook",
			content: {
				kind: "sheet",
				columns: ["Deal", "Value", "Won"],
				rows: [["Acme", 1200]],
				workbook: {
					activeSheetId: "pipeline",
					sheets: [
						{
							id: "pipeline",
							name: "Pipeline",
							columns: [
								{ id: "deal", label: "Deal", width: 140 },
								{ id: "value", label: "Value", width: 120 },
								{ id: "won", label: "Won", width: 100 },
							],
							rows: [
								[
									{ input: "Acme", value: "Acme" },
									{
										input: "1200",
										value: 1200,
										format: { bold: true, numberFormat: "currency" },
									},
								],
							],
							frozenRows: 1,
							frozenColumns: 1,
						},
					],
				},
			},
		});
		const saveRange = (expectedRevision: number) =>
			c.org1.outputs.setSheetRange({
				outputId: output.id,
				startRow: 0,
				startColumn: 1,
				cells: [
					[1500, true],
					[800, false],
				],
				expectedRevision,
			});
		const saved = await saveRange(1);
		expect((await saveRange(2)).revision.id).toBe(saved.revision.id);
		mocks.authorizeDerivedOutputSources.mockResolvedValueOnce(false);
		await expect(saveRange(2)).rejects.toMatchObject({ code: "FORBIDDEN" });
		const currentRevision = await current(c.org1, output.id);
		const content = currentRevision.content;
		if (content.kind !== "sheet") throw new Error("expected sheet");
		expect(content.rows).toEqual([
			["Acme", 1500, true],
			[null, 800, false],
		]);
		expect(content.workbook?.sheets[0]?.rows[0]?.[1]).toEqual({
			input: "1500",
			value: 1500,
			format: { bold: true, numberFormat: "currency" },
		});
		expect(content.workbook?.sheets[0]).toMatchObject({
			frozenRows: 1,
			frozenColumns: 1,
		});
	});

	it("refuses column growth, the row cap, non-sheet outputs, and stale CAS", async () => {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Bounds",
			content: { kind: "sheet", columns: ["A", "B"], rows: [] },
		});

		const doc = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Not a sheet",
		});
		// Columns are editor-added, rows stop at the 50,000-row cap, and only a
		// sheet takes a range.
		for (const [outputId, startRow, startColumn, cells] of [
			[output.id, 0, 1, [["x", "y"]]],
			[output.id, 50_000, 0, [["x"]]],
			[doc.output.id, 0, 0, [["x"]]],
		] as const)
			await expect(
				c.org1.outputs.setSheetRange({
					outputId,
					startRow,
					startColumn,
					cells: cells.map((row) => [...row]),
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await c.org1.outputs.revise({
			outputId: output.id,
			content: { kind: "sheet", columns: ["A", "B"], rows: [["v", "w"]] },
		});
		await expect(
			c.org1.outputs.setSheetRange({
				outputId: output.id,
				startRow: 0,
				startColumn: 0,
				cells: [["x"]],
				expectedRevision: 1,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});
	});
});

describe("output export", () => {
	const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

	function exportEnv(overrides: {
		pdfBytes?: Uint8Array;
		pngBytes?: Uint8Array;
		withBrowser?: boolean;
		browserStatus?: number;
	}) {
		const env = createEnv();
		const calls: Array<{ action: string; payload: Record<string, unknown> }> =
			[];
		const puts: Array<{
			key: string;
			size: number;
			contentType: string | undefined;
			customMetadata?: Record<string, string>;
		}> = [];
		if (overrides.withBrowser !== false) {
			(env as Record<string, unknown>).BROWSER = {
				quickAction: async (
					action: string,
					payload: Record<string, unknown>,
				) => {
					calls.push({ action, payload });
					const pdf = action === "pdf";
					const bytes = pdf
						? (overrides.pdfBytes ?? new Uint8Array([1, 2, 3]))
						: (overrides.pngBytes ?? new Uint8Array([...PNG_MAGIC, 0, 0]));
					return new Response(bytes, {
						status: overrides.browserStatus ?? 200,
						headers: { "content-type": pdf ? "application/pdf" : "image/png" },
					});
				},
			};
		}
		const bodies = new Map<string, Uint8Array>();
		(env as Record<string, unknown>).R2_BUCKET = {
			put: async (
				key: string,
				value: Uint8Array,
				options?: {
					httpMetadata?: { contentType?: string };
					customMetadata?: Record<string, string>;
				},
			) => {
				puts.push({
					key,
					size: value.byteLength,
					contentType: options?.httpMetadata?.contentType,
					customMetadata: options?.customMetadata,
				});
				bodies.set(key, value);
				return { key };
			},
		};
		return { env, calls, puts, bodies };
	}

	it("exports a PDF only from the current workspace and revision", async () => {
		const { env, calls, puts } = exportEnv({
			pdfBytes: new Uint8Array([37, 80, 68, 70]),
		});
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		});
		const { workspace: from } = await client.workspaces.create({
			name: "Drafts",
		});
		const { workspace: to } = await client.workspaces.create({
			name: "Launch",
		});
		const { output, revision } = await client.outputs.create({
			workspaceId: from.id,
			kind: "document",
			title: "Moved <brief>",
			content: "Saved revision",
		});
		await client.outputs.move({ outputId: output.id, workspaceId: to.id });
		await expect(
			client.outputs.export({
				outputId: output.id,
				format: "pdf",
				expectedWorkspaceId: from.id,
				expectedRevision: revision.revision,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			client.outputs.export({
				outputId: output.id,
				format: "pdf",
				expectedWorkspaceId: to.id,
				expectedRevision: revision.revision + 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const otherTenant = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-2" }),
		});
		await expect(
			otherTenant.outputs.export({ outputId: output.id, format: "pdf" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(calls).toHaveLength(0);
		expect(puts).toHaveLength(0);
		const exported = await client.outputs.export({
			outputId: output.id,
			format: "pdf",
			expectedWorkspaceId: to.id,
			expectedRevision: revision.revision,
		});
		expect(exported).toMatchObject({
			key: `os-exports/org-1/${output.id}/rev-1.pdf`,
			revision: revision.revision,
			url: `https://api.tedix.test/os-exports/${output.id}/rev-1.pdf`,
		});
		expect(calls.map(({ action }) => action)).toEqual(["pdf"]);
		expect(calls[0]?.payload.html).toContain("Moved &lt;brief&gt;");
		expect(calls[0]?.payload.html).toContain("Saved revision");
		expect(puts).toEqual([
			{
				key: exported.key,
				size: 4,
				contentType: "application/pdf",
				customMetadata: expect.objectContaining({
					organizationId: "org-1",
					outputId: output.id,
					revision: "1",
				}),
			},
		]);
	});
	it("keeps speaker notes out of renders", async () => {
		const { env, calls, puts } = exportEnv({});
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		});
		const { output } = await client.outputs.create({
			workspaceId: await homeWorkspaceId(env),
			kind: "presentation",
			title: "Conference",
			content: {
				kind: "presentation",
				slides: [{ title: "Opening", bullets: [], notes: "Private cue" }],
			},
		});
		await client.outputs.export({ outputId: output.id, format: "pdf" });
		const png = await client.outputs.export({
			outputId: output.id,
			format: "png",
		});
		expect(calls.map(({ action }) => action)).toEqual(["pdf", "screenshot"]);
		for (const { payload } of calls) {
			expect(payload.html).toContain("Opening");
			expect(payload.html).not.toContain("Private cue");
		}
		expect(puts[1]).toMatchObject({ key: png.key, contentType: "image/png" });
	});

	it.each([
		["pdf without Browser Rendering", "pdf", { withBrowser: false }, 503],
		["png without Browser Rendering", "png", { withBrowser: false }, 503],
		["pdf with an upstream error", "pdf", { browserStatus: 429 }, 502],
		["png with an upstream error", "png", { browserStatus: 500 }, 502],
		["empty PDF", "pdf", { pdfBytes: new Uint8Array() }, 502],
		["unusable PNG", "png", { pngBytes: new Uint8Array([1, 2, 3]) }, 502],
	] as const)(
		"returns the expected status for %s",
		async (_, format, rendering, status) => {
			const { env, puts } = exportEnv(rendering);
			const context = userContext({ env, organizationId: "org-1" });
			const client = createRouterClient(osWorkspacesContractRouter, {
				context,
			});
			const { output } = await client.outputs.create({
				workspaceId: await homeWorkspaceId(env),
				kind: "document",
				title: "Export failure",
				content: "Saved revision",
			});

			const handler = new RPCHandler(osWorkspacesContractRouter);
			const { response } = await handler.handle(
				new Request("https://api.tedix.test/rpc/outputs/export", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json: { outputId: output.id, format } }),
				}),
				{ prefix: "/rpc", context },
			);

			expect(response?.status).toBe(status);
			expect(puts).toHaveLength(0);
		},
	);

	it("exports stored richText as Markdown and HTML without Browser Rendering", async () => {
		const { env, bodies, puts } = exportEnv({ withBrowser: false });
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		});
		const { output } = await client.outputs.create({
			workspaceId: await homeWorkspaceId(env),
			kind: "document",
			title: "Rich export",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "old" }],
				richText: {
					type: "doc",
					content: [
						{
							type: "heading",
							attrs: { level: 2 },
							content: [
								{ type: "text", text: "Current", marks: [{ type: "bold" }] },
							],
						},
					],
				},
			},
		});
		for (const format of ["markdown", "html"] as const) {
			const result = await client.outputs.export({
				outputId: output.id,
				format,
			});
			expect(new TextDecoder().decode(bodies.get(result.key)!)).toContain(
				format === "markdown"
					? "## **Current**"
					: "<h2><strong>Current</strong></h2>",
			);
		}
	});

	it("returns a CSV or an all-sheet ZIP under the existing export response", async () => {
		const { env, bodies, calls } = exportEnv({ withBrowser: false });
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		});
		const { output: multi } = await client.outputs.create({
			workspaceId: await homeWorkspaceId(env),
			kind: "sheet",
			title: "Multi",
			content: {
				kind: "sheet",
				columns: ["Value"],
				rows: [],
				workbook: {
					activeSheetId: "a",
					sheets: ["a", "b"].map((id, index) => ({
						id,
						name: id,
						columns: [{ id: "v", label: "Value", width: 120 }],
						rows: [[{ input: String(index + 1), value: index + 1 }]],
						frozenRows: 0,
						frozenColumns: 0,
					})),
				},
			},
		});
		const zipped = await client.outputs.export({
			outputId: multi.id,
			format: "csv",
		});
		expect(zipped.url).toMatch(/rev-1.zip$/);
		expect(Object.keys(unzipSync(bodies.get(zipped.key)!))).toEqual([
			"1-a.csv",
			"2-b.csv",
		]);
		const tab = await client.outputs.export({
			outputId: multi.id,
			format: "csv",
			sheetId: "b",
		});
		expect(tab.url).toMatch(/rev-1-tab-2.csv$/);
		expect(new TextDecoder().decode(bodies.get(tab.key)!)).toBe(
			"Value\r\n2\r\n",
		);
		await expect(
			client.outputs.export({
				outputId: multi.id,
				format: "csv",
				sheetId: "missing",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(calls).toHaveLength(0);
	});
});

describe("output linked images", () => {
	const LINK = "https://example.org/visual.png";
	const BACKGROUND = "https://example.org/cover.png";
	let c: ReturnType<typeof clients>;
	let fetcher: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		c = clients();
		fetcher = vi.fn(
			async () =>
				new Response("raster", { headers: { "content-type": "image/png" } }),
		);
		vi.stubGlobal("fetch", fetcher);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	let decks = 0;
	async function deck(elements: Array<Record<string, unknown>>) {
		const { workspace } = await c.org1.workspaces.create({
			name: `Decks ${++decks}`,
		});
		const { output } = await c.org1.outputs.create({
			kind: "presentation",
			title: "Linked images",
			workspaceId: workspace.id,
			content: {
				kind: "presentation",
				slides: [{ title: "Visual", bullets: [] }],
				deck: {
					activeSlideId: "slide-1",
					slides: [
						{
							id: "slide-1",
							name: "Visual",
							backgroundImage: BACKGROUND,
							elements: elements.map((element, index) => ({
								id: `element-${index}`,
								x: 0,
								y: 0,
								width: 100,
								height: 100,
								style: {},
								...element,
							})),
						},
					],
				},
			} as never,
		});
		return { workspaceId: workspace.id, outputId: output.id };
	}

	it("fetches only linked artwork in the caller's readable file", async () => {
		const target = await deck([{ type: "image", src: LINK }]);
		await expect(
			c.org1.outputs.image({ ...target, url: "https://example.org/other.png" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A text element's src is not an image source.
		const text = await deck([{ type: "text", text: "Hello", src: LINK }]);
		await expect(
			c.org1.outputs.image({ ...text, url: LINK }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.org2.outputs.image({ ...target, url: LINK }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.outputs.image({
				...target,
				workspaceId: text.workspaceId,
				url: LINK,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(fetcher).not.toHaveBeenCalled();

		for (const url of [LINK, BACKGROUND]) {
			await expect(
				c.org1.outputs.image({ ...target, url }),
			).resolves.toMatchObject({
				dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
			});
		}
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([LINK, BACKGROUND]);
		fetcher.mockResolvedValueOnce(
			new Response("raster", {
				headers: { "content-type": "image/png", "content-length": "5242881" },
			}),
		);
		await expect(
			c.org1.outputs.image({ ...target, url: LINK }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	const EMBEDDED = `data:image/png;base64,${"QUJD".repeat(800)}`;

	it("stores an embedded image with the file and reads it back by reference", async () => {
		const target = await deck([{ type: "image", src: EMBEDDED }]);
		const currentRevision = await current(c.org1, target.outputId);
		const reference = (
			currentRevision.content as {
				deck: { slides: Array<{ elements: Array<{ src: string }> }> };
			}
		).deck.slides[0]!.elements[0]!.src;
		expect(reference).toMatch(/^tedix-asset:[a-f0-9]{64}$/);
		expect(JSON.stringify(currentRevision.content)).not.toContain("base64");
		await expect(
			c.org1.outputs.image({ ...target, url: reference }),
		).resolves.toEqual({ dataUrl: EMBEDDED });
		await expect(
			c.org1.outputs.image({ outputId: target.outputId, url: reference }),
		).resolves.toEqual({ dataUrl: EMBEDDED });
		await expect(
			c.org2.outputs.image({ ...target, url: reference }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// Saving the references back is the same file, not a new image.
		const saved = await c.org1.outputs.revise({
			outputId: target.outputId,
			content: currentRevision.content,
			expectedRevision: 1,
		});
		expect(saved.revision.content).toEqual(currentRevision.content);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("deletes a file's images while preserving the copy's images", async () => {
		const target = await deck([{ type: "image", src: EMBEDDED }]);
		const copy = await c.org1.outputs.duplicate({ outputId: target.outputId });
		const { reference } = await c.org1.outputs.uploadImage({
			...target,
			dataUrl: EMBEDDED,
		});
		const { deleteOutputAssets } =
			await import("../../services/os-output-assets");
		await c.org1.outputs.archive({ outputId: target.outputId });
		await c.org1.outputs.delete({ outputId: target.outputId });
		// The deleted file's storage is empty and the copy still has the bytes.
		expect(
			await deleteOutputAssets({
				organizationId: "org-1",
				outputId: target.outputId,
			}),
		).toBe(0);
		await expect(
			c.org1.outputs.image({ outputId: copy.output.id, url: reference }),
		).resolves.toEqual({ dataUrl: EMBEDDED });
	});

	it("rejects new image uploads at the file cap without writing and accepts repeats", async () => {
		const { MAX_OUTPUT_IMAGES, outputAssetKey } =
			await import("../../services/os-output-assets");
		const target = await deck([{ type: "text", text: "Nearly full" }]);
		const scope = { organizationId: "org-1", outputId: target.outputId };
		const bucket = workerEnv.R2_BUCKET;
		// A file that predates the quota already holds all but one of its images.
		for (let index = 0; index < MAX_OUTPUT_IMAGES - 1; index++) {
			const digest = index.toString(16).padStart(64, "0");
			await bucket.put(outputAssetKey(scope, digest), new ArrayBuffer(1));
		}
		const dataUrls = [EMBEDDED, "data:image/png;base64,REVG"];
		const uploads = await Promise.allSettled(
			dataUrls.map((dataUrl) =>
				c.org1.outputs.uploadImage({ ...target, dataUrl }),
			),
		);
		const winner = uploads.findIndex((upload) => upload.status === "fulfilled");
		expect(winner).toBeGreaterThanOrEqual(0);
		expect(uploads[1 - winner]).toMatchObject({
			status: "rejected",
			reason: { code: "BAD_REQUEST" },
		});

		const put = vi.spyOn(bucket, "put");
		try {
			await expect(
				c.org1.outputs.uploadImage({
					...target,
					dataUrl: dataUrls[1 - winner]!,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				c.org1.outputs.uploadImage({ ...target, dataUrl: dataUrls[winner]! }),
			).resolves.toEqual(
				expect.objectContaining({ reference: expect.any(String) }),
			);
			expect(put).not.toHaveBeenCalled();
		} finally {
			put.mockRestore();
		}
	});

	it("refuses image uploads into another organization's file or a sheet", async () => {
		const target = await deck([{ type: "text", text: "Soon a picture" }]);
		await expect(
			c.org2.outputs.uploadImage({ ...target, dataUrl: EMBEDDED }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { output: sheet } = await c.org1.outputs.create({
			kind: "sheet",
			title: "Numbers",
			workspaceId: target.workspaceId,
		});
		await expect(
			c.org1.outputs.uploadImage({ outputId: sheet.id, dataUrl: EMBEDDED }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("changed-only saves (outputs.patch and outputs.changes)", () => {
	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		c = clients();
	});

	const element = (id: string, text: string) => ({
		id,
		type: "text" as const,
		x: 0,
		y: 0,
		width: 200,
		height: 60,
		text,
	});
	const slide = (id: string, ...ids: string[]) => ({
		id,
		name: id,
		layout: "blank" as const,
		background: "#ffffff",
		elements: ids.map((item) => element(item, item.toUpperCase())),
	});
	async function deck() {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "presentation",
			title: "Board deck",
			content: {
				kind: "presentation",
				slides: [],
				deck: {
					width: 1200,
					height: 675,
					activeSlideId: "s1",
					slides: [slide("s1", "a", "b"), slide("s2", "c")],
				},
			},
		});
		return output;
	}
	const text = (slideId: string, elementId: string, value: string) => ({
		kind: "presentation" as const,
		ops: [
			{
				op: "set" as const,
				path: [
					"deck",
					"slides",
					{ id: slideId },
					"elements",
					{ id: elementId },
					"text",
				],
				value,
			},
		],
	});
	const texts = async (outputId: string) => {
		const currentRevision = await current(c.org1, outputId);
		const content = currentRevision.content;
		if (content.kind !== "presentation") throw new Error("not a deck");
		return content.deck!.slides.flatMap((row) =>
			row.elements.map((item) => item.text),
		);
	};

	it("lets two people's changes to different parts both land from the same base, and returns the catch-up patch", async () => {
		const output = await deck();
		const first = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: text("s1", "a", "First"),
		});
		// The second person still edits revision 1: another element of the
		// same slide. No conflict.
		const second = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: text("s1", "b", "Second"),
		});
		expect(second.revision.revision).toBe(3);
		expect(second.mergedWith).toBe(first.revision.revision);
		expect(await texts(output.id)).toEqual(["First", "Second", "C"]);
		// What the second person lacks is the first person's change, no more.
		expect(second.catchUp).toEqual(text("s1", "a", "First"));
		// A third, on another slide, from the oldest base.
		const third = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: text("s2", "c", "Third"),
		});
		expect(third.revision.revision).toBe(4);
		expect(await texts(output.id)).toEqual(["First", "Second", "Third"]);
		const changes = await c.org1.outputs.changes({
			outputId: output.id,
			sinceRevision: 1,
		});
		expect(changes.revision).toMatchObject({
			id: third.revision.id,
			revision: 4,
			createdByKind: "user",
			byAgent: false,
		});
		expect(changes.content).toBeUndefined();
		expect(changes.patch).toEqual({
			kind: "presentation",
			ops: [
				...text("s1", "a", "First").ops,
				...text("s1", "b", "Second").ops,
				...text("s2", "c", "Third").ops,
			],
		});
		// A save on the person's behalf still needs to be identified as an agent edit.
		await c.outputDb
			.update(osOutputRevisions)
			.set({ agentTurnId: "turn-fixture" })
			.where(eq(osOutputRevisions.id, third.revision.id));
		expect(
			await c.org1.outputs.changes({ outputId: output.id, sinceRevision: 3 }),
		).toMatchObject({
			revision: { createdByKind: "user", byAgent: true },
			patch: text("s2", "c", "Third"),
		});
	});

	it("refuses a change to a part someone else changed since the base, names the part and stores nothing", async () => {
		const output = await deck();
		await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: text("s1", "a", "Theirs"),
		});
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				patch: text("s1", "a", "Mine"),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: {
				expectedRevision: 1,
				currentRevision: 2,
				parts: ["/deck/slides/s1/elements/a/text"],
			},
		});
		expect(await texts(output.id)).toEqual(["Theirs", "B", "C"]);
		expect((await current(c.org1, output.id)).revision).toBe(2);
		// The same change from the current revision is an ordinary save.
		await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 2,
			patch: text("s1", "a", "Mine"),
		});
		expect(await texts(output.id)).toEqual(["Mine", "B", "C"]);
	});

	it("keeps two people's changes to different words of one paragraph and refuses the same word", async () => {
		const paragraph = (value: string) => ({
			type: "paragraph",
			content: [{ type: "text", text: value }],
		});
		// Written as plain blocks, the document gains the rich body the editor
		// sees, so the editor's first patch fits.
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Launch note",
			content: {
				kind: "document",
				blocks: [
					{
						type: "paragraph",
						text: "The launch is on Monday and the owner is Ada.",
					},
				],
			},
		});
		const rewrite = (value: string) => ({
			kind: "document" as const,
			ops: [
				{
					op: "splice" as const,
					path: ["richText", "content"],
					hunks: [{ at: 0, remove: 1, insert: [paragraph(value)] }],
				},
			],
		});
		const stored = async () => {
			const currentRevision = await current(c.org1, output.id);
			const content = currentRevision.content;
			if (content.kind !== "document") throw new Error("not a document");
			return [content.richText!.content, content.blocks];
		};
		await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: rewrite("The launch is on Friday and the owner is Ada."),
		});
		// The second person still edits revision 1 and changed another word.
		const second = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: rewrite("The launch is on Monday and the owner is Bob."),
		});
		expect(second.mergedWith).toBe(2);
		const text = "The launch is on Friday and the owner is Bob.";
		expect(await stored()).toEqual([
			[paragraph(text)],
			[{ type: "paragraph", text }],
		]);
		// A third, also from revision 1, changed a word that has changed since.
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				patch: rewrite("The launch is on Sunday and the owner is Ada."),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await stored())[0]).toEqual([paragraph(text)]);
	});

	it("refuses a base that does not exist, a patch that does not fit and content the schema rejects", async () => {
		const output = await deck();
		type Patch = Parameters<typeof c.org1.outputs.patch>[0]["patch"];
		const cases: Array<[number, Patch, object]> = [
			[
				9,
				text("s1", "a", "Early"),
				{ code: "CONFLICT", data: { expectedRevision: 9, currentRevision: 1 } },
			],
			[
				1,
				text("gone", "a", "Lost"),
				{ message: expect.stringContaining("/deck/slides/gone") },
			],
			[
				1,
				{
					kind: "presentation",
					ops: [
						{
							op: "set",
							path: ["deck", "slides", { id: "s1" }, "name"],
							value: "",
						},
					],
				},
				{ message: expect.stringContaining("does not fit this file") },
			],
			[
				1,
				{ kind: "sheet", ops: [{ op: "set", path: ["columns"], value: [] }] },
				{},
			],
		];
		for (const [baseRevision, patch, refusal] of cases)
			await expect(
				c.org1.outputs.patch({ outputId: output.id, baseRevision, patch }),
			).rejects.toMatchObject({ code: "BAD_REQUEST", ...refusal });
		expect((await current(c.org1, output.id)).revision).toBe(1);
	});

	it("keeps another organization out and refuses a file that moved", async () => {
		const output = await deck();
		await expect(
			c.org2.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				patch: text("s1", "a", "Intruder"),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.outputs.changes({ outputId: output.id, sinceRevision: 1 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				expectedWorkspaceId: "99999999-9999-4999-8999-999999999999",
				patch: text("s1", "a", "Elsewhere"),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await texts(output.id)).toEqual(["A", "B", "C"]);
	});

	it("records one activity and one audit entry per burst of auto-saves, and a new one for anything else", async () => {
		const output = await deck();
		const db = createDbClient(c.env.DB);
		const rows = async () => ({
			revisions: (
				await c.outputDb
					.select()
					.from(osOutputRevisions)
					.where(eq(osOutputRevisions.outputId, output.id))
			).length,
			feed: (
				await db
					.select()
					.from(workspaceFeedLedger)
					.where(eq(workspaceFeedLedger.entityId, output.id))
			).length,
			activity: (
				await db
					.select()
					.from(workspaceActivity)
					.where(eq(workspaceActivity.entityId, output.id))
			).length,
			audit: (
				await db
					.select()
					.from(auditDeliveryOutbox)
					.where(eq(auditDeliveryOutbox.resourceId, output.id))
			).length,
		});
		let revision = 1;
		const save = async (
			client: typeof c.org1,
			value: string,
			options: { autosave?: boolean; note?: string } = { autosave: true },
		) => {
			const saved = await client.outputs.patch({
				outputId: output.id,
				baseRevision: revision,
				patch: text("s1", "a", value),
				...options,
			});
			revision = saved.revision.revision;
			return saved.continuesBurst;
		};
		const before = await rows();
		// The first auto-save starts a burst: one entry of each kind.
		expect(await save(c.org1, "t")).toBe(false);
		expect(await rows()).toEqual({
			revisions: before.revisions + 1,
			feed: before.feed + 1,
			activity: before.activity + 1,
			audit: before.audit + 1,
		});
		// The auto-saves that follow add no activity or audit entry. The feed
		// still records each one: readers find every revision through it.
		for (const value of ["ty", "typ", "type", "typed"])
			expect(await save(c.org1, value)).toBe(true);
		expect(await rows()).toEqual({
			revisions: before.revisions + 5,
			feed: before.feed + 5,
			activity: before.activity + 1,
			audit: before.audit + 1,
		});
		const stored = await c.outputDb
			.select()
			.from(osOutputRevisions)
			.where(eq(osOutputRevisions.outputId, output.id));
		expect(stored.at(-1)?.note).toBe("Saved automatically");
		// A save someone asked for is an entry of its own, with its own note.
		expect(
			await save(c.org1, "asked", { note: "Saved from workspace app" }),
		).toBe(false);
		// An auto-save after it starts a new burst, and so does another writer.
		expect(await save(c.org1, "again")).toBe(false);
		expect(await save(c.org1, "again!")).toBe(true);
		expect(await save(c.machine, "machine")).toBe(false);
		expect(await save(c.org1, "back")).toBe(false);
		expect(await rows()).toMatchObject({
			revisions: before.revisions + 10,
			feed: before.feed + 10,
			audit: before.audit + 5,
		});
		// A pause of more than a few minutes ends a burst.
		await c.outputDb
			.update(osOutputRevisions)
			.set({ createdAt: new Date(Date.now() - 10 * 60_000).toISOString() })
			.where(eq(osOutputRevisions.outputId, output.id));
		expect(await save(c.org1, "later")).toBe(false);
	});

	it("copes with a thinned history: gaps in the numbers, whole content when the base is gone, numbers never reused", async () => {
		const output = await deck();
		for (const [index, value] of ["one", "two", "three"].entries())
			await c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: index + 1,
				patch: text("s1", "a", value),
				autosave: true,
			});
		// Revisions 2 and 3 are thinned away; 1 and 4 remain.
		for (const revision of [2, 3])
			await c.outputDb
				.delete(osOutputRevisions)
				.where(
					and(
						eq(osOutputRevisions.outputId, output.id),
						eq(osOutputRevisions.revision, revision),
					),
				);
		const history = await c.org1.outputs.history({ outputId: output.id });
		expect(history.revisions.map((row) => row.revision)).toEqual([4, 1]);
		// A viewer still holding revision 2 gets the whole current content.
		const changes = await c.org1.outputs.changes({
			outputId: output.id,
			sinceRevision: 2,
		});
		expect(changes).toMatchObject({ revision: { revision: 4 }, patch: null });
		expect(changes.content).toMatchObject({
			deck: { slides: [{ elements: [{ text: "three" }, {}] }, {}] },
		});
		// An edit made from the thinned revision is not applied blindly.
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 2,
				patch: text("s2", "c", "late"),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 2, currentRevision: 4 },
		});
		// The next save takes the next number after the newest, never a gap.
		const next = await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 4,
			patch: text("s2", "c", "late"),
		});
		expect(next.revision.revision).toBe(5);
		expect(await texts(output.id)).toEqual(["three", "B", "late"]);
	});

	it("patches sheet cells by coordinates and refuses a cell changed since the base", async () => {
		const sheet = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Budget",
			content: {
				kind: "sheet",
				columns: ["A", "B"],
				rows: [
					[1, 2],
					[3, 4],
				],
			},
		});
		const cell = (row: number, column: number, value: number) => ({
			kind: "sheet" as const,
			ops: [
				{
					op: "set" as const,
					path: ["workbook", "sheets", { id: "sheet-1" }, "rows", row, column],
					value: { input: String(value), value },
				},
			],
		});
		// Cells in another row and in the already-edited row, all from the same
		// base, land.
		for (const [row, column, value] of [
			[0, 1, 20],
			[1, 0, 30],
			[0, 0, 10],
		] as const)
			await c.org1.outputs.patch({
				outputId: sheet.output.id,
				baseRevision: 1,
				patch: cell(row, column, value),
			});
		expect((await current(c.org1, sheet.output.id)).content).toMatchObject({
			rows: [
				[10, 20],
				[30, 4],
			],
		});
		await expect(
			c.org1.outputs.patch({
				outputId: sheet.output.id,
				baseRevision: 1,
				patch: cell(0, 1, 99),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { parts: ["/workbook/sheets/sheet-1/rows/0/1/input"] },
		});
	});

	it("reports the last tried sheet revision after three concurrent saves win", async () => {
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Budget",
			content: { kind: "sheet", columns: ["A", "B"], rows: [[1, 2]] },
		});
		const runtime = c.env.WORKSPACE_RUNTIME;
		const outputQuery = runtime.outputQuery.bind(runtime);
		runtime.outputQuery = async (scope, query) => {
			if (query.op === "revise" && query.params.note === "Contended save") {
				await c.org1.outputs.setSheetRange({
					outputId: output.id,
					startRow: 0,
					startColumn: 1,
					cells: [[10 + query.params.expectedRevision!]],
				});
			}
			return outputQuery(scope, query);
		};

		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				note: "Contended save",
				patch: {
					kind: "sheet",
					ops: [
						{
							op: "set",
							path: ["workbook", "sheets", { id: "sheet-1" }, "rows", 0, 0],
							value: { input: "9", value: 9 },
						},
					],
				},
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 3 },
		});
		expect(await current(c.org1, output.id)).toMatchObject({
			revision: 4,
			content: { rows: [[1, 13]] },
		});
	});
});

describe("app proposal stale acceptance", () => {
	it.each([true, false])(
		"overlapping=%s: refuses stale edits or rebases disjoint files",
		async (overlap) => {
			const c = clients();
			const { workspace } = await c.org1.workspaces.create({ name: "Apps" });
			const { gadget } = await c.org1.gadgets.create({
				workspaceId: workspace.id,
				name: "Cards",
			});
			const scope = { workspaceId: workspace.id, gadgetId: gadget.id };
			const manifest = {
				entry: "tedix:runtime/v1",
				capabilities: [],
				config: { version: 1, settings: {} },
			};
			const files = {
				"server.js": "export class App {}",
				"client.js": "render(1)",
			};
			const base = await c.org1.gadgets.revise({ ...scope, manifest, files });
			const draft = {
				workspaceId: workspace.id,
				documentType: "gadget" as const,
				documentId: gadget.id,
				sourceKind: "agent_session" as const,
				sourceId: "codex:session-1",
			};
			if (!overlap) {
				for (const content of [
					manifest,
					{ manifest: { ...manifest, entry: "main.tsx" }, files },
				]) {
					await expect(
						c.machineAgent.collaboration.create({ ...draft, content }),
					).rejects.toMatchObject({ code: "BAD_REQUEST" });
				}
				expect(
					(await c.org1.collaboration.list({ workspaceId: workspace.id }))
						.items,
				).toHaveLength(0);
			}
			const { proposal } = await c.machineAgent.collaboration.create({
				...draft,
				content: { manifest, files: { ...files, "client.js": "render(2)" } },
			});
			expect(proposal.baseRevisionId).toBe(base.revision.id);
			const newerFiles = overlap
				? { ...files, "client.js": "render(3)" }
				: {
						...files,
						"server.js": "export class App { async list() { return []; } }",
					};
			const mainline = await c.org1.gadgets.revise({
				...scope,
				expectedRevision: 1,
				manifest,
				files: newerFiles,
			});
			// The new version catches the waiting change up, or marks the overlap.
			const caughtUp = (
				await c.org1.collaboration.get({ proposalId: proposal.id })
			).proposal;
			expect(caughtUp).toMatchObject(
				overlap
					? {
							status: "open",
							baseRevisionId: base.revision.id,
							content: { conflictingPaths: ["client.js"] },
						}
					: {
							status: "open",
							baseRevisionId: mainline.revision.id,
							baseRevision: 2,
							content: {
								manifest,
								files: { ...newerFiles, "client.js": "render(2)" },
							},
						},
			);
			const accept = () =>
				c.org1.collaboration.accept({
					proposalId: proposal.id,
					expectedSequence: caughtUp.sequence,
					rationale: "Reviewed draft",
				});
			if (overlap) {
				await expect(accept()).rejects.toMatchObject({
					code: "CONFLICT",
					data: { reason: "stale_base" },
					message: expect.stringContaining("Ask an agent to combine them"),
				});
				expect(
					(await c.org1.collaboration.get({ proposalId: proposal.id }))
						.proposal,
				).toMatchObject({ status: "open", baseRevisionId: base.revision.id });
				expect((await c.org1.gadgets.getCode(scope)).code).toMatchObject({
					revisionId: mainline.revision.id,
					files: newerFiles,
				});
			} else {
				const accepted = await accept();
				expect(accepted.proposal).toMatchObject({
					status: "accepted",
					baseRevisionId: mainline.revision.id,
				});
				const merged = await c.org1.collaboration.merge({
					proposalId: proposal.id,
					expectedSequence: accepted.proposal.sequence,
					rationale: "Apply reviewed draft",
				});
				expect(merged.revision).toMatchObject({ revision: 3, manifest });
				expect(merged.revision.manifest).not.toHaveProperty("files");
				expect((await c.org1.gadgets.getCode(scope)).code).toMatchObject({
					revisionId: merged.revision.id,
					files: { ...newerFiles, "client.js": "render(2)" },
				});
			}
		},
	);
});

describe("saving whole characters", () => {
	it("refuses a malformed legacy proposal at merge without changing its status or file", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const made = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Whole",
			content: "😀",
		});
		const { proposal } = await c.machineAgent.collaboration.create({
			workspaceId,
			documentType: "output",
			documentId: made.output.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: { kind: "document", blocks: [] },
		});
		await c.org1.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Reviewed",
		});
		await createDbClient(c.env.DB)
			.update(osCollaborationProposals)
			.set({
				content: JSON.stringify({
					kind: "document",
					blocks: [{ type: "paragraph", text: "\uD800" }],
				}),
			})
			.where(eq(osCollaborationProposals.id, proposal.id));
		await expect(
			c.org1.collaboration.merge({
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "Save",
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		expect(
			(await c.org1.collaboration.get({ proposalId: proposal.id })).proposal
				.status,
		).toBe("accepted");
		await unchanged(made);
	});

	let c: ReturnType<typeof clients>;
	beforeEach(async () => {
		c = clients();
		await c.env.DB.exec(schemaDdl(learningInteractionEvents));
	});
	const body = (kind: "document" | "sheet" | "presentation", text: string) =>
		kind === "document"
			? { kind, blocks: [{ type: "paragraph" as const, text }] }
			: kind === "sheet"
				? { kind, columns: ["Name"], rows: [[text]] }
				: { kind, slides: [{ title: text }] };
	const refusal = (field: string) => ({
		code: "BAD_REQUEST",
		message: expect.stringContaining(`${field} holds half of a character`),
	});
	const half = "\uD800";
	const unchanged = async (made: {
		output: { id: string };
		revision: { id: string };
	}) => {
		expect((await current(c.org1, made.output.id)).id).toBe(made.revision.id);
		expect(
			(await c.org1.outputs.history({ outputId: made.output.id })).revisions,
		).toHaveLength(1);
	};

	it("refuses create and revise before normalization or storage", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		for (const [input, path] of [
			[{ content: body("document", half) }, "content.blocks[0].text"],
			[{ content: "# \uD800" }, "content"],
			[{ title: "\uDC00" }, "title"],
			[{ note: "\uD800" }, "note"],
		] as const) {
			await expect(
				c.org1.outputs.create({
					workspaceId,
					kind: "document",
					title: "Whole",
					...input,
				}),
			).rejects.toMatchObject(refusal(path));
		}
		expect((await c.org1.outputs.list({ workspaceId })).items).toHaveLength(0);
		const made = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Whole",
			content: body("document", "😀"),
		});
		await expect(
			c.org1.outputs.revise({
				outputId: made.output.id,
				content: body("document", half),
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		await unchanged(made);
	});

	it("refuses granular and editor patches atomically", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const kinds = ["document", "sheet", "presentation"] as const;
		const made = await Promise.all(
			kinds.map((kind) =>
				c.org1.outputs.create({
					workspaceId,
					kind,
					title: "Whole",
					content: body(kind, "😀"),
				}),
			),
		);
		const [document, sheet, deck] = made.map((item) => item.output.id);
		const calls: Array<[() => Promise<unknown>, string]> = [
			[
				() =>
					c.org1.outputs.patchDocument({
						outputId: document!,
						ops: [
							{
								op: "replace",
								index: 0,
								block: { type: "paragraph", text: half },
							},
						],
					}),
				"ops[0].block.text",
			],
			[
				() =>
					c.org1.outputs.patchSlides({
						outputId: deck!,
						ops: [{ op: "replace", index: 0, slide: { title: half } }],
					}),
				"ops[0].slide.title",
			],
			[
				() =>
					c.org1.outputs.setSheetRange({
						outputId: sheet!,
						startRow: 0,
						startColumn: 0,
						cells: [[half]],
					}),
				"cells[0][0]",
			],
			[
				() =>
					c.org1.outputs.patch({
						outputId: sheet!,
						baseRevision: 1,
						patch: {
							kind: "sheet",
							ops: [{ op: "set", path: ["rows", 0, 0], value: half }],
						},
					}),
				"patch.ops[0].value",
			],
		];
		for (const [call, field] of calls)
			await expect(call()).rejects.toMatchObject(refusal(field));
		for (const item of made) await unchanged(item);
	});

	it("refuses malformed collaboration drafts and previews without storing changes", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const made = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Whole",
			content: body("document", "😀"),
		});
		const input = {
			workspaceId,
			documentType: "output" as const,
			documentId: made.output.id,
			sourceKind: "agent_session" as const,
			sourceId: "codex:session-1",
		};
		await expect(
			c.machineAgent.collaboration.create({
				...input,
				content: body("document", "\uD800"),
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		expect(
			(await c.org1.collaboration.list({ workspaceId })).items,
		).toHaveLength(0);
		const { proposal } = await c.machineAgent.collaboration.create({
			...input,
			content: body("document", "😀"),
		});
		await expect(
			c.machineAgent.collaboration.updatePreview({
				proposalId: proposal.id,
				expectedSequence: 0,
				content: body("document", "\uDC00"),
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		expect(
			(await c.org1.collaboration.get({ proposalId: proposal.id })).proposal,
		).toMatchObject({ sequence: 0, content: proposal.content });
		await unchanged(made);
	});
});

import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { refreshOsWorkbookPivots } from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	documentRoomName,
	workspaceRoomName,
} from "@tedix/api-contract/utils/workspace-room";
import { singleOutputResult } from "@tedix/api-contract/schemas/os-output-bulk";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { trackCoreStoreWork, withCoreStore } from "@tedix/db/core-store/scope";
import { auditDeliveryOutbox } from "@tedix/db/schema-pg/tables/access";
import {
	kernelConversationGrants,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import { osGadgets } from "@tedix/db/schema-pg/tables/os-apps";
import { skillRuns } from "@tedix/db/schema-pg/tables/skills";
import {
	listUnreadOutputCommentNotices,
	markOutputCommentNoticesRead,
} from "@tedix/db/queries/output-comments";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	osCollaborationProposals,
	osWorkspaceAccessEdges,
	osWorkspaceResources,
	workspaceActivity,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema-pg/tables/workspaces";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
import { editableCopyContent } from "@tedix/document-model/office-file-copy";
import { buildXlsx } from "../../lib/ooxml/xlsx";
import { RPCHandler } from "@orpc/server/fetch";
import { createRouterClient } from "@orpc/server";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { env as workerEnv } from "cloudflare:workers";
import { findWorkspaceOutputResource } from "../../services/workspace-resource-storage";
import { saveScheduledSkillReport } from "../../services/skill-report-delivery";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { and, eq } from "drizzle-orm";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import {
	withOpenSuggestions,
	withTextSuggested,
} from "@tedix/document-model/saved";
import { documentSchema } from "@tedix/document-model/schema";
import { suggestionsIn } from "@tedix/document-model/suggestions";
import { parseExportFilename } from "../../http/exports-and-renders-response";
import { fileMentionRequestId } from "../../jobs/tedi-context-wake";
import { recordFileMentionOutcome } from "./os-output-mention-reply";
import { osCollaboratorsContractRouter } from "./os-collaborators";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { OS_OUTPUT_NOT_FOUND_MESSAGE } from "./workspace-guards";

import { createEnv } from "./__tests__/os-workspaces-env";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import {
	workspaceClient,
	userContext,
	apiKeyContext,
	clients,
	homeWorkspaceId,
} from "./__tests__/os-workspaces-clients";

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
	client: Awaited<ReturnType<typeof clients>>["org1"],
	outputId: string,
) {
	return (await client.outputs.get({ outputId })).currentRevision;
}

const protectedSource = {
	workspaceResourceId: "00000000-0000-4000-8000-000000000001",
	workspaceId: "00000000-0000-4000-8000-000000000002",
	providerId: "github",
	resourceType: "repository",
	providerResourceId: "example/repository",
	connectionScope: "tenant" as const,
	requiredScopes: ["repo:read"],
	operations: ["read"],
};

describe("outputs", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		mocks.authorizeDerivedOutputSources.mockReset().mockResolvedValue(true);
		c = await clients();
	});

	it("delivers a scheduled run once with its source access and stops after permission is revoked", async () => {
		const { db, engine } = c.env;
		const workspaceId = await homeWorkspaceId(c.env);
		const runId = crypto.randomUUID();
		const tediId = crypto.randomUUID();
		await engine.exec(signInIdentities({ "user-1": "user-1" }));
		await engine.exec(
			"UPDATE organization_members SET role = 'owner' WHERE id = 'member-1'",
		);
		await db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Reporter",
			slug: "reporter",
			runtimeProfileId: "fixture-runtime",
			status: "active",
		});
		await db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			kind: "tedi",
			targetUserId: tediId,
			edgeKey: `tedi:${tediId}`,
			sharerUserId: "user-1",
			role: "build",
		});
		await engine.query(
			"INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES ('weekly-report','org-1',$1,'Weekly report','Test workflow')",
			[tediId],
		);
		await engine.query(
			"INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, next_fire_at, params, report_delivery) VALUES ('report-schedule','org-1','weekly-report',$1,'0 9 * * 1','2099-12-28T09:00:00Z','{}',$2)",
			[
				tediId,
				{
					workspaceId,
					authorizedBy: "user-1",
					authorizedAt: "2026-01-01T00:00:00Z",
					recipientIds: [],
				},
			],
		);
		const envelope = { version: 1 as const, sources: [protectedSource] };
		await db.insert(skillRuns).values({
			id: runId,
			organizationId: "org-1",
			skillId: "weekly-report",
			tediId,
			workflowInstanceId: `wf-${runId}`,
			skillRevision: 1,
			runtimeEnvironment: c.env.ENVIRONMENT,
			status: "running",
			createdBy: "schedule",
			executionEpoch: 2,
			resourceAccessEnvelope: envelope,
		});
		const context = {
			...apiKeyContext({ env: c.env, organizationId: "org-1" }),
			organizationId: "org-1",
			authType: "service-binding" as const,
			tediId,
		};
		const deliver = (executionEpoch: number) =>
			withCoreStore(c.env, () =>
				saveScheduledSkillReport(context, {
					runId,
					executionEpoch,
					markdown: "# Weekly report",
				}),
			);
		await expect(deliver(1)).rejects.toMatchObject({ code: "FORBIDDEN" });
		const result = await deliver(2);
		expect(result.outputId).toBeTruthy();
		await expect(deliver(2)).resolves.toEqual(result);
		const revisions = await c.outputDb
			.select()
			.from(osOutputRevisions)
			.where(eq(osOutputRevisions.outputId, result.outputId!));
		expect(revisions).toHaveLength(1);
		expect(JSON.parse(revisions[0]!.accessEnvelope!)).toEqual(envelope);
		await engine.exec(
			"UPDATE organization_members SET role = 'member' WHERE id = 'member-1'",
		);
		await expect(deliver(2)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("makes one file per idempotencyKey, also when both sends arrive at once", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const outputs = c.org1.outputs;
		const create = {
			workspaceId,
			kind: "document",
			title: "Offer",
			idempotencyKey: "lost-answer",
		} as const;
		const [first, together] = await Promise.all([
			outputs.create(create),
			outputs.create(create),
		]);
		const again = await outputs.create(create);
		expect([together.output.id, again.output.id]).toEqual([
			first.output.id,
			first.output.id,
		]);
		const copy = { outputId: first.output.id, idempotencyKey: "lost-copy" };
		const copied = await outputs.duplicate(copy);
		expect((await outputs.duplicate(copy)).output.id).toBe(copied.output.id);
		const onPurpose = await outputs.create({
			...create,
			idempotencyKey: "second",
		});
		expect(onPurpose.output.id).not.toBe(first.output.id);
	});

	it("fences a new-year Sheet copy to the previewed revision and retries the same new file", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const outputs = c.org1.outputs;
		const content = {
			kind: "sheet",
			columns: ["Date", "Entry"],
			rows: [["2026-03-01", "Old entry"]],
		} as const;
		const { output } = await outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Absence 2026",
			content: {
				...content,
				columns: [...content.columns],
				rows: content.rows.map((row) => [...row]),
			},
		});
		const { outputId } = { outputId: output.id };
		const source = await outputs.get({ outputId });
		expect(source.currentRevision.content.kind).toBe("sheet");
		if (source.currentRevision.content.kind !== "sheet")
			throw new Error("Expected a Sheet");
		const plan = {
			fromYear: 2026,
			toYear: 2027,
			alignment: "date",
			links: "keep",
			calendarFilters: "keep",
			tabs: [
				{
					id: source.currentRevision.content.workbook.activeSheetId,
					clear: "B1",
					balances: "",
				},
			],
		} as const;
		const copyPlan = { ...plan, tabs: [...plan.tabs] };
		const preview = await outputs.previewSheetYearCopy({
			outputId,
			plan: copyPlan,
		});
		expect(preview).toMatchObject({ datesMoved: 1, cleared: 1 });
		const request = {
			outputId,
			title: "Absence 2027",
			idempotencyKey: "new-year",
			yearCopy: { revisionId: preview.revisionId, plan: copyPlan },
		};
		await outputs.setSheetRange({
			outputId,
			startRow: 0,
			startColumn: 1,
			cells: [["New entry"]],
		});
		await expect(outputs.duplicate(request)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const refreshed = await outputs.previewSheetYearCopy({
			outputId,
			plan: copyPlan,
		});
		const confirmed = {
			...request,
			yearCopy: { ...request.yearCopy, revisionId: refreshed.revisionId },
		};
		const copy = await outputs.duplicate(confirmed);
		expect(copy.output.id).not.toBe(outputId);
		expect(copy.revision.content).toMatchObject({
			kind: "sheet",
			rows: [["2027-03-01", null]],
		});
		expect((await outputs.get({ outputId })).currentRevision).toMatchObject({
			id: refreshed.revisionId,
			content: { rows: [["2026-03-01", "New entry"]] },
		});
		expect((await outputs.duplicate(confirmed)).output.id).toBe(copy.output.id);
	});

	it("only makes a translated copy from reviewed text of the exact source revision", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const outputs = c.org1.outputs;
		const german = "Mira Fink bestätigt 1.250,00 € für den 12. März 2027.";
		const english = "Mira Fink confirms 1.250,00 € for 12. März 2027.";
		const { output, revision } = await outputs.create({
			workspaceId,
			kind: "document",
			title: "Angebot",
			content: german,
		});
		const translation = {
			workspaceId,
			sourceRevisionId: revision.id,
			protectedNames: ["Mira Fink"],
			text: [english],
		};
		const request = {
			outputId: output.id,
			idempotencyKey: "english-copy",
			translation,
		};
		await expect(
			outputs.duplicate({
				...request,
				translation: {
					...translation,
					text: [english.replace("1.250", "1.520")],
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			outputs.duplicate({
				...request,
				translation: { ...translation, sourceRevisionId: crypto.randomUUID() },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const copy = await outputs.duplicate(request);
		expect(copy.output.id).not.toBe(output.id);
		expect(copy.output.title).toBe("Angebot (English)");
		expect(copy.revision).toMatchObject({
			revision: 1,
			content: { blocks: [{ type: "paragraph", text: english }] },
		});
		expect((await current(c.org1, output.id)).id).toBe(revision.id);
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		const scope = { organizationId: "org-1", workspaceId, userId: "user-1" };
		const action = {
			kind: "output",
			method: "duplicate",
			id: output.id,
			translation,
		};
		const { item: expected } = await withCoreStore(c.env, () =>
			workspaceFileAction(c.env, { ...scope, action, phase: "prepare" }),
		);
		const fromChat = await withCoreStore(c.env, () =>
			workspaceFileAction(c.env, {
				...scope,
				action,
				expected,
				phase: "apply",
				turnId: "translate-test-turn",
			}),
		);
		expect((await current(c.org1, fromChat.item.id)).content).toEqual(
			copy.revision.content,
		);
		await outputs.revise({
			outputId: output.id,
			content: `${german} Ergänzt.`,
		});
		expect((await outputs.duplicate(request)).output.id).toBe(copy.output.id);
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
				singleOutputResult(
					await outputs.setFolder({ outputId: output.id, folderPath }),
				).output,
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

	it("shows current folder paths in library searches and only lists folders in an openable workspace", async () => {
		await c.env.engine.exec(`
			UPDATE organization_members SET role = 'owner' WHERE id = 'member-1';
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
			VALUES ('member-2', 'org-1', 'user-2', 'reader@example.test', 'Reader', 'member', 'active');
		`);
		const member = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
				userId: "user-2",
			}),
		});
		const { workspace: reference } = await c.org1.workspaces.create({
			name: "Reference",
			visibility: "org",
		});
		const { workspace: privateWorkspace } = await c.org1.workspaces.create({
			name: "Private",
			visibility: "private",
		});
		const outputs = c.org1.outputs;
		for (const [workspaceId, folderPath] of [
			[reference.id, "Handbook/Safety"],
			[reference.id, "Handbook/Travel"],
			[privateWorkspace.id, "Private Handbook"],
		] as const) {
			const { output } = await outputs.create({
				workspaceId,
				kind: "document",
				title: "Checklist",
			});
			await outputs.setFolder({ outputId: output.id, folderPath });
		}
		expect(
			await member.outputs.listFolders({
				workspaceId: reference.id,
				activeOnly: true,
			}),
		).toEqual({ items: ["Handbook", "Handbook/Safety", "Handbook/Travel"] });
		await expect(
			member.outputs.listFolders({
				workspaceId: privateWorkspace.id,
				activeOnly: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const search of [undefined, "Checklist"]) {
			const { items } = await member.outputs.library({ search });
			expect(items.map(({ output }) => output.folderPath).sort()).toEqual([
				"Handbook/Safety",
				"Handbook/Travel",
			]);
		}
	});

	it("lets a named tedi move files into a folder, archive a subtree, and restore it", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const otherWorkspace = await c.org2.workspaces.create({
			name: "Other organization",
		});
		const otherFile = await c.org2.outputs.create({
			workspaceId: otherWorkspace.workspace.id,
			kind: "document",
			title: "Outside the organization",
		});
		const outputIds: string[] = [];
		for (let index = 0; index < 50; index++) {
			const { output } = await c.org1.outputs.create({
				workspaceId,
				kind: "document",
				title: `File ${index + 1}`,
			});
			outputIds.push(output.id);
		}
		const tediId = crypto.randomUUID();
		await c.env.db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Filer",
			slug: "filer",
			runtimeProfileId: "fixture-runtime",
			status: "active",
		});
		await c.env.db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			kind: "tedi",
			targetUserId: tediId,
			edgeKey: `tedi:${tediId}`,
			sharerUserId: "user-1",
			role: "build",
		});
		const context = {
			...apiKeyContext({ env: c.env, organizationId: "org-1" }),
			authType: "tedi" as const,
			tediId,
			tediScopes: ["apps:read", "apps:write"],
		};
		const started = performance.now();
		const result = await workspaceClient({ context }).outputs.setFolder({
			outputIds: [...outputIds, otherFile.output.id],
			folderPath: "Reports",
		});
		console.info(
			`50-file folder move: ${Math.round(performance.now() - started)} ms (local API fixture)`,
		);
		expect(result).toMatchObject({
			refused: [{ outputId: otherFile.output.id, code: "NOT_FOUND" }],
		});
		if (!("applied" in result)) throw new Error("Expected batch results");
		expect(new Set(result.applied.map(({ output }) => output.id))).toEqual(
			new Set(outputIds),
		);
		const { items } = await c.org1.outputs.list({ workspaceId });
		expect(items).toHaveLength(50);
		expect(items.every((output) => output.folderPath === "Reports")).toBe(true);
		const audit = await c.env.db
			.select({
				id: auditDeliveryOutbox.resourceId,
				actorId: auditDeliveryOutbox.actorId,
			})
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.action, "os.output.folder_set"));
		expect(audit.map(({ id }) => id).sort()).toEqual([...outputIds].sort());
		expect(new Set(audit.map(({ actorId }) => actorId))).toEqual(
			new Set([tediId]),
		);
		const outputId = outputIds[0]!;
		const changedId = outputIds[1]!;
		const singleId = outputIds[2]!;
		const folderPath = "Reports/2026/December";
		await c.org1.outputs.setFolder({
			outputIds: [outputId, changedId, singleId],
			folderPath,
		});
		await c.org1.outputs.archive({ outputId: singleId });
		const namedTedi = workspaceClient({ context }).outputs;
		const archive = await namedTedi.archive({
			folder: { workspaceId, path: "Reports/2026", expectedCount: 2 },
		});
		expect(archive).toMatchObject({
			refused: [],
		});
		if (!("applied" in archive)) throw new Error("Expected folder archive");
		const archiveId = archive.applied[0]!.output.folderArchive!.id;
		const preview = await namedTedi.previewArchivedFolder({
			workspaceId,
			archiveId,
		});
		expect(preview.folder.path).toBe("Reports/2026");
		expect(new Set(preview.files.map(({ id }) => id))).toEqual(
			new Set([outputId, changedId]),
		);
		await expect(
			c.org2.outputs.previewArchivedFolder({ workspaceId, archiveId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { items: archived } = await c.org1.outputs.library({
			status: "archived",
		});
		expect(
			archived.filter(({ output }) => output.folderArchive?.id === archiveId),
		).toHaveLength(2);
		await c.org1.outputs.rename({
			outputId: changedId,
			title: "Renamed report",
		});
		await expect(
			namedTedi.restore({
				folder: {
					workspaceId,
					archiveId,
					files: preview.files.map(({ id, revisionId, updatedAt }) => ({
						id,
						revisionId,
						updatedAt,
					})),
				},
			}),
		).resolves.toMatchObject({
			applied: [
				{
					output: {
						id: outputId,
						folderPath,
						status: "active",
						folderArchive: null,
					},
				},
			],
			refused: [{ outputId: changedId, code: "CONFLICT" }],
		});
		expect(
			(await namedTedi.previewArchivedFolder({ workspaceId, archiveId })).files,
		).toMatchObject([{ id: changedId, folderPath, title: "Renamed report" }]);
		await expect(
			namedTedi.restore({ outputId: singleId }),
		).resolves.toMatchObject({
			output: { id: singleId, folderPath, status: "active" },
		});
	});

	it("reads the current Output directly in its workspace without a location index", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output, revision } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Working preferences",
		});
		await c.env.db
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

	it("reads exact pivot count rows at a saved revision with the workbook's access rules", async () => {
		const { workspace } = await c.org1.workspaces.create({
			name: "Survey analysis",
			visibility: "private",
		});
		const projection = {
			kind: "sheet" as const,
			columns: ["Theme", "Team", "Response", "Status"],
			rows: [
				["Theme", "Team", "Response", "Status"],
				["Access", "Alpha", false, "Include"],
				["Access", "Alpha", null, "Include"],
				["Support", "Beta", "Excluded", "Exclude"],
				["Support", "Beta", "Fictional note", "Include"],
			],
		};
		const workbook = workbookFromProjection(projection);
		const source = workbook.sheets[0]!;
		workbook.sheets.push({
			...source,
			id: "pivot",
			name: "Pivot",
			columns: [],
			rows: [],
			pivot: {
				sourceSheetId: source.id,
				sourceRange: "A1:D5",
				firstRowHeaders: true,
				fieldKey: "columnId",
				rowField: "column-1",
				columnField: "column-2",
				valueField: "column-3",
				filterField: "column-4",
				filterValues: ["Include"],
				aggregate: "count",
				showRowTotals: true,
				showColumnTotals: true,
			},
		});
		const { output, revision } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Survey responses",
			content: { ...projection, workbook: refreshOsWorkbookPivots(workbook) },
		});
		const input = {
			outputId: output.id,
			pivotCount: { sheetId: "pivot", row: 2, column: 3, revision: 1 },
		};
		const read = async (client: typeof c.org1) =>
			(await client.outputs.get(input)).pivotCountRows;
		const expected = {
			revision: 1,
			count: 2,
			rowLabel: "Grand Total",
			columnLabel: "Grand Total",
			sourceSheetId: source.id,
			sourceSheetName: source.name,
			sourceRange: "A1:D5",
			columns: projection.columns.map((label, index) => ({
				label,
				address: "ABCD"[index],
			})),
			rows: [
				{ rowNumber: 2, values: projection.rows[1] },
				{ rowNumber: 5, values: projection.rows[4] },
			],
			nextOffset: null,
		};
		expect(await read(c.org1)).toEqual(expected);
		await expect(read(c.org2)).rejects.toMatchObject({ code: "NOT_FOUND" });

		const tediId = crypto.randomUUID();
		await c.env.db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Survey reader",
			slug: "survey-reader",
			runtimeProfileId: "fixture-runtime",
			status: "active",
		});
		const tedi = workspaceClient({
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				authType: "tedi",
				tediId,
				tediScopes: ["apps:read"],
			},
		});
		await expect(read(tedi)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.env.db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: workspace.id,
			kind: "tedi",
			targetUserId: tediId,
			edgeKey: `tedi:${tediId}`,
			sharerUserId: "user-1",
			role: "build",
		});
		expect(await read(tedi)).toEqual(expected);

		await c.org1.outputs.setSheetRange({
			outputId: output.id,
			startRow: 1,
			startColumn: 2,
			cells: [[null]],
			expectedRevision: 1,
		});
		expect(
			(
				await tedi.outputs.get({
					...input,
					pivotCount: { ...input.pivotCount, revision: 2 },
				})
			).pivotCountRows,
		).toMatchObject({ revision: 2, count: 1, rows: [expected.rows[1]] });
		expect(await read(tedi)).toEqual(expected);

		await c.outputDb
			.update(osOutputRevisions)
			.set({
				accessEnvelope: JSON.stringify({
					version: 1,
					sources: [protectedSource],
				}),
			})
			.where(eq(osOutputRevisions.id, revision.id));
		mocks.authorizeDerivedOutputSources.mockImplementation(
			async (_context, input: { accessEnvelope: { sources: unknown[] } }) =>
				input.accessEnvelope.sources.length === 0,
		);
		await expect(read(tedi)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("reads linked slide values without giving a deck reader access to the source Sheet", async () => {
		await c.env.engine.exec(`
			UPDATE organization_members SET role = 'owner' WHERE id = 'member-1';
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
			VALUES ('member-2', 'org-1', 'user-2', 'reader@example.test', 'Deck reader', 'member', 'active');
		`);
		const reader = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
				userId: "user-2",
			}),
		});
		const { workspace: privateWorkspace } = await c.org1.workspaces.create({
			name: "Private data",
			visibility: "private",
		});
		const { workspace: publicWorkspace } = await c.org1.workspaces.create({
			name: "Shared slides",
			visibility: "org",
		});
		const { output: sheet } = await c.org1.outputs.create({
			workspaceId: privateWorkspace.id,
			kind: "sheet",
			title: "Private source",
			content: {
				kind: "sheet",
				columns: ["Shown", "Hidden"],
				rows: [[42, "Unshared cell"]],
			},
		});
		const { output: deck } = await c.org1.outputs.create({
			workspaceId: publicWorkspace.id,
			kind: "presentation",
			title: "Shared deck",
		});
		const selection = {
			outputId: sheet.id,
			sheetId: "sheet-1",
			kind: "table" as const,
			range: "A1",
		};
		const link = { presentationId: deck.id };
		const { sheetValues, sheetLinkProof: proof } = await c.org1.outputs.get({
			outputId: sheet.id,
			sheetSelection: selection,
			sheetLink: link,
		});
		expect(sheetValues).toEqual({ kind: "table", rows: [["42"]] });
		if (!proof || sheetValues?.kind !== "table")
			throw new Error("Expected linked table values");
		await c.org1.outputs.patchSlides({
			outputId: deck.id,
			ops: [
				{
					op: "insert",
					index: 0,
					slide: {
						title: "Quarterly update",
						canvas: {
							elements: [
								{
									id: "metric",
									type: "table",
									x: 80,
									y: 80,
									width: 200,
									height: 100,
									props: {
										rows: sheetValues.rows,
										sheetSource: selection,
										sheetLinkProof: proof,
									},
								},
							],
						},
					},
				},
			],
		});
		const { currentRevision } = await reader.outputs.get({ outputId: deck.id });
		expect(currentRevision.content).toMatchObject({
			deck: {
				slides: [
					{
						elements: expect.arrayContaining([
							expect.objectContaining({
								type: "table",
								props: expect.objectContaining({
									rows: [["42"]],
									sheetSource: selection,
									sheetLinkProof: proof,
								}),
							}),
						]),
					},
				],
			},
		});
		expect(JSON.stringify(currentRevision.content)).not.toContain(
			"Unshared cell",
		);
		const refresh = {
			outputId: sheet.id,
			sheetSelection: selection,
			sheetLink: { ...link, proof },
		};
		await expect(reader.outputs.get(refresh)).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: OS_OUTPUT_NOT_FOUND_MESSAGE,
		});
		await expect(
			c.org1.outputs.get({
				...refresh,
				sheetSelection: { ...selection, range: "B1" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		if (currentRevision.content.kind !== "presentation")
			throw new Error("Expected a saved presentation");
		const shown = await c.org1.outputs.export({
			outputId: deck.id,
			expectedRevision: currentRevision.revision,
			format: "pptx",
			linkedSheetView: [
				{
					slideId: currentRevision.content.deck.slides[0]!.id,
					elementId: "metric",
					values: { kind: "table", rows: [["Refreshed preview value"]] },
				},
			],
		});
		expect(shown.key).toBe("");
		const bytes = Uint8Array.from(atob(shown.inline!.base64), (character) =>
			character.charCodeAt(0),
		);
		expect(
			new TextDecoder().decode(unzipSync(bytes)["ppt/slides/slide1.xml"]),
		).toContain("Refreshed preview value");
		expect(
			(await reader.outputs.get({ outputId: deck.id })).currentRevision,
		).toEqual(currentRevision);
	});

	it("lets a use-role workflow read and write only its granted sheet", async () => {
		const db = c.env.db;
		const tediId = crypto.randomUUID();
		const runId = crypto.randomUUID();
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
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
			content: { kind: "sheet", columns: ["Result"], rows: [[120]] },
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
		await c.env.engine.query(
			"INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES ('shop-readiness','org-1',$1,'Shop readiness','Test workflow')",
			[tediId],
		);
		await db.insert(skillRuns).values({
			id: runId,
			organizationId: "org-1",
			skillId: "shop-readiness",
			tediId,
			workflowInstanceId: `wf-${runId}`,
			skillRevision: 1,
			runtimeEnvironment: c.env.ENVIRONMENT,
			status: "running",
			executionEpoch: 0,
			resourceAccessEnvelope: envelope,
		});
		const workflow = (toolId: string, epoch = "0") =>
			workspaceClient({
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
		expect((await read()).currentRevision.content).toMatchObject({
			rows: [[120]],
		});
		expect(
			(
				await workflow("get_os_output").outputs.get({
					outputId: output.id,
					workspaceId,
				})
			).currentRevision.content,
		).toMatchObject({ rows: [[120]] });
		await expect(
			workflow("get_os_output").outputs.get({
				outputId: output.id,
				workspaceId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const photoSource = {
			outputId: "feed1000-0000-4000-8000-000000000001",
			revision: 2,
			locator: { kind: "image", x: 43, y: 42, width: 52, height: 39 },
		} as const;
		const write = () =>
			workflow("set_os_sheet_range").outputs.setSheetRange({
				outputId: output.id,
				startRow: 0,
				startColumn: 0,
				cells: [],
				source: photoSource,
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
			rows: [[120]],
			workbook: {
				sheets: [
					{
						rows: [[{ source: photoSource }]],
					},
				],
			},
		});
		await workflow("set_os_sheet_range").outputs.setSheetRange({
			outputId: output.id,
			startRow: 0,
			startColumn: 0,
			cells: [[125]],
			expectedRevision: 2,
		});
		expect((await read()).currentRevision.content).toMatchObject({
			rows: [[125]],
			workbook: {
				sheets: [
					{
						rows: [[{ source: photoSource }]],
					},
				],
			},
		});
		await expect(
			workflow("get_os_output", "1").outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await c.env.engine.exec(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ('another-tedi','org-1','Other','other')",
		);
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
		return workspaceClient({ context });
	}

	async function seedSkillRunWithoutGrants(runId: string) {
		await c.env.engine.exec(`
 INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1','org-1','Producer','producer');
 INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES ('skill-1','org-1','tedi-1','Producer','Test workflow');
 `);
		await c.env.db.insert(skillRuns).values({
			id: runId,
			organizationId: "org-1",
			skillId: "skill-1",
			tediId: "tedi-1",
			workflowInstanceId: `wf-${runId}`,
			skillRevision: 1,
			runtimeEnvironment: c.env
				.ENVIRONMENT as (typeof skillRuns.$inferInsert)["runtimeEnvironment"],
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

	it("keeps a revision with no stored envelope closed, even when its run is known", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const knownRun = "3c4d5e6f-7081-4b9c-8d1e-2f3a4b5c6d7e";
		await seedSkillRunWithoutGrants(knownRun);
		const readable = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Readable",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "internal only" }],
			},
		});
		const closed = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "No stored envelope",
		});
		// Both the source table and the projection the library reads.
		await c.outputDb
			.update(osOutputRevisions)
			.set({
				accessEnvelope: null,
				skillRunId: knownRun,
				createdByKind: "tedi",
			})
			.where(eq(osOutputRevisions.id, closed.revision.id));
		await c.env.db
			.update(workspaceOutputIndex)
			.set({
				accessEnvelope: null,
				skillRunId: knownRun,
				revisionCreatedByKind: "tedi",
			})
			.where(eq(workspaceOutputIndex.revisionId, closed.revision.id));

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

	it("checks source access when reading history or saving a document review", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Restricted history",
			content: "Version 1",
		});
		const revised = await c.org1.outputs.revise({
			outputId: created.output.id,
			content: "Version 2",
			expectedRevisionId: created.revision.id,
		});

		await c.outputDb
			.update(osOutputRevisions)
			.set({
				accessEnvelope: JSON.stringify({
					version: 1,
					sources: [protectedSource],
				}),
			})
			.where(eq(osOutputRevisions.id, created.revision.id));
		mocks.authorizeDerivedOutputSources.mockImplementation(
			async (_context, input: { accessEnvelope: { sources: unknown[] } }) =>
				input.accessEnvelope.sources.length === 0,
		);
		expect((await current(c.org1, created.output.id)).id).toBe(
			revised.revision.id,
		);
		await expect(
			c.org1.outputs.history({ outputId: created.output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const review = {
			outputId: created.output.id,
			content: "Version 2",
			expectedRevisionId: revised.revision.id,
			reviewedRevisionId: created.revision.id,
			note: "Comparison review: version 1 against version 2\nPart 1: Refused — Keep the current value.",
		};
		await expect(c.org1.outputs.revise(review)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		mocks.authorizeDerivedOutputSources.mockResolvedValue(true);
		await expect(c.machine.outputs.revise(review)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(c.org1.outputs.revise(review)).resolves.toMatchObject({
			status: "saved",
			revision: {
				revision: 3,
				note: review.note,
				content: revised.revision.content,
			},
		});
		await expect(c.org1.outputs.revise(review)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		mocks.authorizeDerivedOutputSources.mockImplementation(
			async (_context, input: { accessEnvelope: { sources: unknown[] } }) =>
				input.accessEnvelope.sources.length === 0,
		);
		await expect(
			c.org1.outputs.get({ outputId: created.output.id }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("reveals a Home authoring link only with conversation read access", async () => {
		const created = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Authored",
		});
		const db = c.env.db;
		const readerContext = userContext({ env: c.env, organizationId: "org-1" });
		readerContext.user!.permissions.push("tedis:read");
		const reader = workspaceClient({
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
		const home = workspaceClient({ context });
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

	it("starts each empty format at revision 1 and stores nothing for invalid creates", async () => {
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
		// A video has no empty form: without a renderId it names nothing.
		await expect(
			c.org1.outputs.create({ workspaceId, kind: "video", title: "No render" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await c.org1.outputs.list({ workspaceId })).items).toHaveLength(0);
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
	});

	it("runs chat file actions through the workspace author routes and undoes an archive with its editor", async () => {
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		const fileAction = (input: unknown) =>
			withCoreStore(c.env, () => workspaceFileAction(c.env, input));
		const workspaceId = await homeWorkspaceId(c.env);
		const scope = { organizationId: "org-1", workspaceId, userId: "user-1" };
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Letter of interest",
		});
		const link = await findWorkspaceOutputResource(c.env.db, {
			organizationId: scope.organizationId,
			workspaceId,
			outputId: output.id,
		});
		const gadgetId = JSON.parse(link!.metadata!).gadgetId as string;
		const editor = () => c.org1.gadgets.get({ workspaceId, gadgetId });
		const rename = {
			kind: "output",
			method: "rename",
			id: output.id,
			title: "LOI",
		} as const;
		const { item: expected } = await fileAction({
			...scope,
			phase: "prepare",
			action: rename,
		});
		const apply = { ...scope, phase: "apply", turnId: "fixture-turn" };
		await expect(
			fileAction({ ...apply, action: rename, expected }),
		).resolves.toMatchObject({ item: { name: "LOI" } });
		await expect(
			fileAction({ ...apply, action: rename, expected }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const { undo } = await fileAction({
			...apply,
			action: { kind: "output", method: "archive", id: output.id },
		});
		expect(await editor()).toMatchObject({ gadget: { status: "archived" } });
		await fileAction({ ...scope, phase: "undo", undo });
		expect(await editor()).toMatchObject({ gadget: { status: "active" } });
		expect(await c.org1.outputs.get({ outputId: output.id })).toMatchObject({
			output: {
				title: "LOI",
				status: "active",
				currentRevisionId: output.currentRevisionId,
			},
		});
		const elsewhere = await c.org1.workspaces.create({
			name: "Another workspace",
		});
		for (const selection of [
			{ kind: "output", id: output.id },
			{ kind: "outputBatch", outputIds: [output.id] },
		]) {
			await expect(
				fileAction({
					...scope,
					phase: "prepare",
					action: {
						...selection,
						method: "move",
						workspaceId: elsewhere.workspace.id,
					},
				}),
			).resolves.toMatchObject({ destinationName: "Another workspace" });
		}
		const foreign = await c.org1.outputs.create({
			workspaceId: elsewhere.workspace.id,
			kind: "document",
			title: "Outside this chat's workspace",
		});
		const outputIds = [output.id, foreign.output.id];
		for (const [method, status] of [
			["archive", "archived"],
			["restore", "active"],
		] as const) {
			await expect(
				fileAction({
					...apply,
					action: { kind: "outputBatch", method, outputIds },
				}),
			).resolves.toMatchObject({
				batch: {
					applied: [{ id: output.id, status }],
					refused: [{ outputId: foreign.output.id, code: "NOT_FOUND" }],
				},
			});
			expect(await editor()).toMatchObject({ gadget: { status } });
		}
		const folderPath = "Letters/2026";
		await c.org1.outputs.setFolder({ outputId: output.id, folderPath });
		const folderArchive = {
			kind: "folderArchive",
			method: "archive",
			folder: { path: "Letters", expectedCount: 1 },
		} as const;
		const { item: folderExpected } = await fileAction({
			...scope,
			phase: "prepare",
			action: folderArchive,
		});
		const folderResult = await fileAction({
			...apply,
			action: folderArchive,
			expected: folderExpected,
		});
		expect(folderResult.batch?.applied).toMatchObject([
			{ id: output.id, folderPath, status: "archived" },
		]);
		expect(await editor()).toMatchObject({ gadget: { status: "archived" } });
		await fileAction({ ...scope, phase: "undo", undo: folderResult.undo });
		expect(await editor()).toMatchObject({ gadget: { status: "active" } });
		const archived = await c.org1.outputs.archive({
			folder: { workspaceId, path: "Letters", expectedCount: 1 },
		});
		if (!("applied" in archived)) throw new Error("Expected folder archive");
		const {
			folderArchive: group,
			id,
			currentRevisionId,
			updatedAt,
		} = archived.applied[0]!.output;
		const folderRestore = {
			kind: "folderRestore",
			method: "restore",
			folder: {
				archiveId: group!.id,
				files: [{ id, revisionId: currentRevisionId, updatedAt }],
			},
		};
		const { item: restoreExpected } = await fileAction({
			...scope,
			phase: "prepare",
			action: folderRestore,
		});
		expect(restoreExpected.name).toBe("Letters (1 file)");
		await expect(
			fileAction({
				...apply,
				action: folderRestore,
				expected: restoreExpected,
			}),
		).resolves.toMatchObject({
			batch: {
				applied: [{ id, folderPath, status: "active" }],
				refused: [],
			},
		});
		expect(await editor()).toMatchObject({ gadget: { status: "active" } });
		expect(
			(await c.org1.outputs.get({ outputId: output.id })).output,
		).toMatchObject({
			status: "active",
			folderPath,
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

		await c.org1.outputs.revise({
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

		await expect(
			c.org1.outputs.revise({
				outputId: output.id,
				content: { kind: "presentation", slides: [] },
				expectedRevisionId: output.currentRevisionId,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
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
		await c.org1.outputs.revise({
			outputId: output.id,
			content: {
				kind: "presentation",
				slides: [{ title: "Q3 results", bullets: ["Revenue"] }],
			},
			expectedRevision: 1,
		});
		const merged = await current(c.org1, output.id);
		expect(merged).toMatchObject({
			revision: 3,
			content: {
				slides: [
					{ title: "Q3 results", bullets: ["Revenue", "Churn"] },
					{ title: "Q4 plan", bullets: [] },
				],
			},
		});
		expect(
			(await c.org1.outputs.history({ outputId: output.id, revision: 2 }))
				.revisions,
		).toMatchObject([{ note: "added Q4" }]);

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
		await expect(
			c.org1.outputs.archive({
				outputId: output.id,
				expectedRevisionId: output.currentRevisionId!,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(await c.org1.outputs.get({ outputId: output.id })).output.status,
		).toBe("active");
		const archived = singleOutputResult(
			await c.org1.outputs.archive({
				outputId: output.id,
				expectedRevisionId: merged.id,
			}),
		);
		expect(archived.output.status).toBe("archived");
		const restored = singleOutputResult(
			await c.org1.outputs.restore({ outputId: output.id }),
		);
		expect(restored.output.status).toBe("active");
		expect(restored.output.currentRevisionId).toBe(
			archived.output.currentRevisionId,
		);
		await c.org1.outputs.archive({ outputId: output.id });
		await expect(
			c.org1.outputs.delete({ outputId: output.id }),
		).resolves.toEqual({ deleted: true, title: "Board deck" });
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("shows the member and archive time in both libraries, even after a rename", async () => {
		await c.env.engine.exec(`
			UPDATE organization_members SET role = 'owner' WHERE id = 'member-1';
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
			VALUES ('member-2', 'org-1', 'user-2', 'member@example.test', 'Alex Reader', 'member', 'active');
		`);
		const member = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
				userId: "user-2",
			}),
		});
		const { workspace } = await c.org1.workspaces.create({
			name: "Shared files",
			visibility: "org",
		});
		const create = (title: string) =>
			c.org1.outputs.create({
				workspaceId: workspace.id,
				kind: "document",
				title,
			});
		const { output: older } = await create("Older archive");
		const { output: newer } = await create("Newer archive");
		const { output: legacy } = await create("Unattributed archive");
		const { output: archived } = singleOutputResult(
			await member.outputs.archive({ outputId: older.id }),
		);
		await c.org1.outputs.archive({ outputId: newer.id });
		await c.org1.outputs.rename({ outputId: older.id, title: "Renamed later" });
		await c.org1.outputs.archive({ outputId: older.id });
		await c.env.db
			.update(workspaceOutputIndex)
			.set({ status: "archived" })
			.where(eq(workspaceOutputIndex.outputId, legacy.id));
		const library = await c.org1.outputs.library({ status: "archived" });
		expect(library.items.map(({ output }) => output.id)).toEqual([
			newer.id,
			older.id,
			legacy.id,
		]);
		expect(library.items[1]).toMatchObject({
			archivedByName: "Alex Reader",
			archivedAt: archived.updatedAt,
			output: { title: "Renamed later" },
			scope: "mine",
		});
		expect(library.items[2]).not.toHaveProperty("archivedAt");
		expect(library.items[2]).not.toHaveProperty("archivedByName");
		expect(
			(await c.org1.outputs.library({ workspaceId: workspace.id })).items,
		).toContainEqual(library.items[1]);
		await c.org1.outputs.restore({ outputId: older.id });
		const active = (
			await c.org1.outputs.library({ workspaceId: workspace.id })
		).items.find(({ output }) => output.id === older.id);
		expect(active?.output.status).toBe("active");
		expect(active).not.toHaveProperty("archivedAt");
		await c.org1.outputs.archive({ outputId: older.id });
		expect(
			(await c.org1.outputs.library({ status: "archived" })).items[0],
		).toMatchObject({
			output: { id: older.id },
			archivedByName: "Member",
		});
	});

	it("repairs an archived library entry whose source file was already deleted", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Retired report",
		});
		const { id: outputId, organizationId } = output;
		await c.org1.outputs.archive({ outputId });
		const scope = { organizationId, workspaceId };
		// Reproduce a legacy stale entry by deleting only the source row.
		await c.env.outputStore.runtime.outputQuery(scope, {
			op: "delete",
			outputId,
		});
		expect(
			(await c.org1.outputs.library({ status: "archived" })).items,
		).toHaveLength(1);
		await expect(c.org2.outputs.delete({ outputId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(c.org1.outputs.delete({ outputId })).resolves.toEqual({
			deleted: true,
		});
		expect(
			(await c.org1.outputs.library({ status: "archived" })).items,
		).toEqual([]);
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

		await expect(
			c.org1.outputs.library({
				status: "active",
				includeMakers: true,
			}),
		).resolves.toEqual({
			items: [],
			makers: [],
			truncated: false,
		});

		const library = await c.org1.outputs.library({
			status: "archived",
			includeMakers: true,
		});
		expect(
			library.items.map((item) => [item.output.kind, item.scope]).sort(),
		).toEqual([
			["document", "mine"],
			["sheet", "organization"],
		]);
		for (const item of library.items) {
			expect(item.workspace).toMatchObject({
				id: workspace.id,
				status: "archived",
			});
			expect(item.output.status).toBe("active");
			expect(item.preview).toEqual({ kind: "metadata" });
		}
		expect(library.items.find((item) => item.scope === "mine")).toMatchObject({
			creatorName: "Member",
			currentRevision: { id: document.revision.id },
		});
		expect(library.makers).toEqual([
			{ kind: "user", id: "user-1", name: "Member" },
		]);
		const maker = { kind: "user", id: "user-1" } as const;
		const filtered = await c.org1.outputs.library({
			status: "archived",
			maker,
			limit: 1,
		});
		expect(filtered.items.map((item) => item.output.id)).toEqual([
			document.output.id,
		]);
		expect(filtered.truncated).toBe(false);
		expect(
			await c.org2.outputs.library({ status: "archived", includeMakers: true }),
		).toEqual({
			items: [],
			makers: [],
			truncated: false,
		});

		const renamed = await c.org1.outputs.rename({
			outputId: document.output.id,
			title: "Launch brief approved",
		});
		expect(renamed.output).toMatchObject({
			title: "Launch brief approved",
			currentRevisionId: document.revision.id,
		});
		await expect(
			c.org2.outputs.rename({ outputId: document.output.id, title: "Nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("lets both teammates filter by maker when membership display names are missing", async () => {
		await c.env.engine.exec(`
			UPDATE organization_members SET name = NULL, role = 'owner' WHERE id = 'member-1';
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
			VALUES ('member-2', 'org-1', 'user-2', 'member-private@example.test', E'\\t', 'member', 'active');
			INSERT INTO users (id, email, name) VALUES
				('user-1', 'owner-private@example.test', 'Owner Profile'),
				('user-2', 'member-private@example.test', 'member-private@example.test');
		`);
		const member = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
				userId: "user-2",
			}),
		});
		const { workspace } = await c.org1.workspaces.create({
			name: "Shared files",
			visibility: "org",
		});
		const { output: doc } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Owner Doc",
		});
		const { output: sheet } = await member.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Member Sheet",
		});

		const options = { workspaceId: workspace.id, includeMakers: true };
		const ownerLibrary = await c.org1.outputs.library(options);
		expect(ownerLibrary.makers).toEqual(
			expect.arrayContaining([
				{ kind: "user", id: doc.createdById, name: "Owner Profile" },
				{
					kind: "user",
					id: sheet.createdById,
					name: "Teammate",
				},
			]),
		);
		await c.env.engine.exec("UPDATE users SET name = NULL WHERE id = 'user-1'");
		const unnamedLibrary = await c.org1.outputs.library(options);
		expect(unnamedLibrary.makers).toHaveLength(2);
		for (const client of [c.org1, member]) {
			const library = await client.outputs.library(options);
			expect(library.makers).toEqual(unnamedLibrary.makers);
			expect(library.items).toHaveLength(2);
			expect(JSON.stringify(library)).not.toContain("private@example.test");
			for (const { kind, id, name } of library.makers ?? []) {
				expect(name).toBe("Teammate");
				const filtered = await client.outputs.library({
					workspaceId: workspace.id,
					maker: { kind, id },
				});
				const output = id === doc.createdById ? doc : sheet;
				expect(filtered.items.map((item) => item.output.id)).toEqual([
					output.id,
				]);
				expect(filtered.items[0]?.creatorName).toBe(name);
			}
		}
	});

	it("lets readers see versions and only authors move the file with its history intact", async () => {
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
		const outputId = created.output.id;
		const base = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "reader-1",
		});
		const reader = workspaceClient({
			context: {
				...base,
				user: { ...base.user!, permissions: ["os:read"] },
			},
		});
		const history = await reader.outputs.history({ outputId });
		expect(history.revisions.map((item) => item.revision)).toEqual([2, 1]);
		const first = await reader.outputs.history({ outputId, revision: 1 });
		expect(first.revisions).toMatchObject([
			{ content: created.revision.content },
		]);
		await expect(
			reader.outputs.revise({
				outputId,
				content: first.revisions[0]!.content!,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(reader.outputs.duplicate({ outputId })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			reader.outputs.move({ outputId, workspaceId: to.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const moved = await c.org1.outputs.move({
			outputId,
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

		const audit = await c.env.db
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
	it("names an existing Sheet version through the existing author and history permissions", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const baseline = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Budget",
			note: "Initial budget",
			content: {
				kind: "sheet",
				columns: ["Month", "Planned"],
				rows: [["May", 110]],
			},
		});
		const outputId = baseline.output.id;
		const revised = await c.org1.outputs.setSheetRange({
			outputId,
			startRow: 0,
			startColumn: 1,
			cells: [[210]],
			expectedRevision: 1,
		});
		const action = { outputId, revision: 1, name: "Budget baseline" };
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		await expect(
			withCoreStore(c.env, () =>
				workspaceFileAction(c.env, {
					organizationId: "org-1",
					workspaceId,
					userId: "user-1",
					phase: "apply",
					turnId: "fixture-turn",
					action: {
						kind: "output",
						method: "nameRevision",
						id: outputId,
						revision: 1,
						name: action.name,
					},
				}),
			),
		).resolves.toMatchObject({
			namedVersion: { revision: 1, name: action.name },
		});
		const renamed = { ...action, name: "Budget before May replan" };
		await expect(c.machine.outputs.nameRevision(renamed)).resolves.toEqual({
			revision: 1,
			name: renamed.name,
		});
		expect(await current(c.org1, outputId)).toEqual(revised.revision);
		const base = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "reader-1",
		});
		const reader = workspaceClient({
			context: { ...base, user: { ...base.user!, permissions: ["os:read"] } },
		});
		await expect(reader.outputs.nameRevision(action)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(c.org2.outputs.nameRevision(action)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(
			await reader.outputs.history({ outputId, namedOnly: true }),
		).toMatchObject({
			canNameVersions: false,
			revisions: [
				{ id: baseline.revision.id, revision: 1, versionName: renamed.name },
			],
		});
		const first = await reader.outputs.history({ outputId, revision: 1 });
		expect(first.revisions).toMatchObject([
			{ ...baseline.revision, versionName: renamed.name },
		]);
		mocks.authorizeDerivedOutputSources.mockResolvedValue(false);
		try {
			await expect(c.org1.outputs.nameRevision(action)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				reader.outputs.history({ outputId, namedOnly: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		} finally {
			mocks.authorizeDerivedOutputSources.mockResolvedValue(true);
		}
	});
	it("keeps a comment on its passage through edits and restores, tells the people it names, and refuses readers", async () => {
		const { db, engine } = c.env;
		await engine.exec(signInIdentities({ "user-1": "user-1" }));
		await engine.exec(
			"INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status, kind) VALUES ('member-ada','org-1','ada','ada@example.com','Ada','member','active','human')",
		);
		const workspaceId = await homeWorkspaceId(c.env);
		const text = (...lines: string[]) => lines.join("\n\n");
		const { output, revision } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Launch brief",
			content: text(
				"We open in Berlin in March.",
				"The budget is forty thousand euros.",
			),
		});
		const outputId = output.id;
		const list = async (client = c.org1) =>
			(await client.outputs.listComments({ outputId })).threads;
		const added = await c.org1.outputs.addComment({
			outputId,
			passage: "forty thousand euros",
			body: "@Ada is this approved?",
			pickedMentions: [{ start: 0, end: 4, userId: "ada" }],
		});
		expect(added).not.toHaveProperty("cannotOpen");
		const threadId = added.threadId;

		// Somebody writes above it and moves it; then the words themselves go.
		const save = async (content: string, base: string) =>
			(
				await c.org1.outputs.revise({
					outputId,
					content,
					expectedRevisionId: base,
				})
			).revision.id;
		const moved = await save(
			text(
				"The budget is forty thousand euros.",
				"A new first plan.",
				"We open in Berlin in March.",
			),
			revision.id,
		);
		await vi.waitFor(async () =>
			expect(await list()).toMatchObject([
				{
					present: true,
					anchor: { passage: { text: "forty thousand euros", start: 14 } },
				},
			]),
		);
		const cut = await save("We open in Berlin in March.", moved);
		await vi.waitFor(async () =>
			expect(await list()).toMatchObject([
				{
					present: false,
					anchor: { passage: { text: "forty thousand euros" } },
				},
			]),
		);
		await save(
			text(
				"We open in Berlin in March.",
				"The budget is forty thousand euros.",
			),
			cut,
		);
		await vi.waitFor(async () =>
			expect(await list()).toMatchObject([{ present: true }]),
		);

		const reader = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "ada",
		});
		const ada = workspaceClient({
			context: {
				...reader,
				user: { ...reader.user!, permissions: ["os:read"] },
			},
		});
		expect(await ada.outputs.listComments({ outputId })).toMatchObject({
			canComment: false,
			threads: [{ comments: [{ body: "@Ada is this approved?" }] }],
		});
		for (const refused of [
			ada.outputs.addComment({ outputId, threadId, body: "Yes" }),
			ada.outputs.resolveComment({ outputId, threadId, resolved: true }),
		])
			await expect(refused).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(list(c.org2)).rejects.toMatchObject({ code: "NOT_FOUND" });
		const adaReads = { organizationId: "org-1", userId: "ada" };
		const unread = () => listUnreadOutputCommentNotices(db, adaReads, 10);
		// An answer reaches those already in the thread, never its writer.
		await c.org1.outputs.addComment({ outputId, threadId, body: "Ping" });
		expect(await unread()).toMatchObject([
			{ mentioned: true, outputId, title: "Launch brief" },
		]);
		await markOutputCommentNoticesRead(db, adaReads, { threadOf: threadId });
		expect(await unread()).toEqual([]);

		const adaWrites = workspaceClient({ context: reader });
		const maker = { organizationId: "org-1", userId: "user-1" };
		const forMaker = () => listUnreadOutputCommentNotices(db, maker, 10);
		await adaWrites.outputs.addComment({ outputId, threadId, body: "Yes" });
		await markOutputCommentNoticesRead(db, maker);
		await c.org1.outputs.resolveComment({ outputId, threadId, resolved: true });
		await c.org1.outputs.resolveComment({ outputId, threadId, resolved: true });
		expect(await unread()).toMatchObject([
			{ resolution: true, outputId, threadId },
		]);
		expect(await forMaker()).toEqual([]);
		expect(await list()).toMatchObject([
			{
				resolvedAt: expect.any(String),
				comments: [
					{ body: "@Ada is this approved?" },
					{ body: "Ping" },
					{ body: "Yes" },
				],
			},
		]);
		await markOutputCommentNoticesRead(db, adaReads, { threadOf: threadId });
		expect(await unread()).toEqual([]);
		await c.org1.outputs.resolveComment({
			outputId,
			threadId,
			resolved: false,
		});
		expect(await list()).toMatchObject([{ resolvedAt: null }]);

		// Whoever made a file hears of a new comment by someone else on it.
		await adaWrites.outputs.addComment({
			outputId,
			passage: "Berlin",
			body: "Which hall?",
		});
		expect(await forMaker()).toMatchObject([{ mentioned: false, outputId }]);
	});

	// A run's ids are the caller's choice: without the mention check, any run
	// could write under a tedi's name in someone else's file.
	it("starts file mentions only with access and answers once in the right thread", async () => {
		const { db, engine } = c.env;
		await engine.exec(signInIdentities({ "user-1": "user-1" }));
		const tediId = crypto.randomUUID();
		await db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Nova",
			slug: "nova",
			scope: "organization",
			runtimeProfileId: "fixture-runtime",
			status: "active",
		});
		const { workspace } = await c.org1.workspaces.create({
			name: "Harbour plans",
			visibility: "private",
		});
		const workspaceId = workspace.id;
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Harbour",
			content: "The lighthouse has 41 steps.",
		});
		const outputId = output.id;
		const context = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "user-1",
		});
		const fetch = vi
			.spyOn(c.env.TEDI_SERVICE, "fetch")
			.mockImplementation(async () =>
				Response.json({ accepted: true, run_id: "test-run" }, { status: 202 }),
			);
		const ownerSharing = createRouterClient(osCollaboratorsContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const nova = workspaceClient({
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				authType: "tedi",
				tediId,
				tediScopes: ["apps:read"],
			},
		}).outputs;
		await expect(nova.get({ outputId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const ask = (body: string) =>
			c.org1.outputs.addComment({ outputId, passage: "41 steps", body });
		const blocked = await ask("@Nova can you read this?");
		expect(blocked.tedisCannotOpen).toEqual([
			{
				tediId,
				name: "Nova",
				reason: "workspace",
				addToWorkspaceId: workspaceId,
			},
		]);
		expect(fetch).not.toHaveBeenCalled();
		await ownerSharing.add({ workspaceId, tediId, role: "build" });
		expect(fetch).not.toHaveBeenCalled();
		expect((await nova.get({ outputId })).output.id).toBe(outputId);

		// Workspace access alone cannot authorize a file's protected sources.
		mocks.authorizeDerivedOutputSources
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const protectedMention = await ask("@Nova can you read the sources?");
		expect(protectedMention.tedisCannotOpen).toEqual([
			{ tediId, name: "Nova", reason: "file" },
		]);
		expect(fetch).not.toHaveBeenCalled();

		const report = (
			commentId: string,
			kind: "message.completed" | "run.failed",
			payload: Record<string, string>,
			file = outputId,
		) =>
			withCoreStore(c.env, () =>
				recordFileMentionOutcome(
					context,
					{ id: tediId, organizationId: "org-1", slug: "nova", name: "Nova" },
					{
						id: crypto.randomUUID(),
						tediId,
						kind,
						runId: buildRuntimeRunId({
							tediId,
							turnKey: fileMentionRequestId(commentId, tediId),
							surface: "mcp",
						}),
						conversationId: `nova:output-comments:${file}`,
						payload,
						createdAt: new Date().toISOString(),
					} as Parameters<typeof recordFileMentionOutcome>[2],
				),
			);
		const reply = { role: "assistant", content: "It has 41 steps." };
		const plain = await ask("How many steps?");
		const asked = await ask("@Nova how many steps?");
		const failed = await ask("@Nova and how tall?");
		expect(asked.tedisCannotOpen).toBeUndefined();
		expect(asked.tedisAsked).toEqual([{ tediId, name: "Nova" }]);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		const requests = await Promise.all(
			fetch.mock.calls.map(([request]) => (request as Request).json()),
		);
		expect(requests).toEqual(
			expect.arrayContaining(
				[asked, failed].map(({ commentId }) =>
					expect.objectContaining({
						client_request_id: fileMentionRequestId(commentId, tediId),
					}),
				),
			),
		);

		// Asked for a change, a tedi suggests it; one that may only read cannot.
		expect(requests[0].text).toContain("suggestForThread");
		const change = (steps: number) => ({
			outputId,
			suggestForThread: asked.threadId,
			ops: [
				{
					op: "replace" as const,
					index: 0,
					block: {
						type: "paragraph" as const,
						text: `The lighthouse has ${steps} steps.`,
					},
				},
			],
		});
		await expect(nova.patchDocument(change(45))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(c.org1.outputs.patchDocument(change(45))).rejects.toThrow(
			"Only a tedi",
		);
		const writer = workspaceClient({
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				authType: "tedi",
				tediId,
				tediScopes: ["apps:read", "apps:write"],
			},
		}).outputs;
		await writer.patchDocument(change(45));
		await writer.patchDocument(change(47));
		const content = (await c.org1.outputs.get({ outputId })).currentRevision
			?.content;
		if (content?.kind !== "document" || !content.richText)
			throw new Error("Expected a document");
		expect(JSON.stringify(content.richText)).toContain("41 steps");
		expect(JSON.stringify(content.suggested)).toContain("Nova");
		const [suggestion, ...more] = suggestionsIn(
			documentSchema().nodeFromJSON(withOpenSuggestions(content)),
		);
		expect(more).toEqual([]);
		expect(suggestion).toMatchObject({
			name: "Nova",
			removed: "41",
			added: "47",
		});

		await report(plain.commentId, "message.completed", reply);
		await report(asked.commentId, "message.completed", reply, "other-file");
		await report(asked.commentId, "message.completed", reply);
		await report(asked.commentId, "message.completed", reply);
		await report(failed.commentId, "message.completed", {
			...reply,
			status: "failed",
		});
		await report(failed.commentId, "run.failed", {
			reason: "llm_error",
			error: "private diagnostic",
		});

		const { threads } = await c.org1.outputs.listComments({ outputId });
		const bodies = (id: string) =>
			threads
				.find((thread) => thread.id === id)!
				.comments.map(({ authorType, body }) => [authorType, body]);
		expect(bodies(plain.threadId)).toEqual([["user", "How many steps?"]]);

		// The tedi was never reached: no run reports it, so the thread does.
		fetch.mockResolvedValueOnce(new Response("no", { status: 503 }));
		const unsent = await workspaceClient({
			context: { ...context, waitUntil: trackCoreStoreWork },
		}).outputs.addComment({
			outputId,
			passage: "41 steps",
			body: "@Nova are you there?",
		});
		await vi.waitFor(async () => {
			const { threads } = await c.org1.outputs.listComments({ outputId });
			expect(
				threads
					.find(({ id }) => id === unsent.threadId)!
					.comments.map(({ authorType, body }) => [authorType, body]),
			).toEqual([
				["user", "@Nova are you there?"],
				[
					"tedi",
					"Nova couldn’t answer because its run couldn’t start. Mention the tedi again to retry.",
				],
			]);
		});
		expect(bodies(blocked.threadId)).toEqual([
			["user", "@Nova can you read this?"],
		]);
		expect(bodies(asked.threadId)).toEqual([
			["user", "@Nova how many steps?"],
			["tedi", "It has 41 steps."],
		]);
		expect(bodies(failed.threadId)).toEqual([
			["user", "@Nova and how tall?"],
			[
				"tedi",
				"Nova couldn’t answer because the model request failed. Mention the tedi again to retry.",
			],
		]);
		expect(
			await listUnreadOutputCommentNotices(
				db,
				{ organizationId: "org-1", userId: "user-1" },
				10,
			),
		).toMatchObject([{ outputId }, { outputId }, { outputId }]);
	});

	it("reopens an imported Word review on its original occurrence without impersonation or notices", async () => {
		const passage = "Inspect the moorings before launch.";
		const question = "Can Mia verify the north dock?";
		const word = zipSync({
			"word/document.xml": strToU8(`<w:document><w:body>
				<w:p><w:r><w:t>${passage}</w:t></w:r></w:p>
				<w:p><w:commentRangeStart w:id="2"/><w:r><w:t>Inspect the </w:t></w:r><w:r><w:t>moorings before launch.</w:t></w:r><w:commentRangeEnd w:id="2"/>
				<w:r><w:commentReference w:id="2"/></w:r></w:p>
				<w:p><w:commentRangeStart w:id="3"/><w:r><w:t>Resolved</w:t></w:r><w:commentRangeEnd w:id="3"/></w:p>
			</w:body></w:document>`),
			"word/_rels/document.xml.rels": strToU8(`<Relationships>
				<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="review.xml"/>
				<Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>
			</Relationships>`),
			"word/review.xml": strToU8(`<w:comments>
				<w:comment w:id="2" w:author="Alex Reed"><w:p><w:r><w:t>${question}</w:t></w:r></w:p></w:comment>
				<w:comment w:id="3" w:author="Alex Reed"><w:p w14:paraId="000000AA"><w:r><w:t>Finished</w:t></w:r></w:p></w:comment>
			</w:comments>`),
			"word/commentsExtended.xml": strToU8(
				'<w15:commentsEx><w15:commentEx w15:paraId="000000AA" w15:done="1"/></w15:commentsEx>',
			),
		});
		const imported = await readOfficeFile(word, "docx", {
			forEditableCopy: true,
		});
		if (imported.kind !== "document") throw new Error("Expected a document");
		const [first, second, third] = imported.blocks;
		expect(first).not.toHaveProperty("parts");
		expect(third).not.toHaveProperty("parts");
		expect(second).toHaveProperty("parts", [
			{
				type: "commentBoundary",
				id: "2",
				review: { authorName: "Alex Reed", body: question },
			},
			{ type: "text", text: passage },
			{ type: "commentBoundary", id: "2" },
		]);

		const { db, engine } = c.env;
		await engine.exec(
			"INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status, kind) VALUES ('member-mia','org-1','mia','mia@example.com','Mia','member','active','human')",
		);
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Harbor",
			content: `${passage}\n\n${passage}\n\nResolved`,
			importedWordComments: [
				{
					authorName: "Alex Reed",
					body: question,
					start: passage.length + 1,
					text: passage,
				},
				{
					authorName: "mia",
					body: "@Mia and @Harbor, another import",
					start: 0,
					text: passage,
				},
			],
		});
		const outputId = output.id;
		const reader = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "mia",
		});
		const mia = workspaceClient({
			context: {
				...reader,
				user: { ...reader.user!, permissions: ["os:read"] },
			},
		});
		await expect(mia.outputs.get({ outputId })).resolves.toMatchObject({
			output: { id: outputId },
		});
		const { threads } = await mia.outputs.listComments({
			outputId,
			resolved: false,
		});
		const thread = threads.find(
			({ comments }) => comments[0]?.body === question,
		);
		expect(thread).toMatchObject({
			present: true,
			revision: 1,
			anchor: {
				kind: "text",
				passage: { text: passage, start: passage.length + 1 },
			},
			comments: [
				{
					authorType: "imported_word",
					authorName: "Alex Reed",
					body: question,
				},
			],
		});
		c.env.R2_BUCKET = workerEnv.R2_BUCKET;
		const plain = await c.org1.outputs.export({ outputId, format: "docx" });
		const review = await c.org1.outputs.export({
			outputId,
			format: "docx",
			includeComments: true,
		});
		expect(review.key).not.toBe(plain.key);
		expect(review.commentCounts).toEqual({ included: 2, skipped: 0 });
		const partsOf = async (key: string) =>
			unzipSync(
				new Uint8Array(
					await (await workerEnv.R2_BUCKET.get(key))!.arrayBuffer(),
				),
			);
		expect(await partsOf(plain.key)).not.toHaveProperty("word/comments.xml");
		expect((await partsOf(review.key))["word/comments.xml"]).toBeDefined();
		await expect(
			c.org1.outputs.export({
				outputId,
				format: "html",
				includeComments: true,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const writeOnly = workspaceClient({
			context: apiKeyContext({
				env: c.env,
				organizationId: "org-1",
				scopes: ["apps:write"],
			}),
		});
		await expect(
			writeOnly.outputs.export({
				outputId,
				format: "docx",
				includeComments: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org1.outputs.deleteComment({ outputId, commentId: thread!.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org2.outputs.listComments({ outputId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			await listUnreadOutputCommentNotices(
				db,
				{ organizationId: "org-1", userId: "mia" },
				10,
			),
		).toEqual([]);
	});

	it("copies Excel threads and notes with their authors and exports only open threads on saved cells", async () => {
		const parts = unzipSync(
			await buildXlsx({
				kind: "sheet",
				columns: ["Item", "Price"],
				rows: [["Cardamom bun", 4]],
			}),
		);
		const workbookRels = "xl/_rels/workbook.xml.rels";
		parts[workbookRels] = strToU8(
			strFromU8(parts[workbookRels]!).replace(
				"</Relationships>",
				'<Relationship Id="people" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="persons/person.xml"/></Relationships>',
			),
		);
		parts["xl/persons/person.xml"] = strToU8(
			'<personList><person id="{P1}" displayName="Mina Vale"/><person id="{P2}" displayName="Ari Finch"/></personList>',
		);
		parts["xl/worksheets/_rels/sheet1.xml.rels"] = strToU8(`<Relationships>
			<Relationship Id="modern" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/review.xml"/>
			<Relationship Id="notes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments1.xml"/>
		</Relationships>`);
		parts["xl/threadedComments/review.xml"] = strToU8(`<ThreadedComments>
			<threadedComment ref="B2" id="{C1}" personId="{P1}" dT="2025-01-02T03:04:05Z"><text>Check tomorrow’s price &amp; tax.</text></threadedComment>
			<threadedComment ref="B2" id="{R1}" parentId="{C1}" personId="{P2}"><text>Confirmed at the counter.</text></threadedComment>
			<threadedComment ref="A2" id="{C2}" personId="{P2}" done="1"><text>Already finished.</text></threadedComment>
		</ThreadedComments>`);
		parts["xl/comments1.xml"] =
			strToU8(`<comments><authors><author>Bea Moss</author><author>tc={C1}</author><author>tc={C2}</author></authors><commentList>
			<comment ref="C3" authorId="0"><text><r><t>Deliver on Friday.</t></r></text></comment>
			<comment ref="B2" authorId="1"><text><t>Compatibility copy</t></text></comment>
			<comment ref="A2" authorId="2"><text><t>Compatibility copy of resolved thread</t></text></comment>
		</commentList></comments>`);
		const source = await readOfficeFile(zipSync(parts), "xlsx", {
			forEditableCopy: true,
		});
		if (source.kind !== "sheet") throw new Error("Expected a sheet");
		expect(source.copyLosses?.comments).toBe(1);
		expect(source.sheets[0]?.commentDetailsLost).toBe(true);
		const { output } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "sheet",
			title: "Bakery orders",
			content: editableCopyContent(source),
			importedExcelComments: source.sheets.flatMap(
				({ comments }) => comments ?? [],
			),
		});
		const outputId = output.id;
		const { threads } = await c.org1.outputs.listComments({ outputId });
		const threadAt = (range: string) =>
			threads.find(
				({ anchor }) => anchor.kind === "cells" && anchor.cells.range === range,
			);
		expect(threads).toHaveLength(2);
		expect(threadAt("B2")).toMatchObject({
			present: true,
			comments: [
				{
					authorType: "imported_excel",
					authorName: "Mina Vale",
					body: "Check tomorrow’s price & tax.",
					createdAt: "2025-01-02T03:04:05.000Z",
				},
				{
					authorType: "imported_excel",
					authorName: "Ari Finch",
					body: "Confirmed at the counter.",
				},
			],
		});
		expect(threadAt("C3")).toMatchObject({
			present: true,
			comments: [
				{
					authorType: "imported_excel",
					authorName: "Bea Moss",
					body: "Deliver on Friday.",
				},
			],
		});
		await c.org1.outputs.setSheetRange({
			outputId,
			startRow: 1,
			startColumn: 1,
			cells: [[5]],
			expectedRevision: 1,
		});
		const resolved = await c.org1.outputs.addComment({
			outputId,
			cells: { sheet: "sheet-1", range: "A1" },
			body: "Resolved in Tedix.",
		});
		await c.org1.outputs.resolveComment({
			outputId,
			threadId: resolved.threadId,
			resolved: true,
		});
		c.env.R2_BUCKET = workerEnv.R2_BUCKET;
		const plain = await c.org1.outputs.export({ outputId, format: "xlsx" });
		const review = await c.org1.outputs.export({
			outputId,
			format: "xlsx",
			includeComments: true,
			expectedRevision: 2,
		});
		const readExport = async (key: string) =>
			readOfficeFile(
				new Uint8Array(
					await (await workerEnv.R2_BUCKET.get(key))!.arrayBuffer(),
				),
				"xlsx",
				{ forEditableCopy: true },
			);
		const plainContent = await readExport(plain.key);
		expect(plainContent).toMatchObject({
			sheets: [
				{
					rows: [
						["Item", "Price"],
						["Cardamom bun", 5],
					],
				},
			],
		});
		if (plainContent.kind !== "sheet") throw new Error("Expected a sheet");
		expect(plainContent.sheets[0]?.comments).toBeUndefined();
		expect(review.commentCounts).toEqual({ included: 2, skipped: 0 });
		expect(await readExport(review.key)).toMatchObject({
			copyLosses: { comments: 0 },
			sheets: [
				{
					rows: [
						["Item", "Price"],
						["Cardamom bun", 5],
					],
					comments: [
						{
							row: 1,
							column: 1,
							authorName: "Mina Vale",
							body: "Check tomorrow’s price & tax.",
							replies: [
								{ authorName: "Ari Finch", body: "Confirmed at the counter." },
							],
						},
						{
							row: 2,
							column: 2,
							authorName: "Bea Moss",
							body: "Deliver on Friday.",
						},
					],
				},
			],
		});
	});

	it("keeps comments on cells through a sort until they are deleted, and on slides", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Costs",
			content: {
				kind: "sheet",
				columns: ["Item", "Cost"],
				rows: [
					["Crane", 40000],
					["Lights", 12000],
					["Paint", 900],
				],
			},
		});
		const outputId = output.id;
		const threads = async (id = outputId) =>
			(await c.org1.outputs.listComments({ outputId: id })).threads;
		const book = await current(c.org1, outputId);
		if (book.content.kind !== "sheet") throw new Error("Expected a sheet");
		const sheet = book.content.workbook.sheets[0]!;
		const row = sheet.rows.findIndex((line) => line[0]?.input === "Lights");
		await c.org1.outputs.addComment({
			outputId,
			cells: { sheet: sheet.name, range: `B${row + 1}` },
			body: "Is this per month?",
		});
		await expect(
			c.org1.outputs.addComment({
				outputId,
				cells: { sheet: "Other", range: "B2" },
				body: "Where?",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		const last = sheet.rows.length - 1;
		await c.org1.outputs.patch({
			outputId,
			baseRevision: 1,
			patch: {
				kind: "sheet",
				ops: [row, last].map((at) => ({
					op: "set" as const,
					path: ["workbook", "sheets", { id: sheet.id }, "rows", at],
					value: sheet.rows[row + last - at]!,
				})),
			},
		});
		expect(await threads()).toMatchObject([
			{
				present: true,
				revision: 2,
				anchor: { cells: { range: `B${last + 1}`, text: "12000" } },
			},
		]);
		await c.org1.outputs.patch({
			outputId,
			baseRevision: 2,
			patch: {
				kind: "sheet",
				ops: [
					{
						op: "splice",
						path: ["workbook", "sheets", { id: sheet.id }, "rows"],
						hunks: [{ at: last, remove: 1, insert: [] }],
					},
				],
			},
		});
		// Gone cells keep what they said; nothing else takes their comment.
		expect(await threads()).toMatchObject([
			{ present: false, anchor: { cells: { text: "12000" } } },
		]);

		const deck = await c.org1.outputs.create({
			workspaceId,
			kind: "presentation",
			title: "Plan",
			content: {
				kind: "presentation",
				slides: [
					{ title: "Start", bullets: ["One"] },
					{ title: "Budget", bullets: ["Two"] },
				],
			},
		});
		const { content } = await current(c.org1, deck.output.id);
		if (content.kind !== "presentation") throw new Error("Expected slides");
		const slide = content.deck.slides[1]!;
		await c.org1.outputs.addComment({
			outputId: deck.output.id,
			slide: { slideId: slide.id, elementId: slide.elements[0]!.id },
			body: "Shorter?",
		});
		await c.org1.outputs.patch({
			outputId: deck.output.id,
			baseRevision: 1,
			patch: {
				kind: "presentation",
				ops: [
					{
						op: "arrange",
						path: ["deck", "slides"],
						order: [slide.id, content.deck.slides[0]!.id],
					},
				],
			},
		});
		await vi.waitFor(async () =>
			expect(await threads(deck.output.id)).toMatchObject([
				{ present: true, anchor: { slide: { number: 1, text: "Budget" } } },
			]),
		);
	});

	it("keeps a copy behind the source access of the version it was made from", async () => {
		const runId = "7c1e2d3c-4b5a-4697-8899-aabbccddeeff";
		const accessEnvelope = {
			version: 1 as const,
			sources: [protectedSource],
		};
		await createOsGadgetExecution(c.env.db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: protectedSource.workspaceId,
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
		const audit = await c.env.db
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

	it("makes an offer from a saved template in the workspace's look", async () => {
		// Large enough to be stored beside the file.
		const png = `data:image/png;base64,iVBORw0KGgo${"A".repeat(40_001)}`;
		const { workspace } = await c.org1.workspaces.create({ name: "Offers" });
		const offer = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Offer",
			content: {
				kind: "document",
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{ type: "text", text: "For {{Cust" },
								{ type: "text", text: "omer}}", marks: [{ type: "bold" }] },
								{ type: "text", text: " on {{Offer date|date}}" },
							],
						},
					],
				},
				appearance: {
					typeface: "sans",
					wide: false,
					look: {
						letterhead: "Lindenhof Gardens Ltd",
						logo: { src: png, width: 120, position: "left" },
					},
				},
			},
		});
		const keep = async (savedAs: "look" | "template") =>
			(
				await c.org1.outputs.duplicate({
					outputId: offer.output.id,
					title: `Our ${savedAs}`,
					savedAs,
				})
			).output;
		const look = await keep("look");
		const template = await keep("template");
		const list = (savedAs: "look" | "template") =>
			c.org1.outputs.list({ workspaceId: workspace.id, savedAs });
		expect((await list("look")).saved).toEqual([
			{ id: look.id, title: "Our look", savedAs: "look", fields: [] },
		]);
		expect((await list("template")).saved).toEqual([
			{
				id: template.id,
				title: "Our template",
				savedAs: "template",
				fields: [
					{ name: "Customer", kind: "text" },
					{ name: "Offer date", kind: "date" },
				],
			},
		]);

		const made = await c.org1.outputs.duplicate({
			outputId: template.id,
			title: "Offer for Example Ltd",
			fields: { customer: "Example Ltd" },
		});
		expect(made.output.savedAs ?? null).toBeNull();
		const text = JSON.stringify(made.revision.content);
		expect(text).toContain("Example Ltd");
		expect(text).toContain("{{Offer date|date}}");
		expect(text).not.toContain("omer}}");
		expect(made.openFields).toEqual(["Offer date"]);

		// A value for a field the template does not have must not get lost.
		await expect(
			c.org1.outputs.duplicate({
				outputId: template.id,
				title: "Offer for Example Ltd",
				fields: { Customer: "Example Ltd", Date: "1 May 2027" },
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining(
				"no field named Date. Its fields are: Customer, Offer date",
			),
		});

		// A letter in the look has its own copy of the logo and none of the text.
		const letter = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Letter",
			content: "Dear Sam",
			lookOutputId: look.id,
		});
		const { content } = await current(c.org1, letter.output.id);
		if (content.kind !== "document") throw new Error("Expected a document");
		const logo = content.appearance?.look?.logo?.src;
		expect(logo).toMatch(/^tedix-asset:/);
		expect(content.appearance?.look?.letterhead).toBe("Lindenhof Gardens Ltd");
		expect(JSON.stringify(content.richText)).not.toContain("Customer");
		expect(
			(await c.org1.outputs.image({ outputId: letter.output.id, url: logo! }))
				.dataUrl,
		).toBe(png);

		// A look stays inside its workspace.
		const { workspace: other } = await c.org1.workspaces.create({
			name: "Other",
		});
		await expect(
			c.org1.outputs.create({
				workspaceId: other.id,
				kind: "document",
				title: "Letter",
				content: "Dear Sam",
				lookOutputId: look.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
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

	it("lets a connected agent build five branded slides, revise overflow, and keep a real Sheet chart", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const logoSrc = `data:image/svg+xml;base64,${Buffer.from(
			`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="16"><desc>${"Studio ".repeat(280)}</desc><rect width="40" height="16"/></svg>`,
		).toString("base64")}`;
		const { output: look } = await c.org1.outputs.create({
			workspaceId,
			kind: "presentation",
			title: "Studio look",
			content: {
				kind: "presentation",
				slides: [],
				deck: {
					activeSlideId: "empty",
					slides: [],
					theme: { background: "#edf4fa", footer: "Studio" },
					logo: { src: logoSrc },
					layouts: [
						{
							id: "headline-evidence",
							name: "Headline and evidence",
							placeholders: [
								{
									id: "headline",
									type: "title",
									x: 80,
									y: 50,
									width: 960,
									height: 56,
									text: "State the conclusion",
									style: { fontSize: 32 },
								},
								{
									id: "evidence",
									type: "text",
									x: 80,
									y: 160,
									width: 290,
									height: 42,
									text: "Explain the evidence",
									style: { fontSize: 20 },
								},
							],
						},
					],
				},
			},
		});
		const agent = c.machineAgent.outputs;
		const deck = await agent.create({
			workspaceId,
			kind: "presentation",
			title: "Quarterly review",
		});
		const listed = await agent.list({ workspaceId, presentationLooks: true });
		expect(listed.looks).toEqual([
			{
				id: look.id,
				title: "Studio look",
				layouts: [
					{
						id: "headline-evidence",
						name: "Headline and evidence",
						placeholders: [
							{
								id: "headline",
								type: "title",
								prompt: "State the conclusion",
								width: 960,
								height: 56,
							},
							{
								id: "evidence",
								type: "text",
								prompt: "Explain the evidence",
								width: 290,
								height: 42,
							},
						],
					},
				],
			},
		]);

		const sheet = workbookFromProjection({
			kind: "sheet",
			columns: ["Quarter", "Sales"],
			rows: [
				["Q1", 12],
				["Q2", 18],
			],
		});
		const tab = sheet.sheets[0]!;
		const { output: source } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Sales",
			content: {
				kind: "sheet",
				columns: [],
				rows: [],
				workbook: {
					...sheet,
					sheets: [
						{
							...tab,
							charts: [
								{
									id: "sales",
									type: "column",
									range: "A1:B2",
									seriesNames: ["Sales"],
									title: "Quarterly sales",
								},
							],
						},
					],
				},
			},
		});
		const { sheetChart } = await agent.get({
			outputId: source.id,
			sheetTabId: tab.id,
			sheetChartId: "sales",
		});
		if (!sheetChart) throw new Error("Expected the saved Sheet chart");

		const makeSlide = (title: string, evidence: string) => ({
			layoutId: "headline-evidence",
			title,
			notes: `Discuss ${title.toLowerCase()} with the team.`,
			placeholderText: [{ id: "evidence", text: evidence }],
		});
		const slides = [
			makeSlide("Sales grew", "Two quarters of growth."),
			{
				...makeSlide("Q2 led", "Sales reached 18."),
				canvas: {
					elements: [
						{
							id: "sales-chart",
							type: "svg" as const,
							x: 360,
							y: 180,
							width: 680,
							height: 330,
							...sheetChart,
							props: {
								sheetChart: {
									outputId: source.id,
									sheetId: tab.id,
									chartId: "sales",
								},
							},
						},
					],
				},
			},
			makeSlide(
				"Demand held up",
				"Demand stayed steady through the quarter. ".repeat(10),
			),
			makeSlide("Retention improved", "More customers renewed."),
			makeSlide("Focus on renewals", "Follow up next month."),
		];
		const { workspace: another } = await c.org1.workspaces.create({
			name: "Another workspace",
		});
		const outside = await agent.create({
			workspaceId: another.id,
			kind: "presentation",
			title: "Outside the brand workspace",
		});
		await expect(
			agent.patchSlides({
				outputId: outside.output.id,
				lookOutputId: look.id,
				ops: [{ op: "insert", index: 0, slide: slides[0]! }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const saved = await agent.patchSlides({
			outputId: deck.output.id,
			expectedRevision: deck.revision.revision,
			lookOutputId: look.id,
			ops: slides.map((slide, index) => ({ op: "insert", index, slide })),
		});
		expect(saved.layoutWarnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					slide: 2,
					placeholderId: "evidence",
					kind: "overlap",
					overlapsWith: "sales-chart",
				}),
				expect.objectContaining({
					slide: 3,
					placeholderId: "evidence",
					kind: "text_overflow",
				}),
			]),
		);
		await expect(
			agent.patchSlides({
				outputId: deck.output.id,
				expectedRevision: saved.revision.revision,
				ops: [
					{
						op: "replace",
						index: 2,
						slide: {
							...slides[2]!,
							placeholderText: [{ id: "typo", text: "Lost text" }],
						},
					},
				],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const corrected = await agent.patchSlides({
			outputId: deck.output.id,
			expectedRevision: saved.revision.revision,
			ops: [
				{
					op: "replace",
					index: 1,
					slide: {
						...slides[1]!,
						canvas: {
							elements: [{ ...slides[1]!.canvas!.elements[0]!, x: 410 }],
						},
					},
				},
				{
					op: "replace",
					index: 2,
					slide: makeSlide("Demand held up", "Demand stayed steady."),
				},
			],
		});
		expect(corrected.layoutWarnings).toEqual([]);
		const { currentRevision } = await agent.get({ outputId: deck.output.id });
		const content = currentRevision.content;
		if (content.kind !== "presentation" || !content.deck)
			throw new Error("Expected the saved deck");
		expect(content.deck.theme).toMatchObject({
			background: "#edf4fa",
			footer: "Studio",
		});
		const logo = content.deck.logo?.src;
		await expect(
			c.org1.outputs.image({
				workspaceId,
				outputId: deck.output.id,
				url: logo!,
			}),
		).resolves.toMatchObject({ dataUrl: logoSrc });
		expect(content.deck.slides).toHaveLength(5);
		for (const [index, slide] of content.deck.slides.entries())
			expect(slide).toMatchObject({
				background: "#edf4fa",
				layoutId: "headline-evidence",
				notes: slides[index]!.notes,
				elements: expect.arrayContaining([
					expect.objectContaining({
						placeholderId: "headline",
						x: 80,
						type: "title",
						text: slides[index]!.title,
					}),
					expect.objectContaining({
						placeholderId: "evidence",
						x: 80,
						y: 160,
						type: "text",
					}),
				]),
			});
		expect(
			content.deck.slides[1]?.elements.find(({ id }) => id === "sales-chart"),
		).toMatchObject({
			type: "svg",
			text: "Quarterly sales",
			props: {
				sheetChart: { outputId: source.id, sheetId: tab.id, chartId: "sales" },
			},
		});
	});
});

describe("collaboration proposals", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
	});

	async function proposalFixture(text?: string) {
		const { workspace } = await c.org1.workspaces.create({
			name: "Canvas room",
		});
		const { output, revision } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Launch brief",
		});
		const draft = {
			workspaceId: workspace.id,
			documentType: "output" as const,
			documentId: output.id,
			sourceKind: "agent_session" as const,
			sourceId: "codex:session-1",
			content: {
				kind: "document" as const,
				blocks: text ? [{ type: "paragraph" as const, text }] : [],
			},
		};
		const { proposal } = await c.machineAgent.collaboration.create(draft);
		return { output, revision, draft, proposal };
	}

	it("keeps streaming previews non-canonical until a separate accepted merge", async () => {
		const { output, revision, draft, proposal } =
			await proposalFixture("first preview");
		await expect(
			c.machine.collaboration.create({
				...draft,
				sourceKind: "chat",
				sourceId: "caller-asserted-chat",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(proposal).toMatchObject({
			baseRevisionId: revision.id,
			createdByKind: "external_agent",
		});
		const otherProducer = workspaceClient({
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				externalAgentSessionId: "codex:other-session",
				externalAgentPrincipalId: "external-agent-2",
			},
		});
		await expect(
			otherProducer.collaboration.updatePreview({
				proposalId: proposal.id,
				expectedSequence: 0,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await c.machineAgent.collaboration.updatePreview({
			proposalId: proposal.id,
			expectedSequence: 0,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "final preview" }],
			},
		});
		await expect(
			c.machineAgent.collaboration.updatePreview({
				proposalId: proposal.id,
				expectedSequence: 0,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		await c.org1.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 1,
			rationale: "Human reviewed the final streamed preview",
			evidenceRefs: ["canvas://review/session-1"],
		});
		expect((await current(c.org1, output.id)).revision).toBe(1);
		const merged = await c.org1.collaboration.merge({
			proposalId: proposal.id,
			expectedSequence: 1,
			rationale: "Approved for the immutable history",
			evidenceRefs: ["canvas://review/session-1"],
		});
		expect(merged).toMatchObject({
			proposal: { status: "merged", resultRevision: 2 },
			revision: { revision: 2 },
		});
		await expect(
			c.org1.collaboration.reject({
				proposalId: proposal.id,
				expectedSequence: 1,
				rationale: "Too late to reject",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			c.org1.collaboration.get({ proposalId: proposal.id }),
		).resolves.toEqual({ proposal: merged.proposal });
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("audits rejection without changing the canonical revision and enforces tenant scope", async () => {
		const { output, proposal } = await proposalFixture();
		await c.org1.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Initial review approved the preview",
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
		const { output, proposal } = await proposalFixture("agent edit");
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
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
	});

	it("preserves rich writing across ordered document edits and rejects invalid saves", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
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
			workspaceId,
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
		const notices: { room: string; notice: unknown }[] = [];
		const getByName = (room: string) => ({
			fetch: async (request: Request) => {
				notices.push({ room, notice: await request.json() });
				return new Response(null, { status: 204 });
			},
		});
		const binding = workerEnv.APP_DRAFT_ROOM;
		workerEnv.APP_DRAFT_ROOM = { getByName } as unknown as typeof binding;
		const warn = vi.spyOn(console, "warn");
		const waitUntil = vi.fn();
		const client = workspaceClient({
			context: {
				...userContext({ env: c.env, organizationId: "org-1" }),
				waitUntil,
			},
		});
		const patched = await client.outputs
			.patchDocument({
				outputId: output.id,
				expectedRevision: 1,
				ops: [
					{
						op: "replace",
						index: 0,
						block: { type: "paragraph", text: "Updated **body**." },
					},
					{ op: "delete", index: 2 },
					{
						op: "insert",
						index: 2,
						block: { type: "quote", text: "Ship it." },
					},
				],
			})
			.finally(() => {
				workerEnv.APP_DRAFT_ROOM = binding;
				expect(
					warn.mock.calls.some(([entry]) => entry?.event === "notice.failed"),
				).toBe(false);
				warn.mockRestore();
			});
		expect(waitUntil).not.toHaveBeenCalled();
		// One save tells two rooms: everyone in the workspace, and the people
		// editing just this document, who may have no access to the workspace.
		const notice = {
			outputId: output.id,
			revisionId: patched.revision.id,
			revision: 2,
		};
		const scope = { tenantSlug: "example", workspaceId };
		expect(notices).toHaveLength(2);
		expect(notices).toEqual(
			expect.arrayContaining([
				{ room: workspaceRoomName(scope), notice },
				{
					room: documentRoomName({ ...scope, outputId: output.id }),
					notice,
				},
			]),
		);
		await expect(
			c.org1.outputs.patchDocument({
				outputId: output.id,
				ops: [{ op: "delete", index: 3 }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const { output: sheet } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Not a document",
		});
		await expect(
			c.org1.outputs.patchDocument({
				outputId: sheet.id,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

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

		await expect(
			c.org2.outputs.patchDocument({
				outputId: output.id,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await current(c.org1, output.id)).toMatchObject({
			id: patched.revision.id,
			revision: 2,
			content: {
				blocks: [
					{ type: "paragraph", text: "Updated **body**." },
					{ type: "paragraph", text: "**Keep the formatting**" },
					{ type: "quote", text: "Ship it." },
				],
				richText: {
					content: [
						{
							type: "paragraph",
							content: expect.arrayContaining([
								{ type: "text", text: "body", marks: [{ type: "bold" }] },
							]),
						},
						untouched,
						expect.any(Object),
					],
				},
			},
		});
	});

	it("changes just a document's page orientation through the document patch operation", async () => {
		const { output, revision } = await c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind: "document",
			title: "Wide tables",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "**Keep this text**" }],
				appearance: {
					typeface: "sans",
					wide: false,
					look: { letterhead: "7 Dock Road" },
				},
			},
		});
		await c.org1.outputs.patchDocument({
			outputId: output.id,
			expectedRevision: revision.revision,
			orientation: "landscape",
		});
		expect((await current(c.org1, output.id)).content).toMatchObject({
			...revision.content,
			appearance: {
				typeface: "sans",
				wide: false,
				look: { letterhead: "7 Dock Road", orientation: "landscape" },
			},
		});
	});

	it("keeps a large sheet's cell saves, history, restore and CSV export", async () => {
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
			title: "Large sheet",
			content,
		});
		expect((await current(c.org1, output.id)).content).toMatchObject(content);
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
		const search = () =>
			c.org1.outputs.library({ search: "Edited", status: "active" });
		expect((await search()).items).toMatchObject([
			{ output: { id: output.id }, cellLocation: "0:74:0" },
		]);
		expect((await search()).items[0]?.cellLocation).toBe("0:74:0");
		const [indexed] = await c.env.db
			.select({ cells: workspaceOutputIndex.sheetCells })
			.from(workspaceOutputIndex)
			.where(eq(workspaceOutputIndex.revisionId, saved.revision.id));
		expect(indexed?.cells).toContainEqual(["edited", 0, 74, 0]);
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
		const history = (revision: number) =>
			c.org1.outputs.history({ outputId: output.id, revision });
		expect((await history(1)).revisions).toMatchObject([{ content }]);
		const projected = await c.org1.outputs.history({
			outputId: output.id,
			cell: { sheetId: "sheet-1", row: 74, column: 0 },
		});
		expect(projected.revisions).toMatchObject([
			{ revision: 2, cell: { value: "Edited", formula: false } },
			{ revision: 1, cell: { value: "Row 74", formula: false } },
		]);
		expect(
			projected.revisions.every(({ content }) => content === undefined),
		).toBe(true);
		await c.org1.outputs.revise({
			outputId: output.id,
			expectedRevision: 2,
			content,
		});
		expect((await search()).items).toEqual([]);
		expect((await history(2)).revisions).toMatchObject([
			{
				content: {
					rows: expect.arrayContaining([["Edited", content.rows[74]![1]]]),
				},
			},
		]);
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
		const original = () =>
			c.org1.outputs.library({ search: "Row 74", status: "active" });
		expect((await original()).items[0]?.cellLocation).toBe("0:74:0");
		await c.org1.outputs.archive({ outputId: output.id });
		expect((await original()).items).toEqual([]);
	});

	it("previews and restores a sheet range through workspace agent and named tedi authority", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const tediId = crypto.randomUUID();
		await c.env.db.insert(tedis).values({
			id: tediId,
			organizationId: "org-1",
			name: "Harbour assistant",
			slug: "harbour-assistant",
			runtimeProfileId: "fixture-runtime",
			status: "active",
		});
		await c.env.db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			kind: "tedi",
			targetUserId: tediId,
			edgeKey: `tedi:${tediId}`,
			sharerUserId: "user-1",
			role: "build",
		});
		const namedTedi = workspaceClient({
			context: {
				...apiKeyContext({ env: c.env, organizationId: "org-1" }),
				authType: "tedi",
				tediId,
				tediScopes: ["apps:read", "apps:write"],
			},
		});
		const workspaceAgent = workspaceClient({
			context: {
				...userContext({ env: c.env, organizationId: "org-1" }),
				workspaceFileSourceId: workspaceId,
				workspaceAgentTurnId: "fixture-turn",
			},
		});
		for (const actor of [workspaceAgent, namedTedi]) {
			const { output, revision } = await c.org1.outputs.create({
				workspaceId,
				kind: "sheet",
				title: "Harbour stock",
				content: {
					kind: "sheet",
					columns: ["Count", "Note"],
					rows: [
						[6, "Before"],
						[8, null],
					],
				},
			});
			if (revision.content.kind !== "sheet")
				throw new Error("Expected a sheet");
			const outputId = output.id;
			const restoreFrom = {
				revision: revision.revision,
				range: {
					sheetId: revision.content.workbook.activeSheetId,
					rowStart: 0,
					rowEnd: 1,
					columnStart: 0,
					columnEnd: 0,
				},
			};
			await c.org1.outputs.setSheetRange({
				outputId,
				startRow: 0,
				startColumn: 0,
				cells: [[27], [28]],
			});
			const preview = () =>
				actor.outputs.history({ outputId, previewSheetRestore: restoreFrom });
			const first = (await preview()).sheetRestore!;
			expect(first.cells).toEqual([
				{
					row: 0,
					column: 0,
					currentInput: "27",
					currentValue: 27,
					restoredValue: 6,
				},
				{
					row: 1,
					column: 0,
					currentInput: "28",
					currentValue: 28,
					restoredValue: 8,
				},
			]);
			const restore = (expectedRevision: number) =>
				actor.outputs.setSheetRange({
					outputId,
					startRow: 0,
					startColumn: 0,
					cells: [],
					restoreFrom,
					expectedRevision,
				});
			const later = await c.org1.outputs.setSheetRange({
				outputId,
				startRow: 0,
				startColumn: 1,
				cells: [["Later note"]],
			});
			await expect(restore(first.expectedRevision)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect((await current(c.org1, outputId)).id).toBe(later.revision.id);
			const updated = (await preview()).sheetRestore!;
			expect(updated.cells).toEqual(first.cells);
			const result = await restore(updated.expectedRevision);
			expect(result.revision).toMatchObject({
				revision: updated.expectedRevision + 1,
				note: "Restored A1:A2 from version 1",
				content: {
					rows: [
						[6, "Later note"],
						[8, null],
					],
				},
			});
			expect(await current(c.org1, outputId)).toMatchObject({
				id: result.revision.id,
			});
		}
	});

	it("finds the recalculated formula value after saving a sheet range", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const projection = {
			kind: "sheet" as const,
			columns: ["A", "B"],
			rows: [[500, 1000]],
		};
		const workbook = workbookFromProjection(projection);
		workbook.sheets[0]!.rows[0]![1] = { input: "=A1*2", value: 1000 };
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Calculated sheet",
			content: { ...projection, workbook },
		});
		const search = (text: string, scope?: string) =>
			c.org1.outputs.library({
				workspaceId: scope,
				search: text,
				status: "active",
			});
		expect((await search("1000")).items[0]?.cellLocation).toBe("0:0:1");

		await c.org1.outputs.setSheetRange({
			outputId: output.id,
			startRow: 0,
			startColumn: 0,
			cells: [[633]],
			expectedRevision: 1,
		});

		for (const scope of [workspaceId, undefined]) {
			expect((await search("1266", scope)).items).toMatchObject([
				{ output: { id: output.id }, cellLocation: "0:0:1" },
			]);
			expect((await search("1000", scope)).items).toEqual([]);
		}
	});

	it("keeps sheet and document matches when a recalculated date is out of range", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const projection = {
			kind: "sheet" as const,
			columns: ["A", "B", "C"],
			rows: [[45000, 45000, "Lighthouse"]],
		};
		const workbook = workbookFromProjection(projection);
		workbook.sheets[0]!.rows[0]![1] = {
			input: "=A1",
			value: 45000,
			format: { numberFormat: "date" },
		};
		const { output } = await c.org1.outputs.create({
			workspaceId,
			kind: "sheet",
			title: "Dates",
			content: { ...projection, workbook },
		});
		const doc = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Notes",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Lighthouse" }],
			},
		});
		await c.org1.outputs.setSheetRange({
			outputId: output.id,
			startRow: 0,
			startColumn: 0,
			cells: [[1798525000000]],
			expectedRevision: 1,
		});
		for (const scope of [workspaceId, undefined]) {
			const { items } = await c.org1.outputs.library({
				workspaceId: scope,
				search: "Lighthouse",
				status: "active",
			});
			expect(items).toContainEqual(
				expect.objectContaining({
					output: expect.objectContaining({ id: output.id }),
					cellLocation: "0:0:2",
				}),
			);
			expect(items.map((item) => item.output.id)).toContain(doc.output.id);
		}
		const errors = await c.org1.outputs.library({
			search: "#NUM!",
			status: "active",
		});
		expect(errors.items[0]?.cellLocation).toBe("0:0:1");
	});

	it("extends a sheet rectangle without losing formatting and rejects invalid saves", async () => {
		const workspaceId = await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			workspaceId,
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
		const { output: doc } = await c.org1.outputs.create({
			workspaceId,
			kind: "document",
			title: "Not a sheet",
		});
		// Columns are editor-added, rows stop at the 50,000-row cap, and only a
		// sheet takes a range.
		for (const [outputId, startRow, startColumn] of [
			[output.id, 0, 3],
			[output.id, 50_000, 0],
			[doc.id, 0, 0],
		] as const)
			await expect(
				c.org1.outputs.setSheetRange({
					outputId,
					startRow,
					startColumn,
					cells: [["x"]],
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });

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
		const revision = await current(c.org1, output.id);
		expect(revision.id).toBe(saved.revision.id);
		const content = revision.content;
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
});

describe("output export", () => {
	const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

	async function exportEnv(overrides: {
		pdfBytes?: Uint8Array;
		pngBytes?: Uint8Array;
		withBrowser?: boolean;
		browserStatus?: number;
	}) {
		const env = await createEnv();
		const calls: Array<{ action: string; payload: Record<string, unknown> }> =
			[];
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
		type ExportMetadata = Pick<R2PutOptions, "httpMetadata" | "customMetadata">;
		const files = new Map<
			string,
			{ bytes: Uint8Array; metadata?: ExportMetadata }
		>();
		(env as Record<string, unknown>).R2_BUCKET = {
			put: async (
				key: string,
				bytes: Uint8Array,
				metadata?: ExportMetadata,
			) => {
				files.set(key, { bytes, metadata });
				return { key };
			},
		};
		const context = userContext({ env, organizationId: "org-1" });
		const client = workspaceClient({ context });
		return { env, client, context, calls, files };
	}

	it("keeps clean and tracked Word exports separate for the same saved revision", async () => {
		const { env, client, files } = await exportEnv({ withBrowser: false });
		const document = (text: string) => ({
			kind: "document" as const,
			blocks: [{ type: "paragraph" as const, text }],
			richText: {
				type: "doc" as const,
				content: [{ type: "paragraph", content: [{ type: "text", text }] }],
			},
		});
		const content = withTextSuggested(
			document("Dear customer"),
			document("Dear customer INTERNAL"),
			{ by: "reviewer", name: "Review Person", at: "2026-01-01T00:00:00Z" },
		)!;
		const workspaceId = await homeWorkspaceId(env);
		const { output, revision } = await client.outputs.create({
			workspaceId,
			kind: "document",
			title: "Letter",
			content,
		});
		const request = {
			outputId: output.id,
			format: "docx" as const,
			expectedRevision: revision.revision,
		};
		const clean = await client.outputs.export({
			...request,
			includeSuggestions: false,
		});
		const tracked = await client.outputs.export({
			...request,
			includeSuggestions: true,
		});
		expect(clean.suggestionsExcluded).toBe(true);
		expect(tracked.key).not.toBe(clean.key);
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		await expect(
			withCoreStore(env, () =>
				workspaceFileAction(env, {
					organizationId: "org-1",
					workspaceId,
					userId: "user-1",
					phase: "apply",
					turnId: "fixture-turn",
					action: {
						kind: "output",
						method: "export",
						id: output.id,
						format: "docx",
						includeSuggestions: false,
					},
				}),
			),
		).resolves.toMatchObject({
			download: `/api${new URL(clean.url).pathname}`,
		});
		expect(
			parseExportFilename(new URL(clean.url).pathname.split("/").at(-1)!),
		).toMatchObject({ revision: String(revision.revision), extension: "docx" });
		const cleanParts = unzipSync(files.get(clean.key)!.bytes);
		expect(strFromU8(cleanParts["word/document.xml"]!)).toContain(
			"Dear customer",
		);
		for (const bytes of Object.values(cleanParts)) {
			const part = strFromU8(bytes);
			expect(part).not.toMatch(/INTERNAL|Review Person|<w:ins\b|<w:del\b/);
		}
		const trackedXml = strFromU8(
			unzipSync(files.get(tracked.key)!.bytes)["word/document.xml"]!,
		);
		expect(trackedXml).toMatch(
			/<w:ins\b[^>]*w:author="Review Person"[^>]*>.*INTERNAL/,
		);
	});

	it("exports a PDF only from the current workspace and revision", async () => {
		const { env, client, calls, files } = await exportEnv({});
		const { workspace: from } = await client.workspaces.create({
			name: "Drafts",
		});
		const { workspace: to } = await client.workspaces.create({
			name: "Launch",
		});
		const { output, revision } = await client.outputs.create({
			workspaceId: from.id,
			kind: "document",
			title: "Moved brief",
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
		const otherTenant = workspaceClient({
			context: userContext({ env, organizationId: "org-2" }),
		});
		await expect(
			otherTenant.outputs.export({ outputId: output.id, format: "pdf" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(calls).toHaveLength(0);
		expect(files.size).toBe(0);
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
		expect(calls[0]?.payload.html).toContain("Saved revision");
		expect(files.get(exported.key)).toMatchObject({
			metadata: {
				httpMetadata: { contentType: "application/pdf" },
				customMetadata: {
					organizationId: "org-1",
					outputId: output.id,
					revision: "1",
				},
			},
		});
	});
	it("renders only readable workspace photos and does not store the PDF as a shared export", async () => {
		const { env, client, calls, files } = await exportEnv({});
		const workspaceId = await homeWorkspaceId(env);
		const organizationId = "org-1";
		const photos = [
			"Loading ramp.jpg",
			"Exit sign.jpg",
			"Meter panel.jpg",
			"Roof access.jpg",
		];
		const resources = photos.map((name) => ({
			id: crypto.randomUUID(),
			organizationId,
			workspaceId,
			name,
			providerId: "tedix",
			connectionScope: "tenant" as const,
			resourceType: "file",
			createdByKind: "user" as const,
			createdById: "user-1",
		}));
		const objects = new Map<string, object>();
		for (const [index, resource] of resources.entries()) {
			const bytes = new Uint8Array([255, 216, 255, index]);
			const key = workspaceFileKey(organizationId, workspaceId, resource.id);
			objects.set(`${key}.json`, {
				json: async () => ({
					organizationId,
					workspaceId,
					resourceId: resource.id,
					filename: index === 3 ? "Private source name.jpg" : resource.name,
					mimeType: "image/jpeg",
					mimeValidated: true,
					size: bytes.byteLength,
					createdByKind: "user",
					createdById: "user-1",
					createdAt: "2026-12-30T00:00:00Z",
					expiresAt: "2026-12-31T00:00:00Z",
				}),
			});
			objects.set(key, {
				size: bytes.byteLength,
				arrayBuffer: async () => bytes.buffer,
			});
		}
		await env.db.insert(osWorkspaceResources).values(
			resources.map((resource) => ({
				...resource,
				providerResourceId: resource.id,
				status: resource === resources[3] ? "removed" : "active",
			})),
		);
		const readObject = vi.fn(async (key: string) => objects.get(key) ?? null);
		Object.assign(env.SKILL_ARTIFACTS, { get: readObject });
		const { output, revision } = await client.outputs.create({
			workspaceId,
			kind: "document",
			title: "Fictional site visit",
			content: {
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						...resources.flatMap(({ id, name }, index) => [
							{
								type: "paragraph",
								content: [
									{
										type: "text",
										text: `Finding ${index + 1}: ${name.split(".")[0]} inspected.`,
									},
								],
							},
							{
								type: "workspaceFile",
								attrs: {
									workspaceId,
									resourceId: id,
									...(index === 3 ? { name } : {}),
								},
							},
						]),
						{
							type: "image",
							attrs: {
								src: "data:image/png;base64,iVBORw0KGgo=",
								alt: "Inline image",
							},
						},
					],
				},
			},
		});
		const exported = await client.outputs.export({
			outputId: output.id,
			format: "pdf",
			expectedWorkspaceId: workspaceId,
			expectedRevision: revision.revision,
		});
		expect(exported).toMatchObject({
			key: "",
			url: "",
			inline: { mimeType: "application/pdf", base64: "AQID" },
		});
		expect(files.size).toBe(0);
		const html = String(calls[0]?.payload.html);
		for (const name of photos.slice(0, 3)) {
			expect(html).toContain(
				`${name.split(".")[0]} inspected.</p><figure class="doc-workspace-photo">`,
			);
			expect(html).toContain(`<figcaption>${name}</figcaption>`);
		}
		expect(html.match(/<img /g)).toHaveLength(4);
		expect(html).toContain('alt="Inline image"');
		expect(html).toContain("Roof access.jpg — preview unavailable");
		expect(html).not.toContain("Private source name");
		expect(readObject).not.toHaveBeenCalledWith(
			workspaceFileKey(organizationId, workspaceId, resources[3]!.id),
		);
	});

	it("keeps speaker notes out of renders", async () => {
		const { env, client, calls, files } = await exportEnv({});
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
		expect(files.get(png.key)?.metadata?.httpMetadata).toMatchObject({
			contentType: "image/png",
		});
	});

	it.each([
		["pdf without Browser Rendering", "pdf", { withBrowser: false }, 503],
		["pdf with an upstream error", "pdf", { browserStatus: 429 }, 502],
		["empty PDF", "pdf", { pdfBytes: new Uint8Array() }, 502],
		["unusable PNG", "png", { pngBytes: new Uint8Array([1, 2, 3]) }, 502],
	] as const)(
		"returns the expected status for %s",
		async (_, format, rendering, status) => {
			const { env, client, context, files } = await exportEnv(rendering);
			const { output } = await client.outputs.create({
				workspaceId: await homeWorkspaceId(env),
				kind: "document",
				title: "Export failure",
				content: "Saved revision",
			});

			const handler = new RPCHandler(osWorkspacesContractRouter);
			const { response } = await withCoreStore(env, () =>
				handler.handle(
					new Request("https://api.tedix.test/rpc/outputs/export", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ json: { outputId: output.id, format } }),
					}),
					{ prefix: "/rpc", context },
				),
			);

			expect(response?.status).toBe(status);
			expect(files.size).toBe(0);
		},
	);

	it("exports stored richText as Markdown and HTML without Browser Rendering", async () => {
		const { env, client, files } = await exportEnv({ withBrowser: false });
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
			expect(new TextDecoder().decode(files.get(result.key)!.bytes)).toContain(
				format === "markdown"
					? "## **Current**"
					: "<h2><strong>Current</strong></h2>",
			);
		}
	});

	it("returns a CSV or an all-sheet ZIP under the existing export response", async () => {
		const { env, client, files } = await exportEnv({ withBrowser: false });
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
		expect(Object.keys(unzipSync(files.get(zipped.key)!.bytes))).toEqual([
			"1-a.csv",
			"2-b.csv",
		]);
		const tab = await client.outputs.export({
			outputId: multi.id,
			format: "csv",
			sheetId: "b",
		});
		expect(tab.url).toMatch(/rev-1-tab-2.csv$/);
		expect(new TextDecoder().decode(files.get(tab.key)!.bytes)).toBe(
			"Value\r\n2\r\n",
		);
		await expect(
			client.outputs.export({
				outputId: multi.id,
				format: "csv",
				sheetId: "missing",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("output linked images", () => {
	const LINK = "https://example.org/visual.png";
	const BACKGROUND = "https://example.org/cover.png";
	let c: Awaited<ReturnType<typeof clients>>;
	let fetcher: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		c = await clients();
		fetcher = vi.fn(
			async () =>
				new Response("raster", { headers: { "content-type": "image/png" } }),
		);
		vi.stubGlobal("fetch", fetcher);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function deck(element: Record<string, unknown>, workspaceId?: string) {
		workspaceId ??= await homeWorkspaceId(c.env);
		const { output } = await c.org1.outputs.create({
			kind: "presentation",
			title: "Linked images",
			workspaceId,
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
							elements: [
								{
									id: "artwork",
									x: 0,
									y: 0,
									width: 100,
									height: 100,
									style: {},
									...element,
								},
							],
						},
					],
				},
			} as never,
		});
		return { workspaceId, outputId: output.id };
	}

	it("fetches only linked artwork in the caller's readable file", async () => {
		const target = await deck({ type: "image", src: LINK });
		await expect(
			c.org1.outputs.image({ ...target, url: "https://example.org/other.png" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A text element's src is not an image source.
		const { workspace } = await c.org1.workspaces.create({
			name: "Other deck",
		});
		const text = await deck(
			{ type: "text", text: "Hello", src: LINK },
			workspace.id,
		);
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
		fetcher.mockResolvedValueOnce(new Response("down", { status: 500 }));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			c.org1.outputs.image({ ...target, url: LINK }),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		const fetchWarnings = warn.mock.calls.filter(
			([message]) => message === "Linked output image fetch failed",
		);
		expect(fetchWarnings).toEqual([
			[
				"Linked output image fetch failed",
				{ exception: expect.objectContaining({ type: "Error" }) },
			],
		]);
		warn.mockRestore();
	});

	const EMBEDDED = `data:image/png;base64,${"QUJD".repeat(800)}`;

	it("stores embedded artwork by reference and preserves the copy after deletion", async () => {
		const target = await deck({ type: "image", src: EMBEDDED });
		const currentRevision = await current(c.org1, target.outputId);
		const reference = (
			currentRevision.content as {
				deck: { slides: Array<{ elements: Array<{ src: string }> }> };
			}
		).deck.slides[0]!.elements[0]!.src;
		expect(reference).toMatch(/^tedix-asset:/);
		await expect(
			c.org1.outputs.image({ outputId: target.outputId, url: reference }),
		).resolves.toEqual({ dataUrl: EMBEDDED });
		await expect(
			c.org2.outputs.image({ ...target, url: reference }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// Saving the references back is the same file, not a new image.
		await c.org1.outputs.revise({
			outputId: target.outputId,
			content: currentRevision.content,
			expectedRevision: 1,
		});
		const copy = await c.org1.outputs.duplicate({ outputId: target.outputId });
		const { readOutputAsset } = await import("../../services/os-output-assets");
		await c.org1.outputs.archive({ outputId: target.outputId });
		await c.org1.outputs.delete({ outputId: target.outputId });
		// The deleted file's storage is empty and the copy still has the bytes.
		expect(
			await readOutputAsset(
				{
					organizationId: "org-1",
					outputId: target.outputId,
				},
				reference,
			),
		).toBeNull();
		await expect(
			c.org1.outputs.image({ outputId: copy.output.id, url: reference }),
		).resolves.toEqual({ dataUrl: EMBEDDED });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("rejects new image uploads at the file cap without writing and accepts repeats", async () => {
		const { OS_OUTPUT_MAX_IMAGES } =
			await import("@tedix/api-contract/utils/os-output-assets");
		const { outputAssetKey } =
			await import("@tedix/api-contract/utils/os-output-assets");
		const target = await deck({ type: "text", text: "Nearly full" });
		const scope = { organizationId: "org-1", outputId: target.outputId };
		const bucket = workerEnv.R2_BUCKET;
		// A file that predates the quota already holds all but one of its images.
		for (let index = 0; index < OS_OUTPUT_MAX_IMAGES - 1; index++) {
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
		const target = await deck({ type: "text", text: "Soon a picture" });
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
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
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

	it("merges disjoint slide edits, rejects overlap and returns catch-up changes", async () => {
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
		expect(second.mergedWith).toBe(first.revision.revision);
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 1,
				patch: text("s1", "a", "Overlapping edit"),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: {
				expectedRevision: 1,
				currentRevision: 3,
				parts: ["/deck/slides/s1/elements/a/text"],
			},
		});
		expect(await texts(output.id)).toEqual(["First", "Second", "C"]);
		// What the second person lacks is the first person's change, no more.
		expect(second.catchUp).toEqual(text("s1", "a", "First"));
		const changes = await c.org1.outputs.changes({
			outputId: output.id,
			sinceRevision: 1,
		});
		expect(changes.revision).toMatchObject({
			id: second.revision.id,
			revision: 3,
			createdByKind: "user",
			byAgent: false,
		});
		expect(changes.content).toBeUndefined();
		expect(changes.patch).toEqual({
			kind: "presentation",
			ops: [...text("s1", "a", "First").ops, ...text("s1", "b", "Second").ops],
		});
		// A save on the person's behalf still needs to be identified as an agent edit.
		await c.outputDb
			.update(osOutputRevisions)
			.set({ agentTurnId: "turn-fixture" })
			.where(eq(osOutputRevisions.id, second.revision.id));
		expect(
			await c.org1.outputs.changes({ outputId: output.id, sinceRevision: 2 }),
		).toMatchObject({
			revision: { createdByKind: "user", byAgent: true },
			patch: text("s1", "b", "Second"),
		});
		// Version history says so too, so nobody takes it for the person's own.
		const { revisions } = await c.org1.outputs.history({ outputId: output.id });
		expect(revisions.map(({ throughAgent }) => throughAgent)).toEqual([
			true,
			undefined,
			undefined,
		]);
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
		// Text shared in the live room may already hold what was saved since, so
		// a merge could store a colleague's lines twice.
		await expect(
			c.org1.outputs.patch({
				outputId: output.id,
				baseRevision: 2,
				patch: rewrite("The launch is on Friday and the owner is Eve."),
				liveSeq: 7,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { currentRevision: 3 },
		});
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
		const db = c.env.db;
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
		expect(await save(c.org1, "t")).toBe(false);
		expect(await save(c.org1, "ty")).toBe(true);
		// Each revision reaches the feed, but a burst creates one activity and audit entry.
		expect(await rows()).toEqual({
			revisions: before.revisions + 2,
			feed: before.feed + 2,
			activity: before.activity + 1,
			audit: before.audit + 1,
		});
		expect((await current(c.org1, output.id)).note).toBe("Saved automatically");
		expect(
			await save(c.org1, "asked", { note: "Saved from workspace app" }),
		).toBe(false);
		// An auto-save after it starts a new burst, and so does another writer.
		expect(await save(c.org1, "again")).toBe(false);
		expect(await save(c.machine, "machine")).toBe(false);
		// A pause ends the burst even for the same writer.
		await c.outputDb
			.update(osOutputRevisions)
			.set({ createdAt: new Date(Date.now() - 10 * 60_000).toISOString() })
			.where(eq(osOutputRevisions.outputId, output.id));
		expect(await save(c.machine, "later")).toBe(false);
		expect(await rows()).toEqual({
			revisions: before.revisions + 6,
			feed: before.feed + 6,
			activity: before.activity + 5,
			audit: before.audit + 5,
		});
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

	it("refuses targeted restores after a newer save or if the source version is unavailable", async () => {
		const output = await deck();
		await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 1,
			patch: text("s1", "a", "Deleted"),
		});
		const restore = {
			outputId: output.id,
			baseRevision: 2,
			restoreFromRevision: 1,
			patch: text("s1", "a", "A"),
		};
		await c.org1.outputs.patch({
			outputId: output.id,
			baseRevision: 2,
			patch: text("s2", "c", "Newer edit"),
		});
		await expect(c.org1.outputs.patch(restore)).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 2, currentRevision: 3 },
		});
		await c.org1.outputs.patch({ ...restore, baseRevision: 3 });
		expect(await texts(output.id)).toEqual(["A", "B", "Newer edit"]);
		await c.outputDb
			.delete(osOutputRevisions)
			.where(
				and(
					eq(osOutputRevisions.outputId, output.id),
					eq(osOutputRevisions.revision, 2),
				),
			);
		await expect(
			c.org1.outputs.patch({
				...restore,
				baseRevision: 4,
				restoreFromRevision: 2,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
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
	it("returns a conflict when the app's current revision is missing", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Apps" });
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Cards",
		});
		await c.env.db
			.update(osGadgets)
			.set({ currentRevisionId: crypto.randomUUID() })
			.where(eq(osGadgets.id, gadget.id));

		await expect(
			c.machineAgent.collaboration.create({
				workspaceId: workspace.id,
				documentType: "gadget",
				documentId: gadget.id,
				sourceKind: "agent_session",
				sourceId: "codex:session-1",
				content: { entry: "main.tsx", capabilities: [] },
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/reload/i),
		});
	});

	it("refuses malformed drafts and stale edits that overlap a newer version", async () => {
		const c = await clients();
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
		for (const content of [
			{ foo: 1 },
			manifest,
			{ manifest: { ...manifest, entry: "main.tsx" }, files },
		]) {
			await expect(
				c.machineAgent.collaboration.create({ ...draft, content }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(
			(await c.org1.collaboration.list({ workspaceId: workspace.id })).items,
		).toHaveLength(0);
		const { proposal } = await c.machineAgent.collaboration.create({
			...draft,
			content: { manifest, files: { ...files, "client.js": "render(2)" } },
		});
		expect(proposal.baseRevisionId).toBe(base.revision.id);
		const newerFiles = { ...files, "client.js": "render(3)" };
		const mainline = await c.org1.gadgets.revise({
			...scope,
			expectedRevision: 1,
			manifest,
			files: newerFiles,
		});
		// The new version marks the overlap instead of catching the change up.
		const current = async () =>
			(await c.org1.collaboration.get({ proposalId: proposal.id })).proposal;
		const marked = await current();
		expect(marked).toMatchObject({
			status: "open",
			baseRevisionId: base.revision.id,
			content: { conflictingPaths: ["client.js"] },
		});
		await expect(
			c.org1.collaboration.accept({
				proposalId: proposal.id,
				expectedSequence: marked.sequence,
				rationale: "Reviewed draft",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "stale_base" },
			message: expect.stringContaining("Ask an agent to combine them"),
		});
		expect(await current()).toMatchObject({
			status: "open",
			baseRevisionId: base.revision.id,
		});
		expect((await c.org1.gadgets.getCode(scope)).code).toMatchObject({
			revisionId: mainline.revision.id,
			files: newerFiles,
		});
	});
});

describe("saving whole characters", () => {
	it("refuses a malformed legacy proposal at merge without changing its status or file", async () => {
		const { made, input } = await outputProposal();
		const { proposal } = await c.machineAgent.collaboration.create({
			...input,
			content: { kind: "document", blocks: [] },
		});
		await c.org1.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Reviewed",
		});
		await c.env.db
			.update(osCollaborationProposals)
			.set({ content: JSON.stringify(body("document", half)) })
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

	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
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
	const createOutput = async (kind: "document" | "sheet" | "presentation") =>
		c.org1.outputs.create({
			workspaceId: await homeWorkspaceId(c.env),
			kind,
			title: "Whole",
			content: body(kind, "😀"),
		});
	async function outputProposal() {
		const made = await createOutput("document");
		return {
			made,
			input: {
				workspaceId: await homeWorkspaceId(c.env),
				documentType: "output" as const,
				documentId: made.output.id,
				sourceKind: "agent_session" as const,
				sourceId: "codex:session-1",
			},
		};
	}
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
		const made = await createOutput("document");
		await expect(
			c.org1.outputs.revise({
				outputId: made.output.id,
				content: body("document", half),
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		await unchanged(made);
	});

	it("refuses granular and editor patches atomically", async () => {
		const kinds = ["document", "sheet", "presentation"] as const;
		const [document, sheet, deck] = await Promise.all(kinds.map(createOutput));
		const calls: Array<[() => Promise<unknown>, string]> = [
			[
				() =>
					c.org1.outputs.patchDocument({
						outputId: document!.output.id,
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
						outputId: deck!.output.id,
						ops: [{ op: "replace", index: 0, slide: { title: half } }],
					}),
				"ops[0].slide.title",
			],
			[
				() =>
					c.org1.outputs.setSheetRange({
						outputId: sheet!.output.id,
						startRow: 0,
						startColumn: 0,
						cells: [[half]],
					}),
				"cells[0][0]",
			],
			[
				() =>
					c.org1.outputs.patch({
						outputId: sheet!.output.id,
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
		for (const item of [document!, sheet!, deck!]) await unchanged(item);
	});

	it("refuses malformed collaboration drafts and previews without storing changes", async () => {
		const { made, input } = await outputProposal();
		await expect(
			c.machineAgent.collaboration.create({
				...input,
				content: body("document", half),
			}),
		).rejects.toMatchObject(refusal("content.blocks[0].text"));
		expect(
			(await c.org1.collaboration.list({ workspaceId: input.workspaceId }))
				.items,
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

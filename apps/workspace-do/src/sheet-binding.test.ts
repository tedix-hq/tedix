import { describe, expect, test } from "bun:test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import type {
	OutputDetail,
	WorkspaceDataPort,
	WorkspaceRunPort,
} from "./data-port";
import { buildSheetBinding } from "./sheet-binding";
import { type StagedCapture, stagedDataPort } from "./staged-changes";
import type { StagedChanges } from "./staged-change-store";

function fixture(ask = false, stage?: StagedCapture) {
	const content: Extract<OsOutputContent, { kind: "sheet" }> = {
		kind: "sheet",
		columns: ["A", "B"],
		rows: [[2, 4]],
		workbook: {
			activeSheetId: "main",
			sheets: [
				{
					id: "main",
					name: "Main",
					columns: [
						{ id: "a", label: "A", width: 120 },
						{ id: "b", label: "B", width: 120 },
					],
					rows: [
						[
							{ input: "2", value: 2, format: { bold: true } },
							{ input: "=A1*2", value: 4 },
						],
					],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};
	let output: OutputDetail = {
		id: "sheet",
		kind: "sheet",
		title: "Budget",
		status: "active",
		revision: 1,
		revisionId: "r1",
		updatedAt: "t",
		content,
	};
	let writes = 0;
	const data: WorkspaceDataPort = {
		workspace: async () => ({
			id: "workspace",
			name: "Workspace",
			description: null,
			organizationId: "org",
			projectIds: [],
		}),
		listOutputs: async () => [],
		getOutput: async (id) => (id === output.id ? output : null),
		outputTitle: async () => null,
		createOutput: async () => {
			throw new Error("Unused");
		},
		reviseOutput: async (input) => {
			if (input.expectedRevision !== output.revision)
				throw new Error("Revision conflict");
			writes++;
			output = {
				...output,
				revision: output.revision + 1,
				revisionId: `r${output.revision + 1}`,
				content: input.content,
			};
			return output;
		},
		listApps: async () => [],
		listAppVersions: async () => [],
		getAppAccess: async () => [],
		getAppCode: async () => {
			throw new Error("unused");
		},
		editAppFiles: async () => {
			throw new Error("unused");
		},
		publishAppDraft: async () => {
			throw new Error("unused");
		},
		listAppOperations: async () => {
			throw new Error("unused");
		},
		runAppOperation: async () => {
			throw new Error("unused");
		},
		checkNewApp: async () => {
			throw new Error("unused");
		},
		readableFileTitles: async () => [],
		allowAppRead: async () => {
			throw new Error("unused");
		},
		createApp: async () => {
			throw new Error("unused");
		},
		registerAppSchedule: async () => {
			throw new Error("unused");
		},
		listResources: async () => [],
		listWork: async () => [],
		listOpenWork: async () => ({
			covers: "linked_projects",
			workspaceTasks: null,
			notSearched: [],
			items: [],
			projects: [],
		}),
		createWork: async () => {
			throw new Error("unused");
		},
	};
	const adapters = createInMemoryAdapters(
		ask ? { policies: { output: { disposition: "ask" } } } : {},
	);
	const binding = buildSheetBinding({
		data: stage
			? stagedDataPort(
					data as WorkspaceDataPort & WorkspaceRunPort,
					{
						pendingFor: () => undefined,
						creating: () => undefined,
						pending: () => [],
					} as unknown as StagedChanges,
					"conversation",
					stage,
				)
			: data,
		...adapters,
		actor: { id: "agent", kind: "tedi", organizationId: "org" },
		source: { surface: "workspace_object", traceId: "test" },
	});
	const edit = (startRow = 0, startColumn = 0) =>
		binding.edit({
			outputId: "sheet",
			expectedRevision: 1,
			startRow,
			startColumn,
			cells: [[3]],
		});
	return { binding, edit, adapters, writes: () => writes };
}
describe("Sheet binding", () => {
	test("holds a range write for approval without mutating the output", async () => {
		const { edit, adapters, writes } = fixture(true);
		await expect(edit()).rejects.toThrow();
		expect(writes()).toBe(0);
		const [record] = await adapters.accountability.list();
		expect(record?.outcome).toBe("needs_approval");
	});
	test("records canonical CAS edits while preserving formula inputs, cached values and formats", async () => {
		const { binding, edit, adapters, writes } = fixture();
		const edited = await edit();
		if (edited.content?.kind !== "sheet") throw new Error("Expected sheet");
		expect(edited.content.workbook!.sheets[0]!.rows[0]).toEqual([
			{ input: "3", value: 3, format: { bold: true } },
			{ input: "=A1*2", value: 4 },
		]);
		const [record] = await adapters.accountability.list();
		expect(record?.before?.revisionId).toBe("r1");
		expect(record?.after?.revisionId).toBe("r2");
		expect(record?.undo).toEqual({
			kind: "rollback_revision",
			toRevision: record?.before,
		});
		await expect(
			binding.replace({
				outputId: "sheet",
				expectedRevision: 1,
				content: edited.content,
			}),
		).rejects.toThrow("Revision conflict");
		expect(writes()).toBe(1);
	});
	test("refuses rows changed against the old workbook instead of staging them", async () => {
		const capture: StagedCapture = { writes: [] };
		const { binding } = fixture(false, capture);
		const read = await binding.read({ outputId: "sheet" });
		await expect(
			binding.replace({
				outputId: "sheet",
				expectedRevision: 1,
				content: { ...read.content, rows: [[3, 6]] },
			}),
		).rejects.toThrow("rows and its workbook disagree");
		expect(capture.writes).toEqual([]);
		const staged = await binding.replace({
			outputId: "sheet",
			expectedRevision: 1,
			content: { kind: "sheet", columns: ["A", "B"], rows: [[3, 6]] },
		});
		expect(staged.revision).toBe(2);
		expect(capture.writes).toHaveLength(1);
	});
	test("rejects unavailable documents, malformed ranges and writes outside sheet bounds", async () => {
		const { binding, edit, writes } = fixture();
		await expect(
			binding.read({ outputId: "another-workspace" }),
		).rejects.toThrow();
		await expect(edit(0, 2)).rejects.toThrow();
		await expect(edit(OS_SHEET_MAX_ROWS, 0)).rejects.toThrow();
		await expect(edit(-1, 0)).rejects.toThrow();
		expect(writes()).toBe(0);
	});
});

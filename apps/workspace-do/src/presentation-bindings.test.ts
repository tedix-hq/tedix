import { describe, expect, test } from "bun:test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { buildPresentationBinding } from "./presentation-bindings";
import type { OutputDetail, WorkspaceDataPort } from "./data-port";

function fixture(ask = false, look?: OutputDetail) {
	let current: OutputDetail = {
		id: "presentation",
		kind: "presentation",
		title: "Launch",
		status: "active",
		revision: 3,
		revisionId: "r3",
		updatedAt: "time",
		content: {
			kind: "presentation",
			slides: [{ title: "Before", bullets: ["Original"] }],
		},
	};
	const data: WorkspaceDataPort = {
		workspace: async () => ({
			id: "workspace",
			name: "Example",
			description: null,
			organizationId: "org",
			projectIds: [],
		}),
		listOutputs: async () => (look ? [current, look] : [current]),
		getOutput: async (id) =>
			id === current.id
				? structuredClone(current)
				: id === look?.id
					? structuredClone(look)
					: null,
		outputTitle: async () => null,
		createOutput: async () => {
			throw new Error("Unexpected create");
		},
		reviseOutput: async (input) => {
			if (input.expectedRevision !== current.revision)
				throw new Error("Revision conflict");
			current = {
				...current,
				revision: current.revision + 1,
				revisionId: `r${current.revision + 1}`,
				content: input.content,
			};
			return structuredClone(current);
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
	return {
		...adapters,
		current: () => current,
		binding: buildPresentationBinding({
			data,
			...adapters,
			actor: { id: "agent", kind: "tedi", organizationId: "org" },
			source: { surface: "workspace_object", traceId: "trace" },
		}),
	};
}

describe("presentation binding", () => {
	test("uses discovered placeholders and returns warnings from the tedi's saved edit", async () => {
		const app = fixture(false, {
			id: "studio-look",
			kind: "presentation",
			title: "Studio look",
			status: "active",
			revision: 1,
			revisionId: "l1",
			updatedAt: "time",
			content: {
				kind: "presentation",
				slides: [],
				deck: {
					width: 1200,
					height: 675,
					activeSlideId: "empty",
					slides: [],
					layouts: [
						{
							id: "cover",
							name: "Cover",
							placeholders: [
								{
									id: "heading",
									type: "title",
									x: 90,
									y: 280,
									width: 300,
									height: 60,
									style: { fontSize: 44 },
									text: "Short headline",
								},
							],
						},
					],
				},
			},
		});
		const { looks, nextOffset } = await app.binding.listLooks();
		expect(nextOffset).toBeNull();
		expect(looks).toHaveLength(1);
		const look = looks[0]!;
		const layout = look.layouts[0]!;
		expect(layout.placeholders[0]?.prompt).toBe("Short headline");
		const empty = await app.binding.replace({
			outputId: "presentation",
			expectedRevision: 3,
			content: { kind: "presentation", slides: [] },
		});
		const saved = await app.binding.edit({
			outputId: "presentation",
			expectedRevision: empty.revision,
			lookOutputId: look.id,
			ops: [
				{
					op: "insert",
					index: 0,
					slide: {
						title: "We are ready to launch",
						layoutId: layout.id,
						placeholderText: [
							{
								id: layout.placeholders[0]!.id,
								text: "We are ready to launch after a long test with many customers.",
							},
						],
						notes: "Thank the pilot group.",
					},
				},
			],
		});
		expect(saved.layoutWarnings).toMatchObject([
			{ slide: 1, placeholderId: "heading", kind: "text_overflow" },
		]);
		expect(saved.content).toMatchObject({
			kind: "presentation",
			deck: {
				slides: [
					{
						layoutId: "cover",
						notes: "Thank the pilot group.",
						elements: [{ placeholderId: "heading", x: 90, y: 280 }],
					},
				],
			},
		});
		expect(
			(await app.binding.read({ outputId: saved.id })).layoutWarnings,
		).toEqual(saved.layoutWarnings);
	});

	test("holds writes for approval before touching canonical content", async () => {
		const app = fixture(true);
		await expect(
			app.binding.edit({
				outputId: "presentation",
				expectedRevision: 3,
				ops: [
					{ op: "replace", index: 0, slide: { title: "After", bullets: [] } },
				],
			}),
		).rejects.toThrow("Approval required");
		expect(app.current().revision).toBe(3);
	});
	test("records rollback, rejects stale writes and blocks inaccessible reads", async () => {
		const app = fixture();
		await app.binding.edit({
			outputId: "presentation",
			expectedRevision: 3,
			ops: [
				{
					op: "replace",
					index: 0,
					slide: {
						title: "After",
						bullets: ["Updated"],
						canvas: {
							elements: [
								{
									id: "comparison",
									type: "table",
									x: 72,
									y: 176,
									width: 400,
									height: 80,
									props: {
										rows: [
											["Category", "Total"],
											["Travel", "42"],
										],
									},
								},
							],
						},
					},
				},
			],
		});
		expect(app.current().content).toMatchObject({
			kind: "presentation",
			deck: {
				slides: [
					{
						elements: [
							{
								type: "table",
								props: {
									rows: [
										["Category", "Total"],
										["Travel", "42"],
									],
								},
							},
						],
					},
				],
			},
		});
		const [record] = await app.accountability.list();
		expect(record).toMatchObject({
			before: { revisionId: "r3" },
			after: { revisionId: "r4" },
			undo: { kind: "rollback_revision", toRevision: { revisionId: "r3" } },
		});
		await expect(
			app.binding.replace({
				outputId: "presentation",
				expectedRevision: 3,
				content: { kind: "presentation", slides: [] },
			}),
		).rejects.toThrow("Revision conflict");
		await expect(
			app.binding.read({ outputId: "another-workspace" }),
		).rejects.toThrow("Presentation not found");
		expect(app.current().revision).toBe(4);
	});
});

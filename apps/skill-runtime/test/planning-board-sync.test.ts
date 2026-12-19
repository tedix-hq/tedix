import { describe, expect, it } from "bun:test";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import { externalId } from "../examples/planning-board-sync/scripts/board-reads";
import { reasoningSources } from "../examples/planning-board-sync/scripts/enrich-project";
import {
	managedBlock,
	managedContentUpdates,
	managedPurposeMatches,
} from "../examples/planning-board-sync/scripts/managed-content";
import {
	createPlanningSync,
	slotAt,
} from "../examples/planning-board-sync/scripts/workflow";

const pageId = "11111111111141118111111111111111";
const taskId = "22222222222242228222222222222222";
const projectId = "33333333-3333-4333-8333-333333333333";
const meetingId = "55555555555545558555555555555555";
const meetingUrl = `https://www.notion.so/${meetingId}`;
const config = {
	boardKey: "shared-planning",
	stateOutputId: "state",
	reportOutputId: "report",
	ownerTediId: "owner",
	objectiveId: "objective",
	decisionUserId: "person",
	timeZone: "Europe/Berlin",
	workingDays: ["Mon", "Tue", "Wed", "Thu", "Fri"],
	workingHours: [9, 11, 13, 15, 17],
	nightlyHour: 3,
	provider: "notion",
	projectsSource: "collection://projects",
	tasksSource: "collection://tasks",
	meetingsSource: "collection://meetings",
	maxRows: 1000,
	projectFields: {
		name: "Name",
		status: "Status",
		due: "Due",
		start: "Start",
		type: "Type",
		next: "Next",
		tasks: "Tasks",
		meetings: "Meetings",
	},
	taskFields: {
		name: "Task",
		status: "Status",
		due: "Due",
		project: "Project",
	},
	meetingFields: { name: "Meeting", date: "Date", project: "Project" },
	projectStatuses: { Planning: "active", Paused: "paused" },
	activeStatuses: ["Planning"],
	projectLinks: {},
	exportProjectIds: [],
	exportSince: "2099-01-01",
	exportTaskStatus: "Todo",
	signalWorkspaceIds: [],
	signalReaders: [],
	signalDays: 7,
	maxSignalOutputs: 5,
	osBaseUrl: "https://example.test",
};

function applyContentEdits(
	text: string,
	edits: { old_str: string; new_str: string }[],
) {
	return edits.reduce(
		(body, { old_str, new_str }) => body.replace(old_str, new_str),
		text,
	);
}

function harness(
	options: {
		pageWrite?: "lost response" | "warning" | "missing readback";
		ambiguous?: boolean;
		withMeeting?: boolean;
		deniedSignal?: "list" | "output";
		hibernate?: boolean;
	} = {},
) {
	const outputs = new Map([
		[
			"state",
			{
				currentRevision: {
					revision: 1,
					content: { kind: "sheet", columns: ["Key", "State"], rows: [] },
				},
			},
		],
		[
			"report",
			{
				currentRevision: {
					revision: 1,
					content: { kind: "document", blocks: [] },
				},
			},
		],
	]);
	const projects = [
		{
			id: projectId,
			key: "PLANNING",
			name: "Shared launch",
			status: "active",
			targetDate: null,
			metadata: {},
			description: "Launch a reusable tool.",
		},
	];
	if (options.ambiguous) projects.push({ ...projects[0], id: "other-project" });
	const pages = new Map([
		[pageId, "Human agenda stays exactly as written."],
		[taskId, "Human task notes."],
	]);
	const links: unknown[] = [];
	const interactions = new Map<
		string,
		{ id: string; version: number; state: string }
	>();
	const items: any[] = [];
	const calls = {
		creates: 0,
		notionWrites: 0,
		interactions: 0,
		notionCreates: 0,
	};
	const remote = {
		url: `https://www.notion.so/${pageId}`,
		Name: "Shared launch",
		Status: "Planning",
		Due: null,
		Tasks: JSON.stringify([`https://www.notion.so/${taskId}`]),
	};
	const tasks = [
		{
			url: `https://www.notion.so/${taskId}`,
			Task: "Read the brief",
			Status: "Todo",
			Due: null as string | null,
			Project: JSON.stringify([remote.url]),
		},
	];
	const reasoning = {
		purpose: "Proposed purpose: make planning dependable.",
		goals: ["Proposed goal: publish a tested tool."],
		nextStep: "Read the brief.",
		actions: options.withMeeting
			? [{ title: "Follow up on the planning meeting", url: meetingUrl }]
			: [],
		signals: [] as { date: string; text: string; url: string }[],
	};
	const checkpointCache = new Map();
	const sleeps = new Set<string>();
	const step = {
		sleep: async (name: string) => {
			if (sleeps.has(name)) return;
			sleeps.add(name);
			if (options.hibernate) throw new Error("HIBERNATED");
		},
		do: async (
			name: string,
			options: { retries: { limit: number; delay?: string }; timeout: string },
			action: () => Promise<unknown>,
		) => {
			// Enforce the native provider boundary instead of accepting any fake config.
			if (
				!Number.isInteger(options.retries.limit) ||
				options.retries.limit < 1 ||
				!options.retries.delay?.trim()
			)
				throw new Error(`Invalid Cloudflare retry configuration for ${name}`);
			if (checkpointCache.has(name))
				return structuredClone(checkpointCache.get(name));
			const result = await action();
			checkpointCache.set(name, structuredClone(result));
			return structuredClone(result);
		},
	};
	const env = {
		__RUN_CONTEXT__: { runId: "run-1" },
		MCP: {
			tedix: {
				get_os_output: async ({ outputId }: any) => {
					if (outputId === "denied")
						throw new Error("FORBIDDEN: Output source access is unavailable");
					return structuredClone(outputs.get(outputId));
				},
				revise_os_output: async ({
					outputId,
					expectedRevision,
					content,
				}: any) => {
					const old = outputs.get(outputId)!;
					if (old.currentRevision.revision !== expectedRevision)
						throw new Error("CAS conflict");
					outputs.set(outputId, {
						currentRevision: {
							revision: expectedRevision + 1,
							content:
								typeof content === "string"
									? {
											kind: "document",
											blocks: [{ type: "paragraph", text: content }],
										}
									: structuredClone(content),
						},
					});
					return { output: { id: outputId } };
				},
				list_os_outputs: async () => {
					if (options.deniedSignal === "list")
						throw new Error(
							"FORBIDDEN: Workspace source access is unavailable",
						);
					return {
						items:
							options.deniedSignal === "output"
								? [
										{
											id: "denied",
											title: "Restricted signal",
											updatedAt: new Date().toISOString(),
										},
									]
								: [],
					};
				},
				create_work_interaction: async () => {
					calls.interactions++;
					const request = {
						id: `decision-${calls.interactions}`,
						version: 1,
						state: "open",
					};
					interactions.set(request.id, request);
					return { interaction: structuredClone(request) };
				},
				get_work_interaction: async ({ requestId }: any) => ({
					request: structuredClone(interactions.get(requestId)),
					effectiveState: interactions.get(requestId)?.state,
				}),
				cancel_work_interaction: async ({
					requestId,
					expectedRequestVersion,
				}: any) => {
					const request = interactions.get(requestId)!;
					if (request.version !== expectedRequestVersion)
						throw new Error("Interaction version conflict");
					request.state = "cancelled";
					request.version++;
					return structuredClone(request);
				},
			},
			tedi: {
				list_projects: async () => ({
					data: structuredClone(projects),
					pagination: { hasMore: false },
				}),
				get_project: async ({ id }: any) =>
					structuredClone(projects.find((p) => p.id === id)),
				update_project: async ({ id, ...patch }: any) => {
					Object.assign(
						projects.find((p) => p.id === id)!,
						patch,
					);
					return projects.find((p) => p.id === id);
				},
				create_project: async () => {
					throw new Error("Should link the existing project");
				},
				list_work_item_sources: async () => ({
					data: structuredClone(links),
					pagination: { hasMore: false },
				}),
				attach_work_item_source: async (input: any) => {
					let source: any = links.find(
						(s: any) =>
							s.externalId === input.externalId &&
							s.projectId === input.projectId &&
							s.workItemId === input.workItemId,
					);
					if (!source) {
						source = { id: `link-${links.length}`, ...input };
						links.push(source);
					} else Object.assign(source, input);
					return { source: structuredClone(source) };
				},
				list_work_items: async () => ({
					data: structuredClone(items),
					pagination: { hasMore: false },
				}),
				create_org_work_item: async (input: any) => {
					CreateWorkItemInputSchema.parse(input);
					calls.creates++;
					const item = {
						id: `work-${calls.creates}`,
						createdAt: "2100-01-01",
						version: 1,
						disposition: "proposed",
						...input,
					};
					items.push(item);
					return item;
				},
				get_work_items_by_id: async ({ id }: any) =>
					structuredClone(items.find((w) => w.id === id)),
				update_work_item: async ({
					id,
					expectedWorkItemVersion,
					...patch
				}: any) => {
					const item = items.find((w) => w.id === id);
					if (item.version !== expectedWorkItemVersion)
						throw new Error("Version conflict");
					Object.assign(item, patch, { version: item.version + 1 });
					return structuredClone(item);
				},
			},
			notion: {
				notion_create_pages: async ({ pages: created }: any) => {
					calls.notionCreates++;
					const id = "4444444444444444844444444444444" + calls.notionCreates;
					pages.set(id, created[0].content);
					return { pages: [{ id, url: `https://www.notion.so/${id}` }] };
				},
				notion_fetch: async ({ id }: any) => ({
					url: id,
					text: pages.get(id.replace("https://www.notion.so/", "")) || "Schema",
					truncated: false,
				}),
				notion_query_data_sources: async ({ data }: any) => ({
					results: data.data_source_urls[0].endsWith("projects")
						? structuredClone([remote])
						: data.data_source_urls[0].endsWith("tasks")
							? structuredClone(tasks)
							: options.withMeeting
								? [
										{
											url: meetingUrl,
											Meeting: "Planning meeting",
											Project: JSON.stringify([remote.url]),
										},
									]
								: [],
					has_more: false,
				}),
				notion_update_page: async ({
					page_id,
					command,
					content,
					content_updates,
				}: any) => {
					calls.notionWrites++;
					if (options.pageWrite === "lost response")
						throw new Error("Lost provider response");
					if (options.pageWrite !== "missing readback")
						pages.set(
							page_id,
							command === "insert_content"
								? pages.get(page_id) + "\n" + content
								: applyContentEdits(pages.get(page_id)!, content_updates),
						);
					if (options.pageWrite === "warning")
						return { warnings: [{ code: "no_match" }] };
					return { success: true };
				},
			},
		},
		REASON: {
			ask: async () => ({ text: JSON.stringify(reasoning) }),
		},
	};
	const run = (runId = "run-1", replay = false, projectPageIds?: string[]) => {
		env.__RUN_CONTEXT__.runId = runId;
		if (!replay) checkpointCache.clear();
		return createPlanningSync({
			...config,
			signalWorkspaceIds: options.deniedSignal ? ["restricted-workspace"] : [],
		}).run(
			{
				payload: {
					manual: true,
					...(projectPageIds ? { projectPageIds } : {}),
				},
			},
			step,
			env,
		);
	};
	return {
		run,
		outputs,
		projects,
		pages,
		links,
		interactions,
		calls,
		remote,
		tasks,
		items,
		env,
		reasoning,
		report: () => outputs.get("report")!.currentRevision.content.blocks[0].text,
	};
}

describe("planning board synchronization", () => {
	it.each(["lost response", "warning", "missing readback"] as const)(
		"reports unconfirmed page writes and does not retry them: %s",
		async (pageWrite) => {
			const h = harness({ pageWrite });
			expect(await h.run()).toMatchObject({ status: "partial", changed: [] });
			const writes = h.calls.notionWrites;
			expect(writes).toBeGreaterThan(0);
			const retry = await h.run("run-2");
			expect(retry.status).toBe("partial");
			expect(retry.gaps.join("\n")).toContain("Uncertain write");
			expect(h.calls.notionWrites).toBe(writes);
		},
	);
	it("updates managed prose without matching native mentions or changing human text", () => {
		const block = (
			purpose: string,
			goals: string[],
			signal: string,
			url: string,
		) =>
			[
				"TEDIX SYNC BEGIN board",
				"## Purpose",
				purpose,
				"## Goals",
				...goals.map((g) => `- ${g}`),
				"Next concrete step: Review evidence.",
				"## Latest signals",
				`- <mention-date start="2026-01-01"/> — ${signal} <mention-page url="${url}"/>`,
				"[Open Work project](https://example.test/work/projects/project)",
				"TEDIX SYNC END board",
			].join("\n");
		const source = block(
			"Test the shared problem.",
			["Interview users.", "Record findings."],
			"Interview planned.",
			`https://app.notion.com/p/${pageId}`,
		);
		const target = block(
			"Validate the shared problem.",
			["Score findings."],
			"Interview reported.",
			`https://app.notion.com/${pageId}`,
		);
		const page = `Human agenda.\n${source}\nHuman appendix.`;
		const updates = managedContentUpdates(page, "board", target);
		expect(updates.every((u) => !u.old_str.includes("<mention-"))).toBe(true);
		const actual = applyContentEdits(page, updates);
		expect(actual).toBe(
			`Human agenda.\n${target.replace(`https://app.notion.com/${pageId}`, `https://app.notion.com/p/${pageId}`)}\nHuman appendix.`,
		);
		expect(managedContentUpdates(actual, "board", target)).toEqual([]);
		const expanded = target.replace(
			"- Score findings.",
			"- Score findings.\n- Agree a decision.\n- Link evidence.",
		);
		expect(
			applyContentEdits(
				actual,
				managedContentUpdates(actual, "board", expanded),
			),
		).toContain("- Score findings.\n- Agree a decision.\n- Link evidence.");
	});
	it("keeps current meetings and signals in a bounded reasoning packet", () => {
		const olderMeetings = Array.from({ length: 30 }, (_, index) => ({
			url: `https://example.test/old/${index}`,
			date: "2026-01-01",
			text: "Older transcript ".repeat(1000),
		}));
		const sources = reasoningSources(
			[{ url: "https://example.test/project", text: "Human planning context" }],
			[
				...olderMeetings,
				{
					url: "https://example.test/current",
					date: "2026-10-16",
					text: "Current project decision",
				},
			],
			[
				{
					url: "https://example.test/signal",
					at: "2026-10-17T10:00:00Z",
					data: { summary: "Latest signal" },
				},
			],
		);
		expect(sources.slice(0, 3)).toMatchObject([
			{ url: "https://example.test/project" },
			{
				url: "https://example.test/signal",
				text: '{"summary":"Latest signal"}',
			},
			{ url: "https://example.test/current", text: "Current project decision" },
		]);
		expect(JSON.stringify(sources).length).toBeLessThanOrEqual(42000);
		expect(sources[3].text.length).toBeLessThanOrEqual(3000);
	});
	it("normalizes provider page identities", () => {
		expect(externalId(`https://www.notion.so/${pageId}?x=1`)).toBe(pageId);
		expect(externalId("11111111-1111-4111-8111-111111111111")).toBe(pageId);
	});
	it("keeps Berlin working slots across summer and winter", () => {
		expect(slotAt(new Date("2026-07-06T07:23:00Z"), config)).toBe(
			"incremental",
		);
		expect(slotAt(new Date("2026-12-07T08:23:00Z"), config)).toBe(
			"incremental",
		);
		expect(slotAt(new Date("2026-07-05T07:23:00Z"), config)).toBeNull();
		expect(slotAt(new Date("2026-07-05T01:23:00Z"), config)).toBe("full");
	});
	it("rejects broken and duplicate managed markers", () => {
		expect(() =>
			managedBlock("TEDIX SYNC BEGIN board\nhuman text", "board"),
		).toThrow();
		expect(() =>
			managedBlock(
				"TEDIX SYNC BEGIN board\nTEDIX SYNC BEGIN board\nTEDIX SYNC END board",
				"board",
			),
		).toThrow();
	});
	it("links existing projects, creates each task once and preserves human text on repeated runs", async () => {
		const h = harness();
		expect((await h.run()).status).toBe("synced");
		expect(h.pages.get(taskId)).toStartWith("Human task notes.\n");
		expect(h.pages.get(taskId)).toContain("/work/items/work-1");
		expect(h.pages.get(pageId)).toStartWith(
			"Human agenda stays exactly as written.\n",
		);
		expect((await h.run("run-2")).status).toBe("synced");
		expect(h.calls.creates).toBe(1);
		expect(h.calls.notionWrites).toBe(2);
		expect(h.links).toContainEqual(
			expect.objectContaining({ projectId, externalId: pageId }),
		);
	});
	it("restores journaled writes across durable hibernation without duplicating them", async () => {
		const h = harness({ hibernate: true });
		let result;
		let interruptions = 0;
		for (let resume = 0; resume < 6 && !result; resume++) {
			try {
				result = await h.run("same-run", resume > 0);
			} catch (error) {
				expect(String(error)).toContain("HIBERNATED");
				interruptions++;
			}
		}
		expect(interruptions).toBeGreaterThan(0);
		expect(result?.status).toBe("synced");
		expect(h.calls.creates).toBe(1);
		expect(h.calls.notionWrites).toBe(2);
	});
	it.each(["list", "output"] as const)(
		"reports denied %s signals while completing authorized board enrichment",
		async (deniedSignal) => {
			const h = harness({ deniedSignal });
			const result = await h.run();
			expect(result.status).toBe("partial");
			expect(result.changed).toContain(h.remote.url);
			expect(result.gaps.join(" ")).toContain(
				"Signal workspace restricted-workspace: Error: FORBIDDEN",
			);
			expect(h.report()).toContain("FORBIDDEN");
		},
	);
	it("does not duplicate a task already linked under a different project", async () => {
		const h = harness();
		h.links.push({
			workItemId: "elsewhere",
			externalId: taskId,
			provider: "notion",
		});
		const result = await h.run();
		expect(result.status).toBe("partial");
		expect(h.calls.creates).toBe(0);
	});
	it("exports each cited meeting proposal once and allows a new one when evidence changes", async () => {
		const h = harness({ withMeeting: true });
		expect((await h.run()).status).toBe("synced");
		expect(h.items).toHaveLength(2);
		expect(h.items[1].disposition).toBe("proposed");
		expect(h.items[1].description).toContain(meetingUrl);
		await h.run("run-2");
		expect(h.items).toHaveLength(2);
		expect(h.calls.notionCreates).toBe(1);

		h.pages.set(meetingId, "New agreement: review the launch checklist.");
		h.reasoning.actions = [
			{ title: "Review the launch checklist", url: meetingUrl },
		];
		expect((await h.run("run-3")).status).toBe("synced");
		expect(h.items).toHaveLength(3);
		expect(h.items[2].title).toBe("Review the launch checklist");
		expect(h.calls.notionCreates).toBe(2);
	});
	it("does not create or modify ambiguous projects", async () => {
		const h = harness({ ambiguous: true });
		const result = await h.run();
		expect(result.status).toBe("partial");
		expect(h.calls.creates).toBe(0);
		expect(h.calls.notionWrites).toBe(0);
	});
	it("preserves valid enrichment and reports a rejected optional action across replay", async () => {
		const h = harness();
		h.reasoning.actions = [
			{
				title: "An unsupported proposal",
				url: `${config.osBaseUrl}/work/projects/${projectId}`,
			},
		];
		const result = await h.run();
		expect(result.status).toBe("synced");
		expect(result.changed).toContain(h.remote.url);
		expect(result.rejectedActions).toEqual([{ page: h.remote.url, count: 1 }]);
		expect(h.items.map((item) => item.title)).toEqual(["Read the brief"]);
		const calls = { ...h.calls };
		expect(await h.run("run-1", true)).toEqual(result);
		expect(h.calls).toEqual(calls);
	});
	it("limits a selected-project retry and excludes unrelated board exports", async () => {
		const h = harness();
		const otherPageId = "66666666666646668666666666666666";
		const otherPage = {
			...h.remote,
			url: `https://www.notion.so/${otherPageId}`,
			Name: "Other launch",
			Tasks: "[]",
		};
		h.pages.set(otherPageId, "Other human agenda");
		h.projects.push({
			...h.projects[0],
			id: "77777777-7777-4777-8777-777777777777",
			key: "OTHER",
			name: "Other launch",
			metadata: { planningBoards: [config.boardKey] },
		});
		const query = h.env.MCP.notion.notion_query_data_sources;
		h.env.MCP.notion.notion_query_data_sources = async (input) =>
			input.data.data_source_urls[0].endsWith("projects")
				? { results: [h.remote, otherPage], has_more: false }
				: query(input);
		const result = await h.run("selected-retry", false, [pageId]);
		expect(result).toMatchObject({ projects: 1, scope: [pageId] });
		expect(result.changed).toContain(h.remote.url);
		expect(h.pages.get(otherPageId)).toBe("Other human agenda");
		expect(h.calls.notionCreates).toBe(0);
	});
	it("rejects empty or invalid retry selections before writing", async () => {
		const h = harness();
		for (const ids of [[], ["invalid"]])
			await expect(h.run("invalid-retry", false, ids)).rejects.toThrow(
				"Project selection",
			);
		expect(h.calls).toMatchObject({
			creates: 0,
			notionWrites: 0,
			notionCreates: 0,
		});
	});
	it("reports missing selected projects without exporting other work", async () => {
		const h = harness();
		const result = await h.run("missing-project", false, [
			"99999999999949998999999999999999",
		]);
		expect(result).toMatchObject({ status: "partial", projects: 0 });
		expect(h.report()).toContain("Selected project was not found");
		expect(h.calls).toMatchObject({
			creates: 0,
			notionWrites: 0,
			notionCreates: 0,
		});
	});
	it("reports tasks without an available project and preserves their pages", async () => {
		for (const parent of [
			[],
			["https://www.notion.so/99999999999949998999999999999999"],
		]) {
			const h = harness();
			const orphanId = "88888888888848888888888888888888";
			const url = `https://www.notion.so/${orphanId}`;
			h.tasks.push({ ...h.tasks[0], url, Project: JSON.stringify(parent) });
			h.pages.set(orphanId, "Unassigned human notes");
			const result = await h.run();
			expect(result.status).toBe("partial");
			expect(result.decisions).toBe(1);
			expect(h.pages.get(orphanId)).toBe("Unassigned human notes");
			expect(h.links.some((link) => link.externalId === orphanId)).toBe(false);
			expect(h.report()).toContain(url);
		}
	});
	it("confirms enrichment when Notion auto-links a domain in its purpose", async () => {
		const h = harness();
		h.reasoning.purpose = "Example.test supports the launch.";
		const fetch = h.env.MCP.notion.notion_fetch;
		h.env.MCP.notion.notion_fetch = async (input) => {
			const page = await fetch(input);
			return {
				...page,
				text: page.text.replaceAll(
					"Example.test",
					"[Example.test](http://Example.test)",
				),
			};
		};
		const result = await h.run();
		expect(result.status).toBe("synced");
		expect(result.changed).toContain(h.remote.url);
	});
	it("requires the exact managed purpose despite provider link formatting", () => {
		const page = `Human agenda\nTEDIX SYNC BEGIN shared-planning\n## Purpose\n[Example.test](http://Example.test) supports the launch.\n## Goals\n- Ship it\nTEDIX SYNC END shared-planning`;
		const purpose = "Example.test supports the launch.";
		expect(
			managedPurposeMatches(page, config.boardKey, purpose.slice(0, -1)),
		).toBe(false);
		expect(managedPurposeMatches(page, "other-board", purpose)).toBe(false);
		expect(
			managedPurposeMatches(
				page.replace("## Purpose", "## Other"),
				config.boardKey,
				purpose,
			),
		).toBe(false);
	});
	it("rejects invented citations before writing project enrichment", async () => {
		const h = harness();
		h.reasoning.signals.push({
			date: "2026-10-17",
			text: "Invented",
			url: "https://unread.test",
		});
		expect((await h.run()).status).toBe("partial");
		expect(h.pages.get(pageId)).toBe("Human agenda stays exactly as written.");
	});
	it("exports a new OS task from a linked project only once", async () => {
		const h = harness();
		h.items.push({
			id: "new-work",
			title: "A new OS task",
			createdAt: "2100-01-01",
			projectId,
			sourceIntentId: "session-task",
		});
		await h.run();
		await h.run("run-2");
		expect(h.calls.notionCreates).toBe(1);
		expect(h.links.some((link: any) => link.workItemId === "new-work")).toBe(
			true,
		);
	});
	it.each([undefined, "missing readback"] as const)(
		"links a recent title-matched task without re-exporting it (write override: %s)",
		async (pageWrite) => {
			const h = harness({ pageWrite });
			h.items.push({
				id: "existing-work",
				title: "Read the brief",
				createdAt: "2100-01-01",
				projectId,
				sourceIntentId: "session-task",
				version: 1,
				dueDate: null,
			});
			await h.run();
			expect(h.links).toContainEqual(
				expect.objectContaining({
					workItemId: "existing-work",
					externalId: taskId,
				}),
			);
			expect(h.calls).toMatchObject({ creates: 0, notionCreates: 0 });
		},
	);
	it("does not recreate a known Notion counterpart when it becomes unnamed", async () => {
		const h = harness();
		await h.run();
		h.remote.Name = "";
		expect((await h.run("run-2")).status).toBe("partial");
		expect(h.calls.notionCreates).toBe(0);
		expect(h.projects).toHaveLength(1);
	});
	it("exports an explicitly selected OS project without auto-merging", async () => {
		const h = harness();
		h.projects.push({
			...h.projects[0],
			id: "new-project",
			name: "New shared project",
			metadata: { planningBoards: [config.boardKey] },
		});
		const result = await h.run();
		expect(result.status).toBe("synced");
		expect(h.calls.notionCreates).toBe(1);
		expect(h.links.some((link: any) => link.projectId === "new-project")).toBe(
			true,
		);
	});
	it("refuses a second run while another lease is live", async () => {
		const h = harness();
		h.outputs
			.get("state")!
			.currentRevision.content.rows.push([
				"lock",
				JSON.stringify({ runId: "another-run", until: "2100-01-01" }),
			]);
		await expect(h.run()).rejects.toThrow("Another board sync");
		expect(h.calls.creates).toBe(0);
		expect(h.calls.notionWrites).toBe(0);
	});
	it("updates and clears the linked task's due date without touching a same-title item or completing Work", async () => {
		const h = harness();
		await h.run();
		const sameTitle = {
			...h.items[0],
			id: "same-title",
			sourceIntentId: null,
			dueDate: null,
		};
		h.items.push(sameTitle);
		h.tasks[0].Due = "2026-10-20";
		expect((await h.run("run-2")).status).toBe("synced");
		expect(h.items[0].dueDate).toBe("2026-10-20");
		expect(sameTitle.dueDate).toBeNull();
		h.tasks[0].Due = null;
		await h.run("run-3");
		expect(h.items[0].dueDate).toBeNull();
		expect(h.items[0].disposition).toBe("proposed");
	});
	it("keeps one card per disagreement and opens a new card after resolution", async () => {
		const h = harness();
		await h.run();
		h.projects[0].name = "OS edit";
		h.remote.Name = "Notion edit";
		await h.run("run-2");
		await h.run("run-3");
		expect(h.projects[0].name).toBe("OS edit");
		expect(h.remote.Name).toBe("Notion edit");
		expect(h.interactions.size).toBe(1);
		expect(h.interactions.get("decision-1")?.state).toBe("open");
		h.projects[0].name = h.remote.Name;
		await h.run("run-4");
		expect(h.interactions.get("decision-1")?.state).toBe("cancelled");
		h.projects[0].name = "New OS edit";
		h.remote.Name = "New Notion edit";
		await h.run("run-5");
		expect(h.calls.interactions).toBe(2);
		expect(h.interactions.get("decision-2")?.state).toBe("open");
	});
	it("recovers a confirmed conflict card when its local flag was lost", async () => {
		const h = harness();
		await h.run();
		h.projects[0].name = "OS edit";
		h.remote.Name = "Notion edit";
		await h.run("run-2");
		const rows = h.outputs.get("state")!.currentRevision.content.rows;
		rows.splice(
			rows.findIndex((row) => row[0] === `conflict:${pageId}`),
			1,
		);
		await h.run("run-3");
		expect(h.calls.interactions).toBe(1);
	});
});

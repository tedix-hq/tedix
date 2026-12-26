import { expect, mock, spyOn, test } from "bun:test";
import type { CommandContext } from "./command-types";
import type { TedixHomeClient } from "./home-client";
import { parseOptions } from "./options";
import type { AuthResolution } from "./shared";
import { runTediCommand } from "./tedi";

const tediId = "c50b6eb2-97c3-4f69-91a5-dcff1b1b296b";
const auth: AuthResolution = { headers: {}, source: "test" };

function unexpectedCall(): never {
	throw new Error("Unexpected call outside the selected gateway");
}

function makeContext(
	runCode: (source: string) => Promise<unknown>,
): CommandContext {
	return {
		client: { runCode, callTool: unexpectedCall } as unknown as TedixHomeClient,
		color: { enabled: false },
		conversationId: "home:cli:test",
		follow: false,
		includeArchived: false,
		json: false,
		ops: {
			childEvidence: unexpectedCall,
			childTree: unexpectedCall,
			inspect: unexpectedCall,
			send: unexpectedCall,
		},
		pollIntervalMs: 1,
	};
}

async function tediOutput(
	argv: string[],
	read: (source: string) => unknown,
): Promise<string> {
	const slug = "example-tedi";
	const ctx = makeContext(async (source) => {
		if (source.includes("tedis.list_tedis")) {
			expect(source).toContain(slug);
			return { result: tediId };
		}
		expect(source).toContain(tediId);
		return { result: read(source) };
	});
	const { options } = parseOptions(["tedi", slug, ...argv]);
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(await runTediCommand(options.prompt, ctx, options, auth)).toBe(0);
		return log.mock.calls.map(([line]) => line).join("\n");
	} finally {
		log.mockRestore();
	}
}

test("lists tedi names, titles and states across roster pages", async () => {
	const runCode = mock(async (source: string) => {
		expect(source).toContain("tedis.list_tedis");
		if (source.includes('"offset":0')) {
			return {
				result: {
					data: [
						{
							slug: "atlas",
							name: "Atlas",
							displayName: "Support",
							status: "active",
						},
					],
					pagination: { hasMore: true },
				},
			};
		}
		expect(source).toContain('"offset":50');
		return {
			result: {
				data: [
					{ slug: "scout", name: "Scout", displayName: null, status: "paused" },
				],
				pagination: { hasMore: false },
			},
		};
	});
	const { options } = parseOptions(["tedi", "list"]);
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(
			await runTediCommand(options.prompt, makeContext(runCode), options, auth),
		).toBe(0);
		expect(runCode).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[0]?.[0]).toMatch(
			/^Name +Title +State\natlas +Support +active\nscout +Scout +paused$/,
		);
	} finally {
		log.mockRestore();
	}
});

test("suggests the closest tedi name without dispatching to it", async () => {
	const tokens = mock(async () => undefined);
	const tediAuth = {
		...auth,
		oauthProvider: { tokens },
	} as unknown as AuthResolution;
	const runCode = mock(async (source: string) => {
		expect(source).toContain("tedis.list_tedis");
		if (source.includes("search: target")) {
			expect(source).toContain("scuot");
			return { result: null };
		}
		return {
			result: {
				data: [
					{ slug: "atlas", name: "Atlas", displayName: null, status: "active" },
					{ slug: "scout", name: "Scout", displayName: null, status: "active" },
				],
				pagination: { hasMore: false },
			},
		};
	});
	const { options } = parseOptions(["tedi", "scuot", "executions"]);

	await expect(
		runTediCommand(options.prompt, makeContext(runCode), options, tediAuth),
	).rejects.toThrow(
		"Tedi not found in the selected organization: scuot. Did you mean scout? Run tedix tedi list to see available names.",
	);
	expect(runCode).toHaveBeenCalledTimes(2);
	expect(tokens).not.toHaveBeenCalled();
});

test("lists the selected tedi's ended run in text and JSON", async () => {
	const workItemId = "97a88307-633a-4f33-a66b-5ed94199164d";
	const at = "2026-12-11T09:00:00Z";
	const listing = {
		listedAt: at,
		windowDays: 30,
		runs: [
			{
				workItemId,
				title: "Review the plan",
				executor: "example-agent",
				tediId,
				projectId: null,
				chatId: null,
				state: "ended",
				outcome: "cancelled",
				createdAt: at,
				attemptId: "00bcc456-22f8-41af-a0a5-04c317f0ad43",
				attempts: 1,
				startedAt: at,
				endedAt: at,
				summary: null,
				lastStep: { seq: 1, at, kind: "tool", text: "Read the plan" },
				minutesSinceLastStep: 0,
				pendingFollowUps: 0,
				reason: { code: "stopped", detail: "Stopped by the owner" },
				unknown: null,
			},
		],
	};
	const read = (source: string) => {
		expect(source).toContain("work.list_agent_runs");
		expect(source).toMatch(/"state"\s*:\s*"all"/);
		return JSON.stringify(listing);
	};

	expect(JSON.parse(await tediOutput(["runs", "--json"], read))).toEqual(
		listing,
	);
	const text = await tediOutput(["runs"], read);
	expect(text).toContain(`${workItemId}  ended  Review the plan`);
	expect(text).toContain("Newest step: Read the plan");
	expect(text).toContain("Outcome: cancelled");
	expect(text).toContain("Reason: Stopped by the owner");
});

test("lists the next runtime schedule and hides the paused skill's stale next run", async () => {
	const nextRunAt = "2026-12-12T09:00:00Z";
	const read = (source: string) => {
		expect(source).toContain("tedis.list_schedules");
		return {
			schedules: [
				{
					id: "runtime-job",
					callback: "onCronFire",
					name: "Daily review",
					kind: "cron",
					expr: "0 9 * * *",
					everyMs: null,
					nextRunAt,
					message: null,
					sessionTarget: null,
				},
			],
			skillSchedules: [
				{
					id: "skill-schedule",
					organizationId: "example-org",
					tediId,
					skillId: "weekly-summary",
					cron: "0 10 * * 1",
					enabled: false,
					nextFireAt: nextRunAt,
					params: {},
				},
			],
		};
	};

	const output = await tediOutput(["schedules", "--json"], read);
	expect(JSON.parse(output).schedules).toMatchObject([
		{ id: "runtime-job", cron: "0 9 * * *", nextRunAt, paused: false },
		{ id: "skill-schedule", cron: "0 10 * * 1", nextRunAt: null, paused: true },
	]);
	const text = await tediOutput(["schedules"], read);
	expect(text).toContain(`Daily review\t0 9 * * *\t${nextRunAt}\tscheduled`);
	expect(text).toContain("weekly-summary\t0 10 * * 1\t—\tpaused");
});

test("lists note summaries and reads a named note", async () => {
	const summary = { name: "deploy-steps", description: "Release checklist" };
	const note = {
		...summary,
		content: "# Deploy\n\nRun the checks.",
		version: 1,
		updatedAt: "2026-12-11T00:00:00Z",
	};
	const list = await tediOutput(["notes", "--json"], (source) => {
		expect(source).toContain("tedis.read_core");
		expect(source).toMatch(/"_fields"\s*:\s*\[\s*"notes"\s*\]/);
		return { notes: [summary] };
	});
	expect(JSON.parse(list)).toEqual([summary]);

	const read = (source: string) => {
		expect(source).toContain("tedis.read_note");
		expect(source).toContain(note.name);
		return note;
	};
	expect(await tediOutput(["notes", note.name], read)).toBe(note.content);
	expect(
		JSON.parse(await tediOutput(["notes", note.name, "--json"], read)),
	).toEqual(note);
});

test("reads core memory and recent revisions through the selected gateway", async () => {
	const updatedAt = "2026-12-10T10:00:00Z";
	const memory = await tediOutput(["memory"], (source) => {
		expect(source).toContain("tedis.read_core");
		return {
			tediId,
			version: 4,
			sections: [
				{ key: "project", title: "This project", text: "Ship weekly." },
			],
			usedChars: 12,
			limitChars: 6000,
			updatedAt,
		};
	});
	expect(memory).toBe("This project\nShip weekly.");

	const history = {
		revisions: [
			{
				revision: 4,
				revisionId: "core:4",
				hash: "hash",
				writtenAt: updatedAt,
				review: "approved",
				provenance: {},
			},
		],
	};
	const revisions = await tediOutput(
		["memory", "--revisions", "--json"],
		(source) => {
			expect(source).toContain("tedis.list_tedi_memory_revisions");
			return history;
		},
	);
	expect(JSON.parse(revisions)).toEqual(history);
});

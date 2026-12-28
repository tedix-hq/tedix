import { expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuditCommand } from "./audit";

test("audit export over an existing file keeps it owner-only and reports bytes", async () => {
	const out = join(await mkdtemp(join(tmpdir(), "audit-export-")), "audit.csv");
	await writeFile(out, "old content that is longer than the new one".repeat(5));
	await chmod(out, 0o644);
	const event = {
		id: "evt-1",
		timestamp: "2026-12-16T00:00:00Z",
		actorType: "user",
		actorId: "ä-ö-€",
		action: "audit.read",
		resourceType: "org",
		resourceId: "org_1",
	};
	const client = {
		runCode: async () => ({ data: [event], pagination: { nextCursor: null } }),
	};
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		const code = await runAuditCommand({
			client: client as never,
			json: false,
			positionals: ["export"],
			audit: { format: "csv", out },
		});
		expect(code).toBe(0);
		const content = await readFile(out, "utf8");
		expect(content).toContain("ä-ö-€");
		expect(content.length).not.toBe(Buffer.byteLength(content));
		const size = (await stat(out)).size;
		expect(size).toBe(Buffer.byteLength(content));
		expect((await stat(out)).mode & 0o777).toBe(0o600);
		expect(errors).toHaveBeenCalledWith(`Wrote ${size} bytes to ${out}`);
	} finally {
		errors.mockRestore();
	}
});

test("audit JSON search and export read full events stored behind gateway handles", async () => {
	const event = { id: "evt-1", metadata: { description: "Full audit event" } };
	const nextEvent = {
		id: "evt-2",
		metadata: { description: "Next audit event" },
	};
	const firstPage = {
		data: [event],
		pagination: { nextCursor: "after-evt-1", hasMore: true },
	};
	const nextPage = {
		data: [nextEvent],
		pagination: { nextCursor: null, hasMore: false },
	};
	const client = {
		runCode: async (source: string) => {
			if (source.includes("discover.read_result")) {
				const value = source.includes("next-page") ? nextPage : firstPage;
				return { complete: true, value };
			}
			expect(source).toContain('"resourceType":"work_item"');
			return {
				result: {
					__tedix_result_handle: true,
					handle: source.includes('"cursor":"after-evt-1"')
						? "next-page"
						: "first-page",
					preview: '{"data":[]}',
				},
			};
		},
	};
	const log = spyOn(console, "log").mockImplementation(() => {});
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
	const audit = { resourceType: "work_item" };
	const search = { client, json: true, positionals: ["search"], audit };
	try {
		expect(await runAuditCommand(search)).toBe(0);
		expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual(firstPage);
		expect(
			await runAuditCommand({
				...search,
				cursor: firstPage.pagination.nextCursor,
			}),
		).toBe(0);
		expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual(nextPage);

		expect(
			await runAuditCommand({
				client,
				json: false,
				positionals: ["export"],
				limit: 1,
				audit: { ...audit, format: "jsonl" },
			}),
		).toBe(0);
		expect(
			String(stdout.mock.lastCall?.[0])
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual([event, { _export: { truncated: true, events: 1, limit: 1 } }]);
		expect(errors).toHaveBeenLastCalledWith(
			expect.stringContaining("Export truncated at --limit 1"),
		);
	} finally {
		stdout.mockRestore();
		errors.mockRestore();
		log.mockRestore();
	}
});

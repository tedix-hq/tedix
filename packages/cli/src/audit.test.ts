import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuditCommand, type AuditContext } from "./audit";
import { parseOptions } from "./options";

const event = (n: number) => ({
	id: `evt-${n}`,
	organizationId: "org",
	actorId: "user-1",
	actorType: "user",
	action: "app.created",
	resourceType: "app",
	resourceId: `app-${n}`,
	metadata: null,
	ipAddress: null,
	userAgent: null,
	timestamp: "2026-12-10T10:00:00.000Z",
});

async function run(
	reply: unknown | unknown[],
	positionals: string[],
	extra: Partial<AuditContext> = {},
) {
	const calls: string[] = [];
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	const write = spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		const code = await runAuditCommand({
			json: false,
			positionals,
			client: {
				runCode: async (source: string) => {
					calls.push(source);
					return Array.isArray(reply) ? reply[calls.length - 1] : reply;
				},
			},
			...extra,
		});
		return {
			code,
			calls,
			out: log.mock.calls.map((c) => String(c[0])).join("\n"),
			err: err.mock.calls.map((c) => String(c[0])).join("\n"),
			stdout: write.mock.calls.map((c) => String(c[0])).join(""),
		};
	} finally {
		log.mockRestore();
		err.mockRestore();
		write.mockRestore();
	}
}

describe("tedix audit search", () => {
	const page = {
		data: [event(1), event(2)],
		pagination: { limit: 2, offset: 0, nextCursor: "cursor-2" },
	};

	it("passes the filters and cursor and returns the page with nextCursor under --json", async () => {
		const r = await run(page, ["search"], {
			json: true,
			limit: 2,
			cursor: "cursor-1",
			audit: { resourceType: "app", since: "2026-12-01" },
		});
		expect(r.code).toBe(0);
		expect(r.calls[0]).toContain("audit.search_audit");
		expect(r.calls[0]).toContain(
			'{"resourceType":"app","startDate":"2026-12-01T00:00:00.000Z","limit":2,"cursor":"cursor-1"}',
		);
		expect(JSON.parse(r.out).pagination.nextCursor).toBe("cursor-2");
	});

	it("prints a table and the cursor to continue with", async () => {
		const r = await run(page, ["search"]);
		expect(r.out).toMatch(/^time\s+actor\s+action\s+resource/);
		expect(r.out).toContain("app.created");
		expect(r.out).toContain("More events: --cursor cursor-2");
	});

	it("rejects a limit above the search cap and a bad date", async () => {
		const tooMany = await run(page, ["search"], { limit: 101 });
		expect(tooMany.code).toBe(1);
		expect(tooMany.err).toContain("1 to 100");
		const badDate = await run(page, ["search"], {
			audit: { until: "yesterday" },
		});
		expect(badDate.code).toBe(1);
		expect(badDate.calls).toHaveLength(0);
	});
});

describe("tedix audit export", () => {
	const pages = [
		{
			data: [event(1), event(2)],
			pagination: { nextCursor: "cursor-2" },
		},
		{ data: [event(3)], pagination: { nextCursor: null } },
	];

	it("follows the cursor and writes a CSV to -o", async () => {
		const dir = mkdtempSync(join(tmpdir(), "audit-export-"));
		const out = join(dir, "events.csv");
		const r = await run(pages, ["export"], {
			audit: { out, action: "app.created" },
		});
		expect(r.code).toBe(0);
		expect(r.calls).toHaveLength(2);
		expect(r.calls[0]).toContain("audit.search_audit");
		expect(r.calls[1]).toContain('"cursor":"cursor-2"');
		const csv = readFileSync(out, "utf8").split("\r\n");
		expect(csv[0]).toBe(
			"timestamp,id,actorType,actorId,action,resourceType,resourceId,metadata",
		);
		expect(csv).toHaveLength(5);
		expect(r.err).not.toContain("truncated");
	});

	it("stops at the limit, marks JSON Lines and notes the truncation", async () => {
		const r = await run(pages[0], ["export"], {
			limit: 2,
			audit: { format: "jsonl" },
		});
		expect(r.calls).toHaveLength(1);
		const lines = r.stdout.trimEnd().split("\n");
		expect(JSON.parse(lines[0] ?? "").id).toBe("evt-1");
		expect(JSON.parse(lines[2] ?? "")).toEqual({
			_export: { truncated: true, events: 2, limit: 2 },
		});
		expect(r.err).toContain("Export truncated at --limit 2");
	});

	it("notes a truncated CSV on stderr and rejects an unknown format", async () => {
		const csv = await run(pages[0], ["export"], { limit: 2 });
		expect(csv.stdout).toContain("evt-2");
		expect(csv.err).toContain("Export truncated at --limit 2");
		const bad = await run("", ["export"], { audit: { format: "xml" } });
		expect(bad.code).toBe(1);
		expect(bad.calls).toHaveLength(0);
	});
});

describe("tedix audit options", () => {
	it("parses filters, cursor and the output file", () => {
		const { command, options } = parseOptions([
			"audit",
			"search",
			"--resource-type",
			"X",
			"--cursor",
			"c1",
			"-o",
			"out.csv",
			"--json",
		]);
		expect(command).toBe("audit");
		expect(options.positionals).toEqual(["search"]);
		expect(options.audit).toEqual({ resourceType: "X", out: "out.csv" });
		expect(options.cursor).toBe("c1");
		expect(options.json).toBe(true);
	});

	it("keeps the filters out of other commands", () => {
		expect(() =>
			parseOptions(["work", "list", "--resource-type", "X"]),
		).toThrow();
	});
});

describe("tedix audit changes", () => {
	const record = (n: number) => ({
		id: `00000000-0000-4000-8000-00000000000${n}`,
		sequence: n,
		recordedAt: "2026-12-10T10:00:00.000Z",
		resource: "tool:work.create_work_item",
		operation: "call",
		actor: { id: "user-1", kind: "user" },
		decision: { verdict: "allow", gate: "tool_scope", reason: "ok" },
	});
	const page = {
		count: 2,
		records: [record(1), record(2)],
		nextAfterSequence: 2,
	};

	it("lists records with filters and the cursor, and reads one by id", async () => {
		const list = await run(page, ["changes"], {
			limit: 2,
			cursor: "0",
			audit: {
				resource: "tool:work.create_work_item",
				since: "2026-12-01",
				until: "2026-12-11",
			},
		});
		expect(list.code).toBe(0);
		expect(list.calls[0]).toContain("audit.list_gateway_change_records");
		expect(list.calls[0]).toContain('"from":"2026-12-01T00:00:00.000Z"');
		expect(list.calls[0]).toContain('"afterSequence":0');
		expect(list.out).toContain("tool:work.create_work_item");
		expect(list.out).toContain("More records: --cursor 2");

		const one = await run(
			[page, { records: [record(3)], nextAfterSequence: null }],
			["change", record(3).id],
			{ audit: { since: "2026-12-01", until: "2026-12-11" } },
		);
		expect(one.code).toBe(0);
		expect(one.calls).toHaveLength(2);
		expect(one.out).toContain(`id        ${record(3).id}`);
	});

	it("shows a plain denial for a caller who is not an owner or admin", async () => {
		const denied = await run(page, ["changes"], {
			client: {
				runCode: async () => {
					throw new Error(
						"FORBIDDEN: Only an active owner or admin can read gateway change records",
					);
				},
			},
		});
		expect(denied.code).toBe(1);
		expect(denied.err).toContain(
			"only readable by an organization owner or admin",
		);
	});
});

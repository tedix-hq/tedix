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

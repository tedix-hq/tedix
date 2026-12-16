import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const workId = "12345678-1234-4234-8234-123456789abc";

function printWorkUrl(organization: string) {
	const env = { ...process.env };
	delete env.TEDIX_OS_URL;
	return spawnSync(
		process.execPath,
		[
			join(import.meta.dir, "index.ts"),
			"open",
			workId,
			"--organization",
			organization,
			"--print",
		],
		{ encoding: "utf8", env },
	);
}

test("open rejects an invalid organization flag without printing a URL", () => {
	const result = printWorkUrl("Acme Corp");
	expect(result.status).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr.trim()).toBe(
		"--organization must be an organization slug or org_<slug> id",
	);
});

test.each(["acme-corp", "org_acme-corp"])(
	"open prints the organization URL for %s",
	(organization) => {
		const result = printWorkUrl(organization);
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe(
			`https://acme-corp.os.tedix.dev/work/items/${workId}`,
		);
	},
);

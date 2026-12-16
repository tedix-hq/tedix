import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { openBrowser } from "./oauth-provider";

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

test("login hands Windows the whole URL and prints it when the launcher fails", () => {
	const url =
		"https://auth.example.test/authorize?client_id=c&state=s&code_challenge=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb";
	const calls: [string, string[]][] = [];
	const printed = spyOn(console, "error").mockImplementation(() => {});
	try {
		openBrowser(url, "win32", (command, args) => {
			calls.push([command, args]);
			return { status: 0 };
		});
		expect(calls).toEqual([["rundll32", ["url.dll,FileProtocolHandler", url]]]);
		expect(printed).not.toHaveBeenCalled();

		openBrowser(url, "linux", () => ({ status: null }));
		expect(printed).toHaveBeenCalledWith(`Open this URL to log in:\n${url}`);
	} finally {
		printed.mockRestore();
	}
});

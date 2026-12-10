import { describe, expect, test } from "bun:test";
import { completionScript } from "./completion";
import { parseOptions } from "./options";
import { desktopLink, osOrigin, parseOpenTarget, runOpen } from "./open";

const ITEM = "31ace919-ea92-486c-92a7-72f703fe4c9c";

function harness(installed: boolean, opens = true) {
	const calls: string[][] = [];
	const lines: string[] = [];
	const errors: string[] = [];
	const deps = {
		env: {},
		platform: "darwin" as const,
		exec: (command: string, args: string[]) => {
			calls.push([command, ...args]);
			if (args[0] === "-Ra") return { status: installed ? 0 : 1 };
			return { status: opens ? 0 : 1 };
		},
		write: (line: string) => lines.push(line),
		error: (line: string) => errors.push(line),
	};
	return { calls, lines, errors, deps };
}

describe("tedix open", () => {
	test("builds the organization's Work Item and run pages", () => {
		const { lines, calls, deps } = harness(true);
		const print = { organization: "org_tedix", print: true };
		expect(runOpen([ITEM], print, deps)).toBe(0);
		expect(runOpen(["run", "run_42"], print, deps)).toBe(0);
		expect(runOpen(["work", ITEM], { print: true }, deps)).toBe(0);
		expect(lines).toEqual([
			`https://tedix.os.tedix.dev/work/items/${ITEM}`,
			"https://tedix.os.tedix.dev/work/runs/run_42",
			`https://os.tedix.dev/work/items/${ITEM}`,
		]);
		// --print opens nothing.
		expect(calls).toEqual([]);
	});

	test("opens the Tedix app when installed, otherwise the browser", () => {
		const app = harness(true);
		expect(runOpen([ITEM], { organization: "acme" }, app.deps)).toBe(0);
		expect(app.calls.at(-1)).toEqual([
			"open",
			`tedix://work?item=${ITEM}&org=acme`,
		]);
		expect(app.lines).toEqual([
			`Opened https://acme.os.tedix.dev/work/items/${ITEM} in the Tedix app.`,
		]);

		const browser = harness(false);
		expect(runOpen([ITEM], { organization: "acme" }, browser.deps)).toBe(0);
		expect(browser.calls.at(-1)).toEqual([
			"open",
			`https://acme.os.tedix.dev/work/items/${ITEM}`,
		]);

		const nothing = harness(false, false);
		expect(runOpen([ITEM], {}, nothing.deps)).toBe(1);
		expect(nothing.errors[0]).toContain(
			`https://os.tedix.dev/work/items/${ITEM}`,
		);
	});

	test("a local Tedix OS opens in the browser, never through the app", () => {
		const origin = osOrigin("acme", {
			TEDIX_OS_URL: "http://localhost:3001/x",
		});
		expect(origin).toBe("http://localhost:3001");
		expect(desktopLink({ kind: "work", id: ITEM }, origin)).toBeUndefined();
		expect(() =>
			osOrigin(undefined, { TEDIX_OS_URL: "http://evil.test" }),
		).toThrow("TEDIX_OS_URL");
	});

	test("rejects ids that are not a Work Item or run", () => {
		for (const args of [[], ["c2385cf0"], ["run", "../x"], [ITEM, "extra"]])
			expect(() => parseOpenTarget(args)).toThrow();
	});

	test("--print belongs to open and completes there", () => {
		expect(parseOptions(["open", ITEM, "--print"]).options.print).toBe(true);
		expect(() => parseOptions(["work", "list", "--print"])).toThrow();
		const bash = completionScript("bash");
		expect(bash).toContain("open) verbs='work run'; flags='--print'");
	});
});

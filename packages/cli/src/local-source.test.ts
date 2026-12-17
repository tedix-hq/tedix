import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLocalSource } from "./local-source";

const temporary: string[] = [];
function directory() {
	const value = mkdtempSync(join(tmpdir(), "tedix-onboarding-"));
	temporary.push(value);
	return value;
}
function source(root: string) {
	mkdirSync(join(root, "scripts"), { recursive: true });
	writeFileSync(join(root, "scripts/run-local.ts"), "// fixture");
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "tedix" }));
}
afterEach(() => {
	for (const path of temporary.splice(0))
		rmSync(path, { recursive: true, force: true });
});
const sha = "a".repeat(40);
const version = "0.1.0-beta.55";
const manifest = { version, tag: `cli-v${version}`, sourceSha: sha };

describe("local onboarding", () => {
	test("never overwrites an occupied destination", async () => {
		const destination = directory();
		writeFileSync(join(destination, "keep"), "mine");
		await expect(
			acquireLocalSource({
				version,
				destination,
				fetchManifest: async () => {
					throw new Error("must not fetch");
				},
			}),
		).rejects.toThrow("already exists");
		expect(readFileSync(join(destination, "keep"), "utf8")).toBe("mine");
	});
	test("times out a stalled clone and removes its temporary checkout", async () => {
		const parent = directory();
		const destination = join(parent, "installation");
		vi.useFakeTimers();
		try {
			let signal: AbortSignal | undefined;
			const started = Promise.withResolvers<string>();
			const acquisition = acquireLocalSource({
				version,
				destination,
				fetchManifest: async () => manifest,
				runGit: (_args, cwd, cloneSignal) => {
					signal = cloneSignal;
					mkdirSync(join(cwd, "source"));
					started.resolve(cwd);
					return new Promise<string>(() => {});
				},
			});
			const cloneDirectory = await started.promise;
			expect(existsSync(join(cloneDirectory, "source"))).toBe(true);
			vi.advanceTimersByTime(3 * 60_000);
			await expect(acquisition).rejects.toThrow("timed out after 3 minutes");
			expect(signal?.aborted).toBe(true);
			expect(existsSync(cloneDirectory)).toBe(false);
			expect(existsSync(destination)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
	test("rejects a mismatched checkout before activation", async () => {
		const destination = join(directory(), "installation");
		await expect(
			acquireLocalSource({
				version,
				destination,
				fetchManifest: async () => manifest,
				runGit: async (args) => {
					if (args[0] === "clone") source(args.at(-1)!);
					return "b".repeat(40);
				},
			}),
		).rejects.toThrow("does not match");
		expect(existsSync(destination)).toBe(false);
	});
});

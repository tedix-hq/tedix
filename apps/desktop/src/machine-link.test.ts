import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkThisMac } from "./machine-link";

/** Runs the page script against a stand-in `fetch`, as the signed-in page would. */
function inPage(
	fetchStub: (url: string, init: RequestInit) => Promise<unknown>,
) {
	return (script: string) =>
		new Function("fetch", `return (${script});`)(fetchStub) as Promise<unknown>;
}

function withConfigDir<T>(run: () => Promise<T>): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "tedix-link-test-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = directory;
	return run().finally(() => {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(directory, { recursive: true, force: true });
	});
}

test("a stalled link request stops with a plain message", () =>
	withConfigDir(async () => {
		let signal: AbortSignal | null | undefined;
		const stalled = inPage((_url, init) => {
			signal = init.signal;
			return new Promise((_resolve, reject) =>
				init.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				),
			);
		});
		await assert.rejects(
			linkThisMac(stalled, "Test Mac", 20),
			/did not answer in time/,
		);
		assert.ok(signal instanceof AbortSignal);
	}));

test("an unexpected success body does not show schema details", () =>
	withConfigDir(async () => {
		const odd = inPage(async () => ({
			ok: true,
			json: async () => ({ json: { organizationId: 7 } }),
		}));
		await assert.rejects(linkThisMac(odd, "Test Mac"), (error: Error) => {
			assert.match(error.message, /does not understand/);
			assert.ok(!error.message.includes("{"));
			assert.ok(!error.message.includes("invalid_type"));
			return true;
		});
	}));

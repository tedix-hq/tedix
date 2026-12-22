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
		const stalled = inPage(
			(_url, { signal }) =>
				new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason)),
				),
		);
		await assert.rejects(linkThisMac(stalled, "Test Mac", 20), {
			message: /in time|timed out|too long/i,
		});
	}));

test("an unexpected success body does not show schema details", () =>
	withConfigDir(async () => {
		const odd = inPage(async () => ({
			ok: true,
			json: async () => ({ json: { organizationId: 7 } }),
		}));
		await assert.rejects(linkThisMac(odd, "Test Mac"), (error: Error) => {
			assert.equal(error.name, "Error");
			assert.match(error.message, /\S/);
			assert.doesNotMatch(error.message, /\{|invalid_type|organizationId/);
			return true;
		});
	}));

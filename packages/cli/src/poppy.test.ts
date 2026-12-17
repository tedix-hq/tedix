import { expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPoppyCommand } from "./poppy";

test("poppy keygen rejects an invalid client ID without writing a key", async () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-poppy-"));
	const keyFile = join(directory, "agent.jwk");

	try {
		await expect(
			runPoppyCommand({
				json: false,
				positionals: ["keygen"],
				poppy: { keyFile, clientId: "http://bad" },
			}),
		).rejects.toThrow("Poppy client error: invalid_request");
		expect(existsSync(keyFile)).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("poppy keygen creates a private key and refuses to replace it", async () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-poppy-"));
	const keyFile = join(directory, "agent.jwk");
	const runKeygen = () =>
		runPoppyCommand({
			json: false,
			positionals: ["keygen"],
			poppy: { keyFile, clientId: "https://agent.example/client.json" },
		});
	const log = spyOn(console, "log").mockImplementation(() => {});

	try {
		expect(await runKeygen()).toBe(0);
		expect(statSync(keyFile).mode & 0o777).toBe(0o600);
		const originalBytes = readFileSync(keyFile);

		await expect(runKeygen()).rejects.toThrow(
			`Agent key file "${keyFile}" already exists.`,
		);
		expect(readFileSync(keyFile)).toEqual(originalBytes);
	} finally {
		log.mockRestore();
		rmSync(directory, { recursive: true, force: true });
	}
});

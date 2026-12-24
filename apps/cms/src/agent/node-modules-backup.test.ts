import { describe, expect, it, vi } from "vite-plus/test";
import type { CmsSandbox } from "../sandbox";
import {
	computeNodeModulesFingerprint,
	restoreNodeModulesBackup,
	saveNodeModulesBackup,
} from "./node-modules-backup";

const VALID_HASH = "a".repeat(64);
const SOURCE_WORKSPACE =
	"/tmp/tedix-cms-deploy-11111111-1111-4111-8111-111111111111";
const NEXT_WORKSPACE =
	"/tmp/tedix-cms-deploy-22222222-2222-4222-8222-222222222222";

function fakeSandbox() {
	const output = vi.fn(async () => ({
		stdout: `${VALID_HASH}\n`,
		exitCode: 0,
	}));
	const exec = vi.fn(async () => ({ output }));
	const createBackup = vi.fn(async ({ dir }: { dir: string }) => ({
		id: "backup-1",
		dir,
	}));
	const restoreBackup = vi.fn();
	const sandbox = {
		exec,
		createBackup,
		restoreBackup,
	} as unknown as CmsSandbox;
	return { sandbox, exec, output, createBackup, restoreBackup };
}

function fakeStorage() {
	const records = new Map<string, string>();
	const get = vi.fn(async (key: string) => {
		const body = records.get(key);
		return body === undefined ? null : { json: async () => JSON.parse(body) };
	});
	const put = vi.fn(async (key: string, body: string) => {
		records.set(key, body);
	});
	return { storage: { get, put } as unknown as R2Bucket, get, put };
}

it("restores a saved backup into a later attempt's private workspace", async () => {
	const source = fakeSandbox();
	const next = fakeSandbox();
	const { storage } = fakeStorage();
	next.restoreBackup.mockResolvedValue({ success: true });

	expect(
		await saveNodeModulesBackup(
			source.sandbox,
			storage,
			"tedix",
			VALID_HASH,
			SOURCE_WORKSPACE,
		),
	).toBe(true);
	expect(source.createBackup).toHaveBeenCalledWith(
		expect.objectContaining({ dir: `${SOURCE_WORKSPACE}/node_modules` }),
	);

	expect(
		await restoreNodeModulesBackup(
			next.sandbox,
			storage,
			"tedix",
			NEXT_WORKSPACE,
		),
	).toMatchObject({ hit: true, fingerprint: VALID_HASH });
	expect(next.exec).toHaveBeenCalledWith(
		expect.arrayContaining([
			expect.stringContaining(`${NEXT_WORKSPACE}/bun.lock`),
		]),
	);
	expect(next.restoreBackup).toHaveBeenCalledWith({
		id: "backup-1",
		dir: `${NEXT_WORKSPACE}/node_modules`,
	});
});

describe("computeNodeModulesFingerprint", () => {
	it("discards malformed hash output", async () => {
		const { sandbox, output } = fakeSandbox();
		output.mockResolvedValue({ stdout: "not-a-hash\n", exitCode: 0 });

		expect(await computeNodeModulesFingerprint(sandbox)).toBeNull();
	});

	it("returns no fingerprint if the sandbox command rejects", async () => {
		const { sandbox, exec } = fakeSandbox();
		exec.mockRejectedValue(new Error("container unavailable"));

		expect(await computeNodeModulesFingerprint(sandbox)).toBeNull();
	});
});

describe("restoreNodeModulesBackup", () => {
	it("skips storage when hashing fails even if stdout looks like a hash", async () => {
		const { sandbox, output } = fakeSandbox();
		const { storage, get } = fakeStorage();
		output.mockResolvedValue({ stdout: VALID_HASH, exitCode: 1 });

		expect(
			await restoreNodeModulesBackup(sandbox, storage, "tedix"),
		).toMatchObject({
			hit: false,
			fingerprint: null,
		});
		expect(get).not.toHaveBeenCalled();
	});

	it("keeps the fingerprint for a new backup when no record exists", async () => {
		const { sandbox, restoreBackup } = fakeSandbox();
		const { storage } = fakeStorage();

		expect(
			await restoreNodeModulesBackup(sandbox, storage, "tedix"),
		).toMatchObject({
			hit: false,
			fingerprint: VALID_HASH,
		});
		expect(restoreBackup).not.toHaveBeenCalled();
	});

	it.each([
		[
			"rejects",
			async () => {
				throw new Error("backup expired");
			},
		],
		["reports failure", async () => ({ success: false })],
	])("keeps the fingerprint when restore %s", async (_, restore) => {
		const { sandbox, restoreBackup } = fakeSandbox();
		const { storage } = fakeStorage();
		await saveNodeModulesBackup(sandbox, storage, "tedix", VALID_HASH);
		restoreBackup.mockImplementation(restore);

		expect(
			await restoreNodeModulesBackup(sandbox, storage, "tedix"),
		).toMatchObject({
			hit: false,
			fingerprint: VALID_HASH,
		});
		expect(restoreBackup).toHaveBeenCalled();
	});
});

describe("saveNodeModulesBackup", () => {
	it("reports a failed archive without writing a cache record", async () => {
		const { sandbox, createBackup } = fakeSandbox();
		const { storage, put } = fakeStorage();
		createBackup.mockRejectedValue(new Error("archive failed"));

		expect(
			await saveNodeModulesBackup(sandbox, storage, "tedix", VALID_HASH),
		).toBe(false);
		expect(createBackup).toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
	});

	it("reports failure if the archive could not be recorded", async () => {
		const { sandbox } = fakeSandbox();
		const { storage, put } = fakeStorage();
		put.mockRejectedValue(new Error("R2 write failed"));

		expect(
			await saveNodeModulesBackup(sandbox, storage, "tedix", VALID_HASH),
		).toBe(false);
		expect(put).toHaveBeenCalled();
	});
});

import { createDbQueryClient } from "@tedix/db/query-client";
import type { RuntimeBodyGenerationRow } from "@tedix/db/queries/runtime-body-generations";
import { hashTediBodyGenerationToken } from "@tedix/auth/tedi-body-generation";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../workstation/computer-body", () => ({
	workstationExec: (
		body: { nativeExec: (...args: unknown[]) => unknown },
		...args: unknown[]
	) => body.nativeExec(...args),
	workstationWriteFile: vi.fn(),
}));

import { WorkstationGeneration } from "./workstation-generation";
import {
	armAgentGeneration,
	attachBodyGenerationHeaders,
	type RuntimeBodyGeneration,
} from "./generation";

type MockGenerationRow = Partial<RuntimeBodyGenerationRow>;

function createMockD1(
	options: { changes?: number; storeFails?: boolean } = {},
) {
	const runs: Array<{ sql: string; values: unknown[] }> = [];
	let firstRow: MockGenerationRow | null = null;
	const raw = {
		prepare: vi.fn((sql: string) => ({
			bind: (...values: unknown[]) => ({
				raw: vi.fn(async () => {
					if (options.storeFails)
						throw new Error("D1_ERROR: private query parameters");
					if (/^select/i.test(sql))
						return firstRow
							? [
									[
										firstRow.bodyGenerationId,
										firstRow.bodyGenerationKind,
										firstRow.bodyGenerationStatus,
										firstRow.bodyGenerationTokenHash,
										firstRow.bodyGenerationTokenExpiresAt,
										firstRow.bodyGenerationExternalId,
										firstRow.bodyGenerationHeartbeatAt,
									],
								]
							: [];
					runs.push({ sql, values });
					return (options.changes ?? 1) > 0 ? [["owner"]] : [];
				}),
				run: vi.fn(async () => {
					runs.push({ sql, values });
					return { success: true, meta: { changes: 1 } };
				}),
			}),
		})),
	};
	const db = Object.assign(createDbQueryClient(raw as unknown as D1Database), {
		runs,
		setFirstRow(row: MockGenerationRow | null) {
			firstRow = row;
		},
	});
	return db;
}

function generationRow(generation: RuntimeBodyGeneration): MockGenerationRow {
	return {
		bodyGenerationId: generation.generationId,
		bodyGenerationKind: generation.bodyKind,
		bodyGenerationStatus: generation.status,
		bodyGenerationTokenExpiresAt: generation.tokenExpiresAt,
		bodyGenerationTokenHash: generation.tokenHash,
		bodyGenerationExternalId: generation.externalId,
	};
}

function workstationFixture(
	tediId: string,
	options: {
		db?: ReturnType<typeof createMockD1>;
		leaseId?: string;
		externalId?: string;
		sandboxId?: string;
	} = {},
) {
	const { db = createMockD1(), leaseId, externalId, sandboxId } = options;
	const sandbox = { nativeExec: vi.fn() };
	const getByName = vi.fn().mockReturnValue(sandbox);
	const launcher = new WorkstationGeneration({
		bodyKind: "workstation",
		db,
		namespace: { getByName } as never,
		proofEnvPath: "/home/tedi/workstation/.tedix-body-generation.env",
		record: leaseId
			? { kind: "workstationLease", id: leaseId, tediId }
			: { kind: "tedi", id: tediId, tediId },
		externalId,
		sandboxId,
	});
	return { db, launcher, sandbox, getByName };
}

describe("WorkstationGeneration", () => {
	it("arms the durable lease before resolving the physical Sandbox", async () => {
		const { db, launcher, getByName } = workstationFixture("tedi-owner", {
			leaseId: "lease-owner",
			externalId: "workstation-owner",
			sandboxId: "physical-sandbox-v1",
		});

		await launcher.arm({ requireToken: true });
		expect(getByName).not.toHaveBeenCalled();
		expect(db.runs[0]?.sql).toContain('update "workstation_leases"');
		expect(db.runs[0]?.values).toEqual(
			expect.arrayContaining(["armed", "workstation-owner", "lease-owner"]),
		);
		expect(db.runs[0]?.values).not.toContain("physical-sandbox-v1");

		await launcher.ensureBody();
		expect(getByName).toHaveBeenCalledWith("physical-sandbox-v1");
	});

	it("drops the cached Sandbox handle when terminating a generation", async () => {
		const { launcher, sandbox, getByName } = workstationFixture("tedi-reset");
		const replacement = { nativeExec: vi.fn() };
		getByName.mockReturnValueOnce(sandbox).mockReturnValueOnce(replacement);

		await expect(launcher.ensureBody()).resolves.toBe(sandbox);
		await launcher.terminateGeneration("egress-guard-upgrade");
		await expect(launcher.ensureBody()).resolves.toBe(replacement);
		expect(getByName).toHaveBeenCalledWith("tedi-reset");
	});

	it("reuses an unexpired armed generation without rewriting D1", async () => {
		const { db, launcher } = workstationFixture("tedi-existing");
		db.setFirstRow({
			bodyGenerationId: "gen_existing",
			bodyGenerationKind: "workstation",
			bodyGenerationStatus: "armed",
			bodyGenerationTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
			bodyGenerationTokenHash:
				await hashTediBodyGenerationToken("tbg_existing"),
		});

		const generation = await launcher.arm();
		expect(generation.generationId).toBe("gen_existing");
		expect(generation.token).toBeUndefined();
		expect(db.runs).toHaveLength(0);
	});

	it("reuses a token generation only when the durable row still matches", async () => {
		const { db, launcher } = workstationFixture("tedi-cached");
		const first = await launcher.arm({ requireToken: true });
		db.setFirstRow(generationRow(first));
		await expect(launcher.arm({ requireToken: true })).resolves.toMatchObject({
			generationId: first.generationId,
			token: first.token,
		});
		expect(db.runs).toHaveLength(1);

		db.setFirstRow({
			...generationRow(first),
			bodyGenerationId: "gen_rotated_elsewhere",
			bodyGenerationTokenHash:
				await hashTediBodyGenerationToken("tbg_elsewhere"),
		});
		const replacement = await launcher.arm({ requireToken: true });
		expect(replacement.generationId).not.toBe(first.generationId);
		expect(replacement.token).toEqual(expect.any(String));
		expect(db.runs).toHaveLength(2);
	});

	it("reports an untracked generation when the arm update matches no durable row", async () => {
		const { launcher } = workstationFixture("tedi-missing", {
			db: createMockD1({ changes: 0 }),
			leaseId: "lease-missing",
		});

		await expect(launcher.arm({ requireToken: true })).resolves.toMatchObject({
			trackingEnabled: false,
		});
	});

	describe("readiness proof", () => {
		const generationId = "gen_armed_lease";
		const proofToken = "tbg_armed_lease";

		async function armedLease(name: string) {
			const fixture = workstationFixture("tedi-proof", {
				leaseId: `lease-${name}`,
			});
			fixture.db.setFirstRow({
				bodyGenerationId: generationId,
				bodyGenerationKind: "workstation",
				bodyGenerationStatus: "armed",
				bodyGenerationTokenExpiresAt: new Date(
					Date.now() + 60_000,
				).toISOString(),
				bodyGenerationTokenHash: await hashTediBodyGenerationToken(proofToken),
			});
			return fixture;
		}

		it("marks the lease ready with a current body proof", async () => {
			const { db, launcher, sandbox } = await armedLease("valid");
			sandbox.nativeExec.mockResolvedValue({
				exitCode: 0,
				stdout: `${generationId}\n${proofToken}\n`,
			});

			await expect(launcher.status("ready")).resolves.toMatchObject({
				generationId,
				status: "ready",
				trackingEnabled: true,
			});
			expect(db.runs.at(-1)?.values).toContain("ready");
		});

		it.each([
			{ name: "timed out", result: { timedOut: true } },
			{ name: "truncated", result: { truncated: true } },
			{ name: "signaled", result: { signal: 15 } },
			{ name: "wrong token", result: {}, token: "tbg_wrong" },
		])(
			"rejects $name body proof and marks the lease failed",
			async ({ name, result, token }) => {
				const { db, launcher, sandbox } = await armedLease(name);
				sandbox.nativeExec.mockResolvedValue({
					exitCode: 0,
					stdout: `${generationId}\n${token ?? proofToken}\n`,
					...result,
				});

				await expect(launcher.status("ready")).rejects.toThrow(
					"Runtime body generation credential verification failed",
				);
				expect(db.runs.at(-1)?.values).toContain("failed");
			},
		);
	});

	it("touches heartbeat without resolving the Sandbox to read proof", async () => {
		const { db, launcher, getByName } = workstationFixture("tedi-warm");
		const generation = await launcher.arm({ requireToken: true });

		await launcher.heartbeat();
		expect(getByName).not.toHaveBeenCalled();
		expect(db.runs).toHaveLength(2);
		expect(db.runs.at(-1)?.values).toContain(generation.generationId);
		expect(db.runs.at(-1)?.sql).toContain("body_generation_heartbeat_at");
	});

	it("continues without a proof after an arm failure and retries when the store recovers", async () => {
		const options = { storeFails: true };
		const { launcher, getByName } = workstationFixture("tedi-store-failure", {
			db: createMockD1(options),
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				launcher.writeBodyGenerationProof(),
			).resolves.toBeUndefined();
			expect(getByName).not.toHaveBeenCalled();
			expect(warn.mock.calls).toEqual([
				[
					"[runtime-body] generation store operation failed",
					{
						operation: "arm",
						reason: "store_query_failed",
					},
				],
			]);
			options.storeFails = false;
			await expect(launcher.arm({ requireToken: true })).resolves.toMatchObject(
				{
					trackingEnabled: true,
					token: expect.any(String),
				},
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("reports readiness as untracked when the store cannot confirm the proof", async () => {
		const options = { storeFails: false };
		const { db, launcher, sandbox } = workstationFixture("tedi-read-failure", {
			db: createMockD1(options),
		});
		const generation = await launcher.arm({ requireToken: true });
		db.setFirstRow(generationRow(generation));
		sandbox.nativeExec.mockImplementation(async () => {
			options.storeFails = true;
			return {
				exitCode: 0,
				stdout: `${generation.generationId}\n${generation.token}\n`,
			};
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(launcher.status("ready")).resolves.toMatchObject({
				status: "ready",
				trackingEnabled: false,
			});
			expect(db.runs).toHaveLength(1);
			expect(warn.mock.calls).toEqual([
				[
					"[runtime-body] generation store operation failed",
					{
						operation: "read",
						reason: "store_query_failed",
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("agent generation without a body launcher", () => {
	it("forwards the current proof, preserves a live proof from another isolate, and refreshes it after expiry", async () => {
		const db = createMockD1();
		const params = {
			db,
			externalId: "agent-generation-fixture",
			record: {
				kind: "tedi" as const,
				id: "agent-generation-fixture",
				tediId: "agent-generation-fixture",
			},
		};
		db.setFirstRow({ bodyGenerationId: null });
		const first = await armAgentGeneration(params);
		if (!first) throw new Error("Expected an armed agent generation");
		db.setFirstRow(generationRow(first));
		await expect(armAgentGeneration(params)).resolves.toMatchObject({
			generationId: first.generationId,
			token: first.token,
		});
		const headers = attachBodyGenerationHeaders(new Headers(), first);
		expect(headers.get("X-Tedix-Body-Generation-Id")).toBe(first.generationId);
		expect(headers.get("X-Tedix-Body-Generation-Token")).toBe(first.token);
		const otherIsolate = {
			...generationRow(first),
			bodyGenerationId: "replacement-generation",
		};
		db.setFirstRow(otherIsolate);
		const unknownProof = await armAgentGeneration(params);
		expect(unknownProof).toBeNull();
		attachBodyGenerationHeaders(headers, unknownProof);
		expect(headers.has("X-Tedix-Body-Generation-Id")).toBe(false);
		expect(headers.has("X-Tedix-Body-Generation-Token")).toBe(false);
		expect(db.runs).toHaveLength(1);

		db.setFirstRow({
			...otherIsolate,
			bodyGenerationTokenExpiresAt: "2000-01-01T00:00:00.000Z",
		});
		const replacement = await armAgentGeneration(params);
		expect(replacement).toMatchObject({ token: expect.any(String) });
		expect(replacement?.generationId).not.toBe(otherIsolate.bodyGenerationId);
		expect(replacement?.token).not.toBe(first.token);
		expect(db.runs).toHaveLength(2);
	});

	it("does not forward a candidate when another request wins issuance", async () => {
		const db = createMockD1({ changes: 0 });
		db.setFirstRow({ bodyGenerationId: null });
		await expect(
			armAgentGeneration({
				db,
				externalId: "racing-agent",
				record: { kind: "tedi", id: "racing-agent", tediId: "racing-agent" },
			}),
		).resolves.toBeNull();
	});
});

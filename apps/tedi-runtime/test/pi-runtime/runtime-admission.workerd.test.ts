import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vite-plus/test";
import { RuntimeAdmissionDO } from "../../src/runtime-admission-do";
import { RuntimeAdmission } from "../../src/runtime-admission";
import type { PiRuntimeFixture } from "./worker";

const owner = { tediId: "tedi", orgId: "org", objectId: "object" };
const digest = "a".repeat(64);
const requestHash = "b".repeat(64);
const baseline = { owner, digest, complete: true, unknown: 0, nonterminal: 0 };

function withStorage(test: (storage: DurableObjectStorage) => Promise<void>) {
	const ns = (
		env as unknown as { PI_TEST: DurableObjectNamespace<PiRuntimeFixture> }
	).PI_TEST;
	return runInDurableObject(ns.get(ns.newUniqueId()), (_agent, state) =>
		test(state.storage),
	);
}

describe("runtime-neutral durable admission", () => {
	it("migrates settled retired accounting with fresh admission evidence and rolls back failed releases", async () => {
		await withStorage(async (storage) => {
			storage.sql.exec(
				"CREATE TABLE IF NOT EXISTS cf_agents_state(id TEXT PRIMARY KEY,state TEXT)",
			);
			storage.sql.exec(
				"INSERT OR REPLACE INTO cf_agents_state(id,state) VALUES('cf_state_row_id',?)",
				JSON.stringify({ tediId: owner.tediId, orgId: owner.orgId }),
			);
			const journal = {
				version: 1,
				runId: "old",
				fault: null,
				attempts: [
					{
						phase: "completed",
						acknowledged: true,
						effectsStarted: true,
						effectsSealed: true,
					},
				],
			};
			storage.kv.put("think-accounting:old", journal);
			storage.kv.put("pi-accounting:old", journal);
			const adapter = new RuntimeAdmissionDO(storage, owner);
			adapter.gate.initialize({
				operationId: "init",
				state: "active",
				evidence: await adapter.prepareEvidence("initialize"),
			});
			const migrate = (expectedGeneration: number) =>
				adapter.migrateLegacyAccounting({
					operationId: "cutover",
					expectedGeneration,
				});
			expect(() => migrate(1)).toThrow(/held generation/);
			const held = adapter.gate.hold({
				operationId: "hold",
				expectedGeneration: 1,
				evidence: await adapter.prepareEvidence("hold"),
			});
			storage.kv.put("think-accounting:old", {
				...journal,
				fault: "unsettled",
			});
			expect(() => migrate(held.generation)).toThrow(/accounting evidence/);
			storage.kv.put("think-accounting:old", journal);
			// A held in-flight claim must not be made runnable by migration.
			storage.sql.exec(
				"INSERT INTO runtime_admission_turns(id,record) VALUES(?,?)",
				"pending",
				JSON.stringify({
					turnId: "pending",
					requestHash,
					generation: 1,
					status: "running",
					completion: null,
				}),
			);
			expect(() => migrate(held.generation)).toThrow(
				/unresolved accepted claim/,
			);
			expect(storage.kv.get("think-accounting:old")).toEqual(journal);
			expect(
				storage.kv.get("runtime-retired-accounting:think-accounting:old"),
			).toBeUndefined();
			expect(adapter.read()).toEqual(held);
			storage.sql.exec(
				"DELETE FROM runtime_admission_turns WHERE id='pending'",
			);
			migrate(held.generation);
			expect(new RuntimeAdmissionDO(storage, owner).read()).toMatchObject({
				state: "active",
				generation: held.generation + 1,
				evidence: await adapter.prepareEvidence("release"),
			});
			expect(storage.kv.get("think-accounting:old")).toBeUndefined();
			expect(
				storage.kv.get("runtime-retired-accounting:think-accounting:old"),
			).toEqual(journal);
			expect(storage.kv.get("pi-accounting:old")).toEqual(journal);
		});
	});
	it("records an original receipt while quarantined and keeps the next hold durable", async () => {
		await withStorage(async (storage) => {
			const alarm = await storage.getAlarm();
			const claim = { turnId: "accepted", requestHash, generation: 1 };
			const open = () =>
				new RuntimeAdmission(storage, owner, () => ({
					...baseline,
					terminal: true,
					claim,
				}));
			const gate = open();
			gate.initialize({
				operationId: "init",
				state: "active",
				evidence: digest,
			});
			const request = {
				turnId: claim.turnId,
				requestHash,
				expectedGeneration: 1,
			};
			gate.beginTurn(request);
			gate.quarantine({
				operationId: "quarantine",
				expectedGeneration: 1,
				reason: "receipt pending",
			});
			const recovered = open();
			expect(() => recovered.assertTurn(claim)).toThrow(/denied/);
			const release = {
				operationId: "release",
				expectedGeneration: 2,
				evidence: digest,
			};
			expect(() => recovered.release(release)).toThrow(/unresolved/);
			recovered.completeTurn({ ...claim, evidence: digest });
			recovered.release(release);
			expect(open().beginTurn(request)).toMatchObject({
				newlyAccepted: false,
				claim: { status: "completed", completion: digest },
			});
			recovered.hold({
				operationId: "hold",
				expectedGeneration: 3,
				evidence: digest,
			});
			expect(() =>
				open().beginTurn({ ...request, turnId: "new", expectedGeneration: 4 }),
			).toThrow(/denied/);
			expect(await storage.getAlarm()).toEqual(alarm);
		});
	});
	it("quarantines an unverified baseline and refuses release with stale generation or incomplete evidence", async () => {
		await withStorage(async (storage) => {
			const gate = new RuntimeAdmission(storage, owner, () => ({
				...baseline,
				complete: false,
			}));
			gate.initialize({
				operationId: "quarantine",
				state: "quarantined",
				reason: "unverified baseline",
			});
			const release = (expectedGeneration: number) =>
				gate.release({
					operationId: "release",
					expectedGeneration,
					evidence: digest,
				});
			expect(() => release(2)).toThrow(/stale/);
			expect(() => release(1)).toThrow(/unverified/);
		});
	});
	it("keeps anonymous physical custody quarantined without fabricating tenant identity", async () => {
		await withStorage(async (storage) => {
			const anonymous = {
				tediId: null,
				orgId: null,
				objectId: "orphan-object",
			};
			const verify = () => ({
				...baseline,
				owner: anonymous,
			});
			const gate = new RuntimeAdmission(storage, anonymous, verify);
			expect(() =>
				gate.initialize({
					operationId: "active",
					state: "active",
					evidence: digest,
				}),
			).toThrow(/anonymous/);
			gate.initialize({
				operationId: "custody",
				state: "quarantined",
				reason: "unknown stored tenant identity",
			});
			expect(() =>
				gate.release({
					operationId: "release",
					expectedGeneration: 1,
					evidence: digest,
				}),
			).toThrow(/anonymous/);
			expect(() =>
				new RuntimeAdmission(
					storage,
					{ ...owner, objectId: anonymous.objectId },
					verify,
				).read(),
			).toThrow(/owner/);
		});
	});
});

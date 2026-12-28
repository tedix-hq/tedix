import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vite-plus/test";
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

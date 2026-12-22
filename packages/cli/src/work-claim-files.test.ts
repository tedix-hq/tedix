import { describe, expect, mock, test } from "bun:test";
import { claimFiles } from "./work-claim-files";

const ITEM = "11111111-1111-4111-8111-111111111111";
const KEY = "file:tedix:src/a.ts";
const receipt = (
	resources = [{ resourceKey: "api:release", quantity: 2 }],
) => ({
	workItemId: ITEM,
	workItemVersion: 7,
	admissionSpecRevision: "revision-3",
	resources,
	budget: { limitMicros: 100, reservationMicros: 30 },
});
const pool = {
	id: "22222222-2222-4222-8222-222222222222",
	orgId: ITEM,
	resourceKey: KEY,
	allocationMode: "exclusive",
	capacity: 1,
	ownerRef: "existing-owner",
	createdAt: "2026-09-19T00:00:00Z",
	updatedAt: null,
	version: 4,
};

describe("claim-files admission convenience", () => {
	test("does not retry stale admission CAS and reports created pools", async () => {
		const createPool = mock(() => ({ value: pool }));
		const replaceAdmission = mock(() => ({
			value: null,
			error: { code: "CONFLICT", status: 409, message: "stale version" },
		}));
		const result = await claimFiles(ITEM, [KEY], async (tool) => {
			switch (tool) {
				case "work.get_work_admission_specification":
					return { value: receipt() };
				case "work.list_work_resource_pools":
					return { value: { data: [], nextCursor: null } };
				case "work.put_work_resource_pool":
					return createPool();
				case "work.replace_work_admission_specification":
					return replaceAdmission();
				default:
					throw new Error(`Unexpected call ${tool}`);
			}
		});
		expect(result.error).toMatchObject({
			code: "CONFLICT",
			status: 409,
			createdResourceKeys: [KEY],
			replacementAttempted: true,
		});
		expect(createPool).toHaveBeenCalledTimes(1);
		expect(replaceAdmission).toHaveBeenCalledTimes(1);
	});

	test("names held and added counts when the total would pass 100", async () => {
		const held = Array.from({ length: 95 }, (_, i) => ({
			resourceKey: `file:tedix:old/${i}.ts`,
			quantity: 1,
		}));
		const added = Array.from(
			{ length: 10 },
			(_, i) => `file:tedix:new/${i}.ts`,
		);
		const call = mock(async () => ({ value: receipt(held) }));
		const result = await claimFiles(ITEM, added, call);
		expect(result.error?.message).toMatch(/\b95\b/);
		expect(result.error?.message).toMatch(/\b10\b/);
		expect(result.error?.message).toMatch(/\b100\b/);
		expect(call).toHaveBeenCalledTimes(1);
	});
});

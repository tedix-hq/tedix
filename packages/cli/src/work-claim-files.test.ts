import { describe, expect, test } from "bun:test";
import { claimFiles } from "./work-claim-files";

const ITEM = "11111111-1111-4111-8111-111111111111";
const CURSOR = "22222222-2222-4222-8222-222222222222";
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
const pool = (resourceKey: string, extra = {}) => ({
	id: CURSOR,
	orgId: ITEM,
	resourceKey,
	allocationMode: "exclusive",
	capacity: 1,
	ownerRef: "existing-owner",
	createdAt: "2026-09-19T00:00:00Z",
	updatedAt: null,
	version: 4,
	...extra,
});
const page = (keys: string[], nextCursor: string | null = null) => ({
	data: keys.map((key) => ({
		pool: pool(key),
		activeReserved: 1,
		effectiveAvailable: 0,
	})),
	nextCursor,
});
const conflict = {
	value: null,
	error: { code: "CONFLICT", status: 409, message: "stale version" },
};

type Input = Record<string, unknown>;
function gateway(
	override?: (
		tool: string,
		input: Input,
	) =>
		| {
				value: unknown;
				error?: { code?: string; status?: number; message: string };
		  }
		| undefined,
) {
	const calls: { tool: string; input: Input }[] = [];
	const call = async (tool: string, input: Input) => {
		calls.push({ tool, input });
		if (tool.endsWith("list_work_resource_pools")) {
			expect(input).toEqual({ resourceKey: expect.any(String), limit: 1 });
		}
		const result = override?.(tool, input);
		if (result) return result;
		if (tool.endsWith("get_work_admission_specification"))
			return { value: receipt() };
		if (tool.endsWith("list_work_resource_pools")) return { value: page([]) };
		if (tool.endsWith("put_work_resource_pool"))
			return { value: pool(String(input.resourceKey)) };
		if (tool.endsWith("replace_work_admission_specification"))
			return {
				value: {
					...receipt(),
					...(input.specification as object),
					workItemVersion: 8,
					admissionSpecRevision: "revision-4",
				},
			};
		throw new Error(`Unexpected call ${tool}`);
	};
	return {
		call,
		calls,
		writes: () => calls.filter(({ tool }) => /put_|replace_/.test(tool)),
	};
}

describe("claim-files admission convenience", () => {
	test("does not retry stale admission CAS and reports created pools", async () => {
		const g = gateway((tool) =>
			tool.endsWith("replace_work_admission_specification")
				? conflict
				: undefined,
		);
		const result = await claimFiles(ITEM, [KEY], g.call);
		expect(result.error).toMatchObject({
			code: "CONFLICT",
			status: 409,
			createdResourceKeys: [KEY],
			replacementAttempted: true,
		});
		expect(result.error?.message).toContain("re-read before retrying");
		expect(g.writes()).toHaveLength(2);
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
		const g = gateway((tool) =>
			tool.endsWith("get_work_admission_specification")
				? { value: receipt(held) }
				: undefined,
		);
		const result = await claimFiles(ITEM, added, g.call);
		expect(result.error?.message).toContain("already holds 95 resources");
		expect(result.error?.message).toContain("adds 10");
		expect(result.error?.message).toContain("at most 100");
		expect(g.calls.map(({ tool }) => tool)).toEqual([
			"work.get_work_admission_specification",
		]);
	});
});

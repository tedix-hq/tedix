import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import { resolveTedi } from "./resolve";
import { getWorkstationLeaseBundle } from "./workstation/persistence";
// The loopback binding lazily imports this graph on its first request.
import "./index";

// The runtime exposes a module Worker's default object handler here, while the
// generated loopback type only enumerates RPC-compatible named exports.
const worker = (exports as typeof exports & { default: Fetcher }).default;
const internalWorker = (
	exports as typeof exports & { InternalEntrypoint: Fetcher }
).InternalEntrypoint;

vi.mock("./resolve", { spy: true });
vi.mock("./workstation/persistence", { spy: true });

describe("tedi edge Worker boundary", () => {
	it("serves health through the real workerd entry", async () => {
		const response = await worker.fetch("https://tedi.tedix.dev/health");

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "ok",
			service: "tedi",
			env: "development",
			// Builds stamp GIT_SHA, else GITHUB_SHA (set on Actions), else "unknown".
			deployedSha: expect.stringMatching(/^(?:unknown|[0-9a-f]{40})$/),
			// The test mode binds no other Worker.
			runtimeDeployedSha: "unbound",
		});
	});

	it("strips a forged service-binding marker from public requests", async () => {
		const response = await worker.fetch(
			"https://tedi.tedix.dev/internal/workstation/reap",
			{ method: "POST", headers: { "X-Service-Binding": "tedix-api" } },
		);

		expect(response.status).toBe(401);
	});

	it.each(["join", "release"])(
		"returns the same %s response for missing and foreign leases",
		async (action) => {
			const tedi = {
				id: "test-tedi",
				organizationId: "test-org",
			} as NonNullable<Awaited<ReturnType<typeof resolveTedi>>>;
			vi.mocked(resolveTedi)
				.mockResolvedValueOnce(tedi)
				.mockResolvedValueOnce(tedi);
			vi.mocked(getWorkstationLeaseBundle).mockResolvedValueOnce(null);
			const request = (leaseId: string) =>
				internalWorker.fetch(
					`https://tedi.tedix.dev/api/admin/workstation/${action}`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
							"X-Tedix-Workstation": "true",
						},
						body: JSON.stringify({ leaseId }),
					},
				);
			const missing = await request("missing-lease");
			const missingBody = await missing.text();

			vi.mocked(getWorkstationLeaseBundle).mockResolvedValueOnce({
				workstationLease: {
					id: "foreign-lease",
					organizationId: "foreign-org",
					attemptId: "foreign-attempt",
				},
			} as NonNullable<Awaited<ReturnType<typeof getWorkstationLeaseBundle>>>);
			const foreign = await request("foreign-lease");

			expect(missing.status).toBe(404);
			expect(foreign.status).toBe(404);
			expect(await foreign.text()).toBe(missingBody);
			expect(JSON.parse(missingBody)).toEqual({
				ok: false,
				error: "workstation lease not found",
			});
		},
	);

	it("binds local storage and no remote-only binding", () => {
		const bindings = env as unknown as Record<string, unknown>;
		expect(bindings.DB).toBeDefined();
		expect(bindings.TEDI_STORAGE).toBeDefined();
		expect(bindings.ARTIFACTS).toBeUndefined();
	});
});

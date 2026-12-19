import { listReapableWorkstationBodies } from "@tedix/db/queries/workstation-readiness";
import { expect, it, vi } from "vite-plus/test";
import { workstationReaper } from "./workstation-reaper";

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: vi.fn() }));
vi.mock("@tedix/db/queries/workstation-readiness", () => ({
	listReapableWorkstationBodies: vi.fn(),
}));
vi.mock("../core-store", () => ({ coreStoreReady: () => true }));

it("reports a hung destroy without blocking other workstation bodies", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const bodies = ["hung-body", "ready-body", "failed-body"].map(
			(instanceName) => ({
				instanceName,
				instanceId: instanceName,
				lastObservedAt: null,
				leaseCount: 1,
				orgId: null,
			}),
		);
		vi.mocked(listReapableWorkstationBodies).mockResolvedValue(bodies);
		const destroy = {
			"hung-body": vi.fn(() => new Promise<void>(() => {})),
			"ready-body": vi.fn().mockResolvedValue(undefined),
			"failed-body": vi.fn().mockRejectedValue(new Error("RPC unavailable")),
		};
		const responsePromise = Promise.resolve(
			workstationReaper.request(
				"/internal/workstation/reap",
				{ method: "POST", headers: { "X-Service-Binding": "true" } },
				{
					TEDI_WORKSTATION_RUNTIME_SANDBOX: {
						getByName: (name: keyof typeof destroy) => ({
							destroy: destroy[name],
						}),
					},
				},
			),
		);

		await vi.advanceTimersByTimeAsync(0);
		for (const call of Object.values(destroy))
			expect(call).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(20_000);

		const response = await responsePromise;
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			ok: true,
			candidates: 3,
			results: [
				{
					instanceName: "hung-body",
					leaseCount: 1,
					reaped: false,
					error: "destroy_timeout",
				},
				{ instanceName: "ready-body", leaseCount: 1, reaped: true },
				{
					instanceName: "failed-body",
					leaseCount: 1,
					reaped: false,
					error: "destroy_failed",
				},
			],
		});
		const warnings = warn.mock.calls.map(([line]) => JSON.parse(line));
		expect(warnings).toEqual([
			expect.objectContaining({
				instanceName: "failed-body",
				code: "destroy_failed",
				exception: expect.objectContaining({ message: "RPC unavailable" }),
			}),
			expect.objectContaining({
				instanceName: "hung-body",
				code: "destroy_timeout",
				exception: expect.objectContaining({
					type: "SandboxDestroyTimeoutError",
				}),
			}),
		]);
	} finally {
		warn.mockRestore();
		vi.useRealTimers();
	}
});

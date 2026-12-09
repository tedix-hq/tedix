import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => {
	const rows = new Map<string, unknown>();
	const container = {
		running: false,
		images: { workstation: "registry/workstation@sha256:one" },
		start: vi.fn((_: unknown) => {
			container.running = true;
		}),
		inspect: vi.fn(async () =>
			container.running
				? { image: container.images.workstation, labels: {} }
				: null,
		),
		setInactivityTimeout: vi.fn(async () => undefined),
		exec: vi.fn(async (_argv: string[], _options?: ContainerExecOptions) => ({
			stdin: new WritableStream(),
			exitCode: Promise.resolve(0),
			output: async () => ({
				exitCode: 0,
				stdout: new ArrayBuffer(0),
				stderr: new ArrayBuffer(0),
			}),
		})),
		snapshotContainer: vi.fn(async () => ({ id: "snapshot-1", size: 10 })),
		destroy: vi.fn(async () => {
			container.running = false;
		}),
		interceptAllOutboundHttp: vi.fn(async () => undefined),
		interceptOutboundHttps: vi.fn(async () => undefined),
	};
	return {
		rows,
		container,
		source: {
			exportResumeArchive: vi.fn(
				async (_id: string, _target: WritableStream) => undefined,
			),
			destroy: vi.fn(async () => undefined),
		},
		alarm: null as number | null,
	};
});

vi.mock("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
	RpcTarget: class {},
	DurableObject: class {
		constructor(
			readonly ctx: unknown,
			readonly env: unknown,
		) {}
	},
}));
vi.mock("@cloudflare/sandbox", () => ({
	Files: class {
		async mkdir() {}
		async writeFile() {}
		async readFile() {
			return new Response("");
		}
	},
}));
vi.mock("./egress", () => ({ outboundEgressHandler: vi.fn() }));

import { TediWorkstationRuntimeSandbox } from "./index";

const policy = {
	leaseId: "lease-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	workstationId: "workstation-1",
	workItemId: "work-1",
};
const savedOnOldImage = () => ({
	createdAt: "2026-10-01T00:00:00.000Z",
	expiresAt: "2099-10-01T00:00:00.000Z",
	fence: policy,
	image: "registry/workstation@sha256:old",
	snapshot: { id: "snapshot-1", size: 10 },
});
const host = () =>
	new TediWorkstationRuntimeSandbox(
		{
			container: fixture.container,
			id: { name: "workstation-1", toString: () => "native-id" },
			blockConcurrencyWhile: (callback: () => Promise<void>) => callback(),
			waitUntil: (_task: Promise<unknown>) => {},
			storage: {
				get: async (key: string) => fixture.rows.get(key),
				put: async (key: string, value: unknown) =>
					fixture.rows.set(key, value),
				delete: async (key: string) => fixture.rows.delete(key),
				getAlarm: async () => fixture.alarm,
				setAlarm: async (at: number) => {
					fixture.alarm = at;
				},
			},
			exports: {
				WorkstationOutbound: () => ({}),
			},
		} as never,
		{
			ENVIRONMENT: "test",
			TediWorkstationRuntimeSandbox: {
				newUniqueId: () => "disposable-id",
				get: () => fixture.source,
			},
		} as never,
	);

beforeEach(() => {
	fixture.rows.clear();
	fixture.alarm = null;
	fixture.container.running = false;
	fixture.container.images.workstation = "registry/workstation@sha256:one";
	for (const fn of [
		fixture.container.start,
		fixture.container.inspect,
		fixture.container.exec,
		fixture.container.snapshotContainer,
		fixture.container.destroy,
		fixture.source.exportResumeArchive,
		fixture.source.destroy,
	])
		fn.mockReset();
});

describe("workstation HTTPS interception trust", () => {
	it("installs the interception CA into the system bundle on configure", async () => {
		await host().setOutboundPolicy(policy);
		await host().readFile("/workspace");
		const [argv] = fixture.container.exec.mock.calls.at(-1) as unknown as [
			string[],
		];
		expect(argv[2]).toContain("update-ca-certificates");
		expect(argv[2]).toContain(
			"/etc/cloudflare/certs/cloudflare-containers-ca.crt",
		);
	});

	it("fails the start when the CA cannot be trusted", async () => {
		fixture.container.exec.mockImplementationOnce(async () => ({
			stdin: new WritableStream(),
			exitCode: Promise.resolve(1),
			output: async () => ({
				exitCode: 1,
				stdout: new ArrayBuffer(0),
				stderr: new TextEncoder().encode("CA did not arrive")
					.buffer as ArrayBuffer,
			}),
		}));
		await expect(host().readFile("/workspace")).rejects.toThrow(
			"CA did not arrive",
		);
	});
});

describe("native workstation snapshot resume", () => {
	it("runs a queued command on the restored disk and skips idle snapshots during its 20-minute build", async () => {
		const minute = 60_000;
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		const diskMarker = "work saved before idle";
		let disk = "";
		let savedDisk = "";
		let buildStartedAt: number | undefined;
		let buildInput: string | undefined;
		const snapshotStarted = Promise.withResolvers<void>();
		const snapshotReady = Promise.withResolvers<void>();
		const destroyStarted = Promise.withResolvers<void>();
		const destroyReady = Promise.withResolvers<void>();
		const { container } = fixture;
		container.snapshotContainer.mockImplementationOnce(async () => {
			savedDisk = disk;
			snapshotStarted.resolve();
			await snapshotReady.promise;
			return { id: "snapshot-1", size: 10 };
		});
		container.destroy.mockImplementationOnce(async () => {
			destroyStarted.resolve();
			await destroyReady.promise;
			disk = "";
			container.running = false;
		});
		container.start.mockImplementation((options) => {
			container.running = true;
			disk =
				(options as ContainerStartupOptions).containerSnapshot?.id ===
				"snapshot-1"
					? savedDisk
					: "";
		});
		container.exec.mockImplementation(async (argv) => {
			if (argv[3] === "tedix-run") {
				buildStartedAt = now;
				buildInput = disk;
			}
			const active =
				argv[3] === "active-processes" &&
				buildStartedAt !== undefined &&
				now - buildStartedAt < 20 * minute;
			return {
				stdin: new WritableStream(),
				exitCode: Promise.resolve(0),
				output: async () => ({
					exitCode: 0,
					stdout: new TextEncoder().encode(active ? "active\n" : "")
						.buffer as ArrayBuffer,
					stderr: new ArrayBuffer(0),
				}),
			};
		});
		const fire = (instance: ReturnType<typeof host>) => {
			expect(fixture.alarm).toBe(now);
			fixture.alarm = null;
			return instance.alarm();
		};
		const first = host();
		try {
			await first.setOutboundPolicy(policy);
			await first.readFile("/workspace");
			disk = diskMarker;
			now += 9 * minute;
			const idle = fire(first);
			await snapshotStarted.promise;
			const build = first.startProcess("build", ["build"], {
				timeout: 20 * minute,
			});
			snapshotReady.resolve();
			await destroyStarted.promise;
			expect(buildInput).toBeUndefined();
			destroyReady.resolve();
			await idle;
			await build;
			expect(buildInput).toBe(diskMarker);
			expect(container.start).toHaveBeenLastCalledWith(
				expect.objectContaining({ containerSnapshot: { id: "snapshot-1" } }),
			);
			expect(fixture.rows.has("native-resume-snapshot")).toBe(false);

			// A new Durable Object instance must see the command on the native disk.
			const restarted = host();
			for (const elapsed of [9, 18, 27]) {
				now += 9 * minute;
				await fire(restarted);
				const snapshots = elapsed < 20 ? 1 : 2;
				expect(container.snapshotContainer).toHaveBeenCalledTimes(snapshots);
				expect(container.destroy).toHaveBeenCalledTimes(snapshots);
			}
		} finally {
			snapshotReady.resolve();
			destroyReady.resolve();
			clock.mockRestore();
		}
	});

	it("imports a saved workspace into the new image before exposing it", async () => {
		fixture.rows.set("native-resume-snapshot", savedOnOldImage());
		const resumed = host();
		await resumed.setOutboundPolicy(policy);
		await Promise.all([
			resumed.readFile("/workspace"),
			resumed.readFile("/workspace/repos"),
		]);
		expect(fixture.container.start).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ image: "registry/workstation@sha256:one" }),
		);
		expect(fixture.source.exportResumeArchive).toHaveBeenCalledExactlyOnceWith(
			"snapshot-1",
			expect.any(WritableStream),
		);
		expect(fixture.container.exec).toHaveBeenCalledWith(
			["/bin/sh", "-c", expect.stringContaining("tar --ignore-zeros")],
			{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
		);
		expect(fixture.source.destroy).toHaveBeenCalledTimes(1);
		expect(fixture.rows.has("native-resume-snapshot")).toBe(false);
	});

	it("retains the snapshot and destroys the partial image if import fails", async () => {
		fixture.rows.set("native-resume-snapshot", savedOnOldImage());
		fixture.container.exec.mockResolvedValueOnce({
			stdin: new WritableStream(),
			exitCode: Promise.resolve(1),
			output: async () => ({
				exitCode: 1,
				stdout: new ArrayBuffer(0),
				stderr: new ArrayBuffer(0),
			}),
		});
		const resumed = host();
		await resumed.setOutboundPolicy(policy);
		await expect(resumed.readFile("/workspace")).rejects.toThrow(
			"could not import",
		);
		expect(fixture.container.running).toBe(false);
		expect(fixture.rows.get("native-resume-snapshot")).toMatchObject({
			migrationStarted: true,
			snapshot: { id: "snapshot-1" },
		});
		await resumed.readFile("/workspace");
		expect(fixture.rows.has("native-resume-snapshot")).toBe(false);
	});

	it("deletes a mismatched lease snapshot even when the image changed", async () => {
		fixture.rows.set("native-resume-snapshot", savedOnOldImage());
		const instance = host();
		await instance.setOutboundPolicy({ ...policy, leaseId: "lease-2" });
		await instance.readFile("/workspace");
		expect(fixture.container.start).toHaveBeenLastCalledWith(
			expect.objectContaining({
				image: "registry/workstation@sha256:one",
			}),
		);
		expect(fixture.rows.has("native-resume-snapshot")).toBe(false);
		expect(fixture.source.exportResumeArchive).not.toHaveBeenCalled();
	});

	it("falls back to the declared image when the provider rejects restore", async () => {
		fixture.rows.set("native-resume-snapshot", {
			createdAt: "2026-10-01T00:00:00.000Z",
			expiresAt: "2099-10-01T00:00:00.000Z",
			fence: policy,
			image: fixture.container.images.workstation,
			snapshot: { id: "snapshot-1", size: 10 },
		});
		fixture.container.start
			.mockImplementationOnce(() => {
				throw new Error("snapshot expired");
			})
			.mockImplementationOnce(() => {
				fixture.container.running = true;
			});
		const instance = host();
		await instance.setOutboundPolicy(policy);
		await instance.readFile("/workspace");
		expect(fixture.container.start).toHaveBeenCalledTimes(2);
		expect(fixture.container.start).toHaveBeenLastCalledWith(
			expect.objectContaining({ image: fixture.container.images.workstation }),
		);
		expect(fixture.rows.has("native-resume-snapshot")).toBe(false);
	});

	it("counts a resume without a snapshot as one new-disk result, never a cold start", async () => {
		const analytics = { writeDataPoint: vi.fn() };
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const resumes = () =>
			analytics.writeDataPoint.mock.calls.filter(
				([point]) => point.blobs[1] === "resume",
			);
		const start = () => {
			const instance = host();
			(
				instance as unknown as { env: { RUNTIME_ANALYTICS: unknown } }
			).env.RUNTIME_ANALYTICS = analytics;
			return instance;
		};
		fixture.container.start.mockImplementation(() => {
			fixture.container.running = true;
		});
		const first = start();
		await first.setOutboundPolicy(policy);
		await first.readFile("/workspace");
		expect(resumes()).toHaveLength(0);

		// The container went away without a saved snapshot.
		fixture.container.running = false;
		const second = start();
		await second.setOutboundPolicy(policy);
		await second.readFile("/workspace");
		expect(resumes()).toEqual([
			[
				{
					blobs: ["workstation_snapshot", "resume", "success", "no_snapshot"],
					doubles: [expect.any(Number), 0, 0],
				},
			],
		]);

		fixture.container.running = false;
		fixture.container.start.mockImplementationOnce(() => {
			throw new Error("no capacity");
		});
		const third = start();
		await third.setOutboundPolicy(policy);
		await expect(third.readFile("/workspace")).rejects.toThrow();
		expect(resumes().at(-1)?.[0].blobs).toEqual([
			"workstation_snapshot",
			"resume",
			"failure",
			"start_failed",
		]);
		info.mockRestore();
	});
});

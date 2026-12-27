import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const imageCommandEnvironment = {
	HOME: "/home/tedi",
	NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
	REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
	GIT_TERMINAL_PROMPT: "0",
};

const { fixture, execResult } = vi.hoisted(() => {
	const execResult = (exitCode = 0, stdout = "", stderr = "") => ({
		stdin: new WritableStream(),
		exitCode: Promise.resolve(exitCode),
		output: async () => ({
			exitCode,
			stdout: new TextEncoder().encode(stdout).buffer as ArrayBuffer,
			stderr: new TextEncoder().encode(stderr).buffer as ArrayBuffer,
		}),
	});
	const rows = new Map<string, unknown>();
	const container = {
		running: false,
		images: { workstation: "registry/workstation@sha256:one" },
		start: vi.fn((_: ContainerStartupOptions) => {
			container.running = true;
		}),
		inspect: vi.fn(async () =>
			container.running
				? { image: container.images.workstation, labels: {} }
				: null,
		),
		setInactivityTimeout: vi.fn(async () => undefined),
		exec: vi.fn(async (_argv: string[], _options?: ContainerExecOptions) =>
			execResult(),
		),
		snapshotContainer: vi.fn(async () => ({ id: "snapshot-1", size: 10 })),
		destroy: vi.fn(async () => {
			container.running = false;
		}),
		interceptAllOutboundHttp: vi.fn(async () => undefined),
		interceptOutboundHttps: vi.fn(async () => undefined),
	};
	return {
		execResult,
		fixture: {
			rows,
			container,
			source: {
				exportResumeArchive: vi.fn(
					async (_id: string, _target: WritableStream) => undefined,
				),
				destroy: vi.fn(async () => undefined),
			},
			alarm: null as number | null,
		},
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
	SandboxFileError: { is: () => false },
	Files: class {
		async mkdir() {}
		async writeFile() {}
		async readFile(path: string) {
			if (path === "/usr/local/share/tedix-command-env.json")
				return Response.json(imageCommandEnvironment);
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
const snapshotKey = "native-resume-snapshot";
function saveSnapshot(image = "registry/workstation@sha256:old") {
	fixture.rows.set(snapshotKey, {
		createdAt: "2026-10-01T00:00:00.000Z",
		expiresAt: "2099-10-01T00:00:00.000Z",
		fence: policy,
		image,
		snapshot: { id: "snapshot-1", size: 10 },
	});
}
const host = (analytics?: Pick<AnalyticsEngineDataset, "writeDataPoint">) =>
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
			CLOUDFLARE_API_TOKEN: "worker-only-test-token",
			RUNTIME_ANALYTICS: analytics,
			TediWorkstationRuntimeSandbox: {
				newUniqueId: () => "disposable-id",
				get: () => fixture.source,
			},
		} as never,
	);

async function workstation(fence = policy) {
	const instance = host();
	await instance.setOutboundPolicy(fence);
	return instance;
}

beforeEach(() => {
	vi.resetAllMocks();
	fixture.rows.clear();
	fixture.alarm = null;
	fixture.container.running = false;
});

describe("workstation HTTPS interception trust", () => {
	it("starts commands with image defaults and explicit overrides only", async () => {
		const sandbox = await workstation();
		await sandbox.exec(["node", "--version"]);
		await sandbox.startProcess("override", ["node", "--version"], {
			env: { HOME: "/workspace/custom-home", EXPLICIT: "yes" },
		});

		const commandEnvironments = fixture.container.exec.mock.calls
			.filter(([argv]) => argv[3] === "tedix-run")
			.map(([, options]) => options?.env);
		expect(commandEnvironments).toEqual([
			imageCommandEnvironment,
			{
				...imageCommandEnvironment,
				HOME: "/workspace/custom-home",
				EXPLICIT: "yes",
			},
		]);
	});

	it("installs the interception CA into the system bundle on configure", async () => {
		await (await workstation()).readFile("/workspace");
		const scripts = fixture.container.exec.mock.calls.map(([argv]) => argv[2]);
		expect(scripts).toContainEqual(
			expect.stringMatching(
				/cloudflare-containers-ca\.crt[\s\S]*update-ca-certificates/,
			),
		);
	});

	it("applies a changed policy once and every policy again after a restart", async () => {
		const { container } = fixture;
		const applied = () => container.interceptOutboundHttps.mock.calls.length;
		container.start.mockImplementation(() => {
			container.running = true;
		});
		container.exec.mockImplementation(async () => execResult());
		const instance = await workstation();
		await instance.readFile("/workspace");
		await instance.setOutboundPolicy({ ...policy });
		expect(applied()).toBe(1);
		await instance.setOutboundPolicy({ ...policy, traceId: "trace-2" });
		expect(applied()).toBe(2);
		expect(fixture.rows.get("outbound-params")).toMatchObject({
			traceId: "trace-2",
		});
		container.running = false;
		await instance.readFile("/workspace");
		expect(applied()).toBe(3);
		// A reloaded object cannot know what its container has.
		await host().setOutboundPolicy({ ...policy, traceId: "trace-2" });
		expect(applied()).toBe(4);
	});

	it("fails the start when the CA cannot be trusted", async () => {
		fixture.container.exec.mockResolvedValueOnce(
			execResult(1, "", "CA did not arrive"),
		);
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
			disk = options.containerSnapshot?.id === "snapshot-1" ? savedDisk : "";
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
			return execResult(0, active ? "active\n" : "");
		});
		const fire = (instance: ReturnType<typeof host>) => {
			expect(fixture.alarm).toBe(now);
			fixture.alarm = null;
			return instance.alarm();
		};
		try {
			const first = await workstation();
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
			expect(fixture.rows.has(snapshotKey)).toBe(false);

			const restarted = host();
			for (let alarm = 0; alarm < 2; alarm++) {
				now += 9 * minute;
				await fire(restarted);
				expect(container.snapshotContainer).toHaveBeenCalledTimes(1);
				expect(container.running).toBe(true);
			}
			now += 9 * minute;
			await fire(restarted);
			expect(container.snapshotContainer).toHaveBeenCalledTimes(2);
			expect(container.running).toBe(false);
		} finally {
			snapshotReady.resolve();
			destroyReady.resolve();
			clock.mockRestore();
		}
	});

	it("imports a saved workspace only once for concurrent readers", async () => {
		saveSnapshot();
		const imported = execResult();
		fixture.container.exec.mockResolvedValueOnce(imported);
		const resumed = await workstation();
		await Promise.all([
			resumed.readFile("/workspace"),
			resumed.readFile("/workspace/repos"),
		]);
		expect(fixture.container.start).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ image: fixture.container.images.workstation }),
		);
		expect(fixture.source.exportResumeArchive).toHaveBeenCalledExactlyOnceWith(
			"snapshot-1",
			imported.stdin,
		);
		expect(fixture.source.destroy).toHaveBeenCalledTimes(1);
		expect(fixture.rows.has(snapshotKey)).toBe(false);
	});

	it("retains the snapshot and destroys the partial image if import fails", async () => {
		saveSnapshot();
		fixture.container.exec.mockResolvedValueOnce(execResult(1));
		const resumed = await workstation();
		await expect(resumed.readFile("/workspace")).rejects.toThrow(
			"could not import",
		);
		expect(fixture.container.running).toBe(false);
		await resumed.readFile("/workspace");
		expect(
			fixture.source.exportResumeArchive.mock.calls.map(([id]) => id),
		).toEqual(["snapshot-1", "snapshot-1"]);
	});

	it("deletes a mismatched lease snapshot even when the image changed", async () => {
		saveSnapshot();
		const instance = await workstation({ ...policy, leaseId: "lease-2" });
		await instance.readFile("/workspace");
		expect(fixture.rows.has(snapshotKey)).toBe(false);
		expect(fixture.source.exportResumeArchive).not.toHaveBeenCalled();
		expect(fixture.container.start).toHaveBeenCalledExactlyOnceWith(
			expect.not.objectContaining({ containerSnapshot: expect.anything() }),
		);
	});

	it("falls back to the declared image when the provider rejects restore", async () => {
		saveSnapshot(fixture.container.images.workstation);
		fixture.container.start.mockImplementationOnce(() => {
			throw new Error("snapshot expired");
		});
		const instance = await workstation();
		await instance.readFile("/workspace");
		expect(
			fixture.container.start.mock.calls.map(([options]) => options),
		).toEqual([
			expect.objectContaining({ containerSnapshot: { id: "snapshot-1" } }),
			expect.objectContaining({ image: fixture.container.images.workstation }),
		]);
		expect(fixture.rows.has(snapshotKey)).toBe(false);
	});

	it("counts one result per resume without a snapshot and none on first boot", async () => {
		const writeDataPoint = vi.fn<AnalyticsEngineDataset["writeDataPoint"]>();
		const resumes = () =>
			writeDataPoint.mock.calls
				.map(([point]) => point?.blobs)
				.filter((blobs) => blobs?.[1] === "resume")
				.map((blobs) => blobs?.slice(2));
		const first = host({ writeDataPoint });
		await first.readFile("/workspace");
		expect(resumes()).toHaveLength(0);

		// The container went away without a saved snapshot.
		fixture.container.running = false;
		await host({ writeDataPoint }).readFile("/workspace");
		expect(resumes()).toEqual([["success", "no_snapshot"]]);

		fixture.container.running = false;
		fixture.container.start.mockImplementationOnce(() => {
			throw new Error("no capacity");
		});
		await expect(
			host({ writeDataPoint }).readFile("/workspace"),
		).rejects.toThrow("no capacity");
		expect(resumes()).toEqual([
			["success", "no_snapshot"],
			["failure", "start_failed"],
		]);
	});
});

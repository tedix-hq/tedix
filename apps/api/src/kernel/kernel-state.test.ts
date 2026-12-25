import { describe, expect, it, vi } from "vite-plus/test";

describe("durable kernel turn lifecycle", () => {
	it("clears every legacy recall batch on activation and preserves other keys", async () => {
		const { KernelDOv4 } = await import("./kernel-do");
		const rows = new Map<string, unknown>([
			["history-checkpoint:home:main", {}],
		]);
		for (let index = 0; index < 129; index++) {
			rows.set(`relevance-recall:home:${index}`, { v: 1 });
		}
		const storage = {
			list: async ({ prefix, limit }: { prefix: string; limit: number }) =>
				new Map(
					[...rows].filter(([key]) => key.startsWith(prefix)).slice(0, limit),
				),
			delete: vi.fn(async (keys: string[]) => {
				for (const key of keys) rows.delete(key);
			}),
		};
		const fake = {
			state: { organizationId: null },
			env: { CORE_DATABASE_URL: "postgres://unused/tedix" },
			ctx: { id: {}, storage, waitUntil: vi.fn() },
			turnContextModule: async () => ({}),
		};

		await KernelDOv4.prototype.onStart.call(fake as unknown as KernelDOv4);

		expect(storage.delete.mock.calls.map(([keys]) => keys.length)).toEqual([
			128, 1,
		]);
		expect([...rows.keys()]).toEqual(["history-checkpoint:home:main"]);
	});

	it("retains the watchdog when a turn fails before settlement", async () => {
		const { KernelDOv4 } = await import("./kernel-do");
		const states: Array<Record<string, unknown>> = [];
		const pending: Promise<unknown>[] = [];
		const end = vi.fn(async () => {});
		const cancelSchedule = vi.fn(async () => {});
		let resolveWatchdog: (id: string) => void = () => {};
		const watchdogArmed = new Promise<string>((resolve) => {
			resolveWatchdog = resolve;
		});
		const fake = {
			state: { organizationId: null, activeTurn: null },
			env: {
				CORE_DATABASE_URL: "postgres://unused/tedix",
				KERNEL_ASYNC_PLANNER: "true",
			},
			setState(state: Record<string, unknown>) {
				this.state = state as typeof this.state;
				states.push(state);
			},
			armTurnWatchdog: vi.fn(() => watchdogArmed),
			readPersistedHistoryCheckpoint: async () => null,
			storePersistedHistoryCheckpoint: async () => undefined,
			readInventorySnapshot: async () => null,
			storeInventorySnapshot: async () => undefined,
			schedule: vi.fn(async () => ({ id: "watchdog" })),
			turnContext: async () => ({}),
			startTurnProgress: () => ({
				onProgress: () => {},
				flush: async () => {},
				end,
			}),
			turnAbortControllers: new Map(),
			cancelSchedule,
			ctx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
			afterTurnMaintenance: vi.fn(async () => {}),
			onTurnEnded: vi.fn(async () => {}),
		};
		type TurnInput = Parameters<typeof KernelDOv4.prototype.processTurn>[0];
		const input = {
			organizationId: "org-1",
			runId: "run-1",
			conversationId: "home:main",
			runRowMetadata: {},
			content: "hello",
		} as TurnInput;
		const process = KernelDOv4.prototype.processTurn as unknown as (
			this: typeof fake,
			input: TurnInput,
		) => Promise<unknown>;
		const processing = process.call(fake, input);
		await vi.waitFor(() =>
			expect(fake.armTurnWatchdog).toHaveBeenCalledWith(input),
		);
		expect(fake.schedule).not.toHaveBeenCalled();
		resolveWatchdog("watchdog");
		await processing;
		expect(states[0]).toMatchObject({ organizationId: "org-1" });
		expect(fake.afterTurnMaintenance).toHaveBeenCalledWith("org-1");
		const plannerInput = {
			...input,
			ingressWatchdogId: "watchdog",
		};
		expect(fake.schedule).toHaveBeenCalledWith(
			0,
			"runPlannerStep",
			plannerInput,
		);
		expect(fake.armTurnWatchdog.mock.invocationCallOrder[0]).toBeLessThan(
			fake.schedule.mock.invocationCallOrder[0]!,
		);
		expect(fake.afterTurnMaintenance.mock.invocationCallOrder[0]).toBeLessThan(
			fake.schedule.mock.invocationCallOrder[0]!,
		);
		lifecycleWork.mockRejectedValueOnce(new Error("turn failure"));
		const run = KernelDOv4.prototype.runPlannerStep as unknown as (
			this: typeof fake,
			input: TurnInput,
		) => Promise<unknown>;
		await expect(run.call(fake, plannerInput)).rejects.toThrow("turn failure");
		expect(end).toHaveBeenCalledOnce();
		expect(fake.armTurnWatchdog).toHaveBeenCalledOnce();
		expect(cancelSchedule).not.toHaveBeenCalled();
		expect(fake.turnAbortControllers.size).toBe(0);
		expect(fake.afterTurnMaintenance).toHaveBeenCalledTimes(2);
		lifecycleWork.mockResolvedValueOnce({ status: "completed" });
		await expect(run.call(fake, plannerInput)).resolves.toEqual({
			status: "completed",
		});
		await Promise.all(pending);
		expect(fake.afterTurnMaintenance).toHaveBeenCalledTimes(3);
		expect(fake.onTurnEnded).toHaveBeenCalledWith("home:main");
		expect(end).toHaveBeenCalledTimes(2);
		expect(cancelSchedule).toHaveBeenCalledOnce();
		expect(cancelSchedule).toHaveBeenCalledWith("watchdog");
	});
});

const lifecycleWork = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/ai-chat", () => ({ AIChatAgent: class {} }));
vi.mock("agents", () => ({ isDurableObjectMemoryLimitReset: () => false }));
vi.mock("@tedix/provisioning", () => ({ injectAgentMessage: vi.fn() }));
vi.mock("./kernel-lazy", () => ({
	loadTurnWork: async () => ({ runKernelTurnWork: lifecycleWork }),
	loadKernelTurnDelegation: async () => ({
		buildKernelTurnWorkDeps: () => ({}),
	}),
}));

import { Agent, type FiberRecoveryContext } from "agents";

/** Native Agents lifecycle proof. No model or cognitive harness is simulated. */
export class PiPlatformFixture extends Agent {
	static override options = { keepAliveIntervalMs: 500 };

	async startPendingChildFiber() {
		await (await this.subAgent(PiPlatformFixture, "child")).startPendingFiber();
	}
	async inspectPendingChildFiber() {
		return (
			await this.subAgent(PiPlatformFixture, "child")
		).inspectPendingFiber();
	}
	async allowPendingChildRecovery() {
		await (
			await this.subAgent(PiPlatformFixture, "child")
		).allowPendingRecovery();
	}
	rootRecoveryAlarm() {
		return this.ctx.storage.getAlarm();
	}
	async startPendingFiber() {
		this.ctx.waitUntil(
			this.runFiber("pending-recovery-probe", async (fiber) => {
				fiber.stash({ checkpoint: "before-interruption" });
				await this.ctx.storage.put("probe-fiber-id", fiber.id);
				await new Promise<void>(() => {});
			}),
		);
	}
	async inspectPendingFiber() {
		const fiberId = await this.ctx.storage.get<string>("probe-fiber-id");
		const fiber = fiberId ? await this.tasks.get(fiberId) : null;
		return {
			started: fiberId !== undefined,
			recoveryAttempts:
				(await this.ctx.storage.get<number>("probe-recovery-attempts")) ?? 0,
			recoveredCheckpoint: await this.ctx.storage.get<{ checkpoint: string }>(
				"probe-recovered-checkpoint",
			),
			pending: fiber?.status === "pending" || fiber?.status === "running",
		};
	}
	async allowPendingRecovery() {
		await this.ctx.storage.put("probe-allow-recovery", true);
	}
	override async onFiberRecovered(context: FiberRecoveryContext) {
		if (context.name !== "pending-recovery-probe")
			return super.onFiberRecovered(context);
		await this.ctx.storage.put(
			"probe-recovery-attempts",
			((await this.ctx.storage.get<number>("probe-recovery-attempts")) ?? 0) +
				1,
		);
		if (!(await this.ctx.storage.get("probe-allow-recovery")))
			throw new Error("transient recovery dependency unavailable");
		await this.ctx.storage.put("probe-recovered-checkpoint", context.snapshot);
	}
}

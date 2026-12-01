import { describe, expect, it, vi } from "vite-plus/test";
import { MachineConnectionDO } from "./machine-connection-do";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const { reserve } = vi.hoisted(() => ({ reserve: vi.fn(async () => 30) }));
vi.mock("@tedix/db/queries/external-agent-identity/sessions", () => ({
	reserveExternalAgentExchangeBudget: reserve,
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, run: () => Promise<unknown>) => run(),
}));

describe("external-agent exchange counter", () => {
	it("reserves once per minute and keeps the remaining budget across object restarts", async () => {
		const values = new Map<string, unknown>();
		const state = {
			storage: {
				kv: { get: values.get.bind(values), put: values.set.bind(values) },
			},
			blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
		} as unknown as DurableObjectState;
		const open = () => new MachineConnectionDO(state, {} as CloudflareEnv);
		const first = open();
		expect(await first.consumeExternalAgentExchange("org", "agent", 100)).toBe(
			true,
		);
		const restarted = open();
		const sameMinute = await Promise.all(
			Array.from({ length: 35 }, () =>
				restarted.consumeExternalAgentExchange("org", "agent", 100),
			),
		);
		expect(sameMinute.filter(Boolean)).toHaveLength(29);
		expect(reserve).toHaveBeenCalledTimes(1);
		expect(
			await restarted.consumeExternalAgentExchange("org", "agent", 101),
		).toBe(true);
		expect(
			await restarted.consumeExternalAgentExchange("org", "agent", 100),
		).toBe(false);
		expect(reserve).toHaveBeenCalledTimes(2);
	});
});

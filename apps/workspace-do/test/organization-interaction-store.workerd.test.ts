import { env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";

type StoreMethods = OrganizationInteractionStore;
type StoreStub = {
	[
		Method in Exclude<keyof StoreMethods, keyof DurableObject>
	]: StoreMethods[Method] extends (...args: infer Args) => infer Result
		? (...args: Args) => Promise<Awaited<Result>>
		: never;
};

function store(owner: string) {
	const { ORGANIZATION_INTERACTIONS } = env as unknown as {
		ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	};
	return durableObjectStubByName(
		ORGANIZATION_INTERACTIONS,
		env,
		`org:${owner}`,
	) as unknown as StoreStub & DurableObjectStub;
}

test("a store that still holds a removed trial's tables drops them when it starts", async () => {
	const org = "leftover-tables";
	const owner = store(org);
	const leftovers = () =>
		runInDurableObject(owner, (_instance, state) =>
			state.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name LIKE 'dispatch_shadow%'",
				)
				.toArray(),
		);
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec(
			"CREATE TABLE dispatch_shadow_due (kind TEXT, due_at TEXT); CREATE INDEX dispatch_shadow_due_time ON dispatch_shadow_due (due_at); CREATE TABLE dispatch_shadow_pool (id TEXT PRIMARY KEY)",
		);
	});
	expect(await leftovers()).toHaveLength(3);
	await owner.pilotMachineStateExport({ orgId: org });
	expect(await leftovers()).toEqual([]);
});

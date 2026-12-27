import { env, runInDurableObject } from "cloudflare:test";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import { countCopies, dropCopies } from "../src/organization-store-copies";

test("drops the copied tables only while their counts match, and keeps computer calls", async () => {
	const { ORGANIZATION_INTERACTIONS } = env as unknown as {
		ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	};
	const store = durableObjectStubByName(
		ORGANIZATION_INTERACTIONS,
		env,
		"org:copies",
	) as unknown as DurableObjectStub;
	await runInDurableObject(store, (_, { storage }) => {
		storage.sql.exec(`
			CREATE TABLE interactions (id TEXT PRIMARY KEY);
			CREATE TABLE responses (id TEXT PRIMARY KEY, interaction_id TEXT NOT NULL REFERENCES interactions(id));
			CREATE TABLE machine_tool_calls (id TEXT PRIMARY KEY);
			INSERT INTO interactions VALUES ('i');
			INSERT INTO responses VALUES ('r', 'i');
			INSERT INTO machine_tool_calls VALUES ('call');
		`);
		const counts = { interactions: 1, responses: 1 };
		expect(countCopies(storage.sql)).toEqual(counts);
		expect(() => dropCopies(storage, { ...counts, responses: 2 })).toThrow(
			"changed since the backup",
		);
		expect(countCopies(storage.sql)).toEqual(counts);
		expect(dropCopies(storage, counts)).toBe(2);
		expect(countCopies(storage.sql)).toEqual({});
		expect(
			storage.sql.exec("SELECT id FROM machine_tool_calls").toArray(),
		).toEqual([{ id: "call" }]);
	});
});

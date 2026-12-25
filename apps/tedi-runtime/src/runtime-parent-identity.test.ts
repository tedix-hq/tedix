import { type SQL } from "drizzle-orm";
import assert from "node:assert/strict";
import { registerCoreStore } from "@tedix/db/core-store/client-kind";
import { runtimeCorePostgres } from "../test/core-postgres";
import {
	captureRuntimeParentIdentity,
	resolveRuntimeParentIdentity,
} from "./runtime-parent-identity";

const identity = {
	tediId: "11111111-1111-4111-8111-111111111111",
	orgId: "22222222-2222-4222-8222-222222222222",
	slug: "test-parent",
};
type CaptureInput = Parameters<typeof captureRuntimeParentIdentity>[0];
type ResolveInput = Parameters<typeof resolveRuntimeParentIdentity>[0];

await using postgres = await runtimeCorePostgres();
const { db, engine } = postgres;
await engine.query(
	"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Fixture', 'fixture')",
	[identity.orgId],
);

async function fixture() {
	await engine.exec("DELETE FROM tedis");
	await engine.query(
		`INSERT INTO tedis (id, organization_id, slug, name, runtime_kind, status)
		 VALUES ($1, $2, $3, 'Fixture', 'agent', 'active')`,
		[identity.tediId, identity.orgId, identity.slug],
	);
	const kv = new Map<string, unknown>();
	const physical = {
		name: identity.slug as string | undefined,
		id: "root-object",
	};
	const agent = {
		name: identity.slug,
		parentPath: [] as string[],
		selfPath: [{ className: "AgentTediDO", name: identity.slug }],
	};
	const local = { tediId: "", orgId: "", slug: "", identityLoaded: false };
	const config = { generation: 0 };
	const ctx = {
		id: {
			get name() {
				return physical.name;
			},
			toString: () => physical.id,
		},
		storage: {
			kv: {
				list({
					start,
					end,
					limit,
				}: {
					start: string;
					end: string;
					limit: number;
				}) {
					return new Map(
						[...kv]
							.filter(([key]) => key >= start && key < end)
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
							.slice(0, limit),
					);
				},
			},
		},
	} as unknown as CaptureInput["ctx"];
	const lookup = { reads: 0, afterRead: () => {} };
	const tracked = new Proxy(db, {
		get(target, key, receiver) {
			if (key !== "get") return Reflect.get(target, key, receiver);
			return async <T extends Record<string, unknown>>(statement: SQL) => {
				lookup.reads++;
				const row = await target.get<T>(statement);
				// Change local state while the resolver is waiting on its snapshot.
				lookup.afterRead();
				return row;
			};
		},
	});
	registerCoreStore(tracked, "postgres");
	const input: ResolveInput = {
		db: tracked,
		capture: () =>
			captureRuntimeParentIdentity({
				ctx,
				agent,
				state: local,
				configGeneration: config.generation,
			}),
		physicalIdForName: (name) =>
			name === identity.slug ? "root-object" : "other-object",
	};
	return { kv, physical, agent, local, config, lookup, input };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Mutation = (f: Fixture) => void;

async function check(label: string, run: (f: Fixture) => Promise<void>) {
	try {
		await run(await fixture());
	} catch (cause) {
		throw new Error(label, { cause });
	}
}

const storedRootFacts = [
	["__ps_name", identity.slug],
	["cf_agents_is_facet", false],
	["cf_agents_facet_name", null],
	["cf_agents_parent_path", []],
] as const;

await check("cold root resolves without storing the principal", async (f) => {
	const before = { ...f.local };
	assert.deepEqual(await resolveRuntimeParentIdentity(f.input), identity);
	assert.deepEqual(f.local, before);
	assert.equal(f.kv.size, 0);
});

await check("root metadata works without a native name", async (f) => {
	f.physical.name = undefined;
	for (const [key, value] of storedRootFacts) f.kv.set(key, value);
	Object.assign(f.local, identity, { identityLoaded: true });
	assert.deepEqual(await resolveRuntimeParentIdentity(f.input), identity);
});

await check(
	"an absent stored name differs from a present undefined name",
	async (f) => {
		f.kv.set("__ps_name-neighbor", "unrelated");
		assert.deepEqual(await resolveRuntimeParentIdentity(f.input), identity);
		f.kv.set("__ps_name", undefined);
		assert.equal(await resolveRuntimeParentIdentity(f.input), null);
		assert.equal(
			f.lookup.reads,
			1,
			"invalid metadata must not query the database",
		);
	},
);

const invalidRoots: [string, Mutation][] = [
	[
		"wrong native name",
		(f) => {
			f.physical.name = "other-parent";
		},
	],
	["wrong stored name", (f) => f.kv.set("__ps_name", "other-parent")],
	["facet marker", (f) => f.kv.set("cf_agents_is_facet", true)],
	["facet name", (f) => f.kv.set("cf_agents_facet_name", "conversation")],
	["stored parent path", (f) => f.kv.set("cf_agents_parent_path", ["parent"])],
	["native parent path", (f) => f.agent.parentPath.push("parent")],
	[
		"wrong self class",
		(f) => {
			f.agent.selfPath[0]!.className = "PiAgent";
		},
	],
	[
		"wrong self name",
		(f) => {
			f.agent.selfPath[0]!.name = "other-parent";
		},
	],
	[
		"nested self path",
		(f) => f.agent.selfPath.push({ className: "PiAgent", name: "facet" }),
	],
	[
		"invalid generation",
		(f) => {
			f.config.generation = -1;
		},
	],
];
for (const [label, mutate] of invalidRoots) {
	await check(`reject ${label} before the canonical lookup`, async (f) => {
		mutate(f);
		assert.equal(await resolveRuntimeParentIdentity(f.input), null);
		assert.equal(f.lookup.reads, 0);
	});
}

await check("isolate name resolves to a distinct canonical slug", async (f) => {
	await engine.exec(
		"UPDATE tedis SET isolate_agent_id = slug, slug = 'canonical-slug'",
	);
	assert.deepEqual(await resolveRuntimeParentIdentity(f.input), {
		...identity,
		slug: "canonical-slug",
	});
});

for (const [label, sql] of [
	["invalid tedi ID", "UPDATE tedis SET id = 'invalid'"],
	["non-agent runtime", "UPDATE tedis SET runtime_kind = 'pi'"],
	[
		"missing canonical slug",
		"UPDATE tedis SET isolate_agent_id = slug, slug = ''",
	],
	[
		"slug shadowed by another isolate",
		"UPDATE tedis SET isolate_agent_id = 'other-parent'",
	],
] as const) {
	await check(`reject ${label}`, async (f) => {
		await engine.exec(sql);
		assert.equal(await resolveRuntimeParentIdentity(f.input), null);
	});
}

await check(
	"the canonical row cannot be detached from its organization",
	async () => {
		await assert.rejects(
			engine.exec("UPDATE tedis SET organization_id = NULL"),
			/null value in column "organization_id"/,
		);
	},
);

await check(
	"reject a different physical object with the same name",
	async (f) => {
		f.physical.id = "different-object";
		assert.equal(await resolveRuntimeParentIdentity(f.input), null);
	},
);

for (const [key, conflictingPin] of [
	["tediId", "33333333-3333-4333-8333-333333333333"],
	["orgId", "44444444-4444-4444-8444-444444444444"],
	["slug", "other-parent"],
] as const) {
	await check(`reject a conflicting ${key} pin`, async (f) => {
		f.local[key] = conflictingPin;
		assert.equal(await resolveRuntimeParentIdentity(f.input), null);
	});
}

const changesDuringLookup: [string, Mutation][] = [
	[
		"organization pin",
		(f) => {
			f.local.orgId = identity.orgId;
		},
	],
	[
		"identity loaded",
		(f) => {
			f.local.identityLoaded = true;
		},
	],
	[
		"config generation",
		(f) => {
			f.config.generation++;
		},
	],
	[
		"physical object",
		(f) => {
			f.physical.id = "other-object";
		},
	],
	[
		"native name presence",
		(f) => {
			f.physical.name = undefined;
		},
	],
	[
		"self path mutated in place",
		(f) => {
			f.agent.selfPath[0]!.name = "facet";
		},
	],
	[
		"stored root metadata presence",
		(f) => f.kv.set("cf_agents_is_facet", false),
	],
];
for (const [label, mutate] of changesDuringLookup) {
	await check(
		`discard the canonical row if ${label} changes during the lookup`,
		async (f) => {
			f.lookup.afterRead = () => mutate(f);
			assert.equal(await resolveRuntimeParentIdentity(f.input), null);
			assert.equal(f.lookup.reads, 1);
		},
	);
}

function unavailableCapture(): never {
	throw new Error("KV unavailable");
}

await check("capture failure before the lookup fails closed", async (f) => {
	f.input.capture = unavailableCapture;
	assert.equal(await resolveRuntimeParentIdentity(f.input), null);
	assert.equal(f.lookup.reads, 0);
});

await check("capture failure after the lookup fails closed", async (f) => {
	f.lookup.afterRead = () => {
		f.input.capture = unavailableCapture;
	};
	assert.equal(await resolveRuntimeParentIdentity(f.input), null);
	assert.equal(f.lookup.reads, 1);
});

await check("physical-id lookup failure fails closed", async (f) => {
	f.input.physicalIdForName = () => {
		throw new Error("namespace unavailable");
	};
	assert.equal(await resolveRuntimeParentIdentity(f.input), null);
});

await check(
	"canonical database errors remain distinguishable from rejection",
	async (f) => {
		const error = new Error("Core read unavailable");
		f.lookup.afterRead = () => {
			throw error;
		};
		await assert.rejects(
			resolveRuntimeParentIdentity(f.input),
			(actual) => actual === error,
		);
	},
);

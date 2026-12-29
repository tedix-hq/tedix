import assert from "node:assert/strict";
import type { z } from "zod";
import { createObjectStoreTools } from "./object-store-tools";

const root = "tedi-example/objects/";
const peerRoot = "tedi-peer/objects/";
const opaqueCursor = " opaque+/=日本語 ";
const options = {
	toolCallId: "object-store-test",
	messages: [],
	context: undefined,
};
const objects = [
	{ key: `${root}reports/a.txt`, size: 1, uploaded: new Date("2026-01-01") },
	{ key: `${root}reports/日本語.txt`, size: 3 },
	{ key: `${root}secret.txt`, size: 6 },
	{ key: `${peerRoot}reports/private.txt`, size: 9 },
	{ key: "tedi-example/artifacts/report.txt", size: 10 },
];

function fixture({
	resolveIdentity = () => "tedi-example",
	get = async () => assert.fail("unexpected R2 read"),
}: {
	resolveIdentity?: () => string | null;
	get?: (key: string, options?: R2GetOptions) => Promise<unknown>;
} = {}) {
	const listCalls: R2ListOptions[] = [];
	let identity: string | null = null;
	const tools = createObjectStoreTools({
		withWrite: (write) => write(),
		bucketName: "test-tedi-artifacts",
		bucket: {
			async list(input: R2ListOptions) {
				listCalls.push(input);
				const matching = objects.filter((object) =>
					object.key.startsWith(input.prefix ?? ""),
				);
				const offset = input.cursor === opaqueCursor ? 1 : 0;
				const page = matching.slice(offset, offset + (input.limit ?? 100));
				return {
					objects: page,
					truncated: offset + page.length < matching.length,
					cursor: opaqueCursor,
				};
			},
			get,
			async put() {
				assert.fail("unexpected R2 write");
			},
		} as unknown as R2Bucket,
		ensureIdentity: async () => {
			identity = resolveIdentity();
		},
		getTediId: () => identity,
		forConversationId: "",
		getSlug: () => "example",
		getPlatformClient: async () => null,
		recordArtifact: async () => assert.fail("unexpected artifact publication"),
	});
	return {
		listCalls,
		list: tools.object_store_list!,
		read: tools.object_store_read_text!,
		write: tools.object_store_write_text!,
	};
}

const failures: Error[] = [];
async function check(name: string, run: () => Promise<void>) {
	try {
		await run();
	} catch (cause) {
		console.error(`FAIL: ${name}`, cause);
		failures.push(new Error(name, { cause }));
	}
}

await check("resume a filtered listing with an opaque cursor", async () => {
	const { list } = fixture();
	const schema = list.inputSchema as z.ZodType;
	const execute = list.execute!;
	const first = (await execute(
		schema.parse({ prefix: " ///reports ", limit: 1 }),
		options,
	)) as { cursor: string };
	assert.deepEqual(first, {
		ok: true,
		prefix: "reports",
		root,
		objects: [
			{ path: "reports/a.txt", size: 1, uploaded: "2026-01-01T00:00:00.000Z" },
		],
		truncated: true,
		cursor: opaqueCursor,
	});
	const second = (await execute(
		schema.parse({ prefix: "reports", limit: 1, cursor: first.cursor }),
		options,
	)) as { objects: unknown; truncated: boolean; cursor: unknown };
	assert.deepEqual(second.objects, [
		{ path: "reports/日本語.txt", size: 3, uploaded: null },
	]);
	assert.equal(second.truncated, false);
	assert.equal(second.cursor, null);
});

await check(
	"reject an unsafe prefix without widening the listing",
	async () => {
		const { list, listCalls } = fixture();
		assert.deepEqual(
			await list.execute!(
				{ prefix: "reports/../secret", cursor: opaqueCursor },
				options,
			),
			{ ok: false, error: "prefix must be a safe object path" },
		);
		assert.deepEqual(listCalls, []);
	},
);

await check(
	"omitted and blank prefixes list only the current object store",
	async () => {
		const { list, listCalls } = fixture();
		for (const prefix of [undefined, "", "   "]) {
			const result = (await list.execute!({ prefix }, options)) as {
				objects: { path: string }[];
			};
			assert.deepEqual(
				result.objects.map(({ path }) => path),
				["reports/a.txt", "reports/日本語.txt", "secret.txt"],
				`prefix: ${JSON.stringify(prefix)}`,
			);
		}
		assert.equal(listCalls[0]?.limit, 100);
	},
);

await check(
	"resuming a listing requires a freshly resolved identity",
	async () => {
		const identityError = new Error("identity unavailable");
		let resolveIdentity: () => string | null = () => "tedi-example";
		const { list, listCalls } = fixture({
			resolveIdentity: () => resolveIdentity(),
		});
		const first = (await list.execute!(
			{ prefix: "reports", limit: 1 },
			options,
		)) as {
			cursor: string;
		};
		const resume = { prefix: "reports", limit: 1, cursor: first.cursor };

		resolveIdentity = () => "tedi-peer";
		await list.execute!(resume, options);
		assert.equal(listCalls[1]?.prefix, `${peerRoot}reports`);

		resolveIdentity = () => {
			throw identityError;
		};
		await assert.rejects(
			async () => list.execute!(resume, options),
			identityError,
		);
		resolveIdentity = () => null;
		assert.deepEqual(await list.execute!(resume, options), {
			ok: false,
			error: "Tedi identity is not resolved",
		});
		assert.equal(
			listCalls.length,
			2,
			"failed identity resolution must not list R2",
		);
	},
);

await check(
	"list limits hold at schema and direct execution boundaries",
	async () => {
		const { list, listCalls } = fixture();
		const schema = list.inputSchema as z.ZodType;
		for (const [limit, bounded] of [
			[0, 1],
			[501, 500],
		] as const) {
			assert.equal(schema.safeParse({ limit }).success, false);
			await list.execute!({ limit }, options);
			assert.equal(listCalls.at(-1)?.limit, bounded);
		}
	},
);

await check("reject oversized text before writing to R2", async () => {
	const { write } = fixture();
	const schema = write.inputSchema as z.ZodType;
	const atCap = { path: "report.txt", content: "é".repeat(200_000) };
	const overCap = { ...atCap, content: `${atCap.content}a` };
	assert.equal(schema.safeParse(atCap).success, true);
	assert.equal(schema.safeParse(overCap).success, false);
	assert.deepEqual(await write.execute!(overCap, options), {
		ok: false,
		error: "content too large",
	});
});

await check(
	"reading a large object fetches only one bounded prefix",
	async () => {
		const requests: Array<{ key: string; range: R2GetOptions["range"] }> = [];
		const { read } = fixture({
			async get(key, request) {
				requests.push({ key, range: request?.range });
				return {
					size: 10 * 1024 * 1024,
					arrayBuffer: async () =>
						new TextEncoder().encode("a".repeat(4000)).buffer,
				};
			},
		});
		const result = (await read.execute!(
			{ path: "big.txt", maxChars: 1000 },
			options,
		)) as {
			content: string;
			truncated: boolean;
		};
		assert.deepEqual(requests, [
			{ key: `${root}big.txt`, range: { offset: 0, length: 4000 } },
		]);
		assert.equal(result.content.length, 1000);
		assert.equal(result.truncated, true);
	},
);

if (failures.length)
	throw new AggregateError(failures, "object store tool regressions");

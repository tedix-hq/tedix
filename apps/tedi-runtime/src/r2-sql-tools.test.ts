import assert from "node:assert/strict";
import { createR2SqlTools } from "./r2-sql-tools";

const options: { toolCallId: string; messages: never[] } = {
	toolCallId: "r2-sql-test",
	messages: [],
};
const config = {
	accountId: "account",
	table: "default.analytics",
	token: "token",
	warehouse: "warehouse",
};

type R2SqlResult = {
	ok: boolean;
	configured?: boolean;
	rows?: unknown[];
};

const toolFor = (
	getOrgId: () => string | undefined = () => "org-example",
	timeoutMs?: number,
) =>
	createR2SqlTools({ getConfig: () => config, getOrgId, timeoutMs })
		.r2_sql_query as unknown as {
		execute(
			input: Record<string, unknown>,
			toolOptions: typeof options,
		): Promise<R2SqlResult>;
	};

const originalFetch = globalThis.fetch;
try {
	const queries: string[] = [];
	globalThis.fetch = async (_input, init) => {
		queries.push(JSON.parse(String(init?.body)).query);
		return Response.json({ rows: [] });
	};

	const empty = await toolFor().execute({ select: ["count(*)"] }, options);
	assert.equal(empty.ok, true);
	assert.deepEqual(empty.rows, []);
	assert.equal(queries.length, 1);
	assert.match(queries[0]!, /WHERE "organizationId" = 'org-example'/);

	for (const response of [
		new Response("not json"),
		Response.json(null),
		Response.json([{ count: 1 }]),
		Response.json({}),
		Response.json({ rows: { count: 1 } }),
		Response.json({ result: { rows: null } }),
	]) {
		globalThis.fetch = async () => response;
		const result = await toolFor().execute({ select: ["count(*)"] }, options);
		assert.equal(result.ok, false);
		assert.equal(result.configured, true);
	}

	const rows = [{ count: 1 }];
	for (const body of [{ rows }, { result: rows }, { result: { rows } }]) {
		globalThis.fetch = async () => Response.json(body);
		const result = await toolFor().execute({ select: ["count(*)"] }, options);
		assert.equal(result.ok, true);
		assert.deepEqual(result.rows, rows);
	}

	globalThis.fetch = async () =>
		Response.json({ success: false, rows, errors: ["secret"] });
	assert.deepEqual(await toolFor().execute({ select: ["count(*)"] }, options), {
		ok: false,
		configured: true,
		error: "analytics provider rejected the query",
	});

	let pulls = 0;
	let cancelledOversizedBody = false;
	globalThis.fetch = async () =>
		new Response(
			new ReadableStream(
				{
					pull(stream) {
						pulls += 1;
						stream.enqueue(new Uint8Array(512 * 1024));
						if (pulls === 4) stream.close();
					},
					cancel() {
						cancelledOversizedBody = true;
					},
				},
				{ highWaterMark: 0 },
			),
		);
	assert.deepEqual(await toolFor().execute({ select: ["count(*)"] }, options), {
		ok: false,
		configured: true,
		error: "analytics provider response too large",
	});
	assert.equal(pulls, 3);
	assert.equal(cancelledOversizedBody, true);

	let cancelledErrorBody = false;
	globalThis.fetch = async () =>
		new Response(
			new ReadableStream({
				cancel() {
					cancelledErrorBody = true;
				},
			}),
			{ status: 503 },
		);
	assert.deepEqual(await toolFor().execute({ select: ["count(*)"] }, options), {
		ok: false,
		configured: true,
		status: 503,
		error: "analytics provider returned HTTP 503",
	});
	assert.equal(cancelledErrorBody, true);

	globalThis.fetch = () => new Promise<Response>(() => {});
	assert.deepEqual(
		await toolFor(() => "org-example", 20).execute(
			{ select: ["count(*)"] },
			options,
		),
		{ ok: false, configured: true, error: "analytics provider timed out" },
	);

	globalThis.fetch = async () => {
		throw new TypeError("fetch failed");
	};
	assert.deepEqual(await toolFor().execute({ select: ["count(*)"] }, options), {
		ok: false,
		configured: true,
		error: "analytics provider request failed",
	});

	globalThis.fetch = () => new Promise<Response>(() => {});
	const controller = new AbortController();
	const cancelled = toolFor().execute({ select: ["count(*)"] }, {
		...options,
		abortSignal: controller.signal,
	} as typeof options);
	controller.abort();
	assert.deepEqual(await cancelled, {
		ok: false,
		configured: true,
		error: "analytics query was cancelled",
	});

	let fetchCount = 0;
	globalThis.fetch = async () => {
		fetchCount += 1;
		return Response.json({ rows: [] });
	};
	assert.equal(
		(await toolFor(() => undefined).execute({ select: ["count(*)"] }, options))
			.ok,
		false,
	);
	assert.equal(
		(await toolFor().execute({ table: "default.other" }, options)).ok,
		false,
	);
	assert.equal(
		(await toolFor().execute({ where: { "x OR 1=1": "hostile" } }, options)).ok,
		false,
	);
	assert.equal(fetchCount, 0);
} finally {
	globalThis.fetch = originalFetch;
}

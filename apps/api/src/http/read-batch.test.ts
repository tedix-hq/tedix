import { createORPCClient, createLink } from "@tedix/api-client/client";
import { expect, it, vi } from "vite-plus/test";
import { serveReadBatch } from "./read-batch";

const QUERY = Symbol.for("ORPC_TANSTACK_QUERY_OPERATION_CONTEXT");
const query = { context: { [QUERY]: { type: "query" } } };
const json = (body: unknown, status = 200) =>
	Response.json({ json: body }, { status });

type Call = (input: unknown, options?: object) => Promise<unknown>;

function client(
	serve: (request: Request) => Promise<Response>,
	options: { refuse?: number; timeoutMs?: number } = {},
) {
	const sent: string[] = [];
	const api = createORPCClient(
		createLink({
			url: "https://os.example.test/api/rpc",
			timeoutMs: options.timeoutMs,
			batchReads: { alone: ["files/open"] },
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const url = new URL(request.url);
				sent.push(url.pathname);
				const upstream = new Request(
					new URL(url.pathname.replace("/api", ""), "https://api"),
					request,
				);
				upstream.headers.set("cookie", "session=person");
				if (!url.pathname.endsWith("/__batch__")) return serve(upstream);
				if (options.refuse)
					return Response.json(
						{
							json: {
								defined: false,
								code: "UNAUTHORIZED",
								message: "Authentication required.",
							},
						},
						{ status: options.refuse },
					);
				return serveReadBatch(upstream, serve);
			},
		}),
	) as unknown as Record<string, Record<string, Call>>;
	return { api, sent };
}

it("keeps a slow, failed or refused read of a batch to itself", async () => {
	const slow = Promise.withResolvers<Response>();
	const { api, sent } = client(async (request) => {
		const { pathname } = new URL(request.url);
		if (pathname === "/rpc/work/slow") return slow.promise;
		if (pathname === "/rpc/work/refused")
			return json(
				{
					defined: false,
					code: "FORBIDDEN",
					message: "Not yours",
				},
				403,
			);
		if (pathname === "/rpc/work/broken")
			return new Response("Internal Server Error", { status: 500 });
		return json({
			path: pathname,
			input: await request.json(),
			text: "ä".repeat(10),
		});
	});
	const waiting = api.work.slow({}, query);
	const [read, refused, broken] = await Promise.allSettled([
		api.work.get({ id: 1 }, query),
		api.work.refused({}, query),
		api.work.broken({}, query),
	]);
	expect(read).toMatchObject({
		value: {
			path: "/rpc/work/get",
			input: { json: { id: 1 } },
			text: "ä".repeat(10),
		},
	});
	expect(refused).toMatchObject({ reason: { code: "FORBIDDEN" } });
	expect(broken.status).toBe("rejected");
	slow.resolve(json("late"));
	expect(await waiting).toBe("late");
	expect(sent).toEqual(["/api/rpc/__batch__"]);
});

it("sends writes, chosen reads and a lone read on their own", async () => {
	const { api, sent } = client(async () => json("ok"));
	await Promise.all([
		api.work.save({}),
		api.files.open({}, query),
		api.work.get({}, query),
	]);
	expect(sent.toSorted()).toEqual([
		"/api/rpc/files/open",
		"/api/rpc/work/get",
		"/api/rpc/work/save",
	]);
});

it("reads one by one when batches are not taken", async () => {
	const { api, sent } = client(async () => json("ok"), { refuse: 403 });
	const pair = () =>
		Promise.all([api.work.a({}, query), api.work.b({}, query)]);
	expect(await pair()).toEqual(["ok", "ok"]);
	await pair();
	expect(sent).toEqual([
		"/api/rpc/__batch__",
		"/api/rpc/work/a",
		"/api/rpc/work/b",
		"/api/rpc/work/a",
		"/api/rpc/work/b",
	]);
});

it("tells every read that the session ended", async () => {
	const { api, sent } = client(async () => json("ok"), { refuse: 401 });
	const reads = await Promise.allSettled([
		api.work.a({}, query),
		api.work.b({}, query),
	]);
	const ended = { reason: { code: "UNAUTHORIZED" } };
	expect(reads).toMatchObject([ended, ended]);
	expect(sent).toEqual(["/api/rpc/__batch__"]);
});

it("times out one read after the batch has begun to answer", async () => {
	const { api } = client(
		async (request) =>
			request.url.endsWith("/slow") ? new Promise(() => {}) : json("ok"),
		{ timeoutMs: 100 },
	);
	const [read, slow] = await Promise.allSettled([
		api.work.get({}, query),
		api.work.slow({}, query),
	]);
	expect(read).toMatchObject({ value: "ok" });
	expect(slow).toMatchObject({
		reason: { message: "API request timed out after 100ms" },
	});
});

it("ignores identity headers and other paths written inside a batch", async () => {
	const serve = vi.fn(async (_request: Request) => json("ok"));
	const inside = (id: number, url: string) => ({
		id: String(id),
		kind: "request",
		json: {
			url,
			method: "POST",
			headers: {
				cookie: "session=other",
				"x-tedix-auth-user-id": "other",
				"x-tedix-webmcp-invocation": "call",
			},
			body: { json: {} },
		},
	});
	const response = await serveReadBatch(
		new Request("https://api/rpc/__batch__", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"orpc-batch": "streaming",
				cookie: "session=person",
			},
			body: JSON.stringify([
				inside(1, "/api/rpc/work/get"),
				inside(2, "/__internal/identity-cache/invalidate"),
				inside(3, "/api/rpc/__batch__"),
			]),
		}),
		serve,
	);
	await response.text();
	expect(serve).toHaveBeenCalledOnce();
	const [request] = serve.mock.calls[0];
	expect(request.url).toBe("https://api/rpc/work/get");
	expect(request.headers.get("cookie")).toBe("session=person");
	expect(request.headers.get("x-tedix-auth-user-id")).toBeNull();
	expect(request.headers.get("x-tedix-webmcp-invocation")).toBe("call");
});

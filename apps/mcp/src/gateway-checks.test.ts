import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { gatewayChecks } from "./gateway-checks";
import { McpSubscriptionDurableObject } from "./subscription-durable-object";

const CHECK = "https://api/rpc/organizations/verifyMultiOrgMcpGrant";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** `checker(n)` answers the nth object asked; `binding` is the service binding. */
function setup(
	checker: (asked: number, run: () => Promise<Response>) => Promise<Response>,
) {
	const binding = vi.fn(async (request: Request) =>
		Response.json({
			path: new URL(request.url).pathname,
			marker: request.headers.get("X-Service-Binding"),
			input: await request.json(),
		}),
	);
	const asked: string[] = [];
	const env = {
		GATEWAY_AUTH: { fetch: binding },
		MCP_SUBSCRIPTIONS: {
			getByName: (name: string) => ({
				fetch: (request: Request) =>
					checker(asked.push(name), () =>
						new McpSubscriptionDurableObject(
							{} as DurableObjectState,
							env,
						).fetch(request),
					),
			}),
		},
	} as unknown as CloudflareEnv;
	const ask = () =>
		gatewayChecks(env).fetch(CHECK, {
			method: "POST",
			headers: { "X-Service-Binding": "true" },
			body: JSON.stringify({ consent: "c1" }),
		});
	return { ask, asked, binding };
}

const answer = {
	path: "/rpc/organizations/verifyMultiOrgMcpGrant",
	marker: "true",
	input: { consent: "c1" },
};

it("asks a different checker object when the first is stuck starting", async () => {
	const { ask, asked, binding } = setup((n, run) =>
		n === 1 ? new Promise(() => {}) : run(),
	);
	const response = ask();
	await vi.advanceTimersByTimeAsync(900);
	expect(asked).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(200);
	expect(await (await response).json()).toEqual(answer);
	expect(new Set(asked).size).toBe(2);
	expect(binding).toHaveBeenCalledOnce();
});

it("moves on at once from an object reset by a release, and calls the binding if none can be reached", async () => {
	const reset = setup((n, run) =>
		n === 1 ? Promise.reject(new Error("reset")) : run(),
	);
	expect(await (await reset.ask()).json()).toEqual(answer);
	expect(new Set(reset.asked).size).toBe(2);

	const down = setup(() => Promise.reject(new Error("unreachable")));
	expect(await (await down.ask()).json()).toEqual(answer);
	expect(down.binding).toHaveBeenCalledOnce();
});

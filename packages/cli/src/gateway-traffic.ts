import { parseTraceparentTraceId } from "@tedix/mcp-shared/trace-context";
import { emitDispatchReadPhase } from "./dispatch-read-trace";
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { credentialDirectory } from "./credential-store";
import { MCP_METHOD_HEADER, MCP_NAME_HEADER } from "@tedix/mcp-shared/protocol";

const components = [
	"cli",
	"supervisor",
	"dispatcher",
	"runner-heartbeat",
	"runner-steps",
	"runner-report",
	"machine-tools",
	"lane",
] as const;
export type CliTrafficComponent =
	| (typeof components)[number]
	| `hook:${string}`;
export function cliTrafficComponent(
	component?: CliTrafficComponent,
): CliTrafficComponent {
	const selected = process.env.TEDIX_CLI_COMPONENT;
	return (
		component ??
		components.find((value) => value === selected) ??
		(selected && /^hook:[a-z-]{1,60}$/.test(selected)
			? (selected as `hook:${string}`)
			: "cli")
	);
}
type FetchLike = (
	...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

/** Count actual HTTP attempts, inside retries, without recording credentials or bodies. */
export function gatewayTrafficFetch(
	fetcher: FetchLike,
	component?: CliTrafficComponent,
	options: { directory?: string; now?: () => number; url?: string } = {},
): FetchLike {
	const directory =
		options.directory ?? join(credentialDirectory(), "mcp-traffic");
	const source = cliTrafficComponent(component);
	let cleanedDay = "";
	return (input, init) => {
		try {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const gateway = options.url ? new URL(options.url) : undefined;
			if (
				!gateway ||
				(url.origin === gateway.origin && url.pathname === gateway.pathname)
			) {
				const at = new Date((options.now ?? Date.now)()).toISOString();
				const day = at.slice(0, 10);
				const headers = new Headers(
					init?.headers ??
						(input instanceof Request ? input.headers : undefined),
				);
				const rpcMethod = headers.get(MCP_METHOD_HEADER) ?? undefined;
				const target = headers.get(MCP_NAME_HEADER) ?? undefined;
				mkdirSync(directory, { recursive: true, mode: 0o700 });
				if (cleanedDay !== day) {
					const cutoff = new Date(Date.parse(at) - 7 * 86_400_000)
						.toISOString()
						.slice(0, 10);
					for (const name of readdirSync(directory))
						if (
							/^\d{4}-\d{2}-\d{2}\.ndjson$/.test(name) &&
							name.slice(0, 10) < cutoff
						)
							try {
								unlinkSync(join(directory, name));
							} catch {}
					cleanedDay = day;
				}
				appendFileSync(
					join(directory, `${day}.ndjson`),
					`${JSON.stringify({
						at,
						component: source,
						method:
							init?.method ?? (input instanceof Request ? input.method : "GET"),
						rpcMethod,
						target,
					})}\n`,
					{ mode: 0o600 },
				);
			}
		} catch {
			// Local accounting must never prevent a gateway call or lease renewal.
		}
		if (!process.env.TEDIX_DISPATCH_READ_ID) return fetcher(input, init);
		const headers = new Headers(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
		);
		const traceId = parseTraceparentTraceId(headers.get("traceparent"));
		emitDispatchReadPhase("http-sent", { traceId });
		return fetcher(input, init).then(
			(response) => {
				emitDispatchReadPhase("http-headers", {
					traceId,
					gatewayRequestId:
						response.headers.get("x-request-id") ??
						response.headers.get("cf-ray"),
				});
				return response;
			},
			(error) => {
				emitDispatchReadPhase("http-error", { traceId });
				throw error;
			},
		);
	};
}

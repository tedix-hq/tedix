import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { McpNativeBootstrapSchema } from "../../packages/api-contract/src/schemas/mcp-native-transport.ts";
import {
	bindModernMcpRequest,
	MCP_MODERN_PROTOCOL_VERSION,
} from "../../packages/mcp-shared/src/protocol.ts";
import { stripCodeModeExecutionEnvelope } from "../../packages/mcp-shared/src/tool-result.ts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type FetchLike,
	type SmokeClient,
	WORK_LIST_CALLABLE,
} from "./postdeploy-smoke-client";

const CONNECT_TIMEOUT_MS = 5_000;

export interface CheckResult {
	name: string;
	ok: boolean;
	ms: number;
	detail: string;
	failureClass: "product" | "infra" | null;
	/** Set when a billed check was skipped for a reason that is not a release defect. */
	warning?: string;
}

/** The smoke organization's billing state, not a release defect. */
export const CREDIT_LIMIT_CODE = "monthly_credit_limit_reached";

function message(error: unknown, secret?: string): string {
	const text = error instanceof Error ? error.message : String(error);
	const redacted = secret ? text.replaceAll(secret, "[redacted]") : text;
	return redacted.replace(/\s+/g, " ").slice(0, 500);
}

/** Transport and credential failures cannot justify reverting product code. */
export function failureClass(
	error: unknown,
	checkName = "",
): "product" | "infra" {
	const text = [
		message(error),
		isRecord(error) ? String(error.code ?? "") : "",
		isRecord(error) && error.cause ? message(error.cause) : "",
	].join(" ");
	// Durations, ports and record ids are not HTTP status evidence.
	const status = Number(
		(isRecord(error) ? (error.status ?? error.statusCode) : undefined) ??
			text.match(/\b(?:HTTP|status(?: code)?)\s*[:=]?\s*([45]\d{2})\b/i)?.[1],
	);
	if ([401, 403, 429].includes(status)) return "infra";
	// An explicit 5xx outranks auth or transport words in its message.
	if (status >= 500 && status < 600) return "product";
	if (/unauthorized|forbidden|too many requests/i.test(text)) return "infra";
	if (
		/timeout|timed out|abort|fetch failed|failed to fetch|unable to connect|connection|network|DNS|TLS|certificate|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|EHOST|ENET|EPIPE|CERT_|socket/i.test(
			text,
		)
	)
		return "infra";
	return checkName === "workload credential" ? "infra" : "product";
}

/** A healthy surface answers 200 with a JSON object and, if reported, status "ok". */
export function healthProblem(
	status: number,
	body: string,
	expectedSha?: string,
	shaField = "deployedSha",
): string | null {
	if (status !== 200) return `HTTP ${status}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return "health response is not JSON";
	}
	if (!isRecord(parsed)) return "health response is not an object";
	if ("status" in parsed && parsed.status !== "ok")
		return `status ${JSON.stringify(parsed.status)}`;
	if (expectedSha && parsed[shaField] !== expectedSha)
		return `health SHA mismatch: expected ${expectedSha}, got ${parsed[shaField]}`;
	return null;
}

/** get_info must name the organization and expose a usable native catalog. */
export function checkBootstrap(info: unknown, organizationId: string) {
	if (!isRecord(info))
		throw new Error("get_info returned no structured result");
	const bootstrap = McpNativeBootstrapSchema.parse({
		nativeContext: info.nativeContext,
		nativeCatalog: info.nativeCatalog,
	});
	if (!bootstrap.nativeContext) throw new Error("nativeContext is missing");
	if (bootstrap.nativeContext.organizationId !== organizationId)
		throw new Error(
			`nativeContext is for organization ${bootstrap.nativeContext.organizationId}, expected ${organizationId}`,
		);
	const { status, search, describe } = bootstrap.nativeCatalog;
	if (status !== "usable" || !search || !describe)
		throw new Error(`nativeCatalog is ${status}`);
	if (search.endpoint !== "catalog/search")
		throw new Error(`search descriptor endpoint is ${search.endpoint}`);
	if (describe.endpoint !== "catalog/describe")
		throw new Error(`describe descriptor endpoint is ${describe.endpoint}`);
	for (const descriptor of [search, describe]) {
		const freshness = descriptor.schemaFreshness;
		if (
			!freshness.source ||
			!freshness.sourceRef ||
			!freshness.sourceHash ||
			!freshness.syncedAt
		)
			throw new Error(`${descriptor.name} has no schema provenance`);
	}
	return { search: search.name, describe: describe.name };
}

/** Search must return exactly one authorized row for the callable. */
export function checkSearchResult(result: unknown, callable: string) {
	if (!isRecord(result) || !Array.isArray(result.results))
		throw new Error("catalog search returned no results array");
	const rows = result.results.filter(
		(row) => isRecord(row) && row.callable === callable,
	);
	if (rows.length !== 1)
		throw new Error(`catalog search found ${rows.length} rows for ${callable}`);
	const row = rows[0] as Record<string, unknown>;
	if (row.authorized !== true)
		throw new Error(`${callable} is not an authorized row`);
	if (!isRecord(row.native) || typeof row.native.name !== "string")
		throw new Error(`${callable} has no native descriptor`);
	return row.native.name;
}

/** Describe must agree with search and return the input schema. */
export function checkDescribeResult(
	result: unknown,
	callable: string,
	nativeName: string,
) {
	if (!isRecord(result)) throw new Error("catalog describe returned nothing");
	if (result.callable !== callable)
		throw new Error(`catalog describe answered for ${String(result.callable)}`);
	if (result.authorized !== true)
		throw new Error(`${callable} is not authorized in describe`);
	if (!isRecord(result.native) || result.native.name !== nativeName)
		throw new Error("describe and search disagree on the native tool");
	if (!isRecord(result.parameters))
		throw new Error("describe returned no input schema");
}

export function checkWorkList(value: unknown) {
	if (
		!isRecord(value) ||
		!Array.isArray(value.data) ||
		!isRecord(value.pagination) ||
		typeof value.pagination.total !== "number"
	)
		throw new Error("Work list returned an unexpected shape");
	return `${value.data.length} row(s) of ${value.pagination.total}`;
}

export function checkDiscover(value: unknown) {
	if (!Array.isArray(value) || value.length === 0)
		throw new Error("discover.search returned no tools");
	for (const [index, row] of value.entries()) {
		if (
			!isRecord(row) ||
			row.callable !== WORK_LIST_CALLABLE ||
			"error" in row ||
			row.authorized === false
		)
			throw new Error(
				`discover.search returned an invalid tool at row ${index + 1}`,
			);
	}
	return `${value.length} tool(s)`;
}

export async function timed(
	name: string,
	run: () => Promise<string>,
	secret?: string,
	billed = false,
): Promise<CheckResult> {
	const started = Date.now();
	try {
		const detail = await run();
		return {
			name,
			ok: true,
			ms: Date.now() - started,
			detail,
			failureClass: null,
		};
	} catch (error) {
		const detail = message(error, secret);
		if (billed && detail.includes(CREDIT_LIMIT_CODE))
			return {
				name,
				ok: true,
				ms: Date.now() - started,
				detail: `skipped: the smoke organization has no Tedix credits left this month (${CREDIT_LIMIT_CODE})`,
				failureClass: null,
				warning: CREDIT_LIMIT_CODE,
			};
		return {
			name,
			ok: false,
			ms: Date.now() - started,
			detail,
			failureClass: failureClass(error, name),
		};
	}
}

export async function checkHealth(
	urls: string[],
	fetchFn: FetchLike = fetch,
	expectedShas: Record<string, string> = {},
	shaFields: Record<string, string> = {},
): Promise<CheckResult[]> {
	return Promise.all(
		urls.map((url) =>
			timed(`health ${url}`, async () => {
				const response = await fetchFn(url, {
					redirect: "manual",
					headers: { "cache-control": "no-store" },
					signal: AbortSignal.timeout(15_000),
				});
				const problem = healthProblem(
					response.status,
					await response.text(),
					expectedShas[url],
					shaFields[url],
				);
				if (problem) throw new Error(problem);
				return "ok";
			}),
		),
	);
}

function connectError(value: unknown): string {
	if (typeof value === "string") return value;
	if (!isRecord(value)) return "";
	return [value.error, value.reason, value.message]
		.filter((part): part is string => typeof part === "string" && !!part)
		.join(": ");
}

export async function checkConnect(
	url: string,
	env: Record<string, string | undefined>,
	fetchFn: FetchLike = fetch,
): Promise<CheckResult[]> {
	const token = env.TEDIX_CONNECT_SMOKE_BEARER_TOKEN?.trim();
	const organization = env.TEDIX_CONNECT_SMOKE_ORGANIZATION?.trim();
	const probe = (name: string, run: () => Promise<string>, billed = false) =>
		timed(name, run, token, billed);

	async function request(method: string, args: Record<string, unknown> = {}) {
		if (!token || !organization)
			throw new Error(
				"Connect smoke needs a member access token and organization",
			);
		const endpoint = new URL(url);
		if (
			endpoint.protocol !== "https:" ||
			endpoint.username ||
			endpoint.password
		)
			throw new Error(
				"Connect smoke needs an HTTPS MCP URL without credentials",
			);
		const { params, headers } = bindModernMcpRequest(method, args, {
			clientName: "tedix postdeploy smoke",
		});
		const signal = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
		const response = await fetchFn(endpoint, {
			method: "POST",
			redirect: "manual",
			headers: {
				...headers,
				Accept: "application/json",
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"X-Tedix-Organization": organization,
				"Cache-Control": "no-store",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			signal,
		});
		const body: unknown = await response.json().catch(() => {
			signal.throwIfAborted();
			return null;
		});
		if (!response.ok) {
			const detail = connectError(body);
			throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
		}
		if (!isRecord(body) || body.jsonrpc !== "2.0" || body.id !== 1)
			throw new Error("Invalid MCP response");
		if ("error" in body)
			throw new Error(connectError(body.error) || "MCP request failed");
		if (!isRecord(body.result)) throw new Error("Missing MCP result");
		return body.result;
	}

	return Promise.all([
		probe("Connect sign-in (verifyMultiOrgMcpGrant)", async () => {
			const result = await request("server/discover");
			if (
				!Array.isArray(result.supportedVersions) ||
				!result.supportedVersions.includes(MCP_MODERN_PROTOCOL_VERSION)
			)
				throw new Error("Connect did not return protocol discovery");
			return "member grant accepted";
		}),
		probe(
			"Code Mode (code)",
			async () => {
				const result = await request("tools/call", {
					name: "code",
					arguments: { code: "async () => 41 + 1" },
				});
				const output = result.structuredContent;
				if (result.isError === true) {
					const content = Array.isArray(result.content)
						? result.content[0]
						: null;
					throw new Error(
						connectError(output) ||
							(isRecord(content) && typeof content.text === "string"
								? content.text
								: "Code Mode returned an error"),
					);
				}
				if (
					result.resultType !== "complete" ||
					!isRecord(output) ||
					output.result !== 42
				)
					throw new Error("Code Mode did not return 42");
				return "returned 42";
			},
			true,
		),
	]);
}

export type SchemaProbes = Record<string, Record<string, unknown>>;

/** Read-only gateway checks; a failed bootstrap skips the checks that need it. */
export async function checkGateway(
	client: SmokeClient,
	organizationId: string,
	schemaProbes: SchemaProbes = {},
	secret?: string,
): Promise<CheckResult[]> {
	let catalog: { search: string; describe: string } | undefined;
	const results = [
		await timed(
			"get_info native bootstrap",
			async () => {
				catalog = checkBootstrap(
					await client.callTool("get_info", {}),
					organizationId,
				);
				return `search=${catalog.search} describe=${catalog.describe}`;
			},
			secret,
		),
	];
	if (catalog) {
		const { search, describe } = catalog;
		const dot = WORK_LIST_CALLABLE.indexOf(".");
		let nativeName = "";
		results.push(
			await timed("native catalog search", async () => {
				nativeName = checkSearchResult(
					await client.callTool(search, {
						query: WORK_LIST_CALLABLE.slice(dot + 1),
						namespace: WORK_LIST_CALLABLE.slice(0, dot),
						limit: 100,
						includeOutputSchema: true,
					}),
					WORK_LIST_CALLABLE,
				);
				return nativeName;
			}),
		);
		if (nativeName)
			results.push(
				await timed("native catalog describe", async () => {
					checkDescribeResult(
						await client.callTool(describe, { callable: WORK_LIST_CALLABLE }),
						WORK_LIST_CALLABLE,
						nativeName,
					);
					return "ok";
				}),
			);

		const called = new Set<string>();
		const validator = new CfWorkerJsonSchemaValidator({ draft: "2020-12" });
		for (const [callable, args] of Object.entries(schemaProbes)) {
			results.push(
				await timed(
					`MCP outputSchema ${callable}`,
					async () => {
						const tool = await client.callTool(describe, {
							callable,
							includeOutputSchema: true,
						});
						if (
							!isRecord(tool) ||
							tool.callable !== callable ||
							tool.authorized !== true ||
							!isRecord(tool.native) ||
							tool.native.authorized !== true ||
							tool.native.eligible !== true ||
							typeof tool.native.name !== "string"
						) {
							throw new Error(
								"No authorized native tool in the smoke organization",
							);
						}
						if (
							!isRecord(tool.annotations) ||
							tool.annotations.readOnlyHint !== true ||
							tool.annotations.destructiveHint === true
						) {
							throw new Error(
								"The changed tool needs a read-only smoke operation",
							);
						}
						if (
							!isRecord(tool.outputSchema) ||
							tool.outputSchema["x-tedix-provenance"] === "inferred"
						)
							throw new Error("The changed tool has no declared outputSchema");
						const validate = validator.getValidator(
							tool.outputSchema as Parameters<typeof validator.getValidator>[0],
						);
						if (called.has(tool.native.name))
							throw new Error(
								"Multiple smoke probes resolve to the same native tool",
							);
						if (!client.callToolResult)
							throw new Error("Native tool result transport unavailable");
						called.add(tool.native.name);
						const result = await client.callToolResult(tool.native.name, args);
						if (
							!isRecord(result) ||
							result.resultType !== "complete" ||
							result.isError === true
						)
							throw new Error(
								"Tool call failed to return a successful MCP result",
							);
						if (!Object.hasOwn(result, "structuredContent"))
							throw new Error(
								"MCP result is missing structuredContent for outputSchema",
							);
						if (!validate(result.structuredContent).valid)
							throw new Error(
								"MCP structuredContent does not validate against outputSchema",
							);
						return "structuredContent matches outputSchema";
					},
					secret,
				),
			);
		}
	}
	// Independent probes: overlap them, but keep results in a stable order.
	results.push(
		...(await Promise.all([
			...(!Object.hasOwn(schemaProbes, WORK_LIST_CALLABLE)
				? [
						timed("work list", async () =>
							checkWorkList(await client.listWork()),
						),
					]
				: []),
			timed(
				"code mode discover.search",
				async () =>
					checkDiscover(
						stripCodeModeExecutionEnvelope(
							await client.runCode(
								`async () => (await discover.search({ query: ${JSON.stringify(WORK_LIST_CALLABLE)}, limit: 1 })).results`,
							),
						),
					),
				secret,
				true,
			),
		])),
	);
	return results;
}

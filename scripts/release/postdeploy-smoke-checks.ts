import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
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
import {
	type CheckResult,
	CREDIT_LIMIT_CODE,
	checkBootstrap,
	checkDescribeResult,
	checkDiscover,
	checkSearchResult,
	checkWorkList,
	failureClass,
	formatSmokeError,
	healthProblem,
} from "./postdeploy-smoke-validators";

const CONNECT_TIMEOUT_MS = 5_000;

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
		const detail = formatSmokeError(error, secret);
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
						WORK_LIST_CALLABLE,
					),
				secret,
				true,
			),
		])),
	);
	return results;
}

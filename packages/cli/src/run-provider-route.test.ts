import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fixture, readReceipt } from "./runner-serve.test-support";

async function runProviderRoute(
	executor: "opencode" | "claude-code",
	provider: string,
	model: string,
	modelProvider: string,
	entry: Pick<
		NonNullable<typeof platformRunnerPolicy.providers>[string],
		"name" | "kind" | "apiKey" | "gateway"
	>,
	credential: Record<string, unknown>,
	transport?: "relay",
) {
	const f = fixture({ executor });
	f.items[0]!.metadata = {
		executor,
		laneDispatch: { state: "ready", executor, model: `${provider}/${model}` },
	};
	f.control.releaseTurnsImmediately = true;
	const cli = f.deps.cli!;
	const requests: Array<{
		input: unknown;
		session?: string;
		executorKey?: string;
	}> = [];
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] === "runner-policy-get")
			return {
				current: {
					revision: 3,
					updatedAt: "2026-12-10T00:00:00.000Z",
					updatedBy: "owner",
					policy: {
						...platformRunnerPolicy,
						providers: {
							...platformRunnerPolicy.providers,
							[provider]: {
								...entry,
								enabled: true,
								billing: "Your own account",
								efforts: [],
								models: { [model]: {} },
							},
						},
					},
				},
			} as T;
		if (args[5] === "provider-credential") {
			expect(
				f.events.some(
					(event) => event.args[4] === "work" && event.verb === "start",
				),
			).toBe(true);
			requests.push({
				input: JSON.parse(args[args.indexOf("--input") + 1]!),
				session: env.TEDIX_AGENT_SESSION,
				executorKey: env.TEDIX_EXTERNAL_AGENT,
			});
			return { provider, model, ...credential } as T;
		}
		return cli<T>(args, env);
	};
	const setups: Array<{ model?: string; env?: NodeJS.ProcessEnv }> = [];
	const prepare = f.deps.thread!;
	f.deps.thread = async (...args) => {
		setups.push({ model: args[2], env: args[4] });
		return { ...(await prepare(...args)), model, modelProvider };
	};
	const turns: typeof setups = [];
	const launch = f.deps.launch!;
	f.deps.launch = async (args, deps) => {
		turns.push({
			model: args[args.indexOf("--model") + 1],
			env: deps?.providerEnv,
		});
		return launch(args, deps);
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	const start = f.events.find(
		(event) => event.args[4] === "work" && event.verb === "start",
	)!;
	expect(start.env.TEDIX_AGENT_SESSION).toStartWith(`${executor}:`);
	expect(start.input?.metadata).toMatchObject({
		routing: { model, modelProvider: provider },
	});
	expect(requests).toEqual([
		{
			input: {
				attemptId: "fictional-attempt",
				provider,
				...(transport ? { transport } : {}),
			},
			session: start.env.TEDIX_AGENT_SESSION,
			executorKey: "local-acme",
		},
	]);
	expect(setups).toHaveLength(1);
	expect(turns).toHaveLength(1);
	return { f, setup: setups[0]!, turn: turns[0]! };
}

it("runs Bedrock with the admitted Attempt's temporary credentials and keeps them off disk", async () => {
	const model = "us.amazon.nova-micro-v1:0";
	const provider = "key/aws-bedrock";
	const apiKey = {
		vendor: "aws-bedrock" as const,
		region: "us-east-1",
		accountId: "123456789012",
		secretRef: "PROVIDER_AWS_BEDROCK_KEY",
	};
	const keys = {
		accessKeyId: "ASIAEXAMPLE",
		secretAccessKey: "temporary-secret",
		sessionToken: "temporary-token",
	};
	const { f, setup, turn } = await runProviderRoute(
		"opencode",
		provider,
		model,
		"amazon-bedrock",
		{ name: "Amazon Bedrock key", kind: "api_key", apiKey },
		{
			...keys,
			vendor: apiKey.vendor,
			region: apiKey.region,
			accountId: apiKey.accountId,
			expiresAt: "2099-01-01T00:00:00Z",
		},
	);
	const settings = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers["amazon-bedrock"]
			.settings;
	expect(setup.model).toBe(`amazon-bedrock/${model}`);
	// Runs that share one OpenCode database fail with "database is locked".
	expect(setup.env?.OPENCODE_DB).toMatch(
		/\/runs\/[^/]+\/opencode\/opencode\.db$/,
	);
	expect(settings(setup.env).region).toBe(apiKey.region);
	expect(settings(setup.env).credentials.accessKeyId).toBeTruthy();
	expect(JSON.stringify(settings(setup.env))).not.toContain(
		keys.secretAccessKey,
	);
	const agent = f.events.find(
		(event) => event.args[4] === "agent" && event.verb === "start",
	)!;
	expect(agent.args[agent.args.indexOf("--model-provider") + 1]).toBe(provider);
	expect(turn.model).toBe(`amazon-bedrock/${model}`);
	expect(settings(turn.env).credentials).toEqual({
		...keys,
		region: apiKey.region,
	});
	const written = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory()
				? written(join(dir, entry.name))
				: [readFileSync(join(dir, entry.name), "utf8")],
		);
	expect(written(f.dir).join("\n")).not.toContain(keys.secretAccessKey);
});

it("runs a Bedrock key's Anthropic model through Tedix's relay so its spend limit applies per call", async () => {
	const model = "anthropic.claude-sonnet-4-6";
	const apiKey = "attempt-scoped-key";
	const baseUrl = "https://api.example.com/work-attempts/gateway/v1";
	const { setup, turn } = await runProviderRoute(
		"opencode",
		"key/aws-bedrock",
		model,
		"anthropic",
		{
			name: "Amazon Bedrock key",
			kind: "api_key",
			apiKey: {
				vendor: "aws-bedrock",
				region: "us-east-1",
				accountId: "123456789012",
				secretRef: "PROVIDER_AWS_BEDROCK_KEY",
			},
		},
		{ vendor: "anthropic", apiKey, baseUrl, expiresAt: "2099-01-01T00:00:00Z" },
		"relay",
	);
	const config = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers.anthropic;
	expect(setup.model).toBe(`anthropic/${model}`);
	expect(config(setup.env).settings.apiKey).not.toBe(apiKey);
	expect(turn.model).toBe(`anthropic/${model}`);
	expect(config(turn.env).settings).toEqual({ baseURL: baseUrl, apiKey });
	expect(turn.env?.OPENCODE_CONFIG_CONTENT).not.toContain("amazon-bedrock");
});

it("passes an Anthropic relay credential to Claude Code after admitting the pinned route", async () => {
	const model = "claude-sonnet-4-6";
	const { setup, turn } = await runProviderRoute(
		"claude-code",
		"key/anthropic",
		model,
		"anthropic",
		{
			name: "Anthropic key",
			kind: "api_key",
			apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
		},
		{
			vendor: "anthropic",
			apiKey: "fictional-relay-key",
			baseUrl: "https://relay.example.com/relay/v1",
		},
	);
	expect(setup.model).toBe(model);
	expect(setup.env?.ANTHROPIC_API_KEY).toBe("tedix-session-setup");
	expect(turn.model).toBe(model);
	expect(turn.env).toMatchObject({
		ANTHROPIC_API_KEY: "fictional-relay-key",
		ANTHROPIC_BASE_URL: "https://relay.example.com/relay",
	});
});

it("runs an OpenCode gateway route through Tedix's relay with the Attempt's key", async () => {
	const model = "openai/gpt-6-mini";
	const apiKey = "attempt-scoped-key";
	const baseUrl = "https://api.example.com/work-attempts/gateway/v1";
	const { setup, turn } = await runProviderRoute(
		"opencode",
		"gateway/acme",
		model,
		"tedix-gateway",
		{
			name: "Acme gateway",
			kind: "gateway",
			gateway: {
				type: "openai-compatible",
				baseUrl: "https://llm.example.com/v1",
				keySecretRef: "ACME_GATEWAY_KEY",
			},
		},
		{ vendor: "gateway", apiKey, baseUrl, expiresAt: "2099-01-01T00:00:00Z" },
	);
	const config = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers["tedix-gateway"];
	expect(setup.model).toBe(`tedix-gateway/${model}`);
	expect(Object.keys(config(setup.env).models)).toEqual([model]);
	expect(config(setup.env).settings.apiKey).not.toBe(apiKey);
	expect(turn.model).toBe(`tedix-gateway/${model}`);
	expect(config(turn.env).settings).toEqual({ baseURL: baseUrl, apiKey });
});

describe("provider limits from a failed exit", () => {
	// Sanitized from Work c6befc89 (12 Dec 2026): the agent's summary named
	// "rate limits" and the process still exited non-zero.
	const summary = `I cut the test file from 1694 to 782 lines, and its tests pass.\n\n**Removed:**\n- Direct error-mapping checks for not found, bad credentials and both rate limits.`;
	it.each([
		{ name: "an Anthropic completion summary", limited: false },
		{
			name: "an Anthropic rate-limit error",
			message: `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit."}}`,
			limited: true,
		},
		{
			name: "an Anthropic usage limit",
			message: "You've hit your limit · resets 3pm (UTC)",
			limited: true,
		},
	])(
		"$name starts cooldown: $limited",
		async ({ message, limited }) => {
			const f = fixture({ executor: "claude-code" });
			f.control.releaseTurnsImmediately = true;
			f.control.exitCode = 1;
			if (message) {
				f.control.finalMessage = message;
				f.control.declareCompleted = false;
				f.control.telemetryOutcome = "failed";
			} else f.control.finalMessage = summary;
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();
			const receipt = readReceipt(f.dir);
			const budgets = join(f.dir, "budgets.state");
			const cooldown =
				existsSync(budgets) &&
				readFileSync(budgets, "utf8").includes("backoffUntil");
			expect(cooldown).toBe(limited);
			expect(receipt.failure?.category === "provider_quota").toBe(limited);
			expect(String(receipt.note).includes("Provider limit reached")).toBe(
				limited,
			);
		},
		30_000,
	);
});

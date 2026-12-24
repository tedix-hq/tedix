#!/usr/bin/env bun
/**
 * Post-deploy smoke check for Tedix Cloud.
 *
 * A deploy is verified when every surface reports the target commit. That does
 * not prove the paths behind `tedix work` still answer: a catalog schema change
 * once left every surface on the right commit while each Work command failed.
 * This check runs those paths read-only, right after a deploy:
 *
 *   1. each `--health` URL answers 200 with `status: "ok"`;
 *   2. get_info reports the expected organization and a usable native catalog;
 *   3. native catalog search and describe both resolve the Work list tool;
 *   4. a one-row Work list runs through the CLI's own native resolution;
 *   5. Code Mode `discover.search` returns tools.
 *
 * Code Mode runs are billed. When the smoke organization's monthly credits are
 * used up, a Code Mode check passes with a `monthly_credit_limit_reached`
 * warning; every other error, including other billing refusals, still fails.
 *
 * Credential: in GitHub Actions (`id-token: write`), the job's OIDC assertion
 * is exchanged at the gateway's `POST /external-agents/session` for a
 * short-lived MCP credential of a read-only external-agent principal bound to
 * the job's exact `repo:` subject (docs/engineering/platform/auth.md, workload
 * identity). Repositories with immutable subject claims (GitHub's default for
 * repositories created after 15 July 2026) send
 * `repo:<owner>@<owner_id>/<repo>@<repo_id>:environment:<name>`; read the prefix
 * from `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`. Elsewhere, TEDIX_MCP_BEARER_TOKEN may carry a credential issued
 * for `--mcp-url`. Connect serves only human multi-organization logins, so a
 * non-human check targets the organization gateway that Connect routes to.
 *
 * Usage:
 *   bun scripts/release/postdeploy-smoke.ts --health <url> [--health <url>]... \
 *     [--mcp-url <gateway>/mcp --organization <uuid> [--principal <uuid>]] \
 *     [--session-key <harness:id>] [--mcp-schema-probes <file>] [--report <file>]
 *
 * Ship supplies a JSON object keyed by each changed native catalog callable,
 * with smoke-organization arguments as values ({} if there are no arguments).
 * Use {} as the whole file only when no tool schemas changed. Probes use the
 * read-only workload principal and never submit approvals or retry tool calls.
 *
 * Ship can run the two Connect probes separately from the workload checks:
 *   bun scripts/release/postdeploy-smoke.ts --connect-url <Connect MCP URL> \
 *     --report <file>
 * Supply TEDIX_CONNECT_SMOKE_BEARER_TOKEN and TEDIX_CONNECT_SMOKE_ORGANIZATION
 * from deployment configuration. Use a current OAuth access token for a
 * dedicated member who has already granted access to the smoke organization.
 *
 * Exits 1 when a check fails.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	checkConnect,
	checkGateway,
	checkHealth,
	timed,
	type SchemaProbes,
} from "./postdeploy-smoke-checks";
import {
	exchangeWorkloadCredential,
	gatewayClient,
	githubWorkloadAssertion,
	sessionExchangeBody,
} from "./postdeploy-smoke-client";
import { parseArgs, type SmokeOptions } from "./postdeploy-smoke-options";
import type { CheckResult } from "./postdeploy-smoke-validators";

function readSchemaProbes(path: string): SchemaProbes {
	const probes: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (
		!isRecord(probes) ||
		Object.entries(probes).some(
			([callable, args]) =>
				!/^\w[\w-]*\.[\w.-]+$/.test(callable) || !isRecord(args),
		)
	) {
		throw new Error(
			"Expected an object mapping native catalog callables to argument objects",
		);
	}
	return probes as SchemaProbes;
}

export async function runSmoke(
	options: SmokeOptions,
	env: Record<string, string | undefined> = process.env,
): Promise<CheckResult[]> {
	if (options.connectUrl) return checkConnect(options.connectUrl, env);
	const results = await checkHealth(
		options.health,
		fetch,
		options.expectedShas,
		options.shaFields,
	);
	const mcpUrl = options.mcpUrl?.trim();
	const organization = options.organization?.trim();
	const principal = options.principal?.trim();
	// Ship exports these even when GitHub resolves an unset variable to "".
	const ship = [
		"SMOKE_MCP_URL",
		"SMOKE_ORGANIZATION_ID",
		"SMOKE_PRINCIPAL_ID",
	].some((key) => env[key] !== undefined);
	if (ship && (!mcpUrl || !organization || !principal)) {
		results.push({
			name: "workload credential",
			ok: false,
			ms: 0,
			detail:
				"Ship requires TEDIX_SMOKE_MCP_URL, TEDIX_SMOKE_ORGANIZATION_ID and TEDIX_SMOKE_PRINCIPAL_ID for authenticated smoke.",
			failureClass: "infra",
		});
		return results;
	}
	if (!mcpUrl || !organization) return results;
	let token = env.TEDIX_MCP_BEARER_TOKEN?.trim();
	const credential = await timed("workload credential", async () => {
		if (token) return "TEDIX_MCP_BEARER_TOKEN";
		if (!principal)
			throw new Error("--principal is required for the workload exchange");
		const assertion = await githubWorkloadAssertion(env);
		if (env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${assertion}`);
		token = await exchangeWorkloadCredential(
			assertion,
			sessionExchangeBody({
				organizationId: organization,
				principalId: principal,
				sessionKey: options.sessionKey,
				mcpUrl,
			}),
		);
		if (env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${token}`);
		return "exchanged";
	});
	results.push(credential);
	if (!credential.ok || !token) return results;
	const client = await gatewayClient(mcpUrl, organization, token);
	try {
		let probes: SchemaProbes | undefined;
		if (options.schemaProbesFile) {
			const path = options.schemaProbesFile;
			const plan = await timed(
				"MCP schema probe plan",
				async () => {
					probes = readSchemaProbes(path);
					return `${Object.keys(probes).length} changed tool(s)`;
				},
				token,
			);
			results.push(plan);
			if (!plan.ok) return results;
		}
		results.push(...(await checkGateway(client, organization, probes, token)));
	} finally {
		await client.close().catch(() => undefined);
	}
	return results;
}

if (import.meta.main) {
	const options = parseArgs(process.argv.slice(2));
	const results = await runSmoke(options);
	const ok = results.every((result) => result.ok);
	for (const result of results)
		console.log(
			`${result.ok ? (result.warning ? "warn" : "ok  ") : "FAIL"} ${result.name} (${result.ms} ms): ${result.detail}`,
		);
	if (process.env.GITHUB_ACTIONS === "true") {
		for (const result of results.filter((r) => r.warning))
			console.log(
				`::warning title=Post-deploy smoke skipped: ${result.name}::${result.warning}: ${result.detail}`,
			);
		for (const result of results.filter((r) => !r.ok))
			console.log(
				`::error title=Post-deploy smoke failed: ${result.name}::${result.detail}`,
			);
	}
	if (options.report)
		writeFileSync(
			options.report,
			`${JSON.stringify({ ok, checkedAt: new Date().toISOString(), results }, null, 2)}\n`,
		);
	process.exit(ok ? 0 : 1);
}

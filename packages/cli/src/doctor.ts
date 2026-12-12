import { statSync } from "node:fs";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgentRow, acpAgents } from "./acp-agents";
import type { AgentAdapter, AgentProbe } from "./agent-adapter";
import {
	assertSessionWorkspaceBinding,
	readMcpAuthHeaders,
} from "./auth-resolve";
import { claudeAdapter } from "./claude-agent-adapter";
import { codexAdapter } from "./codex-agent-adapter";
import { readWorkspaceCredentials } from "./credential-store";
import { cursorAdapter } from "./cursor-agent-adapter";
import { cursorCommand } from "./cursor-config";
import { readCachedAgentAuth } from "./external-agent-credentials";
import { externalAgentStorePath } from "./external-agent-store";
import { TedixHomeClient } from "./home-client";
import t3Adapter from "./integrations/t3-code/t3-adapter";
import { t3Command } from "./integrations/t3-code/t3-endpoint";
import { decodeJwtPayload } from "./jwt-payload";
import { builtInExecutors } from "./lane-routing";
import { openCodeAdapter } from "./opencode-agent-adapter";
import { resolveCliSelectors, resolveCliTarget } from "./organization-target";
import { parseRunnerPolicyResult } from "./runner-policy-client";
import { CLI_VERSION, type CliOptions } from "./shared";
import { storedLoginHealth } from "./stored-login-health";
import { tediCapabilities } from "./tedi-agent-adapter";
import { compareVersions, readLatestReleaseVersion } from "./update";
import { callConfiguredNativeTool } from "./work-native";

type Status = "ok" | "warn" | "fail";
function check(name: string, status: Status, detail: string, next: string) {
	return { name, status, detail, next };
}

function shellArg(value: string) {
	return /^[\w./:-]+$/.test(value)
		? value
		: `'${value.replaceAll("'", "'\\''")}'`;
}

type PolicyTarget = {
	workspace: string;
	organization: string;
	url: string;
	headers: Record<string, string>;
};

async function fetchPolicy(target: PolicyTarget) {
	// Fixed headers only: an expired credential must not trigger an exchange,
	// interactive OAuth, or a fallback to another identity.
	const client = new TedixHomeClient({
		url: target.url,
		headers: target.headers,
		timeoutMs: 10_000,
		fetch,
		skipSharedGatewayCooldown: true,
	});
	try {
		return parseRunnerPolicyResult(
			await callConfiguredNativeTool(
				{ client, workspace: target.workspace, mcpUrl: target.url },
				"dispatcher.get_runner_policy",
				{},
			),
		);
	} finally {
		await client.close();
	}
}

function inspectAccess(
	options: CliOptions,
	workspace: string,
	organization: string | undefined,
	command: string,
) {
	const stored = readWorkspaceCredentials(workspace);
	const authStatus = `${command} auth status`;
	try {
		const direct = readMcpAuthHeaders();
		if (!direct) assertSessionWorkspaceBinding(options, workspace);
		const selector = process.env.TEDIX_EXTERNAL_AGENT?.trim();
		const agent =
			!direct && selector
				? readCachedAgentAuth({ workspace, organization, selector })
				: undefined;
		const token = direct
			? (direct.headers.Authorization?.slice(7) ?? direct.headers["X-API-Key"])
			: agent
				? agent.token
				: stored?.oauthTokens?.access_token;
		const url = direct ? options.url : (agent?.url ?? stored?.mcpUrl);
		const identityClaims = decodeJwtPayload(token ?? "");
		const identity =
			agent?.identity ?? (direct ? identityClaims?.sub : stored?.loginId);
		if (
			!url ||
			(!direct &&
				!agent &&
				storedLoginHealth(stored).signInState === "needs-sign-in")
		)
			return {
				row: check(
					"identity",
					"fail",
					"No usable sign-in for this workspace.",
					authStatus,
				),
			};
		if (!direct && options.urlExplicit && options.url !== url)
			return {
				row: check(
					"identity",
					"fail",
					"The requested URL differs from the credential's gateway.",
					authStatus,
				),
			};
		const route = resolveCliTarget({
			command: "doctor",
			workspace,
			organization: agent?.organization ?? organization,
			url,
			externalAgent: Boolean(agent),
			accessToken: token,
			tenantOrganization: direct
				? typeof identityClaims?.dct === "string"
					? identityClaims.dct
					: undefined
				: stored?.org,
		});
		if (!route.organization)
			return {
				row: check(
					"identity",
					"warn",
					"Cannot determine the organization.",
					`${command} orgs`,
				),
			};
		const expires =
			typeof identityClaims?.exp === "number"
				? identityClaims.exp
				: !agent && !direct
					? stored?.accessTokenExpiresAtSeconds
					: undefined;
		const detail = `${typeof identity === "string" ? identity : "Unknown identity"} · ${route.organization}`;
		if (!token || (expires !== undefined && expires <= Date.now() / 1000))
			return {
				row: check(
					"identity",
					direct ? "fail" : "warn",
					`${detail}; no current access token.`,
					authStatus,
				),
			};
		const target = {
			workspace,
			organization: route.organization,
			url,
			headers: {
				...(direct?.headers ?? { Authorization: `Bearer ${token}` }),
				...route.headers,
			},
		};
		const expiring =
			!direct && !agent && storedLoginHealth(stored).signInState === "expiring";
		return {
			target,
			row: check(
				"identity",
				expiring || !identity ? "warn" : "ok",
				expiring ? `${detail}; sign-in expires soon.` : detail,
				authStatus,
			),
		};
	} catch {
		return {
			row: check(
				"identity",
				"fail",
				"Cannot resolve the selected credential and organization.",
				authStatus,
			),
		};
	}
}

function storeCheck() {
	const next = "tedix agent status";
	try {
		const file = statSync(externalAgentStorePath(), { throwIfNoEntry: false });
		if (!file)
			return check("agent store", "warn", "No external-agent store yet.", next);
		if (!file.isFile()) throw new Error("Not a file");
		const mib = file.size / 1024 ** 2;
		return check(
			"agent store",
			mib >= 12 ? "fail" : mib >= 4 ? "warn" : "ok",
			`${mib.toFixed(2)} MiB`,
			mib >= 4 ? "tedix agent --help" : next,
		);
	} catch {
		return check(
			"agent store",
			"fail",
			"Cannot inspect the external-agent store.",
			next,
		);
	}
}

type AgentId = keyof typeof builtInExecutors;
type DiagnosticAdapter = Pick<AgentAdapter, "capabilities"> &
	Partial<Pick<AgentAdapter, "probe">>;

async function agentDiagnostics(which: (command: string) => string | null) {
	const timeoutMs = 5_000;
	const cursor = cursorCommand() ?? "agent";
	const local = {
		codex: [codexAdapter({ requestTimeoutMs: timeoutMs }), "codex"],
		"claude-code": [claudeAdapter({ requestTimeoutMs: timeoutMs }), "claude"],
		opencode: [openCodeAdapter({ setupTimeoutMs: timeoutMs }), "opencode"],
		cursor: [
			cursorAdapter({ executable: cursor, setupTimeoutMs: timeoutMs }),
			cursor,
		],
		// These probes require issuing a credential or selecting a session.
		t3: [{ capabilities: t3Adapter.capabilities }, t3Command()],
		tedi: [{ capabilities: tediCapabilities }, undefined],
	} satisfies Record<
		Exclude<AgentId, keyof typeof acpAgents>,
		[DiagnosticAdapter, string | undefined]
	>;
	const adapters = new Map<string, [DiagnosticAdapter, string | undefined]>(
		Object.entries(local),
	);
	for (const [id, row] of Object.entries(acpAgents)) {
		const resolved = acpAgentRow(id) ?? row;
		adapters.set(id, [
			new AcpAgentAdapter(resolved, { setupTimeoutMs: timeoutMs }),
			resolved.command,
		]);
	}
	return Promise.all(
		[...adapters].map(async ([id, [adapter, command]]) => {
			let probe: AgentProbe | null = null;
			try {
				probe = (await adapter.probe?.()) ?? null;
			} catch {
				// Installation can still be checked when a provider fails to answer.
			}
			return {
				id,
				name: builtInExecutors[id as AgentId].name,
				installed:
					probe?.installed ??
					(command === undefined || Boolean(which(command))),
				probe,
				capabilities: adapter.capabilities(),
			};
		}),
	);
}

export async function doctorChecks(
	options: CliOptions,
	reads = {
		policy: fetchPolicy,
		latest: readLatestReleaseVersion,
		which: (command: string) => Bun.which(command),
	},
) {
	const { workspace, organization } = resolveCliSelectors(options);
	const command = `tedix -w ${shellArg(workspace)}${organization ? ` --organization ${shellArg(organization)}` : ""}`;
	const profile = readWorkspaceCredentials(workspace);
	const workspaceCheck = check(
		"workspace",
		!profile ? "fail" : profile.mcpUrl ? "ok" : "warn",
		`${workspace}${!profile ? " (no saved profile)" : !profile.mcpUrl ? " (no saved gateway)" : ""}`,
		"tedix workspaces",
	);
	const access = inspectAccess(options, workspace, organization, command);
	const nextPolicy = `${command} work runner-policy-get --json`;
	async function policyCheck() {
		if (!access.target)
			return check(
				"runner policy",
				"warn",
				"Skipped: no usable credential and organization.",
				nextPolicy,
			);
		try {
			const policy = await reads.policy(access.target);
			if (!policy)
				return check(
					"runner policy",
					"warn",
					"No policy returned.",
					nextPolicy,
				);
			return check(
				"runner policy",
				"ok",
				policy.revision
					? `Revision ${policy.revision}`
					: "Using the inherited policy.",
				nextPolicy,
			);
		} catch {
			return check(
				"runner policy",
				"fail",
				"Could not read the organization's policy.",
				nextPolicy,
			);
		}
	}
	async function versionCheck() {
		try {
			const latest = await reads.latest();
			const behind = compareVersions(CLI_VERSION, latest) < 0;
			return check(
				"CLI version",
				behind ? "warn" : "ok",
				`${CLI_VERSION} installed; latest ${latest}.`,
				behind ? "tedix update" : "tedix update --check",
			);
		} catch {
			return check(
				"CLI version",
				"fail",
				`${CLI_VERSION} installed; could not verify latest release.`,
				"tedix update --check",
			);
		}
	}
	const tools = Object.values(builtInExecutors)
		.filter((tool) => tool.command && reads.which(tool.command))
		.map((tool) => tool.name);
	const toolsCheck = check(
		"agent tools",
		!process.env.PATH ? "warn" : tools.length ? "ok" : "fail",
		!process.env.PATH
			? "PATH is unset."
			: tools.join(", ") || "No built-in agent CLI found on PATH.",
		"tedix setup agents --help",
	);
	const [policy, version, agents] = await Promise.all([
		policyCheck(),
		versionCheck(),
		agentDiagnostics(reads.which),
	]);
	return [
		access.row,
		workspaceCheck,
		policy,
		storeCheck(),
		{ ...toolsCheck, agents },
		version,
	];
}

export async function runDoctor(options: CliOptions) {
	const checks = await doctorChecks(options);
	if (options.json) console.log(JSON.stringify(checks));
	else {
		for (const row of checks) {
			console.log(
				`${row.status}  ${row.name}: ${row.detail}\n    Next: ${row.next}`,
			);
			if (!("agents" in row) || !row.agents) continue;
			console.log("\nCoding agents");
			for (const { name, installed, probe, capabilities } of row.agents) {
				const facts = probe?.installed
					? [
							`signed in: ${probe.signedIn ?? "unknown"}`,
							`models: ${probe.models?.join(", ") ?? "unknown"}`,
							`quota: ${probe.quota?.map(({ model, remainingPercent }) => `${model} ${remainingPercent}%`).join(", ") ?? "unknown"}`,
						].join(", ")
					: probe
						? "agent unavailable"
						: "unknown";
				const declared = Object.entries(capabilities)
					.map(([key, value]) => `${key}=${value}`)
					.join(", ");
				console.log(
					`  ${name}: ${installed ? "installed" : "not installed"}\n    Probe: ${facts}\n    Capabilities: ${declared}`,
				);
			}
			console.log();
		}
	}
	return checks.some((row) => row.status === "fail") ? 1 : 0;
}

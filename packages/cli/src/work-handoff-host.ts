import { spawnSync } from "node:child_process";
import { type AgentContextResult, resolveAgentContext } from "./agent-context";
import { workHandoffHosts } from "./local-session-traits";
import { readDelegations, recordDelegation } from "./delegation-ledger";
import { recordLocalSession } from "./hooks/decision-capture-state";
import type { HandoffBundle } from "./work-handoff-context";
import { ok, type WorkOutputContext } from "./work-output";

type Host = keyof typeof workHandoffHosts;
type Executor = (typeof workHandoffHosts)[Host]["executor"];

interface HandoffOutputContext extends WorkOutputContext {
	workspace: string;
	work: { launch?: boolean };
}

const HANDOFF_ENV_TO_CLEAR = [
	"TEDIX_AGENT_SESSION",
	"TEDIX_EXTERNAL_AGENT",
	"TEDIX_MCP_BEARER_TOKEN",
	"TEDIX_MCP_API_KEY",
] as const;

export function handoffToChat(
	ctx: HandoffOutputContext & {
		mcpUrl?: string;
		organizationId?: string;
		resolveContext?: (sessionId: string) => AgentContextResult;
	},
	id: string,
	item: Record<string, unknown>,
	targetChat: string,
	executor: Executor,
	bundle: HandoffBundle,
): number {
	const target = `${executor}:${targetChat}`;
	const binding = ctx.resolveContext
		? ctx.resolveContext(targetChat)
		: resolveAgentContext({ sessionId: targetChat });
	if (
		binding.status !== "bound" ||
		binding.contextSource !== "chat" ||
		binding.contextSessionId !== targetChat ||
		binding.workspace !== ctx.workspace ||
		!ctx.mcpUrl ||
		binding.mcpUrl !== ctx.mcpUrl ||
		binding.projectId !== item.projectId ||
		(ctx.organizationId !== undefined &&
			binding.organization !== ctx.organizationId)
	)
		throw new Error(
			"Target chat must be explicitly bound to this profile and Work project in this checkout",
		);
	const prior = readDelegations(process.env, target).find((e) => e.id === id);
	if (
		ctx.work.launch &&
		!(
			prior?.launch &&
			prior.to === target &&
			prior.projectId === item.projectId &&
			prior.organization === binding.organization
		)
	)
		recordDelegation(process.env, target, {
			id,
			title: String(item.title ?? id),
			via: "session",
			to: target,
			workspace: ctx.workspace,
			createdAt: new Date().toISOString(),
			launch: true,
			projectId: String(item.projectId),
			organization: binding.organization,
			orgId: String(item.orgId),
			...(prior?.deliveredAt ? { deliveredAt: prior.deliveredAt } : {}),
		});
	if (ctx.work.launch)
		recordLocalSession(process.env, targetChat, executor, process.cwd());
	return ok(
		ctx,
		{
			workItemId: id,
			target,
			registered: !!ctx.work.launch,
			policy: bundle.policy.state,
			authorityChange: bundle.liveAttempt !== null,
			...(bundle.liveAttempt ? { liveAttempt: bundle.liveAttempt } : {}),
			note: "Exact-chat supervisor handoff; the recipient must obtain its own verified executor and a new admitted Attempt.",
		},
		() =>
			console.log(
				`${ctx.work.launch ? "Registered" : "Preview"} ${id} for ${target}`,
			),
	);
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function handoffToHost(
	ctx: HandoffOutputContext & {
		launchHost?: (host: Host, args: string[], env: NodeJS.ProcessEnv) => number;
	},
	id: string,
	host: Host,
	prompt: string,
	bundle: HandoffBundle,
): number {
	const handoff = workHandoffHosts[host];
	const cwd = process.cwd();
	const args = [...handoff.launchFlags(cwd), prompt];
	const command = [
		"env",
		...HANDOFF_ENV_TO_CLEAR.flatMap((name) => ["-u", name]),
		`TEDIX_PLUGIN_PREFLIGHT=1`,
		`TEDIX_WORKSPACE=${ctx.workspace}`,
		`TEDIX_WORK_ITEM_ID=${id}`,
		host,
		...handoff.launchFlags(shellQuote(cwd)),
		shellQuote(prompt),
	].join(" ");
	if (!ctx.work.launch) {
		const preview = {
			workItemId: id,
			workspace: ctx.workspace,
			host,
			policy: bundle.policy.state,
			authorityChange: bundle.liveAttempt !== null,
			...(bundle.liveAttempt ? { liveAttempt: bundle.liveAttempt } : {}),
			included: bundle.included,
			omissions: bundle.omissions,
			command,
			note: "Read-only preview. Add --launch to start a new host session; the host must establish its own verified executor identity and a new admitted Attempt.",
		};
		console.log(
			ctx.json ? JSON.stringify(preview) : `${command}\n${preview.note}`,
		);
		return 0;
	}
	if (!ctx.json)
		console.log(
			`Handoff ${id} → ${host}: policy=${bundle.policy.state}; included ${bundle.included.length} context sections; omitted ${bundle.omissions.length}. The new host must verify its executor and start a new Attempt.`,
		);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		TEDIX_PLUGIN_PREFLIGHT: "1",
		TEDIX_WORKSPACE: ctx.workspace,
		TEDIX_WORK_ITEM_ID: id,
	};
	for (const name of HANDOFF_ENV_TO_CLEAR) delete env[name];
	if (ctx.launchHost) return ctx.launchHost(host, args, env);
	const result = spawnSync(host, args, {
		cwd,
		env,
		stdio: "inherit",
	});
	if (result.error)
		throw new Error(`Could not launch ${host}: ${result.error.message}`);
	return result.status ?? 1;
}

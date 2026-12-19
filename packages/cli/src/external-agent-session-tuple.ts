import { agentTraits } from "./agent-traits";
import { unpinnedModelVersion } from "./external-agent-model-version";
import {
	type ExternalAgentSessionTuple,
	resolveExplicitAgentSession,
} from "./external-agent-session-exchange";
import { nearestHostHarness } from "./host-ancestry";

export function resolveSessionTuple(input: {
	harness?: string;
	harnessVersion?: string;
	modelProvider?: string;
	modelId?: string;
	modelVersion?: string;
}): ExternalAgentSessionTuple {
	let requestedHarness = input.harness?.trim();
	const explicitSession = process.env.TEDIX_AGENT_SESSION?.trim();
	const nativeSessions: Record<string, string | undefined> = {
		codex:
			process.env.CODEX_SESSION_ID?.trim() ||
			process.env.CODEX_THREAD_ID?.trim(),
		"claude-code": process.env.CLAUDE_CODE_SESSION_ID?.trim(),
		devin: process.env.DEVIN_SESSION_ID?.trim(),
		cursor: process.env.CURSOR_TRACE_ID?.trim(),
	};
	if (
		!requestedHarness &&
		!explicitSession &&
		Object.values(nativeSessions).filter(Boolean).length > 1
	) {
		// A launched child inherits its launcher's id; the nearer host owns us.
		const host = nearestHostHarness();
		if (!host || !nativeSessions[host]) {
			throw new Error(
				"Multiple harness session IDs are present. Choose --agent-harness or set TEDIX_AGENT_SESSION to your own immutable <harness>:<session-id> before starting.",
			);
		}
		requestedHarness = host;
	}
	const nativeSession = requestedHarness
		? nativeSessions[requestedHarness]
		: undefined;
	if (requestedHarness && !explicitSession && !nativeSession) {
		throw new Error(
			`No native Agent-Session for harness "${requestedHarness}". Set TEDIX_AGENT_SESSION to your own immutable <harness>:<session-id> before starting; another harness's session cannot be reused.`,
		);
	}
	const selectedSession = explicitSession || nativeSession;
	const detected = resolveExplicitAgentSession(
		requestedHarness && selectedSession && !selectedSession.includes(":")
			? `${requestedHarness}:${selectedSession}`
			: selectedSession,
	);
	const harness = requestedHarness || detected.harness;
	const sessionHarness = detected.session.split(":", 1)[0];
	if (requestedHarness && sessionHarness !== requestedHarness) {
		throw new Error(
			`TEDIX_AGENT_SESSION belongs to harness "${sessionHarness}", not "${requestedHarness}". Set it to your own immutable ${requestedHarness}:<session-id>; the existing session is unchanged.`,
		);
	}
	const versionEnv = agentTraits(harness).versionEnv;
	const harnessVersion =
		input.harnessVersion?.trim() ||
		process.env.TEDIX_AGENT_HARNESS_VERSION?.trim() ||
		// Some agents publish their own version to every command they run.
		(versionEnv ? process.env[versionEnv]?.trim() : undefined);
	const modelProvider =
		input.modelProvider?.trim() ||
		process.env.TEDIX_AGENT_MODEL_PROVIDER?.trim();
	const modelId =
		input.modelId?.trim() || process.env.TEDIX_AGENT_MODEL_ID?.trim();
	const missing = [
		["--agent-harness-version", harnessVersion],
		["--model-provider", modelProvider],
		["--model-id", modelId],
	]
		.filter(([, value]) => !value)
		.map(([flag]) => flag);
	if (missing.length) {
		throw new Error(
			`External-agent credit requires the harness version and model. Missing: ${missing.join(", ")}.`,
		);
	}
	const modelVersion =
		input.modelVersion?.trim() ||
		process.env.TEDIX_AGENT_MODEL_VERSION?.trim() ||
		unpinnedModelVersion(harness, harnessVersion as string, modelId as string);
	return {
		externalSessionKey: detected.session,
		harness,
		harnessVersion: harnessVersion as string,
		modelProvider: modelProvider as string,
		modelId: modelId as string,
		modelVersion,
	};
}

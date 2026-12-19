import { hostname, userInfo } from "node:os";
import {
	localExternalAgentMachineKey,
	type StoredExternalAgentProfile,
} from "./external-agent-store";

/** A machine principal is shared across harnesses. */
export function defaultLocalPrincipalKey(): string {
	return `local-${localExternalAgentMachineKey()}`;
}

export function localPrincipalDisplayName(): string {
	const user = safeUsername();
	const host = hostname();
	return `Local coding agents (${user || "user"}@${host || "machine"})`;
}

/**
 * A profile set up before principals were named for the machine still carries
 * the first agent's name, so every session on it looks like that agent. Point
 * to the one command that fixes it; a name the owner chose stays quiet.
 */
export function renameNotice(
	workspace: string,
	profile: Pick<
		StoredExternalAgentProfile,
		"displayName" | "displayNameConfirmedAt"
	>,
): string | undefined {
	if (profile.displayNameConfirmedAt) return undefined;
	if (profile.displayName === localPrincipalDisplayName()) return undefined;
	return `Notice: every agent session on workspace "${workspace}" appears as "${profile.displayName}". Name it for this machine with: tedix -w ${workspace} agent rename`;
}

function safeUsername(): string {
	try {
		return userInfo().username;
	} catch {
		return process.env.USER ?? process.env.USERNAME ?? "";
	}
}

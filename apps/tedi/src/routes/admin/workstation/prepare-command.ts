import type { TediConfig } from "../../../types";
import {
	gitHubCliCleanupCommands,
	gitIdentityCommands,
} from "../../../workstation/github-credentials";
import {
	WORKSTATION_BODY_PROOF_PATH,
	WORKSTATION_DIR,
	WORKSTATION_HOME,
	WORKSTATION_REPOS_DIR,
} from "../../../workstation/paths";
import {
	repoCloneExecutionPath,
	repoSyncErrorMarkerPath,
} from "../../../workstation/repo-clone-execution";
import { shellSingleQuote } from "./shared";
import type { ToolProbe, WorkstationState } from "./types";

const WORKSTATION_PLACEMENT_MARKER = `${WORKSTATION_HOME}/.tedix-container-placement`;
const TOOLS = ["git", "gh"] as const;

/**
 * Everything a request needs from the container before it can run a command, as
 * one script. Each separate container command costs about 0.3 s, so a short
 * command must not pay for several of them.
 */
export function workstationPreparationCommand(
	tediConfig: TediConfig,
	repoWorkdir: string | null,
): string {
	const proof = shellSingleQuote(WORKSTATION_BODY_PROOF_PATH);
	const marker = shellSingleQuote(WORKSTATION_PLACEMENT_MARKER);
	return [
		"set -eu",
		`mkdir -p ${WORKSTATION_DIR} ${WORKSTATION_REPOS_DIR} ${WORKSTATION_HOME}/.config/gh`,
		// Only the mode is set here; the credential itself never enters a command.
		`(umask 077; [ -e ${proof} ] || : > ${proof})`,
		`chmod 600 ${proof}`,
		`[ -s ${marker} ] || cat /proc/sys/kernel/random/uuid > ${marker}`,
		`printf 'placement=%s\\n' "$(cat ${marker})"`,
		// Before anything can commit: the tedi commits as itself.
		...gitIdentityCommands(tediConfig),
		...gitHubCliCleanupCommands(),
		...(repoWorkdir ? [readyCheckoutCommand(repoWorkdir)] : []),
		`for tool in ${TOOLS.join(" ")}; do`,
		`if version="$("$tool" --version 2>&1)"; then printf 'tool.%s=ok %s\\n' "$tool" "\${version%%$'\\n'*}"`,
		`else printf 'tool.%s=failed %s\\n' "$tool" "\${version%%$'\\n'*}"; fi`,
		"done",
	].join("\n");
}

/** Prints the checkout's commit only when no clone or sync still owns it. */
function readyCheckoutCommand(workdir: string): string {
	const checkout = shellSingleQuote(workdir);
	return [
		`if [ -e ${shellSingleQuote(`${workdir}/.git`)} ]`,
		`[ ! -e ${shellSingleQuote(repoCloneExecutionPath(workdir))} ]`,
		`[ ! -e ${shellSingleQuote(repoSyncErrorMarkerPath(workdir))} ]`,
		`git -C ${checkout} rev-parse --is-inside-work-tree >/dev/null 2>&1`,
		`head="$(git -C ${checkout} rev-parse --verify HEAD 2>/dev/null)"; then printf 'checkout=%s\\n' "$head"; fi`,
	].join(" && ");
}

export function parseWorkstationPreparation(stdout: string): {
	checkoutSha: string | null;
	containerPlacementId: string | null;
	tools: WorkstationState["tools"];
} {
	const values = new Map(
		stdout.split(/\r?\n/).flatMap((line): [string, string][] => {
			const split = line.indexOf("=");
			return split > 0 ? [[line.slice(0, split), line.slice(split + 1)]] : [];
		}),
	);
	const probe = (tool: (typeof TOOLS)[number]): ToolProbe => {
		const [outcome, ...rest] = (values.get(`tool.${tool}`) ?? "").split(" ");
		const detail = rest.join(" ").trim();
		if (outcome !== "ok")
			return { ok: false, error: detail || `${tool} is unavailable` };
		// The probe is persisted as JSON, which has no `undefined`: omit the key.
		return detail ? { ok: true, version: detail } : { ok: true };
	};
	return {
		checkoutSha: values.get("checkout") || null,
		containerPlacementId: values.get("placement") || null,
		tools: { gh: probe("gh"), git: probe("git") },
	};
}

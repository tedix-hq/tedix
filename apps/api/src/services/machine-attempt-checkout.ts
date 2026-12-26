/**
 * The owner's switch that lets a tedi's assigned task work in its own prepared
 * checkout without a card for each call. The switch alone allows nothing: the
 * call must also name the checkout of a live Attempt of the same tedi on the
 * same machine. The machine then runs it only inside that checkout's sandbox.
 *
 * The switch also holds the tedi there: while it is on and such an Attempt is
 * live, no other standing permission covers a call that needs the owner.
 */

import {
	MACHINE_ASK_OWNER_MARK,
	MACHINE_ATTEMPT_CHECKOUT_TOOLS,
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_ATTEMPT_ISOLATION_ENDED,
	MACHINE_CHECKOUT_ISOLATION_KEY,
	MACHINE_CONTAINER_STEP,
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	machineWorkspaceAttempt,
} from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import {
	hasAttemptEnded,
	listTediMachineAttempts,
} from "@tedix/db/queries/machines/attempt-checkout";
import type { BaseContext } from "../rpc/orpc";
import { machineOwner } from "./machine-owner";

type Db = BaseContext["db"];

export const CHECKOUT_RUN_ENDED =
	"The run this checkout was made for has ended, so nothing was asked or run there";

/** True when the call names the checkout of an Attempt that has ended. */
export async function checkoutRunEnded(
	db: Db,
	orgId: string,
	workspace: unknown,
): Promise<boolean> {
	const attemptId = machineWorkspaceAttempt(workspace);
	return (
		attemptId !== undefined &&
		(await hasAttemptEnded(db, {
			orgId,
			attemptId,
			at: new Date().toISOString(),
		}))
	);
}

/**
 * Route programs that need the owner directly to approval. The runner
 * independently enforces which executables can start in the sandbox.
 */
const PROGRAMS_FOR_OWNER = new Set(
	"brew cargo cf claude clang codex curl deno docker gcc gh go npm npx open osascript perl pip pip3 playwright pnpm psql python python3 rsync ruby scp sqlite3 ssh sudo swift tedix vite vp wget wrangler xcodebuild xcrun yarn".split(
		" ",
	),
);
// Listing worktrees changes nothing; every other worktree command does.
const GIT_FOR_OWNER =
	/^(?:push|fetch|pull|clone|submodule|worktree(?! list$))(?: |$)/;
const BUN_FOR_OWNER =
	/^(?:install|i|add|remove|update|upgrade|publish|x|create|link|outdated)$/;
const SCRIPT_FOR_OWNER = /^(?:push|deploy|release|publish|ship)(?:$|[:-])/;

/** True when the command should ask the owner instead of using the sandbox. */
export function commandAsksOwner(command: string): boolean {
	if (command.includes(MACHINE_ASK_OWNER_MARK)) return true;
	// Quoted text and here-documents hold messages and file contents.
	const bare = command
		.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2(?=\n|$)/g, " ")
		.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "text");
	return bare.split(/[;&|\n(){}`]+/).some((part) => {
		const words = part
			.trim()
			.split(/\s+/)
			.filter((word) => !/^[A-Za-z_]\w*=/.test(word));
		const program = words[0]?.replace(/^.*\//, "") ?? "";
		if (PROGRAMS_FOR_OWNER.has(program)) return true;
		// Only the bare node command names the runner's sandboxed Bun alias.
		if (program === "node" && words[0] !== "node") return true;
		// Skip options and their folder: `git -C path push`, `bun --cwd path run x`.
		const rest = words
			.slice(1)
			.filter(
				(word, index, all) =>
					!word.startsWith("-") &&
					!/^(?:-C|-c|--cwd)$/.test(all[index - 1] ?? ""),
			);
		if (program === "git")
			return GIT_FOR_OWNER.test(rest.slice(0, 2).join(" "));
		if (program === "bunx")
			return rest[0] !== "tsc" && !MACHINE_CONTAINER_STEP.test(words.join(" "));
		if (program !== "bun" && program !== "node") return false;
		return (
			BUN_FOR_OWNER.test(rest[0] ?? "") ||
			SCRIPT_FOR_OWNER.test((rest[0] === "run" ? rest[1] : rest[0]) ?? "")
		);
	});
}

/** The switch's grant when it is on, made by the machine's present owner. */
async function attemptCheckoutSwitch(
	db: Db,
	params: { orgId: string; tediId: string; machineName: string; at: string },
) {
	const grants = (
		await listActiveMachineToolGrantsFor(db, {
			orgId: params.orgId,
			machineName: params.machineName,
			grantee: { type: "tedi", id: params.tediId },
			at: params.at,
		})
	).filter((grant) => grant.tool === MACHINE_GRANT_ATTEMPT_CHECKOUT);
	if (grants.length === 0) return;
	const owner = await machineOwner({ db }, params.orgId, params.machineName);
	return grants.find((grant) => grant.grantedBy === owner?.id);
}

/**
 * What the switch decides about this checked call, or undefined when it is off
 * or the tedi has no live Attempt on this machine. A decision without an
 * approval means the call must ask the owner or be refused, whatever other
 * grants the tedi holds.
 */
export async function attemptCheckoutDecision(
	db: Db,
	params: {
		orgId: string;
		tediId: string;
		machineName: string;
		tool: string;
		input: MachineToolInput;
	},
) {
	const at = new Date().toISOString();
	const own = await attemptCheckoutSwitch(db, { ...params, at });
	if (!own) return undefined;
	const attempts = await listTediMachineAttempts(db, { ...params, at });
	if (attempts.length === 0) return undefined;
	const { tool, input } = params;
	const attemptId = machineWorkspaceAttempt(input.workspace);
	const inSandbox =
		attemptId !== undefined &&
		attempts.includes(attemptId) &&
		input.folder === undefined &&
		MACHINE_ATTEMPT_CHECKOUT_TOOLS.includes(tool) &&
		!(tool === "run_command" && commandAsksOwner(String(input.command)));
	return {
		approval: inSandbox
			? {
					approverId: own.grantedBy,
					approvedAt: own.createdAt,
					kind: "durable_grant" as const,
					singleUse: false,
					commandIsolation: MACHINE_ATTEMPT_ISOLATION,
					policy: { ruleId: `machine_grant:${own.id}` },
				}
			: undefined,
	};
}

/**
 * Asks again when the machine takes a waiting call: the Attempt may have ended
 * or the owner may have switched this off since the call was queued. A command
 * the owner approved on a card also counts only while that Attempt is live.
 */
export async function recheckAttemptCheckoutCall(
	db: Db,
	orgId: string,
	machineName: string,
	call: {
		tool: string;
		requestedByType: string;
		requestedById: string;
		input: MachineToolInput;
		approvedOnCard?: boolean;
	},
): Promise<MachineToolInput> {
	const { [MACHINE_CHECKOUT_ISOLATION_KEY]: isolation, ...input } = call.input;
	const ended = {
		...input,
		[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION_ENDED,
	};
	if (isolation !== MACHINE_ATTEMPT_ISOLATION)
		return call.approvedOnCard &&
			(await checkoutRunEnded(db, orgId, input.workspace))
			? ended
			: call.input;
	const decision =
		call.requestedByType === "tedi"
			? await attemptCheckoutDecision(db, {
					orgId,
					machineName,
					tediId: call.requestedById,
					tool: call.tool,
					input,
				})
			: undefined;
	return decision?.approval ? call.input : ended;
}

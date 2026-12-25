/**
 * The owner's switch that lets a tedi's assigned task work in its own prepared
 * checkout without a card for each call. The switch alone allows nothing: the
 * call must also name the checkout of a live Attempt of the same tedi on the
 * same machine. The machine then runs it only inside that checkout's sandbox.
 */

import {
	MACHINE_ASK_OWNER_MARK,
	MACHINE_ATTEMPT_CHECKOUT_TOOLS,
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_ATTEMPT_ISOLATION_ENDED,
	MACHINE_CHECKOUT_ISOLATION_KEY,
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	machineWorkspaceAttempt,
} from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import { tediHoldsMachineAttempt } from "@tedix/db/queries/machines/attempt-checkout";
import type { BaseContext } from "../rpc/orpc";
import { machineOwner } from "./machine-owner";

type Db = BaseContext["db"];

/**
 * Programs the sandbox cannot hold or that need the network. A command that
 * starts one goes to the owner at once instead of failing in the sandbox
 * first. The sandbox refuses them by itself; this list only saves a try.
 */
const PROGRAMS_FOR_OWNER = new Set(
	"brew cargo cf claude clang codex curl deno docker gcc gh go node npm npx open osascript perl pip pip3 playwright pnpm psql python python3 rsync ruby scp sqlite3 ssh sudo swift tedix vite vp wget wrangler xcodebuild xcrun yarn".split(
		" ",
	),
);
const GIT_FOR_OWNER = /^(?:push|fetch|pull|clone|worktree|submodule)$/;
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
		// Skip options and their folder: `git -C path push`, `bun --cwd path run x`.
		const rest = words
			.slice(1)
			.filter(
				(word, index, all) =>
					!word.startsWith("-") &&
					!/^(?:-C|-c|--cwd)$/.test(all[index - 1] ?? ""),
			);
		if (program === "git") return GIT_FOR_OWNER.test(rest[0] ?? "");
		if (program === "bunx") return !/^(?:tsc)$/.test(rest[0] ?? "");
		if (program !== "bun") return false;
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

/** True when this checked call may run in the sandbox of the tedi's own Attempt. */
export async function attemptCheckoutCovers(
	db: Db,
	params: {
		orgId: string;
		tediId: string;
		machineName: string;
		tool: string;
		input: MachineToolInput;
		at: string;
	},
): Promise<boolean> {
	const attemptId = machineWorkspaceAttempt(params.input.workspace);
	return (
		attemptId !== undefined &&
		params.input.folder === undefined &&
		MACHINE_ATTEMPT_CHECKOUT_TOOLS.includes(params.tool) &&
		!(
			params.tool === "run_command" &&
			commandAsksOwner(String(params.input.command))
		) &&
		(await tediHoldsMachineAttempt(db, { ...params, attemptId }))
	);
}

/**
 * Asks again when the machine takes a waiting call: the Attempt may have ended
 * or the owner may have switched this off since the call was queued.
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
	},
): Promise<MachineToolInput> {
	const { [MACHINE_CHECKOUT_ISOLATION_KEY]: isolation, ...input } = call.input;
	if (isolation !== MACHINE_ATTEMPT_ISOLATION) return call.input;
	const params = {
		orgId,
		machineName,
		tediId: call.requestedById,
		tool: call.tool,
		input,
		at: new Date().toISOString(),
	};
	const allowed =
		call.requestedByType === "tedi" &&
		(await attemptCheckoutSwitch(db, params)) !== undefined &&
		(await attemptCheckoutCovers(db, params));
	return allowed
		? call.input
		: {
				...input,
				[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION_ENDED,
			};
}

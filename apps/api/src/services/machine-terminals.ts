/**
 * Live terminals. A terminal is named by the call that opened it, so that
 * stored call says who opened it, where, and how it was allowed. The machine
 * keeps the terminal itself; it checks the opener again on every call.
 */

import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { machineToolGrantRevokedSince } from "@tedix/db/queries/machine-grants";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { getMachineWritesOff } from "@tedix/db/queries/runner-policy";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/orpc";
import { attemptCheckoutDecision } from "./machine-attempt-checkout";
import type { MachineToolRequester } from "./machine-change-records";
import { readStoredMachineToolInput } from "./machine-claim-round";
import { machineGrantApproval } from "./machine-grants";
import { machineOwner } from "./machine-owner";
import { readQueuedMachineCall } from "./organization-machine";

type Deps = Pick<BaseContext, "db" | "env">;

/**
 * The terminal, when this requester opened it on this machine. One a tedi
 * opened for a person in a workspace chat is used only for that person, and
 * one it opened elsewhere is not used from a workspace chat.
 */
export async function ownOpenTerminal(
	deps: Deps,
	params: {
		orgId: string;
		id: string;
		machineName: string;
		requester: MachineToolRequester;
		person?: string;
	},
): Promise<{ folder?: string } | undefined> {
	const opened = await readQueuedMachineCall(deps, params);
	if (
		opened?.tool !== "terminal_open" ||
		opened.status !== "done" ||
		opened.machineName !== params.machineName ||
		opened.requestedByType !== params.requester.type ||
		opened.requestedById !== params.requester.id
	)
		return undefined;
	const { input, terminalPerson } = readStoredMachineToolInput(opened.input);
	if (terminalPerson !== params.person) return undefined;
	return typeof input.folder === "string" ? { folder: input.folder } : {};
}

/**
 * The approval a Live terminals grant gives for opening this terminal, or
 * undefined. While the owner's own-checkout switch holds the tedi to its
 * running task, no such grant counts.
 */
export async function terminalOpenGrant(
	deps: Deps,
	params: {
		orgId: string;
		tediId: string;
		machineName: string;
		input: MachineToolInput;
	},
) {
	const call = { ...params, tool: "terminal_open" };
	return (await attemptCheckoutDecision(deps.db, call))
		? undefined
		: machineGrantApproval(deps, call);
}

/**
 * True while the one who opened this terminal may still use it. Revoking a
 * tedi's Live terminals grant ends every terminal it opened there before,
 * however that one was allowed. A grant that runs out ends only its own.
 */
async function stillAllowed(
	deps: Deps,
	orgId: string,
	machineName: string,
	opened: MachineToolCallRow | null,
): Promise<boolean> {
	if (
		opened?.tool !== "terminal_open" ||
		opened.machineName.toLowerCase() !== machineName.toLowerCase()
	)
		return false;
	// The machine opened it but its answer is still on the way.
	if (opened.status === "pending" || opened.status === "claimed") return true;
	if (opened.status !== "done") return false;
	const { input, approvedMachineOwner, terminalGranted, terminalPerson } =
		readStoredMachineToolInput(opened.input);
	const person =
		opened.requestedByType === "user" ? opened.requestedById : terminalPerson;
	if (
		person &&
		(await getMemberByCanonicalUserId(deps.db, orgId, person))?.status !==
			"active"
	)
		return false;
	if (
		approvedMachineOwner &&
		(await machineOwner(deps, orgId, machineName))?.id !== approvedMachineOwner
	)
		return false;
	if (opened.requestedByType !== "tedi") return true;
	const tediId = opened.requestedById;
	const tedi = await getTediByIdForOrganization(deps.db, tediId, orgId);
	if (!tedi || tedi.retiredAt !== null) return false;
	if (
		await machineToolGrantRevokedSince(deps.db, {
			orgId,
			machineName,
			grantee: { type: "tedi", id: tediId },
			tool: "terminal_open",
			since: opened.createdAt,
		})
	)
		return false;
	return (
		!terminalGranted ||
		(await machineGrantApproval(deps, {
			orgId,
			tediId,
			machineName,
			tool: "terminal_open",
			input,
		})) !== undefined
	);
}

/**
 * Which of the terminals a machine reports it must close: the opener lost
 * access, the grant ended or was revoked, the computer changed owner or write tools are off.
 * A failed check closes nothing; the machine reports again within a minute.
 */
export async function terminalsToClose(
	deps: Deps,
	params: { orgId: string; machineName: string; terminals: string[] },
): Promise<string[]> {
	const { orgId, machineName, terminals } = params;
	try {
		if (await getMachineWritesOff(deps.db, orgId)) return terminals;
		const allowed = await Promise.all(
			terminals.map(async (id) =>
				stillAllowed(
					deps,
					orgId,
					machineName,
					await readQueuedMachineCall(deps, { orgId, id }),
				),
			),
		);
		return terminals.filter((_, index) => !allowed[index]);
	} catch (error) {
		console.warn("Open terminals could not be checked", {
			exception: safeExceptionTopology(error),
		});
		return [];
	}
}

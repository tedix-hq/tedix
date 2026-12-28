import { isMachineReporter } from "@tedix/db/queries/machines/reports";
import {
	endedMachineToolCalls,
	runMachineClaimRound,
} from "../../services/machine-claim-round";
import { terminalsToClose } from "../../services/machine-terminals";
import { mintMachineConnectionTicket } from "../../services/machine-connections";
import { machineClaimRefusal } from "../../services/machine-devices";
import { withOrg } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { machineReporterAccount } from "./machines-principal";

export const claimToolCallsProcedure = machinesOs.claimToolCalls
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the account that reports this machine's health under this reporter id may claim its calls; the handler checks it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const account = await machineReporterAccount(context, orgId);
		if (!account)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the runner that reports this machine's health may claim its calls. Send a health report with this machine name from the same sign-in first",
			);
		const refusal = await machineClaimRefusal(context, {
			orgId,
			machineName: input.machineName,
			account,
			...(input.device ? { device: input.device } : {}),
		});
		if (refusal) throw createError(ErrorCodes.FORBIDDEN, refusal);
		// A linked Mac proves itself with its device key; any other machine by
		// the health reports its runner sent from the same sign-in.
		if (
			!input.device &&
			!(await isMachineReporter(context.db, {
				orgId,
				reporterId: input.reporterId,
				machineName: input.machineName,
				reportedBy: account,
			}))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the runner that reports this machine's health may claim its calls. Send a health report with this machine name from the same sign-in first",
			);
		const identity = {
			orgId,
			machineName: input.machineName,
			reporterId: input.reporterId,
			reporterAccount: account,
			...(input.device ? { deviceId: input.device.id } : {}),
		};
		const [calls, connection, closeTerminals, endedCalls] = await Promise.all([
			runMachineClaimRound(
				context.db,
				{
					...identity,
					limit: input.limit,
					results: input.results,
				},
				{ bindings: context.env },
			),
			mintMachineConnectionTicket(context.env, identity),
			input.terminals?.length
				? terminalsToClose(context, {
						orgId,
						machineName: input.machineName,
						terminals: input.terminals,
					})
				: [],
			input.recheck &&
				endedMachineToolCalls(context, {
					orgId,
					machineName: input.machineName,
					callIds: input.recheck,
				}),
		]);
		return {
			calls,
			...(closeTerminals.length ? { closeTerminals } : {}),
			...(endedCalls ? { endedCalls } : {}),
			...(connection ? { connection } : {}),
		};
	});

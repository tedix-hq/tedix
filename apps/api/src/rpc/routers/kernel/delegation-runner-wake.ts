import { MACHINE_TOOL_INPUT_SCHEMAS } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { queueMachineToolCall } from "../../../services/machine-tool-call-queue";
import { listOrganizationMachines } from "../../../services/organization-machine-list";
import type { BaseContext } from "../../orpc";
import { errorMessage } from "./runtime-shared";

/**
 * Tells a connected runner about Work a tedi just handed over, so it starts
 * at once. A runner's own pass over a long backlog takes minutes. Never
 * throws: a machine that is missing or refuses leaves the Work for that pass.
 */
export async function wakeRunnerForHandedOverWork(
	context: Pick<BaseContext, "db" | "env">,
	input: { organizationId: string; tediId: string; workItemId: string },
): Promise<void> {
	try {
		const item = await getWorkItemById(
			context.db,
			input.workItemId,
			input.organizationId,
		);
		const call = MACHINE_TOOL_INPUT_SCHEMAS.dispatch_work_item.safeParse({
			workItemId: input.workItemId,
			projectId: item?.projectId,
			executor: item?.executorId,
		});
		if (item?.executorType !== "external_agent" || !call.success) return;
		const machines = (
			await listOrganizationMachines(context, input.organizationId)
		).filter(
			(machine) =>
				machine.online && machine.machineTools.includes("dispatch_work_item"),
		);
		const target =
			machines.find((machine) =>
				machine.executors.includes(call.data.executor),
			) ?? machines.find((machine) => machine.executors.includes("any-local"));
		if (!target) return;
		await queueMachineToolCall(context, {
			orgId: input.organizationId,
			requester: { type: "tedi", id: input.tediId },
			tediMayWrite: false,
			input: {
				machine: target.machineName,
				tool: "dispatch_work_item",
				input: call.data,
			},
		});
	} catch (error) {
		console.warn("[kernelRuntime] runner wake after hand-over failed", {
			workItemId: input.workItemId,
			error: errorMessage(error),
		});
	}
}

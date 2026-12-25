import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	MACHINE_GRANT_MAX_MINUTES,
	type MachineToolGrant,
} from "@tedix/api-contract/schemas/machine-grants";
import { useState } from "react";
import { KumoSelect } from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useActiveTedis } from "@/lib/use-tedi-names";

/** One tedi on one Mac: the switch, and when it goes off by itself. */
function OwnCheckoutSwitch({
	machine,
	tediId,
	label,
	grant,
}: {
	machine: string;
	tediId: string;
	label: string;
	grant?: MachineToolGrant;
}) {
	const queryClient = useQueryClient();
	const change = useMutation({
		mutationFn: async (on: boolean) => {
			if (on)
				await osApi.machines.createGrant({
					machine,
					tediId,
					tool: MACHINE_GRANT_ATTEMPT_CHECKOUT,
					durationMinutes: MACHINE_GRANT_MAX_MINUTES,
				});
			else if (grant)
				await osApi.machines.revokeGrant({ grantId: grant.grantId });
		},
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.machines.listGrants.key(),
			}),
	});
	return (
		<div className="grid gap-0.5">
			<div className="flex min-w-0 items-center justify-between gap-3">
				<Text as="span" role="label">
					{label}
					{grant ? (
						<>
							{" · on, ends "}
							<time
								dateTime={grant.expiresAt}
								title={absoluteTime(grant.expiresAt)}
							>
								{relativeTime(grant.expiresAt)}
							</time>
						</>
					) : (
						" · off"
					)}
				</Text>
				<Switch
					aria-label={`Let ${label} work in its own task checkout without asking`}
					checked={grant !== undefined}
					disabled={change.isPending || !machine || !tediId}
					onCheckedChange={(on) => change.mutate(on === true)}
				/>
			</div>
			{change.error ? (
				<Text as="span" role="label" tone="error">
					{errorMessage(change.error)}
				</Text>
			) : null}
		</div>
	);
}

/**
 * The owner's switch that lets a tedi work on its assigned tasks on this Mac
 * without a card for each command. It ships off for every tedi.
 */
export function OwnCheckoutSwitches({
	machine,
	tediId,
	machines,
	names,
	grants,
}: {
	machine?: string;
	tediId?: string;
	machines: string[];
	names: Record<string, string>;
	grants: MachineToolGrant[];
}) {
	const tedis = useActiveTedis();
	const [machineChoice, setMachineChoice] = useState("");
	const [tediChoice, setTediChoice] = useState("");
	const chosenMachine = machine ?? machineChoice;
	const chosenTedi = tediId ?? tediChoice;
	const label = (tedi: string, mac: string) =>
		`${names[tedi] ?? "This tedi"} on ${mac}`;
	const chosenOn = grants.some(
		(grant) =>
			grant.tediId === chosenTedi &&
			grant.machine.toLowerCase() === chosenMachine.toLowerCase(),
	);
	return (
		<section
			aria-label="Assigned tasks"
			className="grid gap-2 border-b border-kumo-hairline px-4 py-3"
		>
			<Text as="h4" role="label">
				Assigned tasks
			</Text>
			<Text as="span" role="label" tone="secondary">
				When this is on, the tedi can edit, test and commit without asking you,
				but only inside the copy of the project made for its task and only until
				that task’s run ends. During the run, its other machine grants on this
				computer do not count: anything else that needs your permission asks you
				each time or is refused. A command you approve runs with your normal
				rights.
			</Text>
			{grants.map((grant) => (
				<OwnCheckoutSwitch
					key={`${grant.tediId}:${grant.machine}`}
					machine={grant.machine}
					tediId={grant.tediId}
					label={label(grant.tediId, grant.machine)}
					grant={grant}
				/>
			))}
			{machine === undefined || tediId === undefined ? (
				<div className="grid gap-2 sm:grid-cols-2">
					{machine === undefined ? (
						<KumoSelect<string>
							label="Computer for assigned tasks"
							items={machines.map((name) => ({ value: name, label: name }))}
							value={machineChoice || null}
							placeholder="Choose a computer"
							onValueChange={(next) => setMachineChoice(next ?? "")}
						/>
					) : null}
					{tediId === undefined ? (
						<KumoSelect<string>
							label="Tedi for assigned tasks"
							items={tedis.map((tedi) => ({
								value: tedi.id,
								label: tedi.name,
							}))}
							value={tediChoice || null}
							placeholder="Choose a tedi"
							onValueChange={(next) => setTediChoice(next ?? "")}
						/>
					) : null}
				</div>
			) : null}
			{chosenMachine && chosenTedi && !chosenOn ? (
				<OwnCheckoutSwitch
					key={`${chosenTedi}:${chosenMachine}`}
					machine={chosenMachine}
					tediId={chosenTedi}
					label={label(chosenTedi, chosenMachine)}
				/>
			) : null}
		</section>
	);
}

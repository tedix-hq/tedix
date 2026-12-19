import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { SettingsRow } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import type {
	DesktopShellApi,
	MachineToolActivity,
	PanelState,
} from "@/lib/desktop-shell";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { useTediNames } from "@/lib/use-tedi-names";
import { PanelGroup, PanelItem } from "./desktop-settings-panel-parts";

const SHOWN_CALLS = 10;

function approvalPath(id: string) {
	return `/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(id)}`;
}

/**
 * What tedis and members do on this Mac through machine tools: whether it
 * answers, the writes waiting for the person's approval, and the calls it
 * answered most recently, from the local audit the CLI keeps.
 */
export function MachineToolsPanel({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const { status } = state;
	const [pausing, setPausing] = useState(false);
	const tediNames = useTediNames();
	const people = useChatMentionPeople(true);
	const approvals = useQuery({
		...osQuery.tediApprovals.list.queryOptions({
			input: {
				actionType: HOME_MACHINE_WRITE_ACTION,
				status: "pending",
				decidableOnly: true,
			},
		}),
		refetchInterval: 15_000,
	});
	const thisMachine = status.machineName.toLowerCase();
	const pending = (approvals.data?.data ?? []).filter((approval) => {
		const call = approval.payload?.call;
		const machine =
			call && typeof call === "object" && "machine" in call
				? call.machine
				: undefined;
		return (
			typeof machine !== "string" ||
			!thisMachine ||
			machine.toLowerCase() === thisMachine
		);
	});
	const calls = (status.machineToolCalls ?? []).slice(0, SHOWN_CALLS);
	const paused = status.machineToolsPaused === true;
	const who = (call: MachineToolActivity) => {
		const by = call.requestedBy;
		if (!by) return "Unknown";
		if (by.type === "tedi") return tediNames[by.id] ?? "A tedi";
		return people.find((person) => person.id === by.id)?.name ?? "A member";
	};
	const togglePause = api.pauseMachineTools
		? () => {
				setPausing(true);
				void api
					.pauseMachineTools?.(!paused)
					.catch(() => {})
					.finally(() => setPausing(false));
			}
		: undefined;
	return (
		<PanelGroup
			description="Tedis and members can ask this Mac to read files, and with edits on, to change files and run commands."
			title="Machine tools"
		>
			<SettingsRow
				description={
					paused
						? "This Mac answers no new call until you resume. Calls that arrive now fail at once."
						: status.machineToolsUp
							? `${status.machineName || "This Mac"} is connected. ${status.machineWrite ? "Edits and commands are on." : "Tedis can only read."}`
							: "Machine tools are not running on this Mac."
				}
				title={
					paused
						? "Machine tools are paused"
						: status.machineToolsUp
							? "Tedis can use this Mac"
							: "Machine tools are off"
				}
			>
				{togglePause ? (
					<Button
						loading={pausing}
						onClick={togglePause}
						size="sm"
						variant={paused ? "default" : "outline"}
					>
						{paused ? "Resume machine tools" : "Pause machine tools"}
					</Button>
				) : null}
			</SettingsRow>
			{pending.map((approval) => (
				<SettingsRow
					description={`${tediNames[approval.tediId] ?? "A tedi"} asked ${relativeTime(approval.createdAt)}`}
					key={approval.id}
					title={sanitizeUntrustedText(approval.description) || "Machine write"}
				>
					<Button
						onClick={() => void api.openOs(approvalPath(approval.id))}
						size="sm"
						variant="outline"
					>
						Review
					</Button>
				</SettingsRow>
			))}
			{calls.length ? (
				calls.map((call) => (
					<PanelItem
						api={api}
						key={call.callId}
						sub={
							<span>
								{who(call)} ·{" "}
								<time
									dateTime={call.startedAt}
									title={absoluteTime(call.startedAt)}
								>
									{relativeTime(call.startedAt)}
								</time>
								{call.ok ? "" : ` · Failed: ${call.error ?? "no answer"}`}
							</span>
						}
						title={`${call.tool}${call.write ? " (write)" : ""}`}
						tone={call.ok ? undefined : "warn"}
					/>
				))
			) : (
				<SettingsRow
					description="Calls tedis and members make on this Mac show here."
					title="No machine tool calls yet"
				/>
			)}
		</PanelGroup>
	);
}

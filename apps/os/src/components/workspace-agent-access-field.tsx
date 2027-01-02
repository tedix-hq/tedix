import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import {
	APPROVAL_MODES,
	type ApprovalMode,
	workspaceHighestApprovalMode,
	workspaceMachineAccess,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import { useState } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { APPROVAL_MODE_TEXT } from "@tedix/api-contract/utils/approval-holds";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

/**
 * What the agent and tedis may do in this workspace's chat. Saves straight
 * away, like the icon; the server checks the person's build access.
 */
export function WorkspaceAgentAccessField({
	workspace,
}: {
	workspace: OsWorkspace;
}) {
	const queryClient = useQueryClient();
	const [failure, setFailure] = useState<string | null>(null);
	const save = useMutation({
		mutationFn: (
			change:
				| { machineAccess: boolean }
				| { highestApprovalMode: ApprovalMode },
		) =>
			osApi.osWorkspaces.workspaces.setAgentAccess({
				workspaceId: workspace.id,
				...change,
			}),
		onSuccess: async (_, change) => {
			setFailure(null);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() }),
				"machineAccess" in change &&
					queryClient.invalidateQueries({
						queryKey: osQuery.machines.browserChat.key({
							input: { workspaceId: workspace.id },
						}),
					}),
			]);
		},
		onError: (error) =>
			setFailure(errorMessage(error, "The setting could not be saved.")),
	});
	const shared = workspace.visibility !== "private";
	const highest = workspaceHighestApprovalMode(workspace);

	return (
		<div className="grid gap-3">
			<div className="grid gap-1">
				<Switch
					label="Allow computer tools, including files and commands"
					checked={workspaceMachineAccess(workspace)}
					disabled={save.isPending}
					onCheckedChange={(machineAccess) => save.mutate({ machineAccess })}
				/>
				<Text role="caption" tone="secondary">
					{shared
						? "Only the sender’s computer is used, and the sender approves what is read."
						: "Only for messages you send yourself, never scheduled or app-started ones."}
				</Text>
			</div>
			<div className="grid gap-2">
				<Text as="span" role="label" weight="medium">
					Highest approval mode
				</Text>
				<Select
					value={highest}
					onValueChange={(mode) =>
						save.mutate({ highestApprovalMode: mode as ApprovalMode })
					}
					disabled={save.isPending}
				>
					<SelectTrigger aria-label="Highest approval mode" size="sm">
						<SelectValue>{APPROVAL_MODE_TEXT[highest].label}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{APPROVAL_MODES.map((mode) => (
							<SelectItem key={mode} value={mode}>
								{APPROVAL_MODE_TEXT[mode].label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Text role="caption" tone="secondary">
					Each person picks their own mode in chat, up to this one.
				</Text>
			</div>
			{failure ? (
				<Text aria-atomic="true" aria-live="assertive" tone="error">
					{failure}
				</Text>
			) : null}
		</div>
	);
}

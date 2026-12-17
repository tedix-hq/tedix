import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const PERSONAL_INPUT = { input: { create: false, defaultChats: true } };

/**
 * Which private workspace new chats (and outputs of chats without a workspace)
 * run in. Shown only for the member's own private workspaces the server
 * accepts as a choice; the server checks the same rule.
 */
export function WorkspaceChatsField({ workspace }: { workspace: OsWorkspace }) {
	const queryClient = useQueryClient();
	const [failure, setFailure] = useState<string | null>(null);
	const personal = useQuery({
		...osQuery.osWorkspaces.workspaces.personal.queryOptions(PERSONAL_INPUT),
		staleTime: Number.POSITIVE_INFINITY,
	});
	const choose = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.workspaces.choosePersonal({
				workspaceId: workspace.id,
			}),
		onSuccess: async () => {
			setFailure(null);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey:
						osQuery.osWorkspaces.workspaces.personal.queryKey(PERSONAL_INPUT),
				}),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() }),
			]);
		},
		onError: (error) =>
			setFailure(
				errorMessage(error, "The chat workspace could not be changed."),
			),
	});

	const isChoice = personal.data?.choices.some(
		(choice) => choice.id === workspace.id,
	);
	if (!isChoice) return null;
	const isCurrent = personal.data?.workspace?.id === workspace.id;

	return (
		<div className="grid gap-2">
			<Text as="span" role="label" weight="medium">
				Use for new chats
			</Text>
			{isCurrent ? (
				<Text>New chats run in this workspace.</Text>
			) : (
				<div>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={choose.isPending}
						onClick={() => choose.mutate()}
					>
						Use for new chats
					</Button>
				</div>
			)}
			<Text role="caption" tone="secondary">
				New chats and outputs of chats without a workspace go to your current
				chat workspace. Only your own private workspaces can be chosen.
			</Text>
			{failure ? (
				<Text aria-atomic="true" aria-live="assertive" tone="error">
					{failure}
				</Text>
			) : null}
		</div>
	);
}

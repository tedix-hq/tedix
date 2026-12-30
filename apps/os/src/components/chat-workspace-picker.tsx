import { EntityAvatar } from "@/shared/entity-avatar";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { useState, lazy, Suspense } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { osQuery } from "@/lib/os-query-options";

const ChatMoveDialog = lazy(async () => ({
	default: (await import("@/components/chat-move-dialog")).ChatMoveDialog,
}));

/**
 * Choose the destination for this draft, or move an existing conversation.
 */
export function ChatWorkspacePicker({
	workspaceId,
	conversationId,
	defaultWorkspace,
	onChooseWorkspace,
	canChooseWorkspace,
}: {
	workspaceId: string;
	conversationId: string | null;
	defaultWorkspace: { id: string; name: string } | null;
	onChooseWorkspace: (workspaceId: string) => void;
	canChooseWorkspace: boolean;
}) {
	const isNewChat = conversationId === null;
	const spaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: false,
	});
	const marks = new Map(
		spaces.data?.items.map((space) => [space.id, space.iconUrl]),
	);
	const [moving, setMoving] = useState(false);
	const targets = useQuery({
		...osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId: defaultWorkspace?.id ?? workspaceId },
		}),
		enabled: isNewChat && defaultWorkspace !== null,
	});
	const choices = defaultWorkspace
		? [
				{
					id: defaultWorkspace.id,
					name: defaultWorkspace.name,
					visibilityNotice: null,
				},
				...(targets.data?.items ?? []),
			]
		: [];
	const listed = choices.find((choice) => choice.id === workspaceId);
	const fetched = useQuery({
		...osQuery.osWorkspaces.workspaces.get.queryOptions({
			input: { workspaceId },
		}),
		enabled: !listed,
	});
	const name = listed?.name ?? fetched.data?.workspace.name ?? "Workspace";

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="workspace-chat-meta-button workspace-chat-meta-place"
							title={`Workspace: ${name}`}
							aria-label={`Workspace: ${name}`}
						>
							{fetched.data?.workspace.iconUrl || marks.get(workspaceId) ? (
								<EntityAvatar
									kind="workspace"
									id={workspaceId}
									name={name}
									image={
										fetched.data?.workspace.iconUrl ?? marks.get(workspaceId)
									}
									imageFit="contain"
									className="hidden sm:flex size-4 rounded-sm"
								/>
							) : null}
							<span className="truncate">{name}</span>
						</Button>
					}
				/>
				<DropdownMenuContent>
					{isNewChat && defaultWorkspace ? (
						<>
							<DropdownMenuGroup>
								<DropdownMenuLabel>
									Choose a workspace for this chat
								</DropdownMenuLabel>
								<DropdownMenuRadioGroup
									value={workspaceId}
									onValueChange={(next) => {
										if (canChooseWorkspace && typeof next === "string")
											onChooseWorkspace(next);
									}}
								>
									{choices.map((choice) => (
										<DropdownMenuRadioItem
											closeOnClick
											key={choice.id}
											value={choice.id}
											disabled={!canChooseWorkspace}
										>
											<EntityAvatar
												kind="workspace"
												id={choice.id}
												name={choice.name}
												image={marks.get(choice.id)}
												imageFit="contain"
												className="size-5 rounded-md"
											/>
											{choice.name}
											{choice.visibilityNotice ? " (shared)" : ""}
											<DropdownMenuRadioItemIndicator />
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
								{targets.isPending ? (
									<DropdownMenuLabel>Loading workspaces…</DropdownMenuLabel>
								) : targets.isError ? (
									<DropdownMenuItem onClick={() => void targets.refetch()}>
										Retry loading workspaces
									</DropdownMenuItem>
								) : null}
								{!canChooseWorkspace ? (
									<DropdownMenuLabel>
										Finish sending or remove attachments to switch.
									</DropdownMenuLabel>
								) : null}
							</DropdownMenuGroup>
							<DropdownMenuSeparator />
						</>
					) : (
						<DropdownMenuGroup>
							<DropdownMenuLabel>This chat is saved in</DropdownMenuLabel>
						</DropdownMenuGroup>
					)}
					<DropdownMenuLinkItem href={`/workspace/${workspaceId}`}>
						Open {name}
					</DropdownMenuLinkItem>
					{conversationId ? (
						<DropdownMenuItem onClick={() => setMoving(true)}>
							Move to…
						</DropdownMenuItem>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
			{moving && conversationId ? (
				<Suspense fallback={null}>
					<ChatMoveDialog
						workspaceId={workspaceId}
						conversationId={conversationId}
						onClose={() => setMoving(false)}
					/>
				</Suspense>
			) : null}
		</>
	);
}

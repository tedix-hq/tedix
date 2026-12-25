import { MagnifyingGlass, Plus, Sparkle } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { composerReachableSkills } from "@/lib/chat-skill-picker";
import { osQuery } from "@/lib/os-query-options";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
} from "@/lib/query-options/skills";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	CHAT_CREATE_OPTIONS,
	CHAT_FORMATS,
	chatSlashCommands,
} from "./chat-composer-options";
import type { SetDraft } from "./composer-input-controls";

/** Commands, skills and app reads that a Home conversation can start with. */
export function ChatComposerMenu({
	fill,
	onOpenDirectRead,
}: {
	/** Changes the message and puts the caret in it. */
	fill: (next: Parameters<SetDraft>[0]) => void;
	onOpenDirectRead: () => void;
}) {
	const [open, setOpen] = useState(false);
	// A chosen item changes the message once the menu gives focus back, so the
	// caret stays in the message instead of returning to this button.
	const chosen = useRef<Parameters<SetDraft>[0] | null>(null);
	const choose = (next: Parameters<SetDraft>[0]) => {
		chosen.current = next;
	};
	const skillCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: SKILL_CATALOG_LIMIT,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled: open,
		// Recheck on open so a cached failure or stale catalog does not hide skills.
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const composerTools = useQuery({
		...osQuery.apps.listComposerCommands.queryOptions({ input: {} }),
		enabled: open,
		staleTime: 0,
		gcTime: 0,
	});
	const reachableSkills = composerReachableSkills(
		skillCatalog.data?.entries ?? [],
	);
	return (
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label="Composer options"
						className="text-kumo-subtle"
						icon={<Plus size={16} />}
					/>
				}
			/>
			<DropdownMenuContent
				align="start"
				className="w-[360px] max-w-[calc(100vw-16px)]"
				finalFocus={() => {
					const next = chosen.current;
					chosen.current = null;
					if (next === null) return true;
					fill(next);
					return false;
				}}
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>Add</DropdownMenuLabel>
					<DropdownMenuItem onClick={onOpenDirectRead}>
						<MagnifyingGlass size={18} aria-hidden="true" />
						<span className="min-w-0 whitespace-normal">
							Read from connected app
						</span>
					</DropdownMenuItem>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuLabel>Commands</DropdownMenuLabel>
					{reachableSkills.length > 0 ? (
						<DropdownMenuItem
							// A slash on its own line opens the skill list at the caret.
							onClick={() => choose((draft) => (draft ? `${draft}\n/` : "/"))}
						>
							<Sparkle size={18} aria-hidden="true" />
							<span className="min-w-0 whitespace-normal">Use a skill…</span>
						</DropdownMenuItem>
					) : null}
					{chatSlashCommands(
						reachableSkills,
						composerTools.data?.commands ?? [],
					).map((item) => (
						<DropdownMenuItem
							key={item.command}
							onClick={() =>
								choose((draft) => `${item.instruction}\n\n${draft}`.trim())
							}
						>
							<item.icon size={18} aria-hidden="true" />
							<span className="min-w-0 text-left">
								<span className="block">{item.command}</span>
								<span className="block whitespace-normal break-words type-tedix-caption text-kumo-subtle">
									{item.description}
								</span>
							</span>
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuLabel>Create</DropdownMenuLabel>
					{CHAT_FORMATS.map((format) => {
						const option = CHAT_CREATE_OPTIONS[format];
						return (
							<DropdownMenuItem
								key={format}
								onClick={() =>
									choose(
										(draft) =>
											`${draft}${draft ? "\n\n" : ""}Create a ${format} output for this request.`,
									)
								}
							>
								<option.icon size={18} aria-hidden="true" />
								<span className="min-w-0 text-left">
									<span className="block">Create {format}</span>
									<span className="block whitespace-normal break-words type-tedix-caption text-kumo-subtle">
										{option.description}
									</span>
								</span>
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

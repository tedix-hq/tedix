import {
	MagnifyingGlass,
	Paperclip,
	Plus,
	Sparkle,
} from "@phosphor-icons/react";
import type { ComposerCommand } from "@tedix/api-contract/schemas/composer-command";
import type { ComposerSkill } from "@/lib/chat-skill-picker";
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

export function ChatComposerMenu({
	open,
	onOpenChange,
	draft,
	updateDraft,
	reachableSkills,
	commands,
	onOpenSkillSearch,
	onAttachFiles,
	onOpenDirectRead,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	draft: string;
	updateDraft: (value: string) => void;
	reachableSkills: readonly ComposerSkill[];
	commands: readonly ComposerCommand[];
	onOpenSkillSearch: () => void;
	onAttachFiles: () => void;
	onOpenDirectRead: () => void;
}) {
	return (
		<DropdownMenu open={open} onOpenChange={onOpenChange}>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label="Composer options"
						icon={<Plus size={16} />}
					/>
				}
			/>
			<DropdownMenuContent
				align="start"
				className="w-[360px] max-w-[calc(100vw-16px)]"
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>Add</DropdownMenuLabel>
					<DropdownMenuItem onClick={onAttachFiles}>
						<Paperclip size={18} aria-hidden="true" />
						<span className="min-w-0 whitespace-normal">Attach files</span>
					</DropdownMenuItem>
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
						<DropdownMenuItem onClick={onOpenSkillSearch}>
							<Sparkle size={18} aria-hidden="true" />
							<span className="min-w-0 whitespace-normal">Use a skill…</span>
						</DropdownMenuItem>
					) : null}
					{chatSlashCommands(reachableSkills, commands).map((item) => (
						<DropdownMenuItem
							key={item.command}
							onClick={() =>
								updateDraft(`${item.instruction}\n\n${draft}`.trim())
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
									updateDraft(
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

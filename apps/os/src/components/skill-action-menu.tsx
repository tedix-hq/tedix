import { Archive, Copy, FolderOpen, Play, Power } from "@phosphor-icons/react";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import type { SkillActions } from "@/components/use-skill-actions";

export function SkillActionMenu({
	skill,
	actions,
}: {
	skill: SkillEntry;
	actions: SkillActions;
}) {
	const {
		canTest,
		testLeads,
		canTurnBackOn,
		turnOnIsPrimary,
		canAskToKeep,
		askIsPrimary,
		runIsSecondary,
		canRun,
		canTurnOff,
		canArchive,
		turnBackOn,
		askToKeep,
		archive,
		openTest,
		openRun,
		setFolderDraft,
		setFolderDialogOpen,
		setDuplicateOpen,
		setTurnOffOpen,
		setArchiveOpen,
	} = actions;
	return (
		<>
			{canTest && !testLeads ? (
				<DropdownMenuItem onClick={openTest}>Test run</DropdownMenuItem>
			) : null}
			{canTurnBackOn && !turnOnIsPrimary ? (
				<DropdownMenuItem
					disabled={turnBackOn.isPending}
					onClick={() => turnBackOn.mutate()}
				>
					{turnBackOn.isPending ? "Turning back on…" : "Turn back on"}
				</DropdownMenuItem>
			) : null}
			{canAskToKeep && !askIsPrimary ? (
				<DropdownMenuItem
					disabled={askToKeep.isPending || askToKeep.isSuccess}
					onClick={() => askToKeep.mutate()}
				>
					{askToKeep.isPending ? "Asking…" : "Ask to keep as a skill"}
				</DropdownMenuItem>
			) : null}
			{runIsSecondary ? (
				<DropdownMenuItem disabled={!canRun} onClick={openRun}>
					<Play size={15} /> Run now
				</DropdownMenuItem>
			) : null}
			{canRun ? (
				<>
					<DropdownMenuItem
						onClick={() => {
							setFolderDraft(skill.folderPath ?? "");
							setFolderDialogOpen(true);
						}}
					>
						<FolderOpen size={14} /> Move to folder
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setDuplicateOpen(true)}>
						<Copy size={14} /> Duplicate skill
					</DropdownMenuItem>
				</>
			) : null}
			{canTurnOff ? (
				<DropdownMenuItem variant="danger" onClick={() => setTurnOffOpen(true)}>
					<Power size={14} /> Turn off
				</DropdownMenuItem>
			) : null}
			{canArchive ? (
				<DropdownMenuItem
					variant="danger"
					onClick={() => {
						archive.reset();
						setArchiveOpen(true);
					}}
				>
					<Archive size={14} /> Archive
				</DropdownMenuItem>
			) : null}
		</>
	);
}

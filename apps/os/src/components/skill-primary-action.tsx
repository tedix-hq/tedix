import { ArrowCounterClockwise, Play } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { SkillUseInChat } from "@/components/skill-use-in-chat";
import type { SkillActions } from "@/components/use-skill-actions";

export function SkillPrimaryAction({ actions }: { actions: SkillActions }) {
	const {
		testLeads,
		turnOnIsPrimary,
		askIsPrimary,
		canRestore,
		executable,
		canRun,
		turnBackOn,
		askToKeep,
		restore,
		openTest,
		openRun,
	} = actions;
	if (testLeads) {
		return <Button onClick={openTest}>Test run</Button>;
	}
	if (turnOnIsPrimary) {
		return (
			<Button
				disabled={turnBackOn.isPending}
				onClick={() => turnBackOn.mutate()}
			>
				{turnBackOn.isPending ? "Turning on…" : "Turn on"}
			</Button>
		);
	}
	if (askIsPrimary) {
		return (
			<Button
				disabled={askToKeep.isPending || askToKeep.isSuccess}
				onClick={() => askToKeep.mutate()}
			>
				{askToKeep.isPending ? "Asking…" : "Ask to keep as a skill"}
			</Button>
		);
	}
	if (canRestore) {
		return (
			<Button disabled={restore.isPending} onClick={() => restore.mutate()}>
				<ArrowCounterClockwise size={15} />
				{restore.isPending ? "Restoring…" : "Restore"}
			</Button>
		);
	}
	if (executable) {
		return (
			<Button disabled={!canRun} onClick={openRun}>
				<Play size={15} /> Run now
			</Button>
		);
	}
	const skill = actions.skill;
	if (
		skill?.slug &&
		["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "") &&
		skill.visibility !== "private" &&
		!skill.tediId &&
		actions.runFields.length > 0
	) {
		return (
			<SkillUseInChat
				key={skill.id}
				skill={skill}
				workspaceIds={(actions.usedBy ?? [])
					.filter((user) => user.key.startsWith("workspace:"))
					.map((user) => user.key.replace("workspace:", ""))}
			/>
		);
	}
	return undefined;
}

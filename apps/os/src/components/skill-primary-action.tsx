import { ArrowCounterClockwise, Play } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import type { SkillActions } from "@/components/use-skill-actions";
import { TEDIS_MANAGE_DENIED_REASON } from "@/lib/tedi-permissions";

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
				{turnBackOn.isPending ? "Turning back on…" : "Turn back on"}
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
			<Button
				disabled={!canRun}
				title={canRun ? undefined : TEDIS_MANAGE_DENIED_REASON}
				onClick={openRun}
			>
				<Play size={15} /> Run now
			</Button>
		);
	}
	return undefined;
}

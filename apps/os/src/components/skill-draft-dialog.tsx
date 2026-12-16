import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState, type ReactNode } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	findBaselineRun,
	isBaselineConflict,
	TERMINAL,
} from "@/components/skill-draft-labels";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillRunsQueryOptions } from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { hasActiveSkillRun } from "@/lib/skill-runs-search";

export const WORKFLOW_FILE = "scripts/workflow.ts";

export type DraftSeed = {
	content: string;
	workflow: string;
	reason: string;
	/** Where the files came from, shown in the dialog. */
	origin?: string;
};

/**
 * Propose a draft of a skill's automation. Grounds it in the newest finished
 * run of the live revision; when there is none, offers the dry run of the
 * current version that creates it.
 */
export function SkillWorkflowDraftDialog({
	baseline,
	seed,
	close,
	afterSave,
}: {
	baseline: SkillEntry;
	seed: DraftSeed;
	close: () => void;
	/** Shown under the saved receipt, e.g. a link to where the draft is tested. */
	afterSave?: ReactNode;
}) {
	const queryClient = useQueryClient();
	const [content, setContent] = useState(seed.content);
	const [workflow, setWorkflow] = useState(seed.workflow);
	const [reason, setReason] = useState(seed.reason);
	const runs = useQuery({
		...skillRunsQueryOptions(baseline.id, undefined, 50),
		refetchInterval: (query) =>
			hasActiveSkillRun(query.state.data?.runs ?? []) ? 5_000 : false,
	});
	const baselineRun = findBaselineRun(runs.data?.runs ?? [], baseline.revision);
	const currentRunning = (runs.data?.runs ?? []).some(
		(run) =>
			!TERMINAL.has(run.status) && run.skillRevision === baseline.revision,
	);
	const inferredTedi =
		baseline.tediId ?? runs.data?.runs.find((run) => run.tediId)?.tediId ?? "";
	const [chosenTedi, setChosenTedi] = useState("");
	const tediId = chosenTedi || inferredTedi;
	const roster = useQuery({
		...tediRosterQueryOptions(100),
		enabled: runs.isSuccess && !inferredTedi,
	});
	const runCurrent = useMutation({
		mutationFn: () =>
			osApi.skills.runWorkflow({
				skillId: baseline.id,
				tediId,
				certification: true,
				confirmDestructive: true,
				idempotencyKey: crypto.randomUUID(),
				reason: `Dry run of revision ${baseline.revision} so a draft can be compared to it (Tedix OS)`,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() }),
	});
	const propose = useMutation({
		mutationFn: async () => {
			if (!baselineRun)
				throw Object.assign(new Error("Baseline advanced"), {
					code: "CONFLICT",
				});
			return osApi.skills.proposeWorkflowImprovement({
				baselineRunId: baselineRun.id,
				reason,
				content,
				files: { ...(baseline.files ?? {}), [WORKFLOW_FILE]: workflow },
			});
		},
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
	});
	const needsBaseline =
		runs.isSuccess && (!baselineRun || isBaselineConflict(propose.error));
	const unchanged = workflow === (baseline.files?.[WORKFLOW_FILE] ?? "");
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Draft changes to {baseline.title}</DialogTitle>
					<DialogDescription>
						Based on revision {baseline.revision}
						{seed.origin ? ` · ${seed.origin}` : ""}. Saving creates a draft you
						can test and adopt; the current version does not change.
					</DialogDescription>
				</DialogHeader>
				{propose.isSuccess ? (
					<div className="grid gap-2">
						<Alert variant="info">
							<AlertTitle>
								Draft saved: {propose.data.proposal.title}
							</AlertTitle>
							<AlertDescription>
								{propose.data.validation.valid
									? "Next: test it, then adopt it."
									: `The draft has validation problems: ${propose.data.validation.errors.map((issue) => issue.message).join("; ")}`}
							</AlertDescription>
						</Alert>
						{afterSave}
					</div>
				) : (
					<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
						<Label className="grid gap-1 text-sm">
							Instructions
							<Textarea
								aria-label="Draft skill instructions"
								rows={8}
								value={content}
								maxLength={200_000}
								onChange={(event) => setContent(event.target.value)}
							/>
						</Label>
						<Label className="grid gap-1 text-sm">
							Automation source
							<Textarea
								aria-label="Draft automation source"
								rows={10}
								value={workflow}
								maxLength={500_000}
								onChange={(event) => setWorkflow(event.target.value)}
							/>
						</Label>
						<Label className="grid gap-1 text-sm">
							Why this change
							<Textarea
								aria-label="Draft change reason"
								rows={2}
								value={reason}
								maxLength={2000}
								onChange={(event) => setReason(event.target.value)}
							/>
						</Label>
						{runs.isError ? (
							<LoadError
								title={<>Run history could not be read</>}
								error={runs.error}
								onRetry={() => {
									void runs.refetch();
								}}
								retrying={runs.isFetching}
								help={`A draft needs a finished run of revision ${baseline.revision} to compare against.`}
							/>
						) : null}
						{needsBaseline ? (
							<Alert variant="warning">
								<AlertTitle>Run the current version first (dry run)</AlertTitle>
								<AlertDescription>
									{currentRunning
										? `Revision ${baseline.revision} is running now. When it finishes, save the draft again.`
										: `Revision ${baseline.revision} has no finished run yet, so Tedix has nothing to compare the draft to. A dry run does not change the live skill.`}
								</AlertDescription>
								{!inferredTedi ? (
									<Select
										value={chosenTedi}
										onValueChange={(value) => value && setChosenTedi(value)}
									>
										<SelectTrigger
											aria-label="Run the current version as"
											className="mt-2"
										>
											<SelectValue placeholder="Run as which tedi?" />
										</SelectTrigger>
										<SelectContent>
											{(roster.data?.data ?? []).map((tedi) => (
												<SelectItem key={tedi.id} value={tedi.id}>
													{tedi.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								) : null}
								<Button
									variant="outline"
									className="mt-2 min-h-11 w-fit"
									disabled={!tediId || runCurrent.isPending || currentRunning}
									onClick={() => runCurrent.mutate()}
								>
									{runCurrent.isPending
										? "Starting…"
										: currentRunning
											? "Running…"
											: "Run the current version first (dry run)"}
								</Button>
								{runCurrent.isError ? (
									<Text role="label" tone="error" className="m-0 mt-1">
										{errorMessage(runCurrent.error)}
									</Text>
								) : null}
							</Alert>
						) : null}
						{propose.isError && !isBaselineConflict(propose.error) ? (
							<Alert variant="destructive">
								<AlertTitle>The draft could not be saved</AlertTitle>
								<AlertDescription>
									{errorMessage(propose.error)}
									{errorDetails(propose.error).map((line) => (
										<span key={line} className="block">
											{line}
										</span>
									))}
								</AlertDescription>
							</Alert>
						) : null}
					</div>
				)}
				{!propose.isSuccess && unchanged ? (
					<Text role="label" tone="secondary" className="m-0">
						Change the automation source first; a draft identical to the live
						version is refused.
					</Text>
				) : null}
				<DialogFooter>
					<Button variant="outline" onClick={close}>
						Close
					</Button>
					{!propose.isSuccess ? (
						<Button
							disabled={
								propose.isPending ||
								!runs.isSuccess ||
								!baselineRun ||
								unchanged ||
								!content.trim() ||
								reason.trim().length < 8
							}
							onClick={() => propose.mutate()}
						>
							{propose.isPending ? "Saving draft…" : "Save draft"}
						</Button>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

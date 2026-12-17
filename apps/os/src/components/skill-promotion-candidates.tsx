import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Collection } from "@/components/kumo/page";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { SkillChip } from "@/components/skill-chip";
import { lifecycleTone } from "@/components/skills-page-labels";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	formatCount,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillPromotionCandidatesQueryOptions } from "@/lib/query-options/skills";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useTediNames } from "@/lib/use-tedi-names";

type PromoteInput = Parameters<typeof osApi.skills.promote>[0];
type PromoteResult = Awaited<ReturnType<typeof osApi.skills.promote>>;
type PromotionChange = PromoteResult["changes"][number];
type Candidate = Awaited<
	ReturnType<typeof osApi.skills.listPromotionCandidates>
>["entries"][number];

// Every other change code the server reports for a dry run is a blocker.
const NON_BLOCKING_CODES = new Set([
	"PROMOTE_TO_BASELINE",
	"SET_BASELINE_VISIBILITY",
	"SET_BASELINE_LIFECYCLE",
	"SET_SUPERSEDES",
	"SET_REVISION_REASONING",
]);

const MIN_WAIVER_LENGTH = 8;

export function isPromotionBlocker(change: Pick<PromotionChange, "code">) {
	return !NON_BLOCKING_CODES.has(change.code);
}

export function describePromotionChange(
	change: PromotionChange,
	tediName: string,
): string {
	switch (change.code) {
		case "PROMOTE_TO_BASELINE":
			return `Moves the skill from ${tediName} to the organization library.`;
		case "SET_BASELINE_VISIBILITY":
			return `Visibility changes from ${String(change.before)} to ${String(change.after)}.`;
		case "SET_BASELINE_LIFECYCLE":
			return `Status changes from ${String(change.before)} to ${String(change.after)}.`;
		default:
			return change.note ?? `${change.code} on ${change.field}.`;
	}
}

/**
 * Tedi skills with a track record that an owner or admin can share with the
 * whole organization. The preview is the server's dry run; confirming repeats
 * the call with `dryRun: false`. Flow-draft keep-requests are a separate
 * approval flow (SkillPromotionRequests).
 */
export function SkillPromotionCandidates() {
	useOsFormattingPreferences();
	const role = useOsOperationalContext().data?.authority.role;
	const canPromote = role === "owner" || role === "admin";
	const tediNames = useTediNames();
	const queryClient = useQueryClient();
	const candidates = useQuery({
		...skillPromotionCandidatesQueryOptions(),
		enabled: canPromote,
		staleTime: 60_000,
	});
	const [selected, setSelected] = useState<Candidate | null>(null);
	const [waiver, setWaiver] = useState("");
	const preview = useMutation({
		mutationFn: (input: PromoteInput) => osApi.skills.promote(input),
	});
	const promote = useMutation({
		mutationFn: (input: PromoteInput) => osApi.skills.promote(input),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
	});

	if (canPromote && candidates.isError) {
		return (
			<section aria-labelledby="skill-ready-to-share" className="grid gap-2">
				<Text as="h2" role="section" id="skill-ready-to-share">
					Ready to share
				</Text>
				<LoadError
					title="Skills ready to share could not be read"
					error={candidates.error}
					onRetry={() => void candidates.refetch()}
					retrying={candidates.isFetching}
				/>
			</section>
		);
	}

	const rows = candidates.data?.entries ?? [];
	if (!canPromote || (rows.length === 0 && !selected)) return null;

	const needsWaiver = selected?.paceLayer === "record";
	const changes = preview.data?.changes ?? [];
	const blockers = changes.filter(isPromotionBlocker);
	const busy = preview.isPending || promote.isPending;
	const tediName = (tediId: string | null | undefined) =>
		(tediId ? tediNames[tediId] : undefined) ?? "its tedi";

	const open = (row: Candidate) => {
		setSelected(row);
		setWaiver("");
		promote.reset();
		preview.reset();
		preview.mutate({ id: row.id, dryRun: true });
	};
	const close = () => {
		setSelected(null);
		setWaiver("");
	};

	return (
		<section aria-labelledby="skill-ready-to-share" className="grid gap-2">
			<Text as="h2" role="section" id="skill-ready-to-share">
				Ready to share
			</Text>
			<Collection>
				{rows.map((row) => (
					<li
						key={row.id}
						className="flex min-h-16 min-w-0 items-center gap-3 px-4 py-3"
					>
						<span className="grid min-w-0 flex-1 gap-1">
							<span className="flex min-w-0 items-center gap-2">
								<Text
									as="strong"
									role="body"
									weight="medium"
									className="min-w-0 truncate"
								>
									{row.title}
								</Text>
								{row.lifecycleState ? (
									<SkillChip tone={lifecycleTone(row.lifecycleState)}>
										{sentenceCase(row.lifecycleState)}
									</SkillChip>
								) : null}
							</span>
							<Text as="span" role="label" tone="secondary">
								Used by {tediName(row.tediId)} · {formatCount(row.successCount)}{" "}
								{row.successCount === 1 ? "success" : "successes"}
							</Text>
						</span>
						<Button
							variant="outline"
							aria-label={`Preview sharing ${row.title}`}
							onClick={() => open(row)}
						>
							Preview
						</Button>
					</li>
				))}
			</Collection>
			<Dialog
				open={selected !== null}
				onOpenChange={(nextOpen) => {
					if (!nextOpen && !busy) close();
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							Share {selected?.title ?? "skill"} with the organization
						</DialogTitle>
						<DialogDescription>
							Everyone in the organization library will be able to use this
							skill. Review what changes before you confirm.
						</DialogDescription>
					</DialogHeader>
					{preview.isPending && <ListSkeleton rows={3} rowClassName="h-6" />}
					{preview.isError && (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t preview this promotion:{" "}
							{errorMessage(preview.error, "Try again.")}
						</Text>
					)}
					{preview.isSuccess && !promote.data && (
						<ul className="grid list-disc gap-1 ps-5 type-tedix-body">
							{changes.map((change, index) => (
								<li key={`${change.code}-${index}`}>
									{isPromotionBlocker(change) ? "Blocked: " : null}
									{describePromotionChange(change, tediName(selected?.tediId))}
								</li>
							))}
						</ul>
					)}
					{preview.isSuccess && !promote.data && needsWaiver && (
						<div className="grid gap-1.5">
							<Label htmlFor="skill-promotion-waiver">
								Why skip the premortem?
							</Label>
							<Textarea
								id="skill-promotion-waiver"
								value={waiver}
								maxLength={2000}
								disabled={busy}
								onChange={(event) => setWaiver(event.target.value)}
							/>
							<Text as="p" role="label" tone="secondary">
								This is a record-layer skill. Your reason is saved with the
								promotion.
							</Text>
						</div>
					)}
					{promote.isError && (
						<Text as="p" role="body" aria-live="polite">
							Couldn’t promote this skill:{" "}
							{errorMessage(promote.error, "Try again.")}
						</Text>
					)}
					{promote.data && (
						<Text as="p" role="body" aria-live="polite">
							{promote.data.applied
								? "Promoted. The skill is now in the organization library."
								: "Nothing changed: this skill is already in the organization library."}
						</Text>
					)}
					<DialogFooter>
						<Button variant="outline" disabled={busy} onClick={close}>
							{promote.data ? "Done" : "Cancel"}
						</Button>
						{preview.isError ? (
							<Button onClick={() => selected && open(selected)}>
								Check again
							</Button>
						) : (
							preview.isSuccess &&
							!promote.data && (
								<Button
									disabled={
										busy ||
										blockers.length > 0 ||
										(needsWaiver && waiver.trim().length < MIN_WAIVER_LENGTH)
									}
									onClick={() =>
										selected &&
										promote.mutate({
											id: selected.id,
											dryRun: false,
											...(needsWaiver
												? { skipPremortemReason: waiver.trim() }
												: {}),
										})
									}
								>
									{promote.isPending ? "Promoting…" : "Promote to library"}
								</Button>
							)
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}

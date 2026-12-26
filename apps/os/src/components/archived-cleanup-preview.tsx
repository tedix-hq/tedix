/**
 * Admin › Organization › Archived cleanup.
 *
 * `previewArchivedCleanup` shows which archived workspaces, files and chats a
 * purge would remove, and why the rest would be left in place. After a preview
 * with no errors, "Delete permanently" asks for a typed DELETE and then calls
 * `purgeArchived` with `dryRun: false` and the previewed kinds and date. A
 * purge that stops at its budget is continued from `nextAfterId`. The API
 * re-checks admin authority on every call.
 */
import type {
	OsArchivedPurgeKind,
	OsArchivedPurgeKindResult,
	OsArchivedPurgeResult,
} from "@tedix/api-contract/schemas/os-workspaces";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";

const KINDS: { kind: OsArchivedPurgeKind; label: string }[] = [
	{ kind: "workspaces", label: "Workspaces" },
	{ kind: "outputs", label: "Files" },
	{ kind: "conversations", label: "Chats" },
];

function KindResult({
	label,
	result,
}: {
	label: string;
	result: OsArchivedPurgeKindResult;
}) {
	const reasons = Object.entries(result.skippedByReason);
	return (
		<li className="space-y-1" data-testid={`preview-${label}`}>
			<Text weight="medium">{label}</Text>
			<p>
				{result.eligible} eligible · {result.skipped} skipped ·{" "}
				{result.examined} checked
			</p>
			{reasons.length > 0 ? (
				<ul aria-label={`${label} skipped by reason`}>
					{reasons.map(([reason, count]) => (
						<li key={reason}>
							{reason.replaceAll("_", " ")}: {count}
						</li>
					))}
				</ul>
			) : null}
			{result.sampleIds.length > 0 ? (
				<p>Sample ids: {result.sampleIds.join(", ")}</p>
			) : null}
			{result.remaining > 0 ? (
				<p>
					{result.remaining} more archived {label.toLowerCase()} were not
					checked. Run the preview again to see the rest.
				</p>
			) : null}
		</li>
	);
}

type PreviewInput = Parameters<
	typeof osApi.osWorkspaces.workspaces.previewArchivedCleanup
>[0];
type ResumeAfter = Partial<Record<OsArchivedPurgeKind, string>>;

const CONFIRM_WORD = "DELETE";

function PurgeResult({
	result,
	totals,
}: {
	result: OsArchivedPurgeResult;
	totals: Partial<Record<OsArchivedPurgeKind, number>>;
}) {
	return (
		<div className="space-y-2" data-testid="purge-result">
			<Text weight="medium">Deleted permanently</Text>
			<ul className="space-y-1">
				{KINDS.map(({ kind, label }) => {
					const entry = result[kind];
					return entry ? (
						<li key={kind}>
							{label}: {entry.deleted} deleted · {entry.remaining} remaining ·{" "}
							{entry.skipped} skipped
							{(totals[kind] ?? 0) !== entry.deleted
								? ` · ${totals[kind]} deleted in total`
								: ""}
						</li>
					) : null;
				})}
			</ul>
		</div>
	);
}

export function ArchivedCleanupPreview() {
	const [kinds, setKinds] = useState<OsArchivedPurgeKind[]>(["workspaces"]);
	const [before, setBefore] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [typed, setTyped] = useState("");
	const [deletedTotals, setDeletedTotals] = useState<
		Partial<Record<OsArchivedPurgeKind, number>>
	>({});
	const [lastPurge, setLastPurge] = useState<OsArchivedPurgeResult>();
	const currentInput = (): PreviewInput => ({
		kinds,
		...(before
			? { archivedBefore: new Date(`${before}T00:00:00`).toISOString() }
			: {}),
	});
	const preview = useMutation({
		mutationFn: (input: PreviewInput): Promise<OsArchivedPurgeResult> =>
			osApi.osWorkspaces.workspaces.previewArchivedCleanup(input),
		onMutate: () => {
			purge.reset();
			setDeletedTotals({});
			setLastPurge(undefined);
		},
	});
	const purge = useMutation({
		mutationFn: (resumeAfter: ResumeAfter | undefined) =>
			osApi.osWorkspaces.workspaces.purgeArchived({
				...preview.variables!,
				dryRun: false,
				...(resumeAfter ? { resumeAfter } : {}),
			}),
		onSuccess: (done) => {
			setLastPurge(done);
			setDeletedTotals((current) => {
				const next = { ...current };
				for (const { kind } of KINDS) {
					const entry = done[kind];
					if (entry) next[kind] = (next[kind] ?? 0) + entry.deleted;
				}
				return next;
			});
			setConfirming(false);
			setTyped("");
		},
	});
	const result = preview.data;
	const previewedInput = preview.variables;
	const inputChanged =
		previewedInput !== undefined &&
		JSON.stringify(previewedInput) !== JSON.stringify(currentInput());
	const eligibleTotal = KINDS.reduce(
		(sum, { kind }) => sum + (result?.[kind]?.eligible ?? 0),
		0,
	);
	const previewHadErrors = KINDS.some(
		({ kind }) => (result?.[kind]?.skippedByReason.failed ?? 0) > 0,
	);
	const canDelete =
		preview.isSuccess &&
		!inputChanged &&
		!previewHadErrors &&
		eligibleTotal > 0 &&
		!purge.isPending &&
		!purge.isSuccess;
	const purgeResult = lastPurge;
	const resumeAfter: ResumeAfter = {};
	for (const { kind } of KINDS) {
		const entry = purgeResult?.[kind];
		if (entry && entry.remaining > 0 && entry.nextAfterId) {
			resumeAfter[kind] = entry.nextAfterId;
		}
	}
	const canContinue =
		purgeResult !== undefined &&
		Object.keys(resumeAfter).length > 0 &&
		!purge.isPending;

	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Archived cleanup preview</SectionTitle>
					<SectionDescription>
						See what a purge of archived items would remove. Previewing only
						checks; nothing is deleted until you choose Delete permanently after
						a clean preview and type {CONFIRM_WORD}.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="space-y-4 text-kumo-default type-tedix-body">
				<fieldset>
					<legend className="mb-2 font-medium">Include</legend>
					<div className="flex flex-wrap gap-x-4 gap-y-2">
						{KINDS.map(({ kind, label }) => (
							<Checkbox
								key={kind}
								label={label}
								checked={kinds.includes(kind)}
								onCheckedChange={(checked) =>
									setKinds((current) =>
										checked
											? [...current, kind]
											: current.filter((entry) => entry !== kind),
									)
								}
							/>
						))}
					</div>
				</fieldset>
				<div className="grid justify-items-start gap-2">
					<span className="font-medium">Archived before</span>
					<DateOnlyPicker
						aria-label="Archived before"
						value={before}
						onChange={setBefore}
					/>
				</div>
				<Button
					variant="secondary"
					disabled={kinds.length === 0 || preview.isPending}
					onClick={() => preview.mutate(currentInput())}
				>
					Preview cleanup
				</Button>
				{preview.isError ? (
					<LoadError
						title="The preview could not run"
						error={preview.error}
						onRetry={() => preview.mutate(currentInput())}
						retrying={preview.isPending}
					/>
				) : null}
				{result ? (
					<div className="space-y-2">
						<ul className="space-y-3">
							{KINDS.map(({ kind, label }) =>
								result[kind] ? (
									<KindResult key={kind} label={label} result={result[kind]} />
								) : null,
							)}
						</ul>
						{!result.complete ? (
							<p>
								The check stopped early ({result.stoppedBy.replaceAll("_", " ")}
								), so more items remain.
							</p>
						) : null}
						{previewHadErrors ? (
							<p>
								Some items could not be checked, so deleting is unavailable. Run
								the preview again.
							</p>
						) : null}
						{inputChanged ? (
							<p>The choices changed. Run the preview again to delete.</p>
						) : null}
						<Button
							variant="destructive"
							disabled={!canDelete}
							onClick={() => setConfirming(true)}
						>
							Delete permanently
						</Button>
					</div>
				) : null}
				{purgeResult ? (
					<PurgeResult result={purgeResult} totals={deletedTotals} />
				) : null}
				{canContinue ? (
					<Button variant="secondary" onClick={() => purge.mutate(resumeAfter)}>
						Continue deleting
					</Button>
				) : null}
				{purge.isError && !confirming ? (
					<LoadError
						title="The deletion could not finish"
						error={purge.error}
						onRetry={() => purge.mutate(purgeResult ? resumeAfter : undefined)}
						retrying={purge.isPending}
					/>
				) : null}
			</SettingsSectionContent>
			<ConfirmDialog
				open={confirming}
				onOpenChange={(open) => {
					setConfirming(open);
					if (!open) {
						setTyped("");
						purge.reset();
					}
				}}
				title="Delete archived items permanently?"
				description={`This permanently deletes ${eligibleTotal} eligible archived ${eligibleTotal === 1 ? "item" : "items"}. It cannot be undone.`}
				confirmLabel="Delete now"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				confirmDisabled={typed !== CONFIRM_WORD}
				isPending={purge.isPending}
				error={purge.error}
				onConfirm={() => purge.mutate(undefined)}
			>
				<ul className="space-y-1">
					{KINDS.map(({ kind, label }) =>
						result?.[kind] ? (
							<li key={kind}>
								{label}: {result[kind].eligible} eligible
							</li>
						) : null,
					)}
				</ul>
				<label className="flex flex-col gap-2 font-medium text-kumo-default type-tedix-body">
					Type {CONFIRM_WORD} to confirm
					<Input
						value={typed}
						onChange={(event) => setTyped(event.target.value)}
						autoComplete="off"
					/>
				</label>
			</ConfirmDialog>
		</SettingsSection>
	);
}

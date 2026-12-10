/**
 * Admin › Organization › Archived cleanup preview.
 *
 * Read-only: asks `previewArchivedCleanup` which archived workspaces, files
 * and chats a purge would remove, and why the rest would be left in place.
 * Nothing is deleted and no purge is wired here; the API re-checks admin
 * authority on every call.
 */
import type {
	OsArchivedPurgeKind,
	OsArchivedPurgeKindResult,
	OsArchivedPurgeResult,
} from "@tedix/api-contract/schemas/os-workspaces";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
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
			<Text role="label">{label}</Text>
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

export function ArchivedCleanupPreview() {
	const [kinds, setKinds] = useState<OsArchivedPurgeKind[]>(["workspaces"]);
	const [before, setBefore] = useState("");
	const preview = useMutation({
		mutationFn: (): Promise<OsArchivedPurgeResult> =>
			osApi.osWorkspaces.workspaces.previewArchivedCleanup({
				kinds,
				...(before
					? { archivedBefore: new Date(`${before}T00:00:00`).toISOString() }
					: {}),
			}),
	});
	const result = preview.data;

	return (
		<SettingsSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Archived cleanup preview</SectionTitle>
					<SectionDescription>
						See what a purge of archived items would remove. This only checks;
						nothing is deleted.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="space-y-4">
				<fieldset className="flex flex-wrap gap-4">
					<legend>Include</legend>
					{KINDS.map(({ kind, label }) => (
						<label key={kind} className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={kinds.includes(kind)}
								onChange={(event) =>
									setKinds((current) =>
										event.target.checked
											? [...current, kind]
											: current.filter((entry) => entry !== kind),
									)
								}
							/>
							{label}
						</label>
					))}
				</fieldset>
				<label className="flex items-center gap-2">
					Archived before
					<input
						type="date"
						value={before}
						onChange={(event) => setBefore(event.target.value)}
					/>
				</label>
				<Button
					variant="secondary"
					disabled={kinds.length === 0 || preview.isPending}
					onClick={() => preview.mutate()}
				>
					Preview cleanup
				</Button>
				{preview.isError ? (
					<LoadError
						title="The preview could not run"
						error={preview.error}
						onRetry={() => preview.mutate()}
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
					</div>
				) : null}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

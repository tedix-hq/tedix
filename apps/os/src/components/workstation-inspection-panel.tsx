import { formatDateTime } from "@/lib/time";
import { LoadingArea } from "@/components/loading-area";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import {
	skipReasonLabel,
	truncationReasonsLabel,
} from "@/lib/workstation-inspection-labels";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { workstationInspectionStatusQueryOptions } from "@/lib/query-options/work";
import {
	repositoryInspectionRetryDelay,
	retryRepositoryInspection,
} from "@/lib/work-refresh";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Entry = {
	path: string;
	status: string;
	rawStatus: string;
	untracked: boolean;
};
type InspectionProvenance = {
	baselineSha: string;
	currentSha: string;
	generationId: string;
	observedAt: string;
};

function sameInspectionProvenance(
	inventory: InspectionProvenance,
	file: InspectionProvenance,
): boolean {
	return (
		inventory.baselineSha === file.baselineSha &&
		inventory.currentSha === file.currentSha &&
		inventory.generationId === file.generationId &&
		Date.parse(file.observedAt) >= Date.parse(inventory.observedAt)
	);
}

function statusLabel(entry: Entry): string {
	return entry.status
		.split("_")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

export function decodeWorkstationInspectionText(value: string): string | null {
	try {
		const bytes = Uint8Array.from(atob(value), (character) =>
			character.charCodeAt(0),
		);
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

function decodeWorkstationInventory(result: {
	files?: Entry[];
}): Entry[] | null {
	return result.files ?? null;
}

export function WorkstationInspectionPanel({
	workItemId,
	attemptId,
	onReference,
	initialOpen = false,
	initialFilePath,
}: {
	workItemId: string;
	attemptId: string;
	onReference?: (reference: string) => void;
	initialOpen?: boolean;
	initialFilePath?: string;
}) {
	const operationalContext = useOsOperationalContext();
	const authority = operationalContext.data?.authority;
	const canInspectRawRepository = Boolean(
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage"),
	);
	const [open, setOpen] = useState(
		() => Boolean(initialOpen || initialFilePath) && canInspectRawRepository,
	);
	const [selected, setSelected] = useState<{
		path: string;
		data: Awaited<ReturnType<typeof osApi.workItems.inspectAttemptRepository>>;
	} | null>(null);
	const request = useRef(0);
	const autoOpenedFile = useRef<string | null>(null);
	useEffect(() => {
		if ((initialOpen || initialFilePath) && canInspectRawRepository) {
			setOpen(true);
		}
	}, [initialOpen, initialFilePath, canInspectRawRepository]);
	const status = useQuery({
		...workstationInspectionStatusQueryOptions(workItemId, attemptId),
		enabled: open && canInspectRawRepository,
	});
	const content = useMutation({
		onMutate: () => setSelected(null),
		mutationFn: async ({ entry, token }: { entry: Entry; token: number }) => ({
			token,
			path: entry.path,
			data: await osApi.workItems.inspectAttemptRepository({
				id: workItemId,
				attemptId,
				operation: entry.untracked ? "read" : "diff",
				path: entry.path,
			}),
		}),
		onSuccess: (value) => {
			if (value.token === request.current) setSelected(value);
		},
		retry: retryRepositoryInspection,
		retryDelay: repositoryInspectionRetryDelay,
	});
	const inventory = status.data
		? decodeWorkstationInventory(status.data)
		: null;
	useEffect(() => {
		if (
			!open ||
			!canInspectRawRepository ||
			!initialFilePath ||
			!inventory ||
			autoOpenedFile.current === initialFilePath
		)
			return;
		const match = inventory.find((entry) => entry.path === initialFilePath);
		autoOpenedFile.current = initialFilePath;
		if (match) {
			content.mutate({ entry: match, token: ++request.current });
		}
	}, [open, canInspectRawRepository, initialFilePath, inventory, content]);
	const missingFocusedFile = Boolean(
		initialFilePath &&
		status.isSuccess &&
		!status.isFetching &&
		inventory &&
		!inventory.some((entry) => entry.path === initialFilePath),
	);
	const selectedIsCurrent =
		selected && status.data
			? sameInspectionProvenance(status.data, selected.data)
			: false;
	const incompleteInventory = Boolean(
		status.data?.timedOut || status.data?.truncated,
	);
	const addReference =
		onReference &&
		selectedIsCurrent &&
		selected &&
		status.isSuccess &&
		!status.isFetching &&
		status.data.exitCode === 0 &&
		!incompleteInventory &&
		status.data.truncationReasons.length === 0 &&
		selected.data.kind === "git" &&
		!selected.data.truncated &&
		selected.data.truncationReasons.length === 0
			? (side: "old" | "new", line: number) =>
					onReference(
						[
							"Repository line reference (live, non-atomic observation)",
							`Path ${JSON.stringify(selected.path)} · ${side} line ${line}`,
							`Observed base ${selected.data.baselineSha} · HEAD ${selected.data.currentSha}`,
							`Observed at ${selected.data.observedAt}`,
						].join("\n"),
					)
			: undefined;
	const refresh = () => {
		request.current += 1;
		setSelected(null);
		content.reset();
		void status.refetch();
	};
	if (!canInspectRawRepository)
		return (
			<Text role="label" tone="secondary">
				Raw changes require owner or admin access and secrets management
				permission.
			</Text>
		);
	return (
		<Collapsible
			className="mt-2 min-w-0"
			open={open}
			onOpenChange={(nextOpen) => {
				request.current += 1;
				setSelected(null);
				content.reset();
				setOpen(nextOpen);
			}}
		>
			<CollapsibleTrigger render={<Button size="sm" variant="secondary" />}>
				{open ? "Hide changes" : "Changes"}
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="min-w-0">
					{missingFocusedFile ? (
						<div role="status" data-stale-notification="true" className="mt-2">
							<Text role="label" tone="secondary">
								The file from this notification ({initialFilePath}) is no longer
								in the current working tree changes.
							</Text>
						</div>
					) : null}
					{status.isPending ? (
						<LoadingArea className="h-20" label="Loading changes" />
					) : status.isError ? (
						<Text role="label" tone="secondary">
							{errorMessage(status.error, "Changes unavailable.")}
						</Text>
					) : inventory === null ? (
						<Text role="label">Invalid change inventory.</Text>
					) : inventory.length === 0 && !incompleteInventory ? (
						<Text role="label" tone="secondary">
							No working tree changes.
						</Text>
					) : (
						<ul className="mt-2 space-y-1">
							{inventory.map((entry) => (
								<li key={`${entry.status}:${entry.path}`}>
									<Button
										variant="ghost"
										size="sm"
										aria-pressed={
											selectedIsCurrent && selected?.path === entry.path
										}
										onClick={() =>
											content.mutate({ entry, token: ++request.current })
										}
									>
										{statusLabel(entry)} · {entry.path}
									</Button>
								</li>
							))}
						</ul>
					)}
					{status.data ? (
						<div className="mt-2 grid gap-1">
							<Text role="label" tone="secondary">
								Inventory observed{" "}
								{formatDateTime(new Date(status.data.observedAt))} · baseline{" "}
								{status.data.baselineSha.slice(0, 12)} · current{" "}
								{status.data.currentSha.slice(0, 12)} · generation{" "}
								{status.data.generationId} · non-atomic snapshot
							</Text>
							{incompleteInventory ? (
								<Text role="label">
									Inventory incomplete ·{" "}
									{truncationReasonsLabel(status.data.truncationReasons)}. Files
									shown may not be the full change set.
								</Text>
							) : null}
						</div>
					) : null}
					{!status.isPending ? (
						<Button size="sm" variant="secondary" onClick={refresh}>
							Refresh changes
						</Button>
					) : null}
					{content.isPending ? (
						<LoadingArea className="h-20" label="Loading file" />
					) : null}
					{content.isError ? (
						<Text role="label">
							{errorMessage(content.error, "File inspection unavailable.")}
						</Text>
					) : null}
					{selected && !selectedIsCurrent ? (
						<Text role="label">
							File view is stale: its baseline, current commit, or workstation
							generation differs from the inventory. Refresh changes before
							reviewing it.
						</Text>
					) : null}
					{selected && selectedIsCurrent ? (
						<div className="mt-2">
							<Text role="label" tone="mono-secondary">
								{selected.path}
							</Text>
							<Text role="label" tone="secondary">
								Observed {formatDateTime(new Date(selected.data.observedAt))} ·
								baseline {selected.data.baselineSha.slice(0, 12)} · current{" "}
								{selected.data.currentSha.slice(0, 12)} · generation{" "}
								{selected.data.generationId} · non-atomic snapshot
							</Text>
							<Text role="label" tone="secondary">
								{selected.data.kind === "symlink"
									? "Symlink"
									: selected.data.kind === "file"
										? "Untracked file"
										: "Diff"}
								{selected.data.size === undefined
									? ""
									: ` · ${selected.data.size} bytes`}
								{selected.data.truncated ? " · truncated" : ""}
								{selected.data.timedOut ? " · timed out" : ""}
							</Text>
							{selected.data.truncationReasons.length > 0 ? (
								<Text role="label">
									Partial inspection ·{" "}
									{truncationReasonsLabel(selected.data.truncationReasons)}
								</Text>
							) : null}
							{selected.data.timedOut || selected.data.exitCode !== 0 ? (
								<Text role="label">
									File inspection did not complete; refresh changes and retry.
								</Text>
							) : selected.data.binary ||
							  selected.data.skipReason === "binary" ? (
								<Text role="label">
									Binary file
									{selected.data.size === undefined
										? ""
										: ` · ${selected.data.size} bytes`}
								</Text>
							) : selected.data.skipReason ? (
								<Text role="label">
									Structured view unavailable ·{" "}
									{skipReasonLabel(selected.data.skipReason)}
								</Text>
							) : selected.data.hunks?.length ? (
								<div className="mt-2 grid gap-2">
									{selected.data.hunks.map((hunk, index) => (
										<div key={`${hunk.header}:${index}`}>
											<div className="flex flex-wrap items-center gap-2 bg-kumo-control/40">
												<pre className="min-w-0 flex-1 overflow-auto px-2 py-1 type-tedix-caption">
													{hunk.header}
												</pre>
												{addReference && (
													<DropdownMenu>
														<DropdownMenuTrigger
															render={<Button variant="ghost" size="xs" />}
															aria-label={`Add line reference from change ${index + 1}`}
														>
															Add line reference
														</DropdownMenuTrigger>
														<DropdownMenuContent
															align="end"
															className="max-h-72 overflow-auto"
														>
															{hunk.lines.flatMap(({ oldLine, newLine }) =>
																(
																	[
																		["old", oldLine],
																		["new", newLine],
																	] as const
																).map(([side, number]) =>
																	number === null ? null : (
																		<DropdownMenuItem
																			key={`${side}:${number}`}
																			onClick={() => addReference(side, number)}
																		>
																			{side === "old" ? "Old" : "New"} line{" "}
																			{number}
																		</DropdownMenuItem>
																	),
																),
															)}
														</DropdownMenuContent>
													</DropdownMenu>
												)}
											</div>
											<pre className="max-h-96 overflow-auto type-tedix-caption">
												{hunk.lines.map((line, lineIndex) => (
													<span
														key={`${lineIndex}:${line.oldLine}:${line.newLine}`}
														className={
															line.kind === "addition"
																? "block bg-[var(--tedix-hue-green-tint)]"
																: line.kind === "deletion"
																	? "block bg-[var(--tedix-hue-red-tint)]"
																	: "block"
														}
													>
														{String(line.oldLine ?? "").padStart(4)}{" "}
														{String(line.newLine ?? "").padStart(4)}{" "}
														{line.kind === "addition"
															? "+"
															: line.kind === "deletion"
																? "-"
																: " "}
														{line.content}
													</span>
												))}
											</pre>
										</div>
									))}
								</div>
							) : (
								<Text role="label" tone="secondary">
									No textual hunks for this path.
								</Text>
							)}
							{!selected.data.binary ? (
								<Collapsible className="mt-2">
									<CollapsibleDefaultTrigger className="group/disclosure">
										Raw fallback
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<pre className="max-h-96 overflow-auto whitespace-pre-wrap type-tedix-caption">
											{decodeWorkstationInspectionText(
												selected.data.dataBase64,
											) ?? "Content is not valid UTF-8."}
										</pre>
									</CollapsibleDefaultContent>
								</Collapsible>
							) : null}
						</div>
					) : null}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

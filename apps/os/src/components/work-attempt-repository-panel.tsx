import { LoadingArea } from "@/components/loading-area";
import { useWorkspaceVerificationPaused } from "@/lib/workspace-verification";
import type { WorkAttemptRepository } from "@tedix/api-contract/schemas/work-attempts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ProposalDiff } from "@/components/canvas-proposal-diff";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { decodeWorkstationInspectionText } from "@/components/workstation-inspection-panel";
import { osApi } from "@/lib/api";
import { absoluteTime } from "@/lib/time";
import {
	attemptRepositoryLogQueryOptions,
	attemptRepositoryTreeQueryOptions,
} from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Active Attempt snapshot; settled results use the recorded immutable receipt. */
export function WorkAttemptRepositoryPanel({
	workItemId,
	attemptId,
	repository,
}: {
	workItemId: string;
	attemptId: string;
	repository: WorkAttemptRepository;
}) {
	const verificationPaused = useWorkspaceVerificationPaused();
	const operationalContext = useOsOperationalContext();
	const authority = operationalContext.data?.authority;
	const canRead = Boolean(
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage"),
	);
	const [open, setOpen] = useState(false);
	const [segments, setSegments] = useState<string[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [compare, setCompare] = useState(false);
	const [head, setHead] = useState<string | null>(null);
	const log = useQuery({
		...attemptRepositoryLogQueryOptions(
			workItemId,
			attemptId,
			head ?? undefined,
		),
		enabled: open && canRead && !verificationPaused,
	});
	useEffect(() => {
		if (
			open &&
			head === null &&
			!log.isFetching &&
			!log.isError &&
			log.data?.operation === "log" &&
			log.data.resolvedRevision
		)
			setHead(log.data.resolvedRevision);
	}, [open, head, log.data, log.isFetching, log.isError]);
	const dirPath = segments.join("/");
	const tree = useQuery({
		...attemptRepositoryTreeQueryOptions(
			workItemId,
			attemptId,
			head ?? "",
			dirPath || undefined,
		),
		enabled: open && canRead && !verificationPaused && !!head,
	});
	const file = useMutation({
		mutationFn: (path: string) =>
			osApi.workItems.readAttemptRepository({
				id: workItemId,
				attemptId,
				operation: "file",
				ref: head!,
				path,
			}),
	});
	const baseFile = useMutation({
		mutationFn: (path: string) =>
			osApi.workItems.readAttemptRepository({
				id: workItemId,
				attemptId,
				operation: "file",
				ref: repository.baseRevision!,
				path,
			}),
	});
	if (!canRead)
		return (
			<Text role="label" tone="secondary">
				Repository review requires owner or admin access and secrets management
				permission.
			</Text>
		);
	const openFile = (path: string) => {
		setSelected(path);
		setCompare(false);
		baseFile.reset();
		file.mutate(path);
	};
	const treeData = tree.data?.operation === "tree" ? tree.data : null;
	const fileData = file.data?.operation === "file" ? file.data : null;
	const fileText =
		fileData?.exists && fileData.dataBase64 && !fileData.binary
			? decodeWorkstationInspectionText(fileData.dataBase64)
			: null;
	const baseData = baseFile.data?.operation === "file" ? baseFile.data : null;
	const baseText =
		baseData?.exists && baseData.dataBase64 && !baseData.binary
			? decodeWorkstationInspectionText(baseData.dataBase64)
			: null;
	return (
		<Collapsible
			className="mt-2 min-w-0"
			data-attempt-repository
			open={open}
			onOpenChange={(nextOpen) => {
				setHead(null);
				setSegments([]);
				setSelected(null);
				setCompare(false);
				file.reset();
				baseFile.reset();
				setOpen(nextOpen);
			}}
		>
			<CollapsibleTrigger render={<Button size="sm" variant="secondary" />}>
				{open ? "Hide repository" : "Repository"}
			</CollapsibleTrigger>
			<CollapsibleContent>
				{open ? (
					<div className="mt-2 grid min-w-0 gap-2">
						<Text role="label" tone="secondary">
							Read-only snapshot. Reopen to refresh. Repository{" "}
							{repository.repositoryName} · branch{" "}
							{repository.defaultBranch ?? "unknown"} · base{" "}
							{repository.baseRevision?.slice(0, 12) ?? "not recorded"} ·{" "}
							{repository.mode === "fork" ? "fork" : "created"} snapshot
						</Text>
						{log.isPending ? (
							<LoadingArea className="h-20" label="Loading history" />
						) : log.isError ? (
							<WorkReadFailure
								title="Repository history unavailable."
								error={log.error}
								onRetry={() => log.refetch()}
								retrying={log.isFetching}
							/>
						) : log.data?.operation === "log" ? (
							log.data.commits.length ? (
								<ul className="grid gap-1" aria-label="Commit history">
									{log.data.commits.map((commit) => (
										<li
											key={commit.hash}
											className="flex min-w-0 flex-wrap items-baseline gap-x-2"
										>
											<code className="shrink-0 type-tedix-caption">
												{commit.hash.slice(0, 10)}
											</code>
											<Text as="span" role="label" className="min-w-0 truncate">
												{commit.message.split("\n", 1)[0]}
											</Text>
											<Text
												as="span"
												role="label"
												tone="secondary"
												className="shrink-0"
											>
												{commit.author.name} ·{" "}
												<time
													dateTime={commit.committedAt}
													title={absoluteTime(commit.committedAt)}
												>
													{absoluteTime(commit.committedAt)}
												</time>
											</Text>
										</li>
									))}
								</ul>
							) : (
								<Text role="label" tone="secondary">
									The repository has no commits yet.
								</Text>
							)
						) : null}
						{head ? (
							<div className="grid min-w-0 gap-1" aria-label="Files">
								<div className="flex min-w-0 flex-wrap items-center gap-1">
									<Text role="label" tone="mono-secondary">
										{dirPath ? `${dirPath}/` : "/"} · at {head.slice(0, 12)}
									</Text>
									{segments.length ? (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => setSegments(segments.slice(0, -1))}
										>
											Up
										</Button>
									) : null}
								</div>
								{tree.isPending ? (
									<LoadingArea className="h-20" label="Loading files" />
								) : tree.isError ? (
									<WorkReadFailure
										title="File listing unavailable."
										error={tree.error}
										onRetry={() => tree.refetch()}
										retrying={tree.isFetching}
									/>
								) : treeData && !treeData.exists ? (
									<Text role="label" tone="secondary">
										This directory does not exist at {head.slice(0, 12)}.
									</Text>
								) : treeData && treeData.entries.length === 0 ? (
									<Text role="label" tone="secondary">
										Empty directory.
									</Text>
								) : treeData ? (
									<>
										<ul className="grid gap-0.5">
											{treeData.entries.map((entry) => (
												<li key={entry.path}>
													<Button
														variant="ghost"
														size="sm"
														aria-pressed={selected === entry.path}
														onClick={() =>
															entry.type === "tree"
																? setSegments([...segments, entry.name])
																: openFile(entry.path)
														}
													>
														{entry.type === "tree"
															? `${entry.name}/`
															: entry.name}
													</Button>
												</li>
											))}
										</ul>
										{treeData.truncated ? (
											<Text role="label">
												Listing truncated at 500 entries.
											</Text>
										) : null}
									</>
								) : null}
							</div>
						) : null}
						{file.isPending ? (
							<LoadingArea className="h-20" label="Loading file" />
						) : null}
						{file.isError && selected ? (
							<WorkReadFailure
								title="File read unavailable."
								error={file.error}
								onRetry={() => file.mutate(selected)}
							/>
						) : null}
						{fileData && selected === fileData.path ? (
							<div
								className="grid min-w-0 gap-1"
								data-attempt-repository-file={selected}
							>
								<Text role="label" tone="mono-secondary">
									{selected}
								</Text>
								<Text role="label" tone="secondary">
									{fileData.exists
										? `${fileData.size ?? "?"} bytes${
												fileData.binary ? " · binary" : ""
											}${fileData.truncated ? " · truncated" : ""}`
										: "Not present at this revision"}
								</Text>
								{fileData.exists && fileData.binary ? (
									<Text role="label">Binary file.</Text>
								) : fileData.exists && fileText === null ? (
									<Text role="label">Content is not valid UTF-8.</Text>
								) : fileText === null ? null : (
									<pre className="max-h-96 overflow-auto whitespace-pre-wrap type-tedix-caption">
										{fileText}
									</pre>
								)}
								{fileData.exists &&
								!fileData.binary &&
								fileText !== null &&
								repository.baseRevision ? (
									<div className="grid gap-1">
										<Button
											size="sm"
											variant="secondary"
											aria-pressed={compare}
											disabled={baseFile.isPending}
											onClick={() => {
												setCompare(!compare);
												if (!compare) baseFile.mutate(selected);
											}}
										>
											{baseFile.isPending
												? "Comparing…"
												: compare
													? "Hide base comparison"
													: "Compare to base"}
										</Button>
										{compare && baseFile.isError ? (
											<WorkReadFailure
												title="Base revision read unavailable."
												error={baseFile.error}
												onRetry={() => baseFile.mutate(selected)}
												retrying={baseFile.isPending}
											/>
										) : null}
										{compare && baseData ? (
											baseText !== null ? (
												<ProposalDiff
													baseText={baseText}
													previewTextValue={fileText}
													baseMoved={false}
												/>
											) : (
												<Text role="label" tone="secondary">
													The file is absent or binary at the recorded base
													revision.
												</Text>
											)
										) : null}
									</div>
								) : null}
							</div>
						) : null}
					</div>
				) : null}
			</CollapsibleContent>
		</Collapsible>
	);
}

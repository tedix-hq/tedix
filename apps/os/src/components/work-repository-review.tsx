import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { useWorkspaceVerificationPaused } from "@/lib/workspace-verification";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
	WorkAttemptRepositoryLifecycleSchema,
	WorkAttemptRepositorySchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { Link } from "@/components/kumo/link";
import { canvasDocKey } from "@/lib/canvas-search";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { workRepositoryReviewQueryOptions } from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { RepositorySharedCandidate } from "@/components/repository-shared-candidate-editor";
import { WorkAttemptRepositoryPanel } from "@/components/work-attempt-repository-panel";
import { germanCopy } from "@/shared/os-copy-de";
import { WorkRepositoryFileComparison } from "./work-repository-file-comparison";
import { WorkRepositoryReceipts } from "./work-repository-receipts";
import {
	WorkRepositoryFileTree,
	WorkRepositoryHistory,
} from "./work-repository-review-lists";

/** Retained content is loaded only on request, under the API's current access rules. */
export function WorkRepositoryReview({
	workItemId,
	attempt,
	canvasWorkspaceId,
	initialOpen = false,
	initialFilePath,
}: {
	canvasWorkspaceId?: string;
	workItemId: string;
	attempt: {
		id: string;
		finishedAt?: string | null;
		metadata?: Record<string, unknown>;
	};
	initialOpen?: boolean;
	initialFilePath?: string;
}) {
	const verificationPaused = useWorkspaceVerificationPaused();
	const authority = useOsOperationalContext().data?.authority;
	const allowed = Boolean(
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage"),
	);
	const repository = WorkAttemptRepositorySchema.safeParse(
		attempt.metadata?.repository,
	);
	const lifecycle = WorkAttemptRepositoryLifecycleSchema.safeParse(
		attempt.metadata?.repositoryLifecycle,
	);
	const available = Boolean(
		attempt.finishedAt &&
		repository.success &&
		repository.data.status === "ready" &&
		lifecycle.success,
	);
	const head = lifecycle.success ? lifecycle.data.headRevision : "0".repeat(40);
	const initialDir = initialFilePath
		? initialFilePath.split("/").slice(0, -1).join("/")
		: "";
	const [open, setOpen] = useState(() =>
		Boolean((initialOpen || initialFilePath) && allowed && available),
	);
	const [path, setPath] = useState(initialDir);
	const [file, setFile] = useState<string | null>(initialFilePath ?? null);
	const [history, setHistory] = useState(false);
	const [offset, setOffset] = useState(0);
	useEffect(() => {
		if ((initialOpen || initialFilePath) && allowed && available) {
			setOpen(true);
			if (initialFilePath) {
				setHistory(false);
				setPath(initialFilePath.split("/").slice(0, -1).join("/"));
				setFile(initialFilePath);
			}
		}
	}, [initialOpen, initialFilePath, allowed, available]);
	const input = {
		id: workItemId,
		attemptId: attempt.id,
		expectedHeadRevision: head,
	};
	const tree = useQuery({
		...workRepositoryReviewQueryOptions({
			...input,
			operation: history ? "history" : "tree",
			path,
			offset,
		}),
		enabled: open && allowed && available && !verificationPaused,
	});
	const comparison = useQuery({
		...workRepositoryReviewQueryOptions({
			...input,
			operation: "compare",
			path: file ?? "",
			offset: 0,
		}),
		enabled:
			open &&
			allowed &&
			available &&
			!verificationPaused &&
			file !== null &&
			!history,
	});
	if (!allowed)
		return initialOpen || initialFilePath ? (
			<div role="status">
				<Text role="label" tone="secondary">
					Repository review requires owner or admin access and secrets
					management permission.
				</Text>
			</div>
		) : null;
	if (!attempt.metadata?.repository) return null;
	const canvasLink = canvasWorkspaceId ? (
		<Link
			href={`/workspace/${canvasWorkspaceId}?workpiece=${encodeURIComponent(canvasDocKey({ type: "repository", id: workItemId, attemptId: attempt.id }))}&pane=workpiece`}
		>
			Open repository in Canvas
		</Link>
	) : null;
	const sharedCandidate = (
		<RepositorySharedCandidate
			key="shared-candidate"
			workItemId={workItemId}
			attemptId={attempt.id}
			active={!attempt.finishedAt}
		/>
	);
	if (!attempt.finishedAt)
		return repository.success && repository.data.status === "ready" ? (
			<div className="grid gap-2">
				{canvasLink}
				<WorkAttemptRepositoryPanel
					workItemId={workItemId}
					attemptId={attempt.id}
					repository={repository.data}
				/>
				{sharedCandidate}
			</div>
		) : null;
	if (!available)
		return (
			<div className="grid gap-2">
				<Text role="label" tone="secondary">
					{germanCopy(
						"No saved repository result is available for this session.",
						"Für diese Sitzung ist kein gespeichertes Repository-Ergebnis verfügbar.",
					)}
				</Text>
				{sharedCandidate}
			</div>
		);
	return (
		<div className="min-w-0 basis-full">
			<Collapsible open={open} onOpenChange={setOpen}>
				{canvasLink}
				<CollapsibleTrigger
					className="ms-0"
					render={<Button size="sm" variant="secondary" />}
				>
					{open
						? germanCopy(
								"Hide repository result",
								"Repository-Ergebnis ausblenden",
							)
						: germanCopy(
								"Review repository result",
								"Repository-Ergebnis prüfen",
							)}
				</CollapsibleTrigger>
				<CollapsibleContent>
					{open ? (
						<section
							aria-label={germanCopy(
								"Repository result",
								"Repository-Ergebnis",
							)}
							className="mt-2 grid min-w-0 gap-3"
						>
							<Text role="label" tone="secondary">
								{germanCopy(
									"Immutable recorded result, pinned to the exact reviewed head.",
									"Das gespeicherte Ergebnis bezieht sich auf den geprüften Commit und ist unveränderlich.",
								)}
							</Text>
							<Text role="label" tone="mono-secondary" className="break-all">
								Repository:{" "}
								{repository.success
									? `${repository.data.repositoryName}${repository.data.defaultBranch ? ` · ${repository.data.defaultBranch}` : ""}${
											repository.data.mode === "fork"
												? ` · ${germanCopy("fork of", "Fork von")} ${repository.data.sourceRepositoryName}:${repository.data.sourceRef}`
												: ""
										}`
									: germanCopy("Unavailable", "Nicht verfügbar")}
								<br />
								{germanCopy("Base:", "Basis:")}{" "}
								{repository.success
									? (repository.data.baseRevision ??
										germanCopy("Empty repository", "Leeres Repository"))
									: germanCopy("Unavailable", "Nicht verfügbar")}
								<br />
								{germanCopy("Result:", "Ergebnis:")} {head}
							</Text>
							{lifecycle.success ? (
								<WorkRepositoryReceipts
									lifecycle={lifecycle.data}
									currentHeadRevision={
										tree.data?.currentHeadRevision ??
										comparison.data?.currentHeadRevision
									}
								/>
							) : null}
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="ghost"
									onClick={() => {
										setHistory(false);
										setPath("");
										setFile(null);
									}}
								>
									{germanCopy("Files", "Dateien")}
								</Button>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => {
										setHistory(true);
										setFile(null);
										setOffset(0);
									}}
								>
									{germanCopy("History", "Verlauf")}
								</Button>
								{path && !history ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => {
											setPath(path.split("/").slice(0, -1).join("/"));
											setFile(null);
										}}
									>
										{germanCopy("Parent directory", "Übergeordneter Ordner")}
									</Button>
								) : null}
							</div>
							{verificationPaused ? (
								<div role="status">
									<Text role="label" tone="secondary">
										{germanCopy(
											"Workspace verification is paused.",
											"Die Überprüfung des Arbeitsbereichs ist pausiert.",
										)}
									</Text>
								</div>
							) : tree.isPending ? (
								<LoadingArea
									className="h-20"
									label={germanCopy(
										"Loading repository result",
										"Repository-Ergebnis wird geladen",
									)}
								/>
							) : tree.isError ? (
								<LoadError
									title={germanCopy(
										"Repository result unavailable",
										"Repository-Ergebnis nicht verfügbar",
									)}
									error={tree.error}
									onRetry={() => tree.refetch()}
									retrying={tree.isFetching}
									retryDisabled={verificationPaused}
								/>
							) : tree.data ? (
								history ? (
									<WorkRepositoryHistory
										commits={tree.data.commits}
										offset={offset}
										nextOffset={tree.data.nextOffset}
										onOffsetChange={setOffset}
									/>
								) : (
									<WorkRepositoryFileTree
										entries={tree.data.entries}
										truncated={tree.data.truncated}
										path={path}
										onOpenDirectory={(nextPath) => {
											setPath(nextPath);
											setFile(null);
										}}
										onOpenFile={setFile}
									/>
								)
							) : null}
							{!verificationPaused && file && !history && !tree.isError ? (
								<WorkRepositoryFileComparison
									file={file}
									comparison={comparison}
								/>
							) : null}
						</section>
					) : null}
				</CollapsibleContent>
			</Collapsible>
			{sharedCandidate}
		</div>
	);
}

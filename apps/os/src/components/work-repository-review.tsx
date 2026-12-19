import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { useWorkspaceVerificationPaused } from "@/lib/workspace-verification";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
	WorkAttemptRepositoryLifecycleSchema,
	WorkAttemptRepositorySchema,
	type WorkAttemptRepositoryLifecycle,
	type WorkRepositoryReviewResult,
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
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { RepositorySharedCandidate } from "@/components/repository-shared-candidate-editor";
import { WorkAttemptRepositoryPanel } from "@/components/work-attempt-repository-panel";
import { ProposalDiff } from "@/components/canvas-proposal-diff";

function FileContent({ file }: { file: WorkRepositoryReviewResult["head"] }) {
	if (!file) return null;
	if (file.status !== "text")
		return (
			<Text role="label" tone="secondary">
				{file.status === "missing"
					? "File absent"
					: file.status === "binary"
						? "Binary file"
						: "File exceeds the 256 KiB preview limit"}
				{file.bytes !== null ? ` · ${file.bytes} bytes` : ""}
			</Text>
		);
	return (
		<pre className="m-0 max-h-96 overflow-auto whitespace-pre type-tedix-caption">
			<code>{file.text}</code>
		</pre>
	);
}

const reviewLabels = {
	not_reviewed: "Not reviewed",
	approved: "Approved",
	changes_requested: "Changes requested",
};

function ReceiptTime({ timestamp }: { timestamp: string | null }) {
	return timestamp ? (
		<>
			{" · "}
			<time dateTime={timestamp}>{absoluteTime(timestamp)}</time>
		</>
	) : null;
}

function AttemptReceipts({
	lifecycle,
	currentHeadRevision,
}: {
	lifecycle: WorkAttemptRepositoryLifecycle;
	currentHeadRevision: string | null | undefined;
}) {
	const stale =
		currentHeadRevision !== null &&
		currentHeadRevision !== undefined &&
		currentHeadRevision !== lifecycle.headRevision;
	return (
		<section aria-label="Run records" className="grid gap-1">
			<Text role="label" tone="secondary">
				Review: {reviewLabels[lifecycle.review.status]}
				<ReceiptTime timestamp={lifecycle.review.reviewedAt} />
				{lifecycle.review.evidenceRef
					? ` · ${lifecycle.review.evidenceRef}`
					: ""}
			</Text>
			<Text role="label" tone="mono-secondary" className="break-all">
				{lifecycle.merge.status === "merged"
					? `Pushed to ${lifecycle.merge.repository} (GitHub main) · ${lifecycle.merge.commitSha}`
					: "Not pushed to a canonical branch"}
				<ReceiptTime timestamp={lifecycle.merge.mergedAt} />
			</Text>
			<Text role="label" tone="mono-secondary" className="break-all">
				{lifecycle.deployment.status === "not_deployed"
					? "Not deployed"
					: `${lifecycle.deployment.status === "deployed" ? "Deployed" : "Deployment failed"} · ${lifecycle.deployment.surface} · ${lifecycle.deployment.revision}`}
				<ReceiptTime timestamp={lifecycle.deployment.observedAt} />
				{lifecycle.deployment.evidenceRef
					? ` · ${lifecycle.deployment.evidenceRef}`
					: ""}
			</Text>
			{stale ? (
				<Text role="label" tone="warning" className="break-all">
					The repository head moved past this reviewed result:{" "}
					{currentHeadRevision}
				</Text>
			) : null}
		</section>
	);
}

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
					No saved repository result is available for this session.
				</Text>
				{sharedCandidate}
			</div>
		);
	return (
		<div className="min-w-0 basis-full">
			<Collapsible open={open} onOpenChange={setOpen}>
				{canvasLink}
				<CollapsibleTrigger render={<Button size="sm" variant="secondary" />}>
					{open ? "Hide repository result" : "Review repository result"}
				</CollapsibleTrigger>
				<CollapsibleContent>
					{open ? (
						<section
							aria-label="Repository result"
							className="mt-2 grid min-w-0 gap-3"
						>
							<Text role="label" tone="secondary">
								Immutable recorded result, pinned to the exact reviewed head.
							</Text>
							<Text role="label" tone="mono-secondary" className="break-all">
								Repository:{" "}
								{repository.success
									? `${repository.data.repositoryName}${repository.data.defaultBranch ? ` · ${repository.data.defaultBranch}` : ""}${
											repository.data.mode === "fork"
												? ` · fork of ${repository.data.sourceRepositoryName}:${repository.data.sourceRef}`
												: ""
										}`
									: "Unavailable"}
								<br />
								Base:{" "}
								{repository.success
									? (repository.data.baseRevision ?? "Empty repository")
									: "Unavailable"}
								<br />
								Result: {head}
							</Text>
							{lifecycle.success ? (
								<AttemptReceipts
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
									Files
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
									History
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
										Parent directory
									</Button>
								) : null}
							</div>
							{verificationPaused ? (
								<div role="status">
									<Text role="label" tone="secondary">
										Workspace verification is paused.
									</Text>
								</div>
							) : tree.isPending ? (
								<LoadingArea
									className="h-20"
									label="Loading repository result"
								/>
							) : tree.isError ? (
								<LoadError
									title="Repository result unavailable"
									error={tree.error}
									onRetry={() => tree.refetch()}
									retrying={tree.isFetching}
									retryDisabled={verificationPaused}
								/>
							) : tree.data ? (
								<>
									{history ? (
										<>
											<ul className="m-0 grid list-none gap-2 p-0">
												{tree.data.commits.map((commit) => (
													<li key={commit.hash}>
														<Text
															as="p"
															className="m-0 whitespace-pre-wrap break-words"
														>
															{commit.message}
														</Text>
														<Text
															tone="mono-secondary"
															role="label"
															className="break-all"
														>
															{commit.hash}
														</Text>
													</li>
												))}
											</ul>
											<div className="flex gap-2">
												{offset ? (
													<Button
														size="sm"
														variant="ghost"
														onClick={() => setOffset(Math.max(0, offset - 50))}
													>
														Newer commits
													</Button>
												) : null}
												{tree.data.nextOffset !== null ? (
													<Button
														size="sm"
														variant="ghost"
														onClick={() => setOffset(tree.data!.nextOffset!)}
													>
														Older commits
													</Button>
												) : null}
											</div>
										</>
									) : (
										<>
											<Text role="label">/{path}</Text>
											<ul className="m-0 grid list-none gap-1 p-0">
												{tree.data.entries.map((entry) => (
													<li key={entry.name}>
														<Button
															size="sm"
															variant="ghost"
															disabled={
																entry.type === "gitlink" ||
																entry.type === "symlink"
															}
															onClick={() => {
																const next = path
																	? `${path}/${entry.name}`
																	: entry.name;
																if (entry.type === "tree") {
																	setPath(next);
																	setFile(null);
																} else setFile(next);
															}}
														>
															{entry.name}
															{entry.type === "tree" ? "/" : ""} ·{" "}
															{entry.change}
															{entry.type === "gitlink" ||
															entry.type === "symlink"
																? ` · ${entry.type}`
																: ""}
														</Button>
													</li>
												))}
											</ul>
											{tree.data.truncated ? (
												<Text tone="secondary">
													Only the first 500 entries are shown.
												</Text>
											) : null}
										</>
									)}
								</>
							) : null}
							{!verificationPaused && file && !history && !tree.isError ? (
								<section
									aria-label={`Compare ${file}`}
									className="grid min-w-0 gap-2"
								>
									<Text weight="medium">{file}</Text>
									{comparison.isPending ? (
										<LoadingArea className="h-20" label="Loading comparison" />
									) : comparison.isError ? (
										<LoadError
											title="File comparison unavailable"
											error={comparison.error}
											onRetry={() => comparison.refetch()}
											retrying={comparison.isFetching}
											retryDisabled={verificationPaused}
										/>
									) : comparison.data ? (
										<>
											<Text role="label" tone="secondary">
												{comparison.data.base?.status === "text" &&
												comparison.data.head?.status === "text" &&
												comparison.data.base.text === comparison.data.head.text
													? "File unchanged"
													: "Base and recorded result"}
											</Text>
											{comparison.data.base &&
											comparison.data.head &&
											["text", "missing"].includes(
												comparison.data.base.status,
											) &&
											["text", "missing"].includes(
												comparison.data.head.status,
											) ? (
												<ProposalDiff
													baseText={comparison.data.base.text ?? ""}
													previewTextValue={comparison.data.head.text ?? ""}
													baseMoved={false}
												/>
											) : null}
											<div className="grid min-w-0 gap-4 lg:grid-cols-2">
												<div className="min-w-0">
													<Text as="h3" role="label">
														Base
													</Text>
													<FileContent file={comparison.data.base} />
												</div>
												<div className="min-w-0">
													<Text as="h3" role="label">
														Result
													</Text>
													<FileContent file={comparison.data.head} />
												</div>
											</div>
										</>
									) : null}
								</section>
							) : null}
						</section>
					) : null}
				</CollapsibleContent>
			</Collapsible>
			{sharedCandidate}
		</div>
	);
}

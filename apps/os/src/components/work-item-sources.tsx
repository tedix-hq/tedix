import { germanCopy } from "@/shared/os-copy-de";
import { TASK_FILE_PROVIDER } from "@tedix/api-contract/schemas/task-files";
import {
	type QueryKey,
	type UseQueryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { ListSkeleton } from "@/components/list-skeleton";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { canvasDocFromSearch } from "@/lib/canvas-search";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { outputIdFromHref } from "@/lib/output-navigation";
import { workspaceDetailQueryOptions } from "@/lib/query-options/workspaces";
import { isUuidRouteParam } from "@/lib/route-params";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

function parseSourceUrl(value: string): URL | null {
	try {
		const url = new URL(value.trim());
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

function internalSourceTarget(href: string) {
	const relativeOutputId = outputIdFromHref(href);
	if (relativeOutputId) return { outputId: relativeOutputId };
	const url = parseSourceUrl(href);
	if (url?.origin !== window.location.origin) return null;
	const pathname = url.pathname.replace(/\/$/, "");
	const workspaceId = pathname.match(/^\/workspace\/([^/]+)$/)?.[1];
	if (isUuidRouteParam(workspaceId)) {
		const workpiece = canvasDocFromSearch(url.searchParams.get("workpiece"));
		return {
			workspaceId,
			outputId: workpiece?.type === "output" ? workpiece.id : null,
		};
	}
	const outputId = outputIdFromHref(pathname);
	return outputId ? { outputId } : null;
}

function SourceLink({ href, title }: { href: string; title: string | null }) {
	const target = internalSourceTarget(href);
	const link = (label?: string) => (
		<Link
			variant="record"
			href={href}
			target="_blank"
			rel="noopener noreferrer"
		>
			{title || label || href}
		</Link>
	);
	if (target?.outputId) {
		return (
			<VerifiedSourceLink
				options={osQuery.osWorkspaces.outputs.get.queryOptions({
					input: { outputId: target.outputId, workspaceId: target.workspaceId },
				})}
			>
				{({ output }) => link(output?.title)}
			</VerifiedSourceLink>
		);
	}
	if (target?.workspaceId) {
		return (
			<VerifiedSourceLink
				options={workspaceDetailQueryOptions(target.workspaceId)}
			>
				{() => link()}
			</VerifiedSourceLink>
		);
	}
	return link();
}

function VerifiedSourceLink<TData, TKey extends QueryKey>({
	options,
	children,
}: {
	options: UseQueryOptions<TData, Error, TData, TKey>;
	children: (data: TData) => ReactNode;
}) {
	const access = useQuery({
		...options,
		staleTime: 0,
		refetchOnMount: "always",
		retry: false,
	});
	if (access.isError) {
		return (
			<Text tone="secondary">
				{isWorkspaceAccessDenied(access.error)
					? "Source unavailable"
					: "Could not check source"}
			</Text>
		);
	}
	if (!access.isFetchedAfterMount || !access.isSuccess) {
		return <Text tone="secondary">Checking source…</Text>;
	}
	return children(access.data);
}

export function WorkItemSources({
	itemId,
	taskWorkspaceId,
}: {
	itemId: string;
	taskWorkspaceId?: string | null;
}) {
	const client = useQueryClient();
	const [url, setUrl] = useState("");
	const [title, setTitle] = useState("");
	const sources = useQuery({
		...osQuery.workItems.listWorkItemSources.queryOptions({
			input: { workItemId: itemId, limit: 100 },
		}),
		retry: false,
	});
	const parsed = parseSourceUrl(url);
	const target = parsed && internalSourceTarget(parsed.href);
	const refreshSources = () =>
		client.invalidateQueries({
			queryKey: osQuery.workItems.listWorkItemSources.key({ type: "query" }),
		});
	const review = useMutation({
		mutationFn: async (
			target: NonNullable<ReturnType<typeof internalSourceTarget>>,
		) => {
			const sourceWorkspaceId = target.outputId
				? (
						await osApi.osWorkspaces.outputs.get({
							outputId: target.outputId,
							workspaceId: target.workspaceId,
						})
					).output.workspaceId
				: target.workspaceId;
			const workspaceName = async (id: string | null | undefined) =>
				id
					? (await osApi.osWorkspaces.workspaces.get({ workspaceId: id }))
							.workspace.name
					: null;
			const sourceName = await workspaceName(sourceWorkspaceId);
			return {
				sourceName,
				taskName:
					taskWorkspaceId === sourceWorkspaceId
						? sourceName
						: await workspaceName(taskWorkspaceId),
			};
		},
	});
	const attach = useMutation({
		mutationFn: (parsed: URL) =>
			osApi.workItems.attachWorkItemSource({
				workItemId: itemId,
				provider: parsed.hostname,
				externalId: parsed.href,
				externalUrl: parsed.href,
				kind: "page",
				...(title.trim() ? { title: title.trim() } : {}),
			}),
		onSuccess: async () => {
			setUrl("");
			setTitle("");
			review.reset();
			await refreshSources();
		},
	});
	const remove = useMutation({
		mutationFn: (sourceId: string) =>
			osApi.workItems.removeWorkItemSource({ workItemId: itemId, sourceId }),
		onSuccess: refreshSources,
	});
	const busy = review.isPending || attach.isPending;
	const resetFormFeedback = () => {
		review.reset();
		attach.reset();
	};
	const rows = sources.data?.data ?? [];
	const documentIds = new Set(
		rows.flatMap((source) => {
			const id = outputIdFromHref(source.externalUrl);
			return source.provider === "tedix-output" && id ? [id.toLowerCase()] : [];
		}),
	);
	const list = rows.flatMap((source) => {
		// Uploaded files have a section of their own.
		if (source.provider === TASK_FILE_PROVIDER) return [];
		const removable =
			source.projectId === null &&
			source.kind === "page" &&
			source.externalId === source.externalUrl;
		const id =
			source.externalUrl && internalSourceTarget(source.externalUrl)?.outputId;
		if (
			!removable &&
			source.provider !== "tedix-output" &&
			id &&
			documentIds.has(id.toLowerCase())
		)
			return [];
		return [{ source, removable }];
	});
	return (
		<div className="grid min-w-0 gap-2">
			{list.length ? (
				<ul
					aria-label={germanCopy("Sources", "Quellen")}
					className="m-0 grid list-none gap-1 p-0 type-tedix-body"
				>
					{list.map(({ source, removable }) => (
						<li className="flex min-w-0 items-center gap-2" key={source.id}>
							<div className="min-w-0 flex-1 truncate">
								{source.externalUrl ? (
									<SourceLink href={source.externalUrl} title={source.title} />
								) : (
									<Text>{source.title || `${source.provider} source`}</Text>
								)}
							</div>
							{removable ? (
								<Button
									size="sm"
									variant="ghost"
									className="shrink-0"
									disabled={remove.isPending}
									onClick={() => remove.mutate(source.id)}
								>
									{germanCopy("Remove", "Entfernen")}
								</Button>
							) : null}
						</li>
					))}
				</ul>
			) : sources.isError ? (
				<LoadError
					title="Could not load sources"
					error={sources.error}
					onRetry={() => void sources.refetch()}
					retrying={sources.isFetching}
				/>
			) : sources.isPending ? (
				<div role="status" aria-label="Sources loading">
					<ListSkeleton rows={2} rowClassName="h-6" />
				</div>
			) : (
				<Text tone="secondary">
					{germanCopy(
						"No sources yet. Use Attach source below to add a link.",
						"Noch keine Quellen. Über „Quelle anhängen“ kannst du einen Link hinzufügen.",
					)}
				</Text>
			)}
			{remove.isError ? (
				<Text tone="error" aria-live="polite">
					{germanCopy(
						"Could not remove the source. Try again.",
						"Die Quelle konnte nicht entfernt werden. Versuche es erneut.",
					)}
				</Text>
			) : remove.isSuccess ? (
				<Text aria-live="polite">
					{germanCopy("Source removed.", "Quelle entfernt.")}
				</Text>
			) : null}
			<Collapsible>
				<CollapsibleDefaultTrigger>
					{germanCopy("Attach source", "Quelle anhängen")}
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<form
						className="grid gap-2 py-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (!parsed || busy) return;
							if (target && !review.data) review.mutate(target);
							else attach.mutate(parsed);
						}}
					>
						<Input
							aria-label="Source URL"
							placeholder="https://…"
							value={url}
							onChange={(event) => {
								setUrl(event.target.value);
								resetFormFeedback();
							}}
							disabled={busy}
						/>
						<Input
							aria-label="Source title (optional)"
							placeholder="Title (optional)"
							value={title}
							onChange={(event) => {
								setTitle(event.target.value);
								resetFormFeedback();
							}}
							disabled={busy}
						/>
						{review.data ? (
							<div
								className="grid gap-1 rounded-lg bg-kumo-tint p-3 [overflow-wrap:anywhere]"
								aria-live="polite"
							>
								<Text>
									{germanCopy(
										"Source workspace:",
										"Arbeitsbereich der Quelle:",
									)}{" "}
									<strong>
										{review.data.sourceName ??
											germanCopy("No workspace", "Kein Arbeitsbereich")}
									</strong>
								</Text>
								<Text>
									{germanCopy("Task workspace:", "Arbeitsbereich der Aufgabe:")}{" "}
									<strong>
										{review.data.taskName ??
											germanCopy("No workspace", "Kein Arbeitsbereich")}
									</strong>
								</Text>
								<Text tone="secondary">
									{germanCopy(
										"Attaching this link does not give anyone access.",
										"Durch Anhängen dieses Links erhält niemand Zugriff.",
									)}
								</Text>
							</div>
						) : null}
						{review.isError ? (
							<Text tone="error" aria-live="polite">
								{germanCopy(
									"Could not verify the workspaces for this link. Check that you can open it and try again.",
									"Die Arbeitsbereiche für diesen Link konnten nicht geprüft werden. Prüfe, ob du den Link öffnen kannst, und versuche es erneut.",
								)}
							</Text>
						) : null}
						<Button type="submit" size="sm" disabled={!parsed || busy}>
							{attach.isPending
								? "Attaching…"
								: review.isPending
									? germanCopy(
											"Checking workspaces…",
											"Arbeitsbereiche werden geprüft…",
										)
									: review.data
										? germanCopy("Confirm attachment", "Anhängen bestätigen")
										: target
											? germanCopy("Review source", "Quelle prüfen")
											: germanCopy("Attach source", "Quelle anhängen")}
						</Button>
						{review.data ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={resetFormFeedback}
							>
								{germanCopy("Cancel review", "Prüfung abbrechen")}
							</Button>
						) : null}
						{attach.error ? (
							<Text tone="error" role="label">
								{errorMessage(
									attach.error,
									"The source could not be attached. Try again.",
								)}
							</Text>
						) : null}
						{attach.isSuccess ? (
							<Text aria-live="polite">Source attached.</Text>
						) : null}
					</form>
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

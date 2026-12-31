import { germanCopy } from "@/shared/os-copy-de";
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

export function WorkItemSources({ itemId }: { itemId: string }) {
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
	const attach = useMutation({
		mutationFn: () => {
			if (!parsed) throw new Error("Enter a full web address.");
			return osApi.workItems.attachWorkItemSource({
				workItemId: itemId,
				provider: parsed.hostname,
				externalId: parsed.href,
				externalUrl: parsed.href,
				kind: "page",
				...(title.trim() ? { title: title.trim() } : {}),
			});
		},
		onSuccess: async () => {
			setUrl("");
			setTitle("");
			await client.invalidateQueries({
				queryKey: osQuery.workItems.listWorkItemSources.key({ type: "query" }),
			});
		},
	});
	const rows = sources.data?.data ?? [];
	const documentIds = new Set(
		rows.flatMap((source) => {
			const id = outputIdFromHref(source.externalUrl);
			return source.provider === "tedix-output" && id ? [id.toLowerCase()] : [];
		}),
	);
	const list = rows.filter((source) => {
		if (source.provider === "tedix-output" || !source.externalUrl) return true;
		const id = internalSourceTarget(source.externalUrl)?.outputId;
		return !id || !documentIds.has(id.toLowerCase());
	});
	return (
		<div className="grid min-w-0 gap-2">
			{list.length ? (
				<ul
					aria-label={germanCopy("Sources", "Quellen")}
					className="m-0 grid list-none gap-1 p-0 type-tedix-body"
				>
					{list.map((source) => (
						<li className="min-w-0 truncate" key={source.id}>
							{source.externalUrl ? (
								<SourceLink href={source.externalUrl} title={source.title} />
							) : (
								<Text>{source.title || `${source.provider} source`}</Text>
							)}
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
			<Collapsible>
				<CollapsibleDefaultTrigger>
					{germanCopy("Attach source", "Quelle anhängen")}
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<form
						className="grid gap-2 py-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (parsed && !attach.isPending) attach.mutate();
						}}
					>
						<Input
							aria-label="Source URL"
							placeholder="https://…"
							value={url}
							onChange={(event) => {
								setUrl(event.target.value);
								attach.reset();
							}}
							disabled={attach.isPending}
						/>
						<Input
							aria-label="Source title (optional)"
							placeholder="Title (optional)"
							value={title}
							onChange={(event) => {
								setTitle(event.target.value);
								attach.reset();
							}}
							disabled={attach.isPending}
						/>
						<Button
							type="submit"
							size="sm"
							disabled={!parsed || attach.isPending}
						>
							{attach.isPending
								? "Attaching…"
								: germanCopy("Attach source", "Quelle anhängen")}
						</Button>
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

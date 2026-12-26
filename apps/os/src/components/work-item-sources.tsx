import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

function parseSourceUrl(value: string): URL | null {
	try {
		const url = new URL(value.trim());
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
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
	const list = sources.data?.data ?? [];
	return (
		<div className="grid min-w-0 gap-2">
			{list.length ? (
				<ul
					aria-label="Sources"
					className="m-0 grid list-none gap-1 p-0 type-tedix-body"
				>
					{list.map((source) => (
						<li className="min-w-0 truncate" key={source.id}>
							{source.externalUrl ? (
								<Link
									variant="record"
									href={source.externalUrl}
									target="_blank"
									rel="noopener noreferrer"
								>
									{source.title || source.externalUrl}
								</Link>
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
					No sources yet. Use Attach source below to add a link.
				</Text>
			)}
			<Collapsible>
				<CollapsibleDefaultTrigger>Attach source</CollapsibleDefaultTrigger>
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
							{attach.isPending ? "Attaching…" : "Attach source"}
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

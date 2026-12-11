import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { KernelToolResultReferenceSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import { LoadingArea } from "@/components/loading-area";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { isNotFoundError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function HomeToolResult({
	conversationId,
	reference,
}: {
	conversationId: string;
	reference: unknown;
}) {
	const result = KernelToolResultReferenceSchema.safeParse(reference);
	if (!result.success) return null;
	return (
		<Collapsible
			key={JSON.stringify([conversationId, result.data.id, result.data.sha256])}
		>
			<CollapsibleDefaultTrigger>Open full result</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="pt-2">
				<ResultReader
					conversationId={conversationId}
					resultId={result.data.id}
					sha256={result.data.sha256}
				/>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function ResultReader({
	conversationId,
	resultId,
	sha256,
}: {
	conversationId: string;
	resultId: string;
	sha256: string;
}) {
	const [offsets, setOffsets] = useState([0]);
	const [draft, setDraft] = useState("");
	const [search, setSearch] = useState("");
	const result = useQuery(
		osQuery.kernelRuntime.readToolResult.queryOptions({
			input: {
				conversationId,
				resultId,
				sha256,
				...(search
					? { mode: "search", offset: 0, query: search }
					: { mode: "page", offset: offsets[offsets.length - 1] }),
			},
			staleTime: 0,
			gcTime: 0,
			retry: false,
		}),
	);
	const nextOffset = result.data?.nextOffset;
	const content = result.data?.content ?? "";

	return (
		<div className="grid min-w-0 gap-2">
			<form
				className="flex flex-wrap items-center gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					setSearch(draft);
				}}
			>
				<Input
					type="search"
					size="sm"
					aria-label="Search full result"
					placeholder="Find exact text"
					maxLength={4096}
					className="flex-1 basis-36"
					value={draft}
					onChange={(event) => setDraft(event.currentTarget.value)}
				/>
				<Button type="submit" variant="outline" size="sm" disabled={!draft}>
					Search
				</Button>
				{search ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() => {
							setSearch("");
							setDraft("");
						}}
					>
						Back to pages
					</Button>
				) : null}
			</form>
			{result.isPending ? (
				<LoadingArea className="h-20" label="Loading tool result" />
			) : result.isError ? (
				isNotFoundError(result.error) ? (
					<p role="status" className="text-kumo-subtle type-tedix-control">
						This tool result is no longer available. It may have expired.
					</p>
				) : (
					<LoadError
						title="Tool result could not be loaded"
						error={result.error}
						onRetry={() => result.refetch()}
						retrying={result.isFetching}
					/>
				)
			) : search && result.data?.matchOffset == null ? (
				<p role="status" className="text-kumo-subtle type-tedix-control">
					No exact match found.
				</p>
			) : (
				<pre
					tabIndex={0}
					aria-label="Tool result text"
					className="m-0 max-h-80 min-w-0 overflow-auto whitespace-pre-wrap rounded-md bg-kumo-tint p-3 type-tedix-caption [overflow-wrap:anywhere]"
				>
					{search ? (
						<>
							<mark>
								{sanitizeUntrustedText(content.slice(0, search.length))}
							</mark>
							{sanitizeUntrustedText(content.slice(search.length))}
						</>
					) : (
						sanitizeUntrustedText(content)
					)}
				</pre>
			)}
			{!search ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={offsets.length === 1}
						onClick={() => setOffsets(offsets.slice(0, -1))}
					>
						Previous page
					</Button>
					<Text role="caption" tone="secondary">
						<span aria-live="polite">Page {offsets.length}</span>
					</Text>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={nextOffset == null}
						onClick={() => {
							if (nextOffset != null) setOffsets([...offsets, nextOffset]);
						}}
					>
						Next page
					</Button>
				</div>
			) : null}
		</div>
	);
}

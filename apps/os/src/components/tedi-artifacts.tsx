import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TediArtifactKind } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { CopyableId } from "@/components/kumo/page-shell";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatBytes } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

const KIND_LABELS: Record<TediArtifactKind, string> = {
	file: "File",
	image: "Image",
	document: "Document",
	spreadsheet: "Spreadsheet",
	presentation: "Presentation",
	widget: "Widget",
	log: "Log",
	link: "Link",
	other: "Other",
};

/** The chat an artifact came from can be opened only when /chat knows its id. */
function chatSearch(conversationId: string | undefined): string | null {
	return conversationId && /^(home:|ws:)/.test(conversationId)
		? conversationId
		: null;
}

/** Where an artifact came from, as a link to its run or chat when one opens. */
function ArtifactSource({
	runId,
	conversationId,
}: {
	runId?: string;
	conversationId?: string;
}) {
	const conversation = chatSearch(conversationId);
	if (runId) {
		return (
			<OsRouterLink
				to="/work/runs/$runId"
				params={{ runId }}
				className="text-kumo-subtle no-underline type-tedix-label hover:underline"
			>
				Open run
			</OsRouterLink>
		);
	}
	if (conversation) {
		return (
			<OsRouterLink
				to="/chat"
				search={{ conversation }}
				className="text-kumo-subtle no-underline type-tedix-label hover:underline"
			>
				Open chat
			</OsRouterLink>
		);
	}
	return (
		<Text role="label" tone="secondary">
			{conversationId ? "Chat not available" : "No run or chat"}
		</Text>
	);
}

/** Read-only view of one recorded artifact: what it is and where it came from. */
function ArtifactDetail({
	tediId,
	artifactId,
	onClose,
}: {
	tediId: string;
	artifactId: string;
	onClose: () => void;
}) {
	const query = useQuery(
		osQuery.cognitiveRuntime.getArtifact.queryOptions({
			input: { tediId, artifactId },
		}),
	);
	const artifact = query.data?.artifact;
	return (
		<div className="grid min-w-0 gap-2 rounded-lg border border-kumo-hairline p-3">
			<div className="flex items-center justify-between gap-2">
				<Text role="body" weight="semibold">
					{artifact?.name ?? "Saved result"}
				</Text>
				<Button size="xs" variant="outline" onClick={onClose}>
					Close
				</Button>
			</div>
			{query.isPending && (
				<div role="status" aria-busy="true" aria-label="Loading saved result">
					<ListSkeleton rows={3} rowClassName="h-6" />
				</div>
			)}
			{query.isError && (
				<LoadError
					title="Couldn’t load the saved result"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			)}
			{artifact && (
				<>
					<dl className="grid gap-1 type-tedix-caption">
						<div>Kind: {KIND_LABELS[artifact.kind]}</div>
						{artifact.sizeBytes != null && (
							<div>Size: {formatBytes(artifact.sizeBytes)}</div>
						)}
						<div className="flex flex-wrap items-center gap-2">
							Made in:{" "}
							<ArtifactSource
								runId={artifact.runId}
								conversationId={artifact.conversationId}
							/>
						</div>
						<div>Created: {absoluteTime(artifact.createdAt)}</div>
					</dl>
					{(artifact.runId ||
						artifact.conversationId ||
						artifact.mimeType ||
						artifact.uri ||
						artifact.metadata) && (
						<Collapsible>
							<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<div className="grid justify-items-start gap-1 type-tedix-caption">
									{artifact.runId && (
										<CopyableId value={artifact.runId} label="run ID" />
									)}
									{artifact.conversationId && (
										<CopyableId
											value={artifact.conversationId}
											label="chat ID"
										/>
									)}
									{artifact.mimeType && (
										<div>File format: {artifact.mimeType}</div>
									)}
									{artifact.uri && (
										<div className="break-all">Location: {artifact.uri}</div>
									)}
									{artifact.metadata && (
										<pre className="max-h-96 max-w-full overflow-auto whitespace-pre-wrap break-words">
											{JSON.stringify(artifact.metadata, null, 2)}
										</pre>
									)}
								</div>
							</CollapsibleDefaultContent>
						</Collapsible>
					)}
				</>
			)}
		</div>
	);
}

/** The durable artifacts a tedi produced, newest first; open one read-only. */
export function TediArtifacts({ tediId }: { tediId: string }) {
	const [openId, setOpenId] = useState<string | null>(null);
	const list = useQuery(
		osQuery.cognitiveRuntime.listArtifacts.queryOptions({
			input: { tediId, limit: 20 },
		}),
	);
	return (
		<section className="grid min-w-0 gap-3" aria-label="Saved results">
			<SectionTitle>Saved results</SectionTitle>
			<ListState
				query={list}
				label="saved results"
				isEmpty={list.data?.artifacts.length === 0}
				empty={
					<ListEmpty
						title="No saved results yet"
						description="Files and reports this tedi produces are saved here. Ask it for one in a chat."
						action={
							<Button
								variant="outline"
								size="sm"
								render={<OsRouterLink to="/chat" search={{}} />}
							>
								Open chat
							</Button>
						}
					/>
				}
			>
				<ul className="grid gap-2">
					{list.data?.artifacts.map((artifact) => (
						<li key={artifact.id} className="grid gap-1">
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant="secondary">{KIND_LABELS[artifact.kind]}</Badge>
								<Button
									size="xs"
									variant="outline"
									onClick={() => setOpenId(artifact.id)}
								>
									{artifact.name}
								</Button>
								<ArtifactSource
									runId={artifact.runId}
									conversationId={artifact.conversationId}
								/>
								<Text role="label" tone="secondary">
									{absoluteTime(artifact.createdAt)}
								</Text>
							</div>
							{openId === artifact.id && (
								<ArtifactDetail
									tediId={tediId}
									artifactId={artifact.id}
									onClose={() => setOpenId(null)}
								/>
							)}
						</li>
					))}
				</ul>
			</ListState>
		</section>
	);
}

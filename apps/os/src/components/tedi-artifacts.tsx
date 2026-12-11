import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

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
		<div className="grid min-w-0 gap-2 rounded border p-3">
			<div className="flex items-center justify-between gap-2">
				<Text role="body" weight="semibold">
					{artifact?.name ?? "Artifact"}
				</Text>
				<Button size="xs" variant="outline" onClick={onClose}>
					Close
				</Button>
			</div>
			{query.isPending && <Text role="label">Loading artifact…</Text>}
			{query.isError && (
				<LoadError
					title="Artifact could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			)}
			{artifact && (
				<>
					<dl className="grid gap-1 text-sm">
						<div>Kind: {artifact.kind}</div>
						{artifact.mimeType && <div>Type: {artifact.mimeType}</div>}
						{artifact.sizeBytes != null && (
							<div>Size: {artifact.sizeBytes} bytes</div>
						)}
						{artifact.runId && <div>Run: {artifact.runId}</div>}
						{artifact.conversationId && (
							<div>Conversation: {artifact.conversationId}</div>
						)}
						{artifact.uri && (
							<div className="break-all">Location: {artifact.uri}</div>
						)}
						<div>Created: {absoluteTime(artifact.createdAt)}</div>
					</dl>
					{artifact.metadata ? (
						<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">
							{JSON.stringify(artifact.metadata, null, 2)}
						</pre>
					) : (
						<Text role="label" tone="secondary">
							No stored details beyond the fields above.
						</Text>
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
		<section className="grid min-w-0 gap-3" aria-label="Artifacts">
			<Text role="body" weight="semibold">
				Artifacts
			</Text>
			{list.isPending && <Text role="label">Loading artifacts…</Text>}
			{list.isError && (
				<LoadError
					title="Artifacts could not be loaded"
					error={list.error}
					onRetry={() => void list.refetch()}
				/>
			)}
			{list.data && list.data.artifacts.length === 0 && (
				<Text role="label" tone="secondary">
					This tedi has not produced any artifacts yet.
				</Text>
			)}
			<ul className="grid gap-2">
				{list.data?.artifacts.map((artifact) => (
					<li key={artifact.id} className="grid gap-1">
						<div className="flex flex-wrap items-center gap-2">
							<Badge variant="secondary">{artifact.kind}</Badge>
							<Button
								size="xs"
								variant="outline"
								onClick={() => setOpenId(artifact.id)}
							>
								{artifact.name}
							</Button>
							<Text role="label" tone="secondary">
								{artifact.runId
									? `Run ${artifact.runId}`
									: artifact.conversationId
										? `Conversation ${artifact.conversationId}`
										: "No run or conversation"}
								{" · "}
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
		</section>
	);
}

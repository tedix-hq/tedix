import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { LoadingArea } from "@/components/loading-area";
import { OutputContentView } from "@/components/output-content";
import { orpcErrorCode } from "@/lib/orpc-error";
import { workspaceInspectionQuery } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function InspectedFiles({ workspaceId }: { workspaceId: string }) {
	const inspection = workspaceInspectionQuery(workspaceId);
	const [openId, setOpenId] = useState<string | null>(null);
	const files = useQuery(
		inspection.osWorkspaces.outputs.list.queryOptions({
			input: { workspaceId, limit: 100 },
		}),
	);
	if (files.isPending) return <ListSkeleton />;
	if (files.isError)
		return (
			<LoadError
				title="Files could not be loaded"
				error={files.error}
				onRetry={() => void files.refetch()}
				retrying={files.isFetching}
			/>
		);
	if (files.data.items.length === 0)
		return (
			<Text role="label" tone="secondary">
				This workspace has no files.
			</Text>
		);
	return (
		<div className="grid gap-4">
			<Collection aria-label="Files">
				{files.data.items.map((file) => (
					<li key={file.id}>
						<Button
							type="button"
							variant="ghost"
							multiline
							className="w-full min-w-0 justify-start gap-3 rounded-none px-4 py-3 text-left font-normal!"
							aria-pressed={openId === file.id}
							onClick={() => setOpenId(openId === file.id ? null : file.id)}
						>
							<Text weight="medium" className="min-w-0 flex-1 truncate">
								{sanitizeUntrustedText(file.title)}
							</Text>
							<Text role="caption" tone="secondary">
								{file.kind} · {relativeTime(file.updatedAt)}
							</Text>
						</Button>
					</li>
				))}
			</Collection>
			{openId ? (
				<InspectedFile workspaceId={workspaceId} outputId={openId} />
			) : null}
		</div>
	);
}

function InspectedFile({
	workspaceId,
	outputId,
}: {
	workspaceId: string;
	outputId: string;
}) {
	const inspection = workspaceInspectionQuery(workspaceId);
	const file = useQuery(
		inspection.osWorkspaces.outputs.get.queryOptions({
			input: { outputId },
			retry: false,
		}),
	);
	if (file.isPending) return <LoadingArea label="Loading file" />;
	if (file.isError) {
		const code = orpcErrorCode(file.error);
		if (code === "FORBIDDEN" || code === "NOT_FOUND")
			return (
				<Text role="label" tone="secondary">
					This file cannot be shown. Files made from someone's connected
					accounts stay private to the people who may use those accounts.
				</Text>
			);
		return (
			<LoadError
				title="This file could not be loaded"
				error={file.error}
				onRetry={() => void file.refetch()}
				retrying={file.isFetching}
			/>
		);
	}
	return (
		<Surface
			aria-label={file.data.output.title}
			render={<section />}
			className="p-4"
		>
			<OutputContentView
				content={file.data.currentRevision.content}
				renderFile={() => (
					<Text role="label" tone="secondary">
						The uploaded file itself is not shown while inspecting.
					</Text>
				)}
			/>
		</Surface>
	);
}

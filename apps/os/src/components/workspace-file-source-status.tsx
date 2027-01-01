import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceFileStanding } from "@tedix/api-contract/schemas/workspace-file-standing";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { sheetSourceHref } from "@/lib/sheet-source-link";
import { osQuery } from "@/lib/os-query-options";

const labels: Record<WorkspaceFileStanding["status"], string> = {
	current: "Current source",
	replaced: "Source replaced",
	expired: "Source expired",
	upcoming: "Source upcoming",
	unclear: "Source unclear",
};

export function WorkspaceFileSourceStatus({
	workspaceId,
	outputId,
	revisionId,
}: {
	workspaceId: string;
	outputId: string;
	revisionId?: string | null;
}) {
	const [open, setOpen] = useState(false);
	const { data } = useQuery({
		...osQuery.osWorkspaces.outputs.sourceStatus.queryOptions({
			input: { workspaceId },
		}),
		staleTime: 30_000,
		retry: false,
	});
	const source = data?.items?.find(
		(item) =>
			item.outputId === outputId &&
			(!revisionId || item.revisionId === revisionId),
	);
	if (!source) return null;
	return (
		<>
			<Button
				size="sm"
				variant="outline"
				type="button"
				className="relative z-10 w-fit max-w-full"
				onClick={() => setOpen(true)}
			>
				{labels[source.status]}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{labels[source.status]}</DialogTitle>
					</DialogHeader>
					<div className="grid gap-3 wrap-anywhere">
						<Text as="p" className="m-0">
							{source.title}. {source.reason}
						</Text>
						{source.replacement && (
							<Link href={sheetSourceHref(source.replacement)}>
								Open replacement · {source.replacement.title}
							</Link>
						)}
						<ul
							aria-label="Source evidence"
							className="m-0 grid list-none gap-2 p-0"
						>
							{source.evidence.map((item, index) => (
								<li key={index} className="grid gap-1">
									<q className="type-tedix-body">{item.quote}</q>
									<Link href={sheetSourceHref(item)}>
										{item.title} · Version {item.revision}
									</Link>
								</li>
							))}
						</ul>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

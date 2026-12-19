import type { WorkRepositoryReviewResult } from "@tedix/api-contract/schemas/work-attempts";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";

export function WorkRepositoryHistory({
	commits,
	offset,
	nextOffset,
	onOffsetChange,
}: Pick<WorkRepositoryReviewResult, "commits" | "nextOffset"> & {
	offset: number;
	onOffsetChange: (offset: number) => void;
}) {
	return (
		<>
			<ul className="m-0 grid list-none gap-2 p-0">
				{commits.map((commit) => (
					<li key={commit.hash}>
						<Text as="p" className="m-0 whitespace-pre-wrap break-words">
							{commit.message}
						</Text>
						<Text tone="mono-secondary" role="label" className="break-all">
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
						onClick={() => onOffsetChange(Math.max(0, offset - 50))}
					>
						Newer commits
					</Button>
				) : null}
				{nextOffset !== null ? (
					<Button
						size="sm"
						variant="ghost"
						onClick={() => onOffsetChange(nextOffset)}
					>
						Older commits
					</Button>
				) : null}
			</div>
		</>
	);
}

export function WorkRepositoryFileTree({
	entries,
	truncated,
	path,
	onOpenDirectory,
	onOpenFile,
}: Pick<WorkRepositoryReviewResult, "entries" | "truncated"> & {
	path: string;
	onOpenDirectory: (path: string) => void;
	onOpenFile: (path: string) => void;
}) {
	return (
		<>
			<Text role="label">/{path}</Text>
			<ul className="m-0 grid list-none gap-1 p-0">
				{entries.map((entry) => {
					const isLink = entry.type === "gitlink" || entry.type === "symlink";
					return (
						<li key={entry.name}>
							<Button
								size="sm"
								variant="ghost"
								disabled={isLink}
								onClick={() => {
									const next = path ? `${path}/${entry.name}` : entry.name;
									if (entry.type === "tree") onOpenDirectory(next);
									else onOpenFile(next);
								}}
							>
								{entry.name}
								{entry.type === "tree" ? "/" : ""} · {entry.change}
								{isLink ? ` · ${entry.type}` : ""}
							</Button>
						</li>
					);
				})}
			</ul>
			{truncated ? (
				<Text tone="secondary">Only the first 500 entries are shown.</Text>
			) : null}
		</>
	);
}

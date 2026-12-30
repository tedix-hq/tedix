import { absoluteTime, relativeTime } from "@/lib/time";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";

export function OutputArchiveLabel({ item }: { item: OsOutputLibraryItem }) {
	const { archivedAt, archivedByName } = item;
	return (
		<>
			{archivedByName ? `Archived by ${archivedByName}` : "Archived"}
			{archivedAt && (
				<>
					{" · "}
					<time
						dateTime={archivedAt}
						title={`Archived ${absoluteTime(archivedAt)}`}
					>
						{relativeTime(archivedAt)}
					</time>
				</>
			)}
		</>
	);
}

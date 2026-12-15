import { Link } from "@/components/kumo/link";

export const REFRESH_MS = 30_000;
export const LIST_LIMIT = 12;

export function WorkLink({ id, title }: { id: string; title: string }) {
	return (
		<Link variant="record" href={`/work/items/${id}`} className="min-w-0">
			<span className="line-clamp-2 break-words">{title}</span>
		</Link>
	);
}

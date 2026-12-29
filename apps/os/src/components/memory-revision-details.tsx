import { useInfiniteQuery } from "@tanstack/react-query";
import type { MemoryRevisionReceiptSchema } from "@tedix/api-contract/schemas/memory-revision";
import type { TediMemoryAuthorSchema } from "@tedix/api-contract/schemas/tedi-memory";
import { useMemo } from "react";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Author = z.infer<typeof TediMemoryAuthorSchema>;
type Review = z.infer<typeof MemoryRevisionReceiptSchema>["review"];

export function usePersonNames(enabled: boolean): ReadonlyMap<string, string> {
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization?.id;
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organizationId ?? ""),
		enabled: enabled && Boolean(organizationId),
		retry: false,
	});
	useLoadRemainingPages({
		...members,
		hasNextPage: enabled && Boolean(organizationId) && members.hasNextPage,
	});
	return useMemo(() => {
		const names = new Map<string, string>();
		for (const page of members.data?.pages ?? []) {
			for (const member of page.data) {
				const name = member.name?.trim() || member.email;
				if (member.descopeUserId) names.set(member.descopeUserId, name);
				if (member.userId) names.set(member.userId, name);
			}
		}
		return names;
	}, [members.data]);
}

export function authorName(
	author: Author,
	people: ReadonlyMap<string, string>,
) {
	if (author.type === "tedi") return "This tedi";
	if (author.type === "reflection")
		return "This tedi, looking back on finished work";
	return people.get(author.id) ?? "A teammate";
}

export function When({ iso }: { iso: string }) {
	return (
		<time dateTime={iso} title={absoluteTime(iso)}>
			{relativeTime(iso)}
		</time>
	);
}

export function ReviewBadge({ review }: { review: Review | undefined }) {
	if (review === "approved") return <Badge variant="success">Approved</Badge>;
	if (review === "rejected") return <Badge variant="error">Rejected</Badge>;
	if (review === "pending") return <Badge variant="info">To review</Badge>;
	return null;
}

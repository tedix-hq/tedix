import { useQuery } from "@tanstack/react-query";
import {
	membersListQueryOptions,
	operationalContextQueryOptions,
} from "@/lib/query-options/admin";

export function useChatMentionPeople(enabled: boolean) {
	const context = useQuery({ ...operationalContextQueryOptions(), enabled });
	const organizationId = context.data?.organization?.id;
	const members = useQuery({
		...membersListQueryOptions({
			organizationId: organizationId ?? "",
			limit: 100,
			offset: 0,
		}),
		enabled: enabled && Boolean(organizationId),
		retry: false,
	});
	return (members.data?.data ?? [])
		.filter(
			(member) =>
				member.status === "active" &&
				(!member.kind || member.kind === "human") &&
				!member.tediId,
		)
		.flatMap((member) => {
			const id = member.userId ?? member.descopeUserId;
			return id
				? [{ id, name: member.name || member.email, email: member.email }]
				: [];
		});
}

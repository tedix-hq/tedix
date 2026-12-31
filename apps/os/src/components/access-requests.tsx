import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsAccessRequest } from "@tedix/api-contract/schemas/os-collaborators";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { FILE_ROLE_LABEL } from "@/components/share-limit-access";
import { ROLE_LABEL } from "@/components/workspace-share-text";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { refreshUnread } from "@/lib/workspace-unread";

/** What the person wants to do, before the name of the thing. */
const ASKS = {
	view: "open",
	use: "open",
	build: "work in",
	comment: "comment on",
	edit: "edit",
};

/** People asking this person for access, each answered with one click. */
export function AccessRequests({
	requests = [],
}: {
	requests: OsAccessRequest[] | undefined;
}) {
	if (requests.length === 0) return null;
	return (
		<section
			aria-label="Asking you for access"
			className="min-w-0 border-kumo-hairline border-b last:border-b-0"
		>
			<Text as="h3" role="label" weight="semibold" className="px-4 pt-3 pb-1">
				Asking you for access
			</Text>
			<ul className="m-0 list-none p-0">
				{requests.map((request) => (
					<AccessRequestRow key={request.id} request={request} />
				))}
			</ul>
		</section>
	);
}

function AccessRequestRow({ request }: { request: OsAccessRequest }) {
	const queryClient = useQueryClient();
	const answer = useMutation({
		...osQuery.osCollaborators.answerAccess.mutationOptions(),
		onSuccess: (_, { give }) => {
			toast.success(give ? `${who} has access now` : "Request declined");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not answer. Try again.")),
		onSettled: async () => {
			refreshUnread(queryClient);
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.collaborators(),
			});
		},
	});
	const who = sanitizeUntrustedText(
		request.from.name ?? request.from.email ?? "Someone",
	);
	const title = sanitizeUntrustedText(request.title);
	const done = answer.isPending || answer.isSuccess;
	const send = (give: boolean) => {
		if (!done) answer.mutate({ requestId: request.id, give });
	};
	return (
		<li
			id={`access-request-${request.id}`}
			className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
		>
			<div className="grid min-w-0 flex-1 basis-60 gap-0.5">
				<Text as="p" role="control" className="m-0 wrap-anywhere">
					{who} wants to {ASKS[request.role ?? "view"]}{" "}
					<Link href={request.path}>{title}</Link>
				</Text>
				<Text
					as="p"
					role="caption"
					tone="secondary"
					className="m-0 wrap-anywhere"
				>
					{[
						request.from.name ? request.from.email : null,
						request.role === "use" || request.role === "build"
							? `“${ROLE_LABEL[request.role]}”`
							: `“${FILE_ROLE_LABEL[request.role ?? "view"]}”, this one only`,
						relativeTime(request.askedAt),
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
			</div>
			<div className="flex shrink-0 gap-2">
				<Button size="sm" disabled={done} onClick={() => send(true)}>
					Give access
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={done}
					onClick={() => send(false)}
				>
					Decline
				</Button>
			</div>
		</li>
	);
}

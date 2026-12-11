import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { osQuery } from "@/lib/os-query-options";
import { osApi } from "@/lib/api";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { errorMessage } from "@/lib/orpc-error";

type Target = "engineering" | "admin";

/** Staff control on a support diagnosis: files engineering Work or one human question. */
export function SupportEscalate({
	ticketId,
	version,
	escalationWorkItemId,
	interactionId,
}: {
	ticketId: string;
	version: number;
	escalationWorkItemId: string | null;
	interactionId: string | null;
}) {
	const cache = useQueryClient(),
		[reason, setReason] = useState(""),
		[target, setTarget] = useState<Target>("engineering");
	const escalate = useMutation({
		mutationFn: (key: string) =>
			osApi.support.escalate({
				ticketId,
				expectedVersion: version,
				idempotencyKey: key,
				target,
				reason: reason.trim(),
			}),
		onSuccess: () =>
			cache.invalidateQueries({
				queryKey: osQuery.support.key({ type: "query" }),
			}),
	});
	const done = escalate.data;
	const workId = done?.escalationWorkItemId ?? escalationWorkItemId,
		questionId = done?.interactionId ?? interactionId;
	const ready = reason.trim().length > 0 && !/[\r\n]/.test(reason);
	return (
		<div className="grid gap-2">
			{workId ? (
				<Link href={`/work/items/${workId}`}>Engineering Work item</Link>
			) : null}
			{questionId ? (
				<Link href={`/work/interactions/${questionId}`}>
					Question for admin
				</Link>
			) : null}
			<Input
				aria-label="Escalation reason"
				maxLength={500}
				placeholder="Why escalate? One line"
				value={reason}
				onChange={(event) => setReason(event.target.value)}
			/>
			<div className="flex gap-2">
				<Button
					variant="secondary"
					disabled={escalate.isPending}
					onClick={() => setTarget("engineering")}
					aria-pressed={target === "engineering"}
				>
					To engineering
				</Button>
				<Button
					variant="secondary"
					disabled={escalate.isPending}
					onClick={() => setTarget("admin")}
					aria-pressed={target === "admin"}
				>
					To admin
				</Button>
				<Button
					disabled={!ready || escalate.isPending}
					onClick={() =>
						escalate.mutate(`escalate:${ticketId}:${version}:${target}`)
					}
				>
					Escalate
				</Button>
			</div>
			{escalate.isError ? (
				<p role="alert">
					{errorMessage(escalate.error, "The escalation could not be filed.")}
				</p>
			) : null}
		</div>
	);
}

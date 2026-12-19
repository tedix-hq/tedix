import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppRuntimeTrigger } from "@tedix/api-contract/schemas/os-app-runtime";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Collection } from "@/components/kumo/page";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { osApi } from "@/lib/api";
import { isAuthorizationError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

function automaticRunWhen(trigger: AppRuntimeTrigger): string {
	switch (trigger.kind) {
		case "schedule":
			return `On a schedule · next scheduled time ${absoluteTime(nextSkillScheduleFireAt(trigger.cron, new Date()))}`;
		case "webhook":
			return "When a webhook arrives";
		case "interaction":
			return "When someone uses the app";
		case "skill":
			return "When the linked skill finishes";
		case "work":
			return "When Work in the linked project needs attention";
	}
}

export function RegisteredAppSchedule({
	workspaceId,
	gadgetId,
	triggerId,
	name,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId: string;
	name: string;
}) {
	return (
		<div>
			<Text role="label">
				The agent registered a schedule for {name}. It starts off until you turn
				it on.
			</Text>
			<WorkspaceAppTriggers
				workspaceId={workspaceId}
				gadgetId={gadgetId}
				triggerId={triggerId}
			/>
		</div>
	);
}

export function WorkspaceAppTriggers({
	workspaceId,
	gadgetId,
	triggerId,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId?: string;
}) {
	const input = { workspaceId, gadgetId };
	const query = useQuery({
		...osQuery.osAppRuntime.listTriggers.queryOptions({ input }),
		retry: false,
	});
	const client = useQueryClient();
	const toggle = useMutation({
		mutationFn: (choice: { triggerId: string; enabled: boolean }) =>
			osApi.osAppRuntime.setTriggerEnabled({ ...input, ...choice }),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.osAppRuntime.listTriggers.key(),
			}),
	});
	const items = query.data?.items.filter(
		(item) => !triggerId || item.trigger.id === triggerId,
	);
	if (!triggerId && isAuthorizationError(query.error))
		return (
			<section aria-label="Automatic runs" className="grid gap-3">
				<SectionEyebrow title="Automatic runs" />
				<Text as="p" role="body" tone="secondary" className="m-0">
					Automatic runs and webhook addresses are for builders only. Ask a
					builder of this workspace if you need one.
				</Text>
			</section>
		);
	if (!items?.length) return null;
	return (
		<section aria-label="Automatic runs" className="grid gap-3">
			<SectionEyebrow title="Automatic runs" count={items.length} />
			<Collection aria-label="Automatic runs for this app">
				{items.map(({ trigger, enabled, lastRunAt }, index) => (
					<WorkspaceListRow
						key={trigger.id}
						className="items-center justify-between gap-3"
					>
						<div className="min-w-0 flex-1">
							<Text as="p" role="body" className="m-0">
								{automaticRunWhen(trigger)}
							</Text>
							<Text as="p" role="label" tone="secondary" className="m-0">
								{lastRunAt ? (
									<time dateTime={lastRunAt} title={absoluteTime(lastRunAt)}>
										Last ran {relativeTime(lastRunAt)}
									</time>
								) : (
									"Has not run yet"
								)}
							</Text>
							{trigger.kind === "webhook" ? (
								<WebhookAddress
									workspaceId={workspaceId}
									gadgetId={gadgetId}
									triggerId={trigger.id}
								/>
							) : null}
							{trigger.kind === "schedule" && !enabled ? (
								<Text as="p" role="label" tone="secondary" className="m-0">
									Off until you turn it on.
								</Text>
							) : null}
						</div>
						<Switch
							aria-label={`Automatic run ${index + 1}: ${automaticRunWhen(trigger)}`}
							checked={enabled}
							disabled={toggle.isPending}
							onCheckedChange={(checked) =>
								toggle.mutate({ triggerId: trigger.id, enabled: checked })
							}
						/>
					</WorkspaceListRow>
				))}
			</Collection>
			{toggle.isError ? (
				<Alert
					variant="destructive"
					description="The automatic run could not be changed. Refresh and try again."
				/>
			) : null}
		</section>
	);
}

/** The address a webhook sender posts to, and the secret that signs the request. */
function WebhookAddress({
	workspaceId,
	gadgetId,
	triggerId,
}: {
	workspaceId: string;
	gadgetId: string;
	triggerId: string;
}) {
	const [revealed, setRevealed] = useState(false);
	const webhook = useQuery({
		...osQuery.osAppRuntime.triggerWebhook.queryOptions({
			input: { workspaceId, gadgetId, triggerId },
		}),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	if (webhook.isError)
		return (
			<Text as="p" role="label" tone="error" className="m-0">
				{isAuthorizationError(webhook.error)
					? "The webhook address is for builders only."
					: "The webhook address could not be loaded."}
			</Text>
		);
	if (!webhook.data) return null;
	return (
		<div className="mt-2 grid gap-2" data-webhook-address={triggerId}>
			<Text as="p" role="label" className="m-0">
				Webhook address
			</Text>
			<ClipboardText
				text={webhook.data.url}
				size="sm"
				aria-label="Webhook address"
			/>
			{revealed ? (
				<>
					<SensitiveInput
						size="sm"
						readOnly
						aria-label="Signing secret"
						value={webhook.data.secret}
					/>
					<Text as="p" role="label" tone="secondary" className="m-0">
						Sign <code>{"<timestamp>.<raw body>"}</code> with HMAC-SHA256 and
						this secret, as hex. Send the Unix-seconds timestamp in{" "}
						<code>X-Tedix-Timestamp</code> and the result in{" "}
						<code>X-Tedix-Signature: sha256=&lt;hex&gt;</code>. Renaming the
						trigger changes the secret, so update the sender after a rename.
					</Text>
				</>
			) : (
				<div>
					<Button size="sm" variant="outline" onClick={() => setRevealed(true)}>
						Reveal signing secret
					</Button>
				</div>
			)}
		</div>
	);
}

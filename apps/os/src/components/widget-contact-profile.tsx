import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { EmbeddedContactCompany } from "@tedix/api-contract/schemas/embedded-contact";
import { evaluateEmbeddedWidgetAccess } from "@tedix/api-contract/schemas/embedded-widget-access";
import { osQuery } from "@/lib/os-query-options";
import { appAnalyticsRange } from "@/lib/query-options/apps";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@/components/kumo/dialog";
import { SectionTitle } from "@/components/kumo/page";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	widgetBusinessLabel,
	widgetContactTime,
	widgetPersonLabel,
} from "@/components/widget-contact-labels";

export type WidgetContactSelection = {
	installationId: string;
	hostUserId?: string;
};

function attributeLabel(key: string) {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim()
		.replace(/\bid\b/gi, "ID");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export function WidgetContactProfile({
	profile,
	policy,
	onClose,
	onAudience,
	onViewPeople,
}: {
	profile: WidgetContactSelection | null;
	policy: Parameters<typeof evaluateEmbeddedWidgetAccess>[0] | undefined;
	onClose: () => void;
	onAudience: (installationId: string) => void;
	onViewPeople: (company: EmbeddedContactCompany) => void;
}) {
	const [range] = useState(appAnalyticsRange);
	const detail = useQuery({
		...osQuery.tedis.getWidgetContact.queryOptions({
			input: {
				installationId:
					profile?.installationId ?? "00000000-0000-4000-8000-000000000000",
				hostUserId: profile?.hostUserId,
			},
		}),
		enabled: profile !== null,
	});
	const history = useQuery({
		...osQuery.analytics.getEmbeddedProviderActivity.queryOptions({
			input: {
				...range,
				limit: 50,
				installationId: profile?.installationId,
				hostUserId: profile?.hostUserId,
			},
		}),
		enabled: profile !== null,
	});
	const company = detail.data?.company;
	const person = detail.data?.user;
	const decision =
		person && policy
			? evaluateEmbeddedWidgetAccess(policy, person.hostUserId)
			: undefined;

	return (
		<Dialog
			open={profile !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>
						{person
							? widgetPersonLabel(person)
							: company
								? widgetBusinessLabel(company)
								: "Customer profile"}
					</DialogTitle>
					<DialogDescription>
						{profile?.hostUserId
							? "Contact details supplied by your application."
							: "Company details supplied by your application."}
					</DialogDescription>
				</DialogHeader>
				{detail.isPending && <ListSkeleton rows={4} rowClassName="h-5" />}
				{detail.isError && (
					<LoadError
						title="This profile could not be loaded."
						error={detail.error}
						onRetry={() => {
							void detail.refetch();
						}}
						retrying={detail.isFetching}
					/>
				)}
				{company && (
					<>
						<section className="grid gap-2" aria-label="Profile details">
							{person && (
								<>
									<p>Name: {person.name || "Not supplied"}</p>
									<p>Email: {person.email || "Not supplied"}</p>
									<p>User ID: {person.hostUserId}</p>
									<p>
										Role:{" "}
										{person.role ? attributeLabel(person.role) : "Not supplied"}
									</p>
								</>
							)}
							<p>Company: {widgetBusinessLabel(company)}</p>
							<p>Company ID: {company.externalTenantId}</p>
							<p>
								First seen:{" "}
								{widgetContactTime(person?.firstSeenAt ?? company.firstSeenAt)}
							</p>
							<p>
								Last seen:{" "}
								{widgetContactTime(person?.lastSeenAt ?? company.lastSeenAt)}
							</p>
							<p>
								Access:{" "}
								{decision
									? decision.allowed
										? "Allowed"
										: "Not allowed"
									: policy
										? policy.status === "active" && policy.policy.enabled
											? "On"
											: "Off"
										: "Unavailable"}
							</p>
							{Object.entries((person ?? company).customAttributes).map(
								([key, value]) => (
									<p key={key}>
										{attributeLabel(key)}:{" "}
										{typeof value === "boolean"
											? value
												? "Yes"
												: "No"
											: String(value)}
									</p>
								),
							)}
							<div className="flex flex-wrap gap-2">
								<Button
									onClick={() => {
										if (profile) onAudience(profile.installationId);
										onClose();
									}}
								>
									Choose who can use the assistant
								</Button>
								{!person && (
									<Button
										variant="secondary"
										onClick={() => {
											onViewPeople(company);
											onClose();
										}}
									>
										View people
									</Button>
								)}
							</div>
						</section>
						<section
							className="grid gap-2"
							aria-label="Recent profile activity"
						>
							<SectionTitle>Activity in the last 30 days</SectionTitle>
							{history.isPending && (
								<ListSkeleton rows={3} rowClassName="h-5" />
							)}
							{history.isError && (
								<p>
									Activity is unavailable. Profile details are still available.
								</p>
							)}
							{history.data && history.data.recent.length === 0 && (
								<p>No recent activity.</p>
							)}
							{history.data?.recent.map((event) => (
								<p key={event.id}>
									{event.eventType === "embedded_session_started"
										? "Widget session started"
										: event.eventType.replaceAll("_", " ")}{" "}
									· {widgetContactTime(event.createdAt)}
								</p>
							))}
						</section>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

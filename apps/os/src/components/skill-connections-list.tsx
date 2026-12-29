import { Link as RouterLink } from "@tanstack/react-router";
import { isLocalSession } from "@/lib/local-inference";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	type InstalledAppStatus,
	type SkillConnection,
	type SkillConnectionStatus,
	deriveSkillConnections,
} from "@/lib/skill-connections";

const STATUS: Record<
	SkillConnectionStatus,
	{ label: string; variant: "success" | "warning" | "outline"; help?: string }
> = {
	ready: { label: "Ready", variant: "success" },
	setup_needed: {
		label: "Needs setup",
		variant: "warning",
		help: "Finish setting up this app, or runs that call it will fail.",
	},
	plan_upgrade: {
		label: "Needs a plan upgrade",
		variant: "warning",
		help: "This app is not included in the current plan.",
	},
	built_in: { label: "Built in", variant: "outline" },
	no_app: {
		label: "No app found",
		variant: "warning",
		help: "No installed app matches this connection. Install or connect the app, then save the skill again.",
	},
	unknown: { label: "Not checked", variant: "outline" },
};

type InstalledRead = {
	data?: readonly InstalledAppStatus[];
	isPending: boolean;
	isError: boolean;
	isFetching: boolean;
	refetch: () => Promise<unknown>;
};

export function SkillConnectionsList({
	skill,
	installed,
}: {
	skill: SkillEntry;
	installed: InstalledRead;
}) {
	const connections = useMemo(
		() => deriveSkillConnections(skill, installed.data),
		[skill, installed.data],
	);
	if (connections.length === 0)
		return (
			<Text role="body" tone="secondary" className="m-0">
				{skill.files?.["scripts/workflow.ts"]
					? "This skill calls no connected apps."
					: "This skill names no connections. A tedi following its instructions uses the apps that tedi may use."}
			</Text>
		);
	const technical = connections.flatMap((connection) => [
		`${connection.namespace}${connection.appId ? ` · app ${connection.appId}` : ""}`,
		...connection.tools.map((tool) => tool.call),
	]);
	return (
		<div className="grid min-w-0 gap-2">
			{installed.isError ? (
				<div
					role="status"
					className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
				>
					<Text as="span" role="label" tone="secondary">
						Could not check whether these connections are ready.
					</Text>
					<Button
						variant="outline"
						size="sm"
						disabled={installed.isFetching}
						onClick={() => void installed.refetch()}
					>
						{installed.isFetching ? "Trying again…" : "Try again"}
					</Button>
				</div>
			) : null}
			<Collection aria-label="Connections">
				{connections.map((connection) => (
					<ConnectionRow
						key={connection.namespace}
						connection={connection}
						checking={installed.isPending}
					/>
				))}
			</Collection>
			<Collapsible>
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<ul className="m-0 grid min-w-0 list-none gap-0.5 px-2 pt-1 pb-2">
						{technical.map((line) => (
							<li key={line}>
								<Text
									role="label"
									tone="mono-secondary"
									className="m-0 wrap-anywhere"
								>
									{line}
								</Text>
							</li>
						))}
					</ul>
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

function ConnectionRow({
	connection,
	checking,
}: {
	connection: SkillConnection;
	checking: boolean;
}) {
	const status =
		connection.status === "plan_upgrade" && isLocalSession()
			? {
					label: "Unavailable",
					variant: "warning" as const,
					help: "This app is unavailable in this workspace.",
				}
			: STATUS[connection.status];
	const pending = checking && connection.status === "unknown";
	return (
		<li
			data-skill-connection={connection.status}
			className="grid min-w-0 gap-1 px-4 py-3"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-2">
				<Text as="strong" role="body" className="wrap-anywhere">
					{connection.label}
				</Text>
				<Badge variant={pending ? "outline" : status.variant}>
					{pending ? "Checking…" : status.label}
				</Badge>
				{connection.appId ? (
					<Button
						variant="ghost"
						size="sm"
						className="ml-auto"
						render={
							<RouterLink
								to="/apps/$appId"
								params={{ appId: connection.appId }}
							/>
						}
					>
						Open app
					</Button>
				) : null}
			</span>
			<Text
				as="span"
				role="body"
				tone="secondary"
				className="min-w-0 wrap-anywhere"
			>
				{connection.tools.length > 0
					? `Uses: ${connection.tools.map((tool) => tool.label).join(", ")}`
					: "May use any of its tools."}
			</Text>
			{status.help && !pending ? (
				<Text as="span" role="label" tone="warning">
					{status.help}
				</Text>
			) : null}
		</li>
	);
}

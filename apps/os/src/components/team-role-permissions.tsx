/**
 * Team › Roles
 *
 * Static roles and permissions reference content:
 *
 *  - `RolePermissionsMatrix` renders the CANONICAL model from
 *    `@tedix/auth/rbac-definitions` — the same `ROLE_PERMISSION_GRANTS`
 *    every API guard evaluates.
 *  - `CapabilityScopeReference` renders `CAPABILITY_SCOPE_METADATA` from
 *    `@tedix/mcp-shared`, which lives beside the `CAPABILITY_SCOPES` the MCP
 *    edge enforces, so the page cannot drift from the real model.
 *
 */

import type { MemberRole } from "@tedix/api-contract/schemas/organization";
import { describeRolePermissions } from "@tedix/auth/rbac";
import {
	ASSIGNABLE_ROLES,
	PERMISSION_GROUPS,
	type PermissionGroup,
	ROLE_METADATA,
} from "@tedix/auth/rbac-definitions";
import {
	CAPABILITY_SCOPE_METADATA,
	CAPABILITY_SCOPES,
} from "@tedix/mcp-shared/auth/scopes";
import { CaretDown } from "@phosphor-icons/react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { roleDescription } from "./team-member-cells";
import { isLocalSession } from "@/lib/local-inference";

const GROUP_LABELS: Record<PermissionGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	os: "Workspaces",
	team: "Organization",
	billing: "Billing",
	platform: "Platform",
};

const ROLE_BADGE_VARIANTS: Record<
	MemberRole,
	{ variant: BadgeVariant; className?: string }
> = {
	owner: { variant: "primary" },
	admin: { variant: "secondary" },
	member: { variant: "outline" },
	viewer: { variant: "secondary", className: "bg-transparent" },
};

/** Human labels for everything a role actually grants, in render order. */

function PermissionBadges({
	role,
	expandable = false,
}: {
	role: MemberRole;
	expandable?: boolean;
}) {
	const described = describeRolePermissions(role);
	if (described.length === 0) {
		return (
			<Text role="label" tone="secondary">
				This role has no permissions.
			</Text>
		);
	}
	return (
		<div className="space-y-2">
			{PERMISSION_GROUPS.map((group) => {
				if (group === "billing" && isLocalSession()) return null;
				const inGroup = described.filter((entry) => entry.group === group);
				if (inGroup.length === 0) return null;
				const badges = (
					<div className="flex flex-wrap gap-2">
						{inGroup.map((entry) => (
							<Badge
								key={entry.permission}
								title={entry.description}
								variant="outline"
							>
								{entry.label}
							</Badge>
						))}
					</div>
				);
				return expandable ? (
					<Collapsible key={group}>
						<CollapsibleTrigger
							className="min-h-11 w-full justify-between"
							aria-label={`${ROLE_METADATA[role].label}: ${GROUP_LABELS[group]} permissions`}
						>
							{GROUP_LABELS[group]} ({inGroup.length})
							<CaretDown aria-hidden className="size-4" />
						</CollapsibleTrigger>
						<CollapsibleContent>
							<div className="py-2">{badges}</div>
						</CollapsibleContent>
					</Collapsible>
				) : (
					<div key={group}>
						<Text
							className="mb-1"
							role="caption"
							tone="secondary"
							weight="medium"
						>
							{GROUP_LABELS[group]}
						</Text>
						{badges}
					</div>
				);
			})}
		</div>
	);
}

export function RolePermissionsMatrix() {
	return (
		<>
			<div className="max-lg:hidden">
				<Table
					className="min-w-[640px]"
					scrollLabel="What each role can do"
					aria-label="What each role can do"
				>
					<TableHeader>
						<TableRow>
							<TableHead sticky="left" className="min-w-40">
								Role
							</TableHead>
							<TableHead className="min-w-36">Responsibility</TableHead>
							<TableHead className="min-w-80">What they can do</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{ASSIGNABLE_ROLES.map((role) => {
							const details = ROLE_METADATA[role];
							return (
								<TableRow key={role}>
									<TableCell
										sticky="left"
										className="whitespace-normal align-top"
									>
										<div className="space-y-2">
											<Badge
												variant={ROLE_BADGE_VARIANTS[role].variant}
												className={ROLE_BADGE_VARIANTS[role].className}
											>
												{details.label}
											</Badge>
											<Text
												className="max-w-64 leading-relaxed"
												role="label"
												tone="secondary"
											>
												{roleDescription(role)}
											</Text>
										</div>
									</TableCell>
									<TableCell className="max-w-64 whitespace-normal align-top text-kumo-default">
										{details.responsibility}
									</TableCell>
									<TableCell className="whitespace-normal align-top">
										<div className="max-w-xl">
											<PermissionBadges role={role} />
										</div>
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</div>
			<div className="grid gap-4 lg:hidden" aria-label="What each role can do">
				{ASSIGNABLE_ROLES.map((role) => {
					const details = ROLE_METADATA[role];
					return (
						<Surface
							key={role}
							render={<section />}
							aria-label={`${details.label} role`}
							className="grid min-w-0 gap-3 p-4"
						>
							<Badge
								variant={ROLE_BADGE_VARIANTS[role].variant}
								className={ROLE_BADGE_VARIANTS[role].className}
							>
								{details.label}
							</Badge>
							<Text tone="secondary">{roleDescription(role)}</Text>
							<Text weight="medium">{details.responsibility}</Text>
							<PermissionBadges role={role} expandable />
						</Surface>
					);
				})}
			</div>
		</>
	);
}

export function CapabilityScopeReference() {
	const scopes = CAPABILITY_SCOPES.filter(
		(scope) => !isLocalSession() || scope !== "mcp:billing.read",
	);
	return (
		<>
			<div className="max-lg:hidden">
				<Table
					scrollLabel="Access for connected apps and agents"
					aria-label="Access for connected apps and agents"
				>
					<TableHeader>
						<TableRow>
							<TableHead sticky="left" className="min-w-56">
								Access
							</TableHead>
							<TableHead>What it allows</TableHead>
							<TableHead className="min-w-32">Who can have it</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{scopes.map((scope) => {
							const meta = CAPABILITY_SCOPE_METADATA[scope];
							return (
								<TableRow key={scope}>
									<TableCell
										sticky="left"
										className="whitespace-nowrap align-top"
									>
										<Text weight="medium">{meta.label}</Text>
									</TableCell>
									<TableCell className="whitespace-nowrap align-top text-kumo-default">
										{meta.description}
									</TableCell>
									<TableCell className="align-top">
										<Badge variant={meta.humanOnly ? "secondary" : "outline"}>
											{meta.humanOnly ? "People only" : "People and tedis"}
										</Badge>
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</div>
			<div
				className="grid gap-4 lg:hidden"
				aria-label="Access for connected apps and agents"
			>
				{scopes.map((scope) => {
					const meta = CAPABILITY_SCOPE_METADATA[scope];
					return (
						<Surface
							key={scope}
							render={<section />}
							aria-label={meta.label}
							className="grid min-w-0 gap-2 p-4"
						>
							<Text weight="medium">{meta.label}</Text>
							<Text className="break-words">{meta.description}</Text>
							<Badge variant={meta.humanOnly ? "secondary" : "outline"}>
								{meta.humanOnly ? "People only" : "People and tedis"}
							</Badge>
						</Surface>
					);
				})}
			</div>
			<AccessKeyNames
				entries={scopes.map((scope) => ({
					name: scope,
					label: CAPABILITY_SCOPE_METADATA[scope].label,
				}))}
			/>
		</>
	);
}

/** The exact names developers use for each kind of access, closed by default. */
export function AccessKeyNames({
	entries,
}: {
	entries: ReadonlyArray<{ name: string; label: string }>;
}) {
	return (
		<Collapsible className="mt-3">
			<CollapsibleDefaultTrigger>
				Advanced: names for developers
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<dl className="m-0 grid gap-x-6 gap-y-2 pt-2 sm:grid-cols-2">
					{entries.map(({ name, label }) => (
						<div key={name} className="min-w-0">
							<dt className="type-tedix-label text-kumo-subtle">{label}</dt>
							<dd className="m-0">
								<Text as="code" role="label" className="break-all">
									{name}
								</Text>
							</dd>
						</div>
					))}
				</dl>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

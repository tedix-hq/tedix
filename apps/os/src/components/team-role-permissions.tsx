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
	type Permission,
	type PermissionGroup,
	ROLE_METADATA,
	ROLE_PERMISSION_GRANTS,
} from "@tedix/auth/rbac-definitions";
import {
	CAPABILITY_SCOPE_METADATA,
	CAPABILITY_SCOPES,
} from "@tedix/mcp-shared/auth/scopes";
import { Check, Minus } from "@phosphor-icons/react";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { SegmentedControl } from "@/components/kumo/segmented-control";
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
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { roleDescription } from "./team-member-cells";
import { isLocalSession } from "@/lib/local-inference";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const GROUP_LABELS: Record<PermissionGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	os: "Workspaces",
	team: "Organization",
	billing: "Billing",
	platform: "Platform",
};

/** Every permission a role in an organization can have, by group. */
function permissionGroups() {
	const granted = new Map(
		ASSIGNABLE_ROLES.flatMap((role) =>
			describeRolePermissions(role).map(
				(entry) => [entry.permission, entry] as const,
			),
		),
	);
	return PERMISSION_GROUPS.flatMap((group) => {
		if (group === "billing" && isLocalSession()) return [];
		const entries = [...granted.values()].filter(
			(entry) => entry.group === group,
		);
		return entries.length ? [{ group, entries }] : [];
	});
}

function Allowed({ allowed }: { allowed: boolean }) {
	const Icon = allowed ? Check : Minus;
	return (
		<>
			<Icon
				aria-hidden
				className={allowed ? "text-kumo-success" : "text-kumo-subtle"}
				size={16}
				weight={allowed ? "bold" : "regular"}
			/>
			<span className="sr-only">{allowed ? "Yes" : "No"}</span>
		</>
	);
}

/**
 * The roles side by side, one permission per row. A phone shows one role at a
 * time, starting with the reader's own.
 */
export function RolePermissionsMatrix() {
	const ownRole = useOsOperationalContext().data?.authority.role;
	const own = ASSIGNABLE_ROLES.find((role) => role === ownRole);
	const [chosen, setChosen] = useState<MemberRole>();
	const shown = chosen ?? own ?? "member";
	const groups = permissionGroups();
	const can = (role: MemberRole, permission: Permission) =>
		ROLE_PERMISSION_GRANTS[role].includes(permission);
	return (
		<>
			<div className="max-lg:hidden">
				<Table
					className="table-fixed"
					scrollLabel="What each role can do"
					aria-label="What each role can do"
				>
					<TableHeader>
						<TableRow>
							<TableHead className="w-2/5">Permission</TableHead>
							{ASSIGNABLE_ROLES.map((role) => (
								<TableHead
									key={role}
									className="whitespace-normal py-2 align-top"
								>
									<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
										<Text as="span" weight="semibold">
											{ROLE_METADATA[role].label}
										</Text>
										{role === own ? (
											<Badge variant="secondary">Your role</Badge>
										) : null}
									</span>
									<Text
										as="span"
										className="font-normal"
										role="label"
										tone="secondary"
									>
										{ROLE_METADATA[role].responsibility}
									</Text>
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					{groups.map(({ group, entries }) => (
						<TableBody key={group}>
							<TableRow>
								<TableHead
									scope="rowgroup"
									colSpan={ASSIGNABLE_ROLES.length + 1}
								>
									<Text as="span" role="label" weight="semibold">
										{GROUP_LABELS[group]}
									</Text>
								</TableHead>
							</TableRow>
							{entries.map((entry) => (
								<TableRow key={entry.permission}>
									<TableHead scope="row" className="whitespace-normal py-2">
										<Text as="span" className="block" weight="medium">
											{entry.label}
										</Text>
										<Text
											as="span"
											className="block font-normal"
											role="label"
											tone="secondary"
										>
											{entry.description}
										</Text>
									</TableHead>
									{ASSIGNABLE_ROLES.map((role) => (
										<TableCell key={role}>
											<Allowed allowed={can(role, entry.permission)} />
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					))}
				</Table>
			</div>
			<div className="grid min-w-0 gap-4 lg:hidden">
				<SegmentedControl
					ariaLabel="Choose a role"
					fill
					value={shown}
					onValueChange={setChosen}
					options={ASSIGNABLE_ROLES.map((role) => ({
						value: role,
						label: ROLE_METADATA[role].label,
					}))}
				/>
				<section
					aria-label={`${ROLE_METADATA[shown].label} role`}
					className="grid min-w-0 gap-4"
				>
					<div className="grid justify-items-start gap-1">
						{shown === own ? (
							<Badge variant="secondary">Your role</Badge>
						) : null}
						<Text tone="secondary">{roleDescription(shown)}</Text>
					</div>
					{groups.map(({ group, entries }) => (
						<div key={group} className="grid gap-2">
							<Text as="h3" role="label" weight="semibold">
								{GROUP_LABELS[group]}
							</Text>
							<ul className="m-0 grid list-none gap-2 p-0">
								{entries.map((entry) => {
									const allowed = can(shown, entry.permission);
									return (
										<li
											key={entry.permission}
											className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2"
										>
											<span className="pt-1">
												<Allowed allowed={allowed} />
											</span>
											<span>
												<Text
													as="span"
													className="block"
													tone={allowed ? "default" : "secondary"}
													weight="medium"
												>
													{entry.label}
												</Text>
												<Text
													as="span"
													className="block"
													role="label"
													tone="secondary"
												>
													{entry.description}
												</Text>
											</span>
										</li>
									);
								})}
							</ul>
						</div>
					))}
				</section>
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

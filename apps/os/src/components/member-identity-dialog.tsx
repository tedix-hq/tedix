import { Pagination } from "@/components/kumo/pagination";
import { Text } from "@/components/kumo/text";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Member } from "@tedix/api-contract/schemas/organization";
import { isAgentMemberKind } from "@tedix/api-contract/schemas/browser-agent-seat";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	MEMBERS_PAGE_SIZE,
	membersListQueryOptions,
} from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";

const identityLabels = {
	human: "Person",
	external_agent: "External agent",
	browser_agent: "Browser agent seat",
} as const;

export function memberIdentityLabel(member: Member): string {
	const name = member.name || member.email;
	return isAgentMemberKind(member.kind)
		? `${name} · ${member.representedUserName ? `agent for ${member.representedUserName}` : "external agent"}`
		: name;
}

export function MemberIdentityDialog({
	member,
	onClose,
}: {
	member: Member;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [kind, setKind] = useState(member.kind ?? "human");
	const [displayName, setDisplayName] = useState(member.name ?? "");
	const [representedUserId, setRepresentedUserId] = useState(
		member.representedUserId ?? "",
	);
	const [representedName, setRepresentedName] = useState(
		member.representedUserName ?? "",
	);
	const [avatarUrl, setAvatarUrl] = useState(
		isAgentMemberKind(member.kind) ? (member.avatarUrl ?? "") : "",
	);
	const avatarUrlValid =
		avatarUrl.trim() === "" || /^https?:\/\/\S+$/.test(avatarUrl.trim());
	const identityChanged =
		kind !== (member.kind ?? "human") ||
		(isAgentMemberKind(kind) &&
			(displayName !== (member.name ?? "") ||
				representedUserId !== (member.representedUserId ?? "") ||
				avatarUrl.trim() !== (member.avatarUrl ?? "").trim()));
	const [page, setPage] = useState(0);
	const people = useQuery(
		membersListQueryOptions({
			organizationId: member.organizationId,
			limit: MEMBERS_PAGE_SIZE,
			offset: page * MEMBERS_PAGE_SIZE,
		}),
	);
	const save = useMutation({
		mutationFn: () =>
			osApi.members.setMemberIdentity({
				organizationId: member.organizationId,
				memberId: member.id,
				identity: isAgentMemberKind(kind)
					? {
							kind,
							displayName,
							representedUserId,
							avatarUrl: avatarUrl.trim() || null,
						}
					: { kind },
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.members() });
			onClose();
		},
	});
	const suspend = useMutation({
		mutationFn: () =>
			osApi.members.suspendAgentSeat({
				organizationId: member.organizationId,
				memberId: member.id,
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.members() });
			onClose();
		},
	});
	const error = save.error ?? suspend.error;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !save.isPending && !suspend.isPending) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit member identity</DialogTitle>
					<DialogDescription>
						Choose how this account is used on your team.
					</DialogDescription>
				</DialogHeader>
				<ul className="type-tedix-body flex flex-col gap-2">
					<li>
						<strong>Person:</strong> A teammate who signs in for themselves.
					</li>
					<li>
						<strong>External agent:</strong> Shows which teammate an agent works
						for without changing the account’s access.
					</li>
					<li>
						<strong>Browser agent seat:</strong> Lets an agent use its own login
						with Member or Viewer access. It cannot approve actions or manage
						the team.
					</li>
				</ul>
				<Select
					value={kind}
					onValueChange={(value) => {
						if (
							value === "human" ||
							value === "external_agent" ||
							value === "browser_agent"
						)
							setKind(value);
					}}
				>
					<SelectTrigger aria-label="Account type">
						<SelectValue>{identityLabels[kind]}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="human">{identityLabels.human}</SelectItem>
						<SelectItem value="external_agent">
							{identityLabels.external_agent}
						</SelectItem>
						<SelectItem value="browser_agent">
							{identityLabels.browser_agent}
						</SelectItem>
					</SelectContent>
				</Select>
				{isAgentMemberKind(kind) ? (
					<>
						<Input
							aria-label="Agent name"
							placeholder="Agent name"
							value={displayName}
							maxLength={100}
							onChange={(event) => setDisplayName(event.target.value)}
						/>
						<Select
							value={representedUserId}
							onValueChange={(value) => {
								if (value) {
									setRepresentedUserId(value);
									const person = people.data?.data.find(
										(person) => person.userId === value,
									);
									setRepresentedName(
										person?.name || person?.email || "Selected person",
									);
								}
							}}
						>
							<SelectTrigger aria-label="Person represented">
								<SelectValue placeholder="Choose the person represented">
									{representedName || undefined}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{(people.data?.data ?? [])
									.filter(
										(person) =>
											person.id !== member.id &&
											person.status === "active" &&
											!isAgentMemberKind(person.kind) &&
											person.userId,
									)
									.map((person) => (
										<SelectItem key={person.id} value={person.userId!}>
											{person.name || person.email}
										</SelectItem>
									))}
							</SelectContent>
						</Select>
						{people.isError ? (
							<div role="alert" className="flex items-center gap-2">
								<Text role="label" tone="error">
									The people list could not be loaded.
								</Text>
								<Button
									size="sm"
									variant="secondary"
									disabled={people.isFetching}
									onClick={() => void people.refetch()}
								>
									Try again
								</Button>
							</div>
						) : null}
						<Input
							aria-label="Agent avatar URL"
							aria-invalid={!avatarUrlValid}
							placeholder="Agent avatar URL (optional)"
							type="url"
							value={avatarUrl}
							maxLength={2048}
							onChange={(event) => setAvatarUrl(event.target.value)}
						/>
						{people.data && people.data.pagination.total > MEMBERS_PAGE_SIZE ? (
							<Pagination
								page={page + 1}
								perPage={MEMBERS_PAGE_SIZE}
								totalCount={people.data.pagination.total}
								setPage={(next) => setPage(next - 1)}
							>
								<Pagination.Controls controls="simple" />
							</Pagination>
						) : null}
					</>
				) : null}
				{error ? (
					<div role="alert">
						<Text role="label" tone="error">
							{errorMessage(error, "Identity could not be saved. Try again.")}
						</Text>
					</div>
				) : null}
				<DialogFooter>
					{member.kind === "browser_agent" && member.status === "active" ? (
						<Button
							variant="destructive"
							disabled={save.isPending || suspend.isPending}
							onClick={() => suspend.mutate()}
						>
							Suspend agent
						</Button>
					) : null}
					<Button
						variant="secondary"
						disabled={save.isPending || suspend.isPending}
						onClick={onClose}
					>
						Cancel
					</Button>
					<Button
						disabled={
							save.isPending ||
							suspend.isPending ||
							!identityChanged ||
							(isAgentMemberKind(kind) &&
								(!displayName.trim() || !representedUserId || !avatarUrlValid))
						}
						onClick={() => save.mutate()}
					>
						Save identity
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

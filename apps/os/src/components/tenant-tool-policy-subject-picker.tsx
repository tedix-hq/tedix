import { useQuery } from "@tanstack/react-query";
import {
	accountCheckChoices,
	AccountCheckDetails,
} from "@/components/account-check-display";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Label } from "@/components/kumo/label";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { MachineInventoryPicker } from "@/components/machine-inventory-picker";

/** Account checks, machine verifications and active machine sessions a rule can be reviewed for. */
export function useTenantToolPolicySubjects() {
	const profiles = useQuery(
		osQuery.mcpGovernance.listProviderIdentityProfiles.queryOptions(),
	);
	const machineProofs = useQuery(
		osQuery.mcpGovernance.listMachineProviderProbes.queryOptions(),
	);
	const machineInventory = useQuery(
		osQuery.mcpGovernance.listMachinePolicyInventory.queryOptions(),
	);
	return { profiles, machineProofs, machineInventory };
}

/** Chooses who a tool rule is reviewed for: a person's account check, a machine verification, or an agent session. */
export function TenantToolPolicySubjectPicker({
	subjectQueries,
	apps,
	nativeRule,
	setNativeRule,
	nativeSelection,
	setNativeSelection,
	profileId,
	setProfileId,
	machineProofId,
	setMachineProofId,
	machineScope,
	setMachineScope,
	setMachineConfirmationId,
	setRootAppId,
	setMountedToolId,
	onChange,
}: {
	subjectQueries: ReturnType<typeof useTenantToolPolicySubjects>;
	apps: readonly { id: string; name: string }[];
	nativeRule: boolean;
	setNativeRule: (native: boolean) => void;
	nativeSelection: string;
	setNativeSelection: (selection: string) => void;
	profileId: string;
	setProfileId: (id: string) => void;
	machineProofId: string;
	setMachineProofId: (id: string) => void;
	machineScope: "session" | "principal";
	setMachineScope: (scope: "session" | "principal") => void;
	setMachineConfirmationId: (id: string) => void;
	setRootAppId: (id: string) => void;
	setMountedToolId: (id: string) => void;
	/** Called after any choice changes, so a stale review is discarded. */
	onChange: () => void;
}) {
	const { profiles, machineProofs, machineInventory } = subjectQueries;
	const choices = accountCheckChoices(profiles.data?.items ?? [], apps).filter(
		({ item }) => !item.revokedAt,
	);
	const selectedCheck = choices.find(({ item }) => item.id === profileId);
	return (
		<>
			{!nativeRule ? (
				<>
					<Label>Account check</Label>
					{profiles.isError ? (
						<LoadError
							title="Could not load account checks"
							error={profiles.error}
							onRetry={() => void profiles.refetch()}
							retrying={profiles.isFetching}
						/>
					) : null}
					<Select
						value={profileId || "none"}
						onValueChange={(next) => {
							const selected = next === "none" ? "" : (next ?? "");
							setProfileId(selected);
							setMachineProofId("");
							const profile = profiles.data?.items.find(
								(item) => item.id === selected,
							);
							if (profile) {
								setRootAppId(profile.mount.rootAppId);
								setMountedToolId(profile.mount.mountedToolId);
							}
							onChange();
						}}
					>
						<SelectTrigger aria-label="Account check">
							<SelectValue>
								{profileId
									? (selectedCheck?.label ??
										"Selected account check unavailable")
									: "Choose an account check"}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">Choose an account check</SelectItem>
							{choices.map(({ item, label }) => (
								<SelectItem key={item.id} value={item.id}>
									{label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{selectedCheck ? (
						<AccountCheckDetails
							key={selectedCheck.item.id}
							mount={selectedCheck.item.mount}
							label={selectedCheck.label}
						/>
					) : null}
					{!profiles.isLoading && !profiles.isError && choices.length === 0 ? (
						<Text as="p" role="label" tone="secondary">
							No account check is available. Close this panel and choose Add
							account check in Account checks first.
						</Text>
					) : null}
					{machineProofs.isError ? (
						<LoadError
							title="Could not load machine verifications"
							error={machineProofs.error}
							onRetry={() => void machineProofs.refetch()}
							retrying={machineProofs.isFetching}
						/>
					) : null}
				</>
			) : null}
			<Collapsible defaultOpen={nativeRule || !!machineProofId}>
				<CollapsibleDefaultTrigger>
					For agent accounts
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent className="grid gap-3">
					<Checkbox
						label="Review an internal action for an agent"
						checked={nativeRule}
						onCheckedChange={(checked) => {
							setNativeRule(checked === true);
							onChange();
						}}
					/>
					{nativeRule ? (
						<>
							<Text as="p" role="label" tone="secondary">
								Choose an active machine session. This rule covers future
								verified sessions for that principal; each call still needs its
								own permissions. No external account profile is used.
							</Text>
							<MachineInventoryPicker
								items={machineInventory.data?.items ?? []}
								loading={machineInventory.isFetching}
								error={machineInventory.isError}
								value={nativeSelection}
								onChange={(next) => {
									setNativeSelection(next);
									onChange();
								}}
								onRefresh={() => void machineInventory.refetch()}
							/>
						</>
					) : null}
					<Label showOptional>Machine verification</Label>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => void machineProofs.refetch()}
					>
						Refresh machine verifications
					</Button>
					<Select
						value={machineProofId || "none"}
						onValueChange={(next) => {
							const selected = next === "none" ? "" : (next ?? "");
							setMachineProofId(selected);
							setMachineConfirmationId("");
							const proof = machineProofs.data?.items.find(
								(item) => item.id === selected,
							);
							const profile = profiles.data?.items.find(
								(item) => item.id === proof?.profileId,
							);
							if (profile) {
								setProfileId(profile.id);
								setRootAppId(profile.mount.rootAppId);
								setMountedToolId(profile.mount.mountedToolId);
							}
							onChange();
						}}
					>
						<SelectTrigger aria-label="Machine verification">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">Use my account</SelectItem>
							{(machineProofs.data?.items ?? []).map((item) => (
								<SelectItem key={item.id} value={item.id}>
									Machine {item.principalId}, session {item.sessionId}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{machineProofId ? (
						<>
							<Select
								value={machineScope}
								onValueChange={(next) => {
									if (next === "session" || next === "principal")
										setMachineScope(next);
									onChange();
								}}
							>
								<SelectTrigger aria-label="Machine rule scope">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="session">
										Only this session and client
									</SelectItem>
									<SelectItem value="principal">
										Future verified sessions for this machine
									</SelectItem>
								</SelectContent>
							</Select>
							<Text as="p" role="label" tone="secondary">
								{machineScope === "principal"
									? "This authorizes future verified sessions and clients of this machine in this organization; each call still checks the current session, access and account."
									: "This authorizes only the verified machine session and client; a new session needs a new rule."}{" "}
								The machine must run a second verification for the same profile
								and arguments before you save.
							</Text>
						</>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</>
	);
}

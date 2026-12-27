import { useStore } from "@tanstack/react-form";
import type { McpAppAssignmentConfig } from "@tedix/auth/app-assignment-policy";
import {
	CAPABILITY_PROFILES,
	type McpCapabilityProfile,
} from "@tedix/mcp-shared/auth/scopes";
import { Badge } from "@/components/kumo/badge";
import { PageSection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { TagInput } from "@/components/kumo/tag-input";
import { Text } from "@/components/kumo/text";
import { AppTabHeader } from "./app-detail-tab-shared";
import type { McpOAuthSectionForm } from "./app-mcp-oauth-form";

type AssignmentMode = Required<McpAppAssignmentConfig>["mode"];
type AssignmentRole = Required<McpAppAssignmentConfig>["role"];

const ASSIGNMENT_MODE_ITEMS: Array<{ label: string; value: AssignmentMode }> = [
	{ label: "I choose each tedi", value: "manual" },
	{ label: "Automatically, by the rules below", value: "profile-default" },
];

const ASSIGNMENT_ROLE_ITEMS: Array<{ label: string; value: AssignmentRole }> = [
	{ label: "Use the app", value: "operator" },
	{ label: "Review access only", value: "observer" },
];

const CAPABILITY_PROFILE_OPTIONS = Object.keys(
	CAPABILITY_PROFILES,
) as McpCapabilityProfile[];

export function McpAssignmentPolicySection({
	form,
	canManage,
}: {
	form: McpOAuthSectionForm;
	canManage: boolean;
}) {
	const assignmentConfig = useStore(
		form.store,
		(state) => state.values.assignmentConfig,
	);
	const isManagedAssignment = assignmentConfig.mode === "profile-default";

	function handleAssignmentModeChange(value: AssignmentMode | null) {
		form.setFieldValue("assignmentConfig", (prev) => ({
			...prev,
			mode: value === "profile-default" ? "profile-default" : "manual",
		}));
	}

	function handleAssignmentRoleChange(value: AssignmentRole | null) {
		form.setFieldValue("assignmentConfig", (prev) => ({
			...prev,
			role: value === "observer" ? "observer" : "operator",
		}));
	}

	function handleCapabilityProfileToggle(
		profile: McpCapabilityProfile,
		checked: boolean,
	) {
		form.setFieldValue("assignmentConfig", (prev) => {
			const profiles = new Set(prev.capabilityProfiles);
			if (checked) {
				profiles.add(profile);
			} else {
				profiles.delete(profile);
			}
			return { ...prev, capabilityProfiles: [...profiles] };
		});
	}

	function handleAssignmentTagsChange(
		field: "requiredTediTags" | "excludedTediTags",
		value: string[],
	) {
		form.setFieldValue("assignmentConfig", (prev) => ({
			...prev,
			[field]: value,
		}));
	}

	return (
		<PageSection>
			<AppTabHeader
				title="Which tedis get this app"
				description="Give this app to tedis yourself, or let Tedix give it to every tedi that matches the rules below."
			/>
			<div className="space-y-4">
				<div className="grid gap-4 md:grid-cols-2">
					<KumoSelect<AssignmentMode>
						label="How tedis get it"
						description="Choose each tedi yourself, or let Tedix add the app to tedis by their profile and tags."
						className="w-full"
						disabled={!canManage}
						items={ASSIGNMENT_MODE_ITEMS}
						onValueChange={handleAssignmentModeChange}
						value={assignmentConfig.mode}
					/>

					<KumoSelect<AssignmentRole>
						label="What those tedis may do"
						description="A tedi can use the app, or only review who has access to it."
						className="w-full"
						disabled={!canManage}
						items={ASSIGNMENT_ROLE_ITEMS}
						onValueChange={handleAssignmentRoleChange}
						value={assignmentConfig.role}
					/>
				</div>

				<Surface className="p-4">
					<div className="flex items-start justify-between gap-3">
						<div className="grid min-w-0 gap-1">
							<Text as="p" role="body" weight="medium" className="m-0">
								Tedi profiles that get it
							</Text>
							<Text as="p" role="label" tone="secondary" className="m-0">
								Leave every profile off to include tedis of any profile. This
								applies only when tedis get the app automatically.
							</Text>
						</div>
						<Badge variant={isManagedAssignment ? "primary" : "secondary"}>
							{isManagedAssignment ? "Automatic" : "Chosen by you"}
						</Badge>
					</div>

					<div className="mt-4 space-y-3">
						{CAPABILITY_PROFILE_OPTIONS.map((profile) => {
							const enabled =
								assignmentConfig.capabilityProfiles.includes(profile);

							return (
								<Surface
									key={profile}
									className="flex items-center justify-between gap-4 p-3"
								>
									<div className="grid min-w-0 flex-1 gap-1">
										<Text as="p" role="body" weight="medium" className="m-0">
											{profile}
										</Text>
										<Text as="p" role="label" tone="secondary" className="m-0">
											{CAPABILITY_PROFILES[profile].join(", ")}
										</Text>
									</div>
									<Switch
										className="shrink-0"
										aria-label={`Include tedis with the ${profile} profile`}
										checked={enabled}
										onCheckedChange={(checked) =>
											handleCapabilityProfileToggle(profile, checked)
										}
										disabled={!canManage || !isManagedAssignment}
									/>
								</Surface>
							);
						})}
					</div>
				</Surface>

				<div className="grid gap-4 md:grid-cols-2">
					<TagInput
						label="Only tedis with these tags"
						description="A tedi must have every tag listed. Press Enter or type a comma to add a tag."
						value={assignmentConfig.requiredTediTags}
						onValueChange={(value) =>
							handleAssignmentTagsChange("requiredTediTags", value)
						}
						placeholder="e.g. platform"
						disabled={!canManage || !isManagedAssignment}
					/>

					<TagInput
						label="Never tedis with these tags"
						description="A tedi with any of these tags does not get the app. Press Enter or type a comma to add a tag."
						value={assignmentConfig.excludedTediTags}
						onValueChange={(value) =>
							handleAssignmentTagsChange("excludedTediTags", value)
						}
						placeholder="e.g. internal"
						disabled={!canManage || !isManagedAssignment}
					/>
				</div>
			</div>
		</PageSection>
	);
}

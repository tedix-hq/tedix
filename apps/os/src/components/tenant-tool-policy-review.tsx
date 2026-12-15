import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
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
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	ExampleRuleFields,
	type FieldChoices,
} from "@/components/tenant-tool-policy-example-rule";
import { descriptorMount } from "@/components/tenant-tool-policy-descriptor";
import type { PreparedTenantToolPolicy } from "@/components/tenant-tool-policy-prepare";

export type SubjectRevisionChoice = {
	id: string;
	mode: "revoked" | "deleted" | null;
	label: string;
};

/** Shows a prepared review and collects the rule conditions and outcome to save. */
export function TenantToolPolicyReview({
	prepared,
	machineProofs,
	profileId,
	machineProofId,
	machineConfirmationId,
	setMachineConfirmationId,
	recoverUnknown,
	matchingSubjectRevisions,
	unknownSubjectRevision,
	setUnknownSubjectRevision,
	advanced,
	setAdvanced,
	schema,
	setSchema,
	example,
	fieldChoices,
	setFieldChoices,
	rulePreview,
	rulePreviewError,
	disposition,
	setDisposition,
	save,
	saving,
}: {
	prepared: PreparedTenantToolPolicy;
	machineProofs: Array<{
		id: string;
		profileId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
	}>;
	profileId: string;
	machineProofId: string;
	machineConfirmationId: string;
	setMachineConfirmationId: (id: string) => void;
	recoverUnknown: boolean;
	matchingSubjectRevisions: SubjectRevisionChoice[];
	unknownSubjectRevision: string;
	setUnknownSubjectRevision: (id: string) => void;
	advanced: boolean;
	setAdvanced: (advanced: boolean) => void;
	schema: string;
	setSchema: (schema: string) => void;
	example: unknown;
	fieldChoices: FieldChoices;
	setFieldChoices: (choices: FieldChoices) => void;
	rulePreview: unknown;
	rulePreviewError: string;
	disposition: "allow" | "ask" | "deny";
	setDisposition: (disposition: "allow" | "ask" | "deny") => void;
	save: () => void;
	saving: boolean;
}) {
	const preparedMachine =
		"kind" in prepared.descriptor && prepared.descriptor.kind === "machine"
			? prepared.descriptor
			: null;
	const preparedMount = descriptorMount(prepared.descriptor);
	return (
		<div className="grid gap-2">
			{recoverUnknown && matchingSubjectRevisions.length > 0 ? (
				<>
					<Label>Current rule for the reviewed subject</Label>
					<Select
						value={unknownSubjectRevision || "none"}
						onValueChange={(value) =>
							setUnknownSubjectRevision(value === "none" ? "" : (value ?? ""))
						}
					>
						<SelectTrigger aria-label="Current rule for the reviewed subject">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">Choose the current revision</SelectItem>
							{matchingSubjectRevisions.map((rule) => (
								<SelectItem key={rule.id} value={rule.id}>
									{rule.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Text as="p" role="label" tone="secondary">
						Choose the latest revision and review whether it is active, revoked
						or deleted. Saving succeeds only if that status is still current.
					</Text>
				</>
			) : null}
			{preparedMachine ? (
				<>
					<Label>Second machine verification</Label>
					<Select
						value={machineConfirmationId || "none"}
						onValueChange={(next) =>
							setMachineConfirmationId(next === "none" ? "" : (next ?? ""))
						}
					>
						<SelectTrigger aria-label="Second machine verification">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">Choose a fresh verification</SelectItem>
							{machineProofs
								.filter(
									(item) =>
										item.id !== machineProofId &&
										item.profileId === profileId &&
										item.principalId === preparedMachine.subject.principalId &&
										(preparedMachine.subject.scope === "principal" ||
											(item.sessionId === preparedMachine.subject.sessionId &&
												item.clientRecordId ===
													preparedMachine.subject.clientRecordId)),
								)
								.map((item) => (
									<SelectItem key={item.id} value={item.id}>
										Machine {item.principalId}, session {item.sessionId}
									</SelectItem>
								))}
						</SelectContent>
					</Select>
				</>
			) : null}
			<Text as="p" weight="semibold">
				Review the action and account
			</Text>
			<Text as="p" role="label" tone="secondary">
				Review: {preparedMount?.mountedToolId},{" "}
				{preparedMount && "providerId" in preparedMount
					? `provider ${preparedMount.providerId}, operation ${preparedMount.upstreamOperation}, connection ${preparedMount.connectionInstanceId ?? "verified account"}`
					: `internal operation ${preparedMount?.endpoint}`}
				.
			</Text>
			{prepared.descriptor &&
			"kind" in prepared.descriptor &&
			prepared.descriptor.kind === "profile" ? (
				<Text as="p" role="label" tone="secondary">
					{"credentialSummary" in prepared && prepared.credentialSummary
						? prepared.credentialSummary.scope === "user"
							? "The verified connection is your personal connection."
							: "The verified connection belongs to the organization."
						: "The connection scope could not be displayed."}{" "}
					{"credentialSummary" in prepared &&
					prepared.credentialSummary?.connectionInstanceId
						? `Connection ID: ${prepared.credentialSummary.connectionInstanceId}.`
						: ""}{" "}
					The workspace name is not shown; verify the target workspace and
					resource before saving.
				</Text>
			) : null}
			{prepared.descriptor &&
			"kind" in prepared.descriptor &&
			prepared.descriptor.kind === "native_rpc" ? (
				<Text as="p" role="label" tone="secondary">
					Machine principal: {prepared.descriptor.subject.principalId}. Future
					verified sessions for this machine can use this rule when their own
					permissions allow.
				</Text>
			) : null}
			<Label className="flex items-center gap-2">
				<Switch checked={advanced} onCheckedChange={setAdvanced} /> Advanced
				rule set
			</Label>
			{advanced ? (
				<>
					<Label htmlFor="policy-schema">Ordered rules</Label>
					<Textarea
						id="policy-schema"
						value={schema}
						onChange={(event) => setSchema(event.target.value)}
						rows={6}
					/>
				</>
			) : (
				<>
					<Text as="p" role="label" tone="secondary">
						Choose allowed and required fields from the example. Values match
						exactly unless you allow non-blank text. Arrays have the example's
						length and item choices. Unlisted fields are rejected at every
						level.
					</Text>
					{rulePreviewError ? (
						<Text as="p" role="label" tone="error">
							{rulePreviewError}
						</Text>
					) : (
						<>
							<ExampleRuleFields
								value={example}
								choices={fieldChoices}
								onChange={setFieldChoices}
							/>
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Review rule conditions
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<CodeBlock
										code={JSON.stringify(rulePreview, null, 2)}
										lang="json"
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
						</>
					)}
				</>
			)}
			{!advanced ? (
				<Select
					value={disposition}
					onValueChange={(next) => {
						if (next === "allow" || next === "ask" || next === "deny")
							setDisposition(next);
					}}
				>
					<SelectTrigger aria-label="When this rule matches">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="allow">Allow automatically</SelectItem>
						<SelectItem value="ask">Ask a person</SelectItem>
						<SelectItem value="deny">Deny</SelectItem>
					</SelectContent>
				</Select>
			) : null}
			<Text as="p" role="label" tone="secondary">
				When several rules match, deny takes priority, then ask, then allow.
				Calls with no match ask a person. Other safeguards still apply.
			</Text>
			<Button size="sm" onClick={save} disabled={saving}>
				Save rule
			</Button>
		</div>
	);
}

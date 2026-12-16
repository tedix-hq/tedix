import { errorMessage } from "@/lib/orpc-error";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	PrepareTenantToolPolicyInputSchema,
	TenantToolPolicySetSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osApi } from "@/lib/api";
import { absoluteTime } from "@/lib/time";
import { installedAppsQueryOptions } from "@/lib/query-options/apps";
import { osQuery } from "@/lib/os-query-options";
import { machineInventoryKey } from "@/components/machine-inventory-picker";
import {
	descriptorMount,
	editedRuleSubject,
	reviewedSubjectIdentity,
} from "@/components/tenant-tool-policy-descriptor";
import {
	buildExampleRule,
	type FieldChoices,
} from "@/components/tenant-tool-policy-example-rule";
import {
	TenantToolPolicyExampleRequest,
	exampleFieldsAreValid,
	type ExampleField,
} from "@/components/tenant-tool-policy-example-request";
import { prepareTenantToolPolicy } from "@/components/tenant-tool-policy-prepare";
import {
	TenantToolPolicyReview,
	type SubjectRevisionChoice,
} from "@/components/tenant-tool-policy-review";
import { TenantToolPolicyRuleList } from "@/components/tenant-tool-policy-rule-list";
import {
	TenantToolPolicySubjectPicker,
	useTenantToolPolicySubjects,
} from "@/components/tenant-tool-policy-subject-picker";

/** Owner-authored tool rules are reviewed against a gateway-prepared identity. */
export function TenantToolPolicies({ canChange }: { canChange: boolean }) {
	const client = useQueryClient();
	const [editorOpen, setEditorOpen] = useState(false);
	const policies = useQuery(
		osQuery.mcpGovernance.listTenantToolPolicies.queryOptions(),
	);
	const deletedPolicies = useQuery(
		osQuery.mcpGovernance.listDeletedTenantPolicyFences.queryOptions(),
	);
	const apps = useInfiniteQuery(installedAppsQueryOptions());
	useLoadRemainingPages(apps);
	const appOptions = apps.data?.pages.flatMap((page) => page.data) ?? [];
	const subjectQueries = useTenantToolPolicySubjects();
	const machineInventory = subjectQueries.machineInventory;
	const [nativeRule, setNativeRule] = useState(false);
	const [nativeSelection, setNativeSelection] = useState("");
	const selectedMachine = machineInventory.data?.items.find(
		(item) => machineInventoryKey(item) === nativeSelection,
	);
	const [profileId, setProfileId] = useState("");
	const [machineProofId, setMachineProofId] = useState("");
	const [machineScope, setMachineScope] = useState<"session" | "principal">(
		"session",
	);
	const [machineConfirmationId, setMachineConfirmationId] = useState("");
	const [rootAppId, setRootAppId] = useState("");
	const toolPreview = useQuery({
		...osQuery.mcpServer.previewToolScopes.queryOptions({
			input: { appId: rootAppId },
		}),
		enabled: rootAppId.length > 0,
	});
	const [mountedToolId, setMountedToolId] = useState("");
	const [exampleArgs, setExampleArgs] = useState("{}");
	const [exampleFields, setExampleFields] = useState<ExampleField[]>([]);
	const [exampleJson, setExampleJson] = useState(false);
	const [exampleModeError, setExampleModeError] = useState("");
	const exampleFieldsValid = exampleFieldsAreValid(exampleFields);
	const updateExampleFields = (fields: ExampleField[]) => {
		setExampleFields(fields);
		if (exampleFieldsAreValid(fields))
			setExampleArgs(
				JSON.stringify(
					Object.fromEntries(fields.map((field) => [field.name, field.value])),
				),
			);
		setFieldChoices({});
		prepare.reset();
	};
	const [editingRevisionId, setEditingRevisionId] = useState("");
	const [regrantRevoked, setRegrantRevoked] = useState(false);
	const [recoverDeleted, setRecoverDeleted] = useState(false);
	const [recoverUnknown, setRecoverUnknown] = useState(false);
	const [unknownSubjectRevision, setUnknownSubjectRevision] = useState("");
	const [editingSubject, setEditingSubject] = useState<string | null>(null);
	const [fieldChoices, setFieldChoices] = useState<FieldChoices>({});
	let example: unknown;
	let rulePreview: unknown;
	let rulePreviewError = "";
	try {
		example = JSON.parse(exampleArgs);
		if (!example || typeof example !== "object" || Array.isArray(example))
			throw new Error("Enter an example object.");
		rulePreview = buildExampleRule(example, fieldChoices);
	} catch (error) {
		rulePreviewError =
			error instanceof Error ? error.message : "Enter valid example arguments.";
	}
	const [advanced, setAdvanced] = useState(false);
	const [schema, setSchema] = useState(
		'{"evaluatorVersion":1,"defaultDisposition":"ask","rules":[{"id":"rule-1","predicate":{"version":1,"schema":{"type":"object","properties":{},"additionalProperties":false}},"effect":{"disposition":"ask","riskTier":"bounded_write","blastRadius":"single_resource"}}]}',
	);
	const [disposition, setDisposition] = useState<"allow" | "ask" | "deny">(
		"ask",
	);
	const [error, setError] = useState("");
	const prepare = useMutation({
		onMutate: () => setUnknownSubjectRevision(""),
		mutationFn: () =>
			prepareTenantToolPolicy({
				rootAppId,
				mountedToolId,
				exampleArgs,
				nativeRule,
				selectedMachine,
				machineProofId,
				machineScope,
				profileId,
			}),
	});
	const preparedMount = prepare.data
		? descriptorMount(prepare.data.descriptor)
		: null;
	const matchingSubjectRevisions: SubjectRevisionChoice[] =
		recoverUnknown && preparedMount && prepare.data
			? (() => {
					const key = reviewedSubjectIdentity(prepare.data!.descriptor);
					if (!key) return [];
					const rules = (policies.data?.items ?? []).flatMap((rule) => {
						const mount = descriptorMount(rule.mountDescriptor);
						return reviewedSubjectIdentity(rule.mountDescriptor) === key &&
							mount?.rootAppId === preparedMount.rootAppId &&
							mount?.mountedToolId === preparedMount.mountedToolId
							? [
									{
										id: rule.id,
										mode: rule.revokedAt ? ("revoked" as const) : null,
										label: `${rule.revokedAt ? "Revoked" : "Active"} revision from ${absoluteTime(rule.createdAt)}`,
									},
								]
							: [];
					});
					const deleted = (deletedPolicies.data?.items ?? [])
						.filter(
							(item) =>
								item.subjectKey === key &&
								item.rootAppId === preparedMount.rootAppId &&
								item.mountedToolId === preparedMount.mountedToolId,
						)
						.map((item) => ({
							id: item.revisionId,
							mode: "deleted" as const,
							label: `Deleted revision ${item.revisionId}`,
						}));
					return [...rules, ...deleted];
				})()
			: [];
	const selectedSubjectRevision = matchingSubjectRevisions.find(
		(rule) => rule.id === unknownSubjectRevision,
	);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: osQuery.mcpGovernance.listTenantToolPolicies.key({
					type: "query",
				}),
			}),
			client.invalidateQueries({
				queryKey: osQuery.mcpGovernance.listDeletedTenantPolicyFences.key({
					type: "query",
				}),
			}),
		]);
	const create = useMutation({
		mutationFn: (
			input: Parameters<typeof osApi.mcpGovernance.createTenantToolPolicy>[0],
		) => osApi.mcpGovernance.createTenantToolPolicy(input),
		onSuccess: async () => {
			prepare.reset();
			setEditorOpen(false);
			setEditingRevisionId("");
			setRegrantRevoked(false);
			setRecoverDeleted(false);
			setRecoverUnknown(false);
			setUnknownSubjectRevision("");
			setEditingSubject(null);
			await refresh();
		},
	});
	const save = () => {
		setError("");
		let valueToCheck: unknown;
		try {
			valueToCheck = advanced
				? JSON.parse(schema)
				: {
						evaluatorVersion: 1,
						defaultDisposition: "ask",
						rules: [
							{
								id: "rule-1",
								predicate: {
									version: 1,
									schema: rulePreviewError
										? (() => {
												throw new Error(rulePreviewError);
											})()
										: rulePreview,
								},
								effect: {
									disposition,
									riskTier: "bounded_write",
									blastRadius: "single_resource",
								},
							},
						],
					};
		} catch (error) {
			setError(
				error instanceof Error ? error.message : "Enter valid rule JSON.",
			);
			return;
		}
		const parsed = TenantToolPolicySetSchema.safeParse(valueToCheck);
		if (!parsed.success) {
			setError("Enter a supported condition and value.");
			return;
		}
		if (!prepare.data) return;
		if (editingSubject) {
			if (editedRuleSubject(prepare.data.descriptor) !== editingSubject) {
				setError(
					"Review the same account or machine subject as the revision being replaced.",
				);
				return;
			}
		}
		if (
			recoverUnknown &&
			matchingSubjectRevisions.length > 0 &&
			!unknownSubjectRevision
		) {
			setError(
				"Choose the current rule for this account or machine before replacing the deleted rule.",
			);
			return;
		}
		if (
			"kind" in prepare.data.descriptor &&
			prepare.data.descriptor.kind === "machine" &&
			(!machineConfirmationId || machineConfirmationId === machineProofId)
		) {
			setError("Choose a second fresh verification from the same machine.");
			return;
		}
		create.mutate({
			preparationId: prepare.data.preparationId,
			expectedDescriptorDigest: prepare.data.descriptorDigest,
			...(editingRevisionId && !recoverUnknown
				? { expectedRevisionId: editingRevisionId }
				: {}),
			...(editingRevisionId && recoverUnknown
				? { recoverUnknownRevisionId: editingRevisionId }
				: {}),
			...(recoverUnknown && selectedSubjectRevision
				? {
						expectedRevisionId: selectedSubjectRevision.id,
						...(selectedSubjectRevision.mode
							? { subjectRecoveryMode: selectedSubjectRevision.mode }
							: {}),
					}
				: {}),
			...(regrantRevoked ? { regrantRevoked: true } : {}),
			...(recoverDeleted ? { recoverDeleted: true } : {}),
			exampleArgs: PrepareTenantToolPolicyInputSchema.parse({
				rootAppId,
				mountedToolId,
				exampleArgs: JSON.parse(exampleArgs),
			}).exampleArgs,
			...("kind" in prepare.data.descriptor &&
			prepare.data.descriptor.kind === "machine"
				? { machineConfirmationReceiptId: machineConfirmationId }
				: {}),
			policySet: parsed.data,
		});
	};
	return (
		<section
			className="grid gap-3 border-t border-kumo-hairline px-4 py-3"
			aria-label="Rules for connected apps"
		>
			<Text
				as="h3"
				role="section"
				weight="semibold"
				tone="strong"
				className="m-0"
			>
				Rules for connected apps
			</Text>
			<Text as="p" role="label" tone="secondary">
				Rules apply to matching requests from the reviewed person or agent, for
				one app, action and connection. Permissions and other safeguards still
				apply.
			</Text>
			<TenantToolPolicyRuleList
				canChange={canChange}
				onChanged={refresh}
				onEdit={(rule, mount) => {
					const descriptor = rule.mountDescriptor;
					setRegrantRevoked(!!rule.revokedAt);
					setRecoverDeleted(false);
					setRecoverUnknown(
						!!rule.revokedAt && (!descriptor || !("kind" in descriptor)),
					);
					setEditingSubject(editedRuleSubject(descriptor));
					setEditingRevisionId(rule.id);
					setRootAppId(mount.rootAppId);
					setMountedToolId(mount.mountedToolId);
					setExampleArgs("{}");
					setExampleFields([]);
					setExampleJson(false);
					setExampleModeError("");
					setFieldChoices({});
					setSchema(JSON.stringify(rule.policySet, null, 2));
					setAdvanced(true);
					setNativeRule(
						!!descriptor &&
							"kind" in descriptor &&
							descriptor.kind === "native_rpc",
					);
					setProfileId(
						descriptor &&
							"kind" in descriptor &&
							(descriptor.kind === "profile" || descriptor.kind === "machine")
							? descriptor.profileId
							: "",
					);
					setMachineProofId("");
					setMachineConfirmationId("");
					setNativeSelection("");
					setError("");
					prepare.reset();
					setEditorOpen(true);
				}}
				onReviewDeleted={(fence) => {
					setEditingRevisionId(fence.revisionId);
					setRecoverDeleted(true);
					setRecoverUnknown(fence.subjectKey === null);
					setUnknownSubjectRevision("");
					setRegrantRevoked(false);
					setEditingSubject(null);
					setRootAppId(fence.rootAppId);
					setMountedToolId(fence.mountedToolId);
					setExampleArgs("{}");
					setExampleFields([]);
					setExampleJson(false);
					setExampleModeError("");
					setFieldChoices({});
					setAdvanced(false);
					setNativeRule(false);
					setProfileId("");
					setMachineProofId("");
					setMachineConfirmationId("");
					setNativeSelection("");
					setError("");
					prepare.reset();
					setEditorOpen(true);
				}}
			/>
			{canChange ? (
				<>
					<Button
						size="sm"
						onClick={() => {
							setEditingRevisionId("");
							setRegrantRevoked(false);
							setRecoverDeleted(false);
							setRecoverUnknown(false);
							setUnknownSubjectRevision("");
							setEditingSubject(null);
							setRootAppId("");
							setMountedToolId("");
							setExampleArgs("{}");
							setExampleFields([]);
							setExampleJson(false);
							setExampleModeError("");
							setFieldChoices({});
							setAdvanced(false);
							setDisposition("ask");
							setNativeRule(false);
							setProfileId("");
							setMachineProofId("");
							setMachineConfirmationId("");
							setNativeSelection("");
							setError("");
							prepare.reset();
							setEditorOpen(true);
						}}
					>
						Add rule
					</Button>
					<Sheet open={editorOpen} onOpenChange={setEditorOpen}>
						<SheetContent size="xl">
							<SheetHeader>
								<SheetTitle>
									{editingRevisionId ? "Review rule" : "Add a rule"}
								</SheetTitle>
								<SheetDescription>
									Choose the action and account, then review exactly which calls
									the rule covers.
								</SheetDescription>
							</SheetHeader>
							<div className="grid gap-3 px-4 pb-6 sm:px-6">
								{editingRevisionId ? (
									<div>
										<Text as="p" role="label">
											{recoverDeleted
												? "Choose the current account or agent, enter an example request and review it again. The deleted rule is not restored."
												: regrantRevoked
													? "Enter an example request and review the action again. The revoked rule stays revoked; saving requires it to remain the latest rule."
													: "Enter an example request and review the action again. Saving replaces the rule only if it is still current and not revoked."}
										</Text>
										<Button
											variant="ghost"
											size="sm"
											onClick={() => {
												setEditingRevisionId("");
												setRegrantRevoked(false);
												setRecoverDeleted(false);
												setRecoverUnknown(false);
												setUnknownSubjectRevision("");
												setEditingSubject(null);
												prepare.reset();
											}}
										>
											Cancel edit
										</Button>
									</div>
								) : null}
								<Label>App</Label>
								<Select
									value={rootAppId}
									onValueChange={(next) => {
										setRootAppId(next ?? "");
										setProfileId("");
										setMachineProofId("");
										prepare.reset();
									}}
								>
									<SelectTrigger aria-label="App">
										<SelectValue placeholder="Choose an app">
											{rootAppId
												? (appOptions.find((app) => app.id === rootAppId)
														?.name ?? "Selected app unavailable")
												: null}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										{appOptions.map((app) => (
											<SelectItem key={app.id} value={app.id}>
												{app.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<Label htmlFor="policy-mounted-tool">Action</Label>
								<Input
									id="policy-mounted-tool"
									aria-label="Action"
									list="policy-tool-suggestions"
									value={mountedToolId}
									onChange={(event) => {
										setMountedToolId(event.target.value);
										setProfileId("");
										setMachineProofId("");
										prepare.reset();
									}}
								/>
								<datalist id="policy-tool-suggestions">
									{Object.keys(toolPreview.data?.toolScopes ?? {}).map(
										(name) => (
											<option key={name} value={name} />
										),
									)}
								</datalist>
								<TenantToolPolicyExampleRequest
									exampleArgs={exampleArgs}
									exampleFields={exampleFields}
									exampleJson={exampleJson}
									exampleModeError={exampleModeError}
									setExampleFields={setExampleFields}
									setExampleJson={setExampleJson}
									setExampleModeError={setExampleModeError}
									onArgsChange={(args) => {
										setExampleArgs(args);
										setFieldChoices({});
										prepare.reset();
									}}
									onFieldsChange={updateExampleFields}
								/>
								<TenantToolPolicySubjectPicker
									subjectQueries={subjectQueries}
									apps={appOptions}
									nativeRule={nativeRule}
									setNativeRule={setNativeRule}
									nativeSelection={nativeSelection}
									setNativeSelection={setNativeSelection}
									profileId={profileId}
									setProfileId={setProfileId}
									machineProofId={machineProofId}
									setMachineProofId={setMachineProofId}
									machineScope={machineScope}
									setMachineScope={setMachineScope}
									setMachineConfirmationId={setMachineConfirmationId}
									setRootAppId={setRootAppId}
									setMountedToolId={setMountedToolId}
									onChange={() => prepare.reset()}
								/>
								<Button
									size="sm"
									disabled={
										!rootAppId ||
										!mountedToolId.trim() ||
										(!exampleJson && !exampleFieldsValid) ||
										!!rulePreviewError ||
										(!nativeRule && !profileId) ||
										prepare.isPending
									}
									onClick={() => prepare.mutate()}
								>
									{!nativeRule && profileId
										? "Verify account and review action"
										: "Review action"}
								</Button>
								{prepare.data ? (
									<TenantToolPolicyReview
										prepared={prepare.data}
										machineProofs={
											subjectQueries.machineProofs.data?.items ?? []
										}
										profileId={profileId}
										machineProofId={machineProofId}
										machineConfirmationId={machineConfirmationId}
										setMachineConfirmationId={setMachineConfirmationId}
										recoverUnknown={recoverUnknown}
										matchingSubjectRevisions={matchingSubjectRevisions}
										unknownSubjectRevision={unknownSubjectRevision}
										setUnknownSubjectRevision={setUnknownSubjectRevision}
										advanced={advanced}
										setAdvanced={setAdvanced}
										schema={schema}
										setSchema={setSchema}
										example={example}
										fieldChoices={fieldChoices}
										setFieldChoices={setFieldChoices}
										rulePreview={rulePreview}
										rulePreviewError={rulePreviewError}
										disposition={disposition}
										setDisposition={setDisposition}
										save={save}
										saving={create.isPending}
									/>
								) : null}
								{error || prepare.error || create.error ? (
									<Text as="p" role="label" tone="error">
										{error ||
											errorMessage(
												prepare.error ?? create.error,
												"The change could not be saved.",
											)}
									</Text>
								) : null}
							</div>
						</SheetContent>
					</Sheet>
				</>
			) : null}
		</section>
	);
}

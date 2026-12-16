import { Play, Plus, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsGadgetExecution } from "@tedix/api-contract/schemas/os-gadgets";
import { useEffect, useMemo, useRef, useState } from "react";
import * as z from "zod";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { jsonTextSchema } from "@/components/kumo/forms/json-text-schema";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Input } from "@/components/kumo/input";
import { SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";

const TEDI_LIST_LIMIT = 50;

type ParsedExecutionInput =
	| { ok: true; value?: JsonValue }
	| { ok: false; error: string };

/** Empty input is omitted; any supplied body must be valid JSON. */
function parseExecutionInput(value: string): ParsedExecutionInput {
	if (value.trim() === "") return { ok: true };
	try {
		return { ok: true, value: JSON.parse(value) as JsonValue };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

const gadgetExecutionSchema = z.object({
	tediId: z.string().min(1, "Choose a tedi."),
	inputText: jsonTextSchema((value) => {
		const parsed = parseExecutionInput(value);
		if (!parsed.ok) throw new Error(`Input is not valid JSON: ${parsed.error}`);
		return parsed.value;
	}),
});

type FieldRow = { id: number; key: string; value: string };

/** A typed value reads as its JSON type ("3", "true"); anything else is text. */
function fieldValue(value: string): JsonValue {
	try {
		const parsed = JSON.parse(value) as JsonValue;
		if (typeof parsed !== "object") return parsed;
	} catch {
		// Plain text.
	}
	return value;
}

function fieldsToJson(rows: FieldRow[]): string {
	const input: Record<string, JsonValue> = {};
	for (const row of rows)
		if (row.key.trim() !== "") input[row.key.trim()] = fieldValue(row.value);
	return JSON.stringify(input, null, 2);
}

/** Flat objects of plain values can be edited as fields; anything else stays JSON. */
function jsonToFields(text: string): FieldRow[] | null {
	const parsed = parseExecutionInput(text);
	if (!parsed.ok) return null;
	if (parsed.value === undefined) return [];
	const value = parsed.value;
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return null;
	const rows: FieldRow[] = [];
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "object" && entry !== null) return null;
		rows.push({
			id: rows.length,
			key,
			value: typeof entry === "string" ? entry : JSON.stringify(entry),
		});
	}
	return rows;
}

export function RunManuallyForm({
	workspaceId,
	gadgetId,
	onStarted,
	onClose,
}: {
	workspaceId: string;
	gadgetId: string;
	onStarted: (execution: OsGadgetExecution) => void;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const idempotencyKeyRef = useRef<string | null>(null);
	const nextFieldId = useRef(1);
	const [mode, setMode] = useState<"fields" | "json">("fields");
	const [fields, setFields] = useState<FieldRow[]>([]);
	const tedis = useQuery(tediRosterQueryOptions(TEDI_LIST_LIMIT));
	const activeTedis = useMemo(
		() => (tedis.data?.data ?? []).filter((tedi) => tedi.status === "active"),
		[tedis.data],
	);
	const run = useMutation({
		mutationFn: (value: z.output<typeof gadgetExecutionSchema>) => {
			idempotencyKeyRef.current ??= crypto.randomUUID();
			return osApi.osWorkspaces.gadgets.run({
				workspaceId,
				gadgetId,
				tediId: value.tediId,
				...(value.inputText === undefined ? {} : { input: value.inputText }),
				idempotencyKey: idempotencyKeyRef.current,
			});
		},
		onSuccess: ({ execution }) => {
			idempotencyKeyRef.current = null;
			onStarted(execution);
			void queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.executions.list.key({
					input: { workspaceId, gadgetId },
				}),
			});
		},
	});
	const runForm = useZodForm({
		schema: gadgetExecutionSchema,
		defaultValues: { tediId: "", inputText: "{}" },
		onSubmit: ({ value }) => {
			run.reset();
			run.mutate(value);
		},
	});
	useEffect(() => {
		if (runForm.state.values.tediId === "" && activeTedis[0]) {
			runForm.setFieldValue("tediId", activeTedis[0].id);
		}
	}, [activeTedis, runForm]);
	const updateFields = (next: FieldRow[]) => {
		setFields(next);
		runForm.setFieldValue("inputText", fieldsToJson(next));
	};
	const editField = (id: number, patch: Partial<FieldRow>) =>
		updateFields(
			fields.map((row) => (row.id === id ? { ...row, ...patch } : row)),
		);
	const fieldsFromJson =
		mode === "json" ? jsonToFields(runForm.state.values.inputText) : null;

	return (
		<form
			className="grid min-w-0 gap-3 border-kumo-hairline border-b bg-kumo-base px-4 py-3"
			aria-label="Run manually"
			onSubmit={(event) => {
				event.preventDefault();
				void runForm.handleSubmit();
			}}
		>
			<div className="flex items-center justify-between gap-2">
				<Text as="h3" role="label" weight="medium">
					Run manually
				</Text>
				<Button
					type="button"
					size="icon-xs"
					variant="ghost"
					aria-label="Close"
					onClick={onClose}
				>
					<X size={12} />
				</Button>
			</div>
			{tedis.isPending && <ListSkeleton rows={1} rowClassName="h-9" />}
			{tedis.isError && (
				<LoadError
					title="Tedis are unavailable"
					error={tedis.error}
					onRetry={() => {
						void tedis.refetch();
					}}
					retrying={tedis.isFetching}
				/>
			)}
			{tedis.data && activeTedis.length === 0 && (
				<Alert variant="warning">
					<AlertTitle>No tedi can run this app yet</AlertTitle>
					<AlertDescription>Turn on a tedi first.</AlertDescription>
				</Alert>
			)}
			{activeTedis.length > 0 && (
				<FormField form={runForm} name="tediId" label="Run as">
					{(field, meta) => (
						<FormSelect
							field={field}
							{...meta}
							items={activeTedis.map((tedi) => ({
								value: tedi.id,
								label: tedi.displayName ?? tedi.name,
							}))}
						>
							{activeTedis.map((tedi) => (
								<SelectItem key={tedi.id} value={tedi.id}>
									{tedi.displayName ?? tedi.name}
								</SelectItem>
							))}
						</FormSelect>
					)}
				</FormField>
			)}
			{mode === "fields" ? (
				<div className="grid min-w-0 gap-2">
					<Text as="span" role="label" weight="medium">
						Input
					</Text>
					{fields.length === 0 && (
						<Text role="caption" tone="secondary">
							No input. Add a field if the app expects one.
						</Text>
					)}
					{fields.map((row, index) => (
						<div
							key={row.id}
							className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] gap-2"
						>
							<Input
								size="sm"
								aria-label={`Field ${index + 1} name`}
								placeholder="Name"
								value={row.key}
								onChange={(event) =>
									editField(row.id, { key: event.target.value })
								}
							/>
							<Input
								size="sm"
								aria-label={`Field ${index + 1} value`}
								placeholder="Value"
								value={row.value}
								onChange={(event) =>
									editField(row.id, { value: event.target.value })
								}
							/>
							<Button
								type="button"
								size="icon-sm"
								variant="ghost"
								aria-label={`Remove field ${index + 1}`}
								onClick={() =>
									updateFields(
										fields.filter((candidate) => candidate.id !== row.id),
									)
								}
							>
								<X size={12} />
							</Button>
						</div>
					))}
					<div className="flex flex-wrap gap-1">
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={() =>
								updateFields([
									...fields,
									{ id: nextFieldId.current++, key: "", value: "" },
								])
							}
						>
							<Plus size={12} /> Add field
						</Button>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							onClick={() => setMode("json")}
						>
							Edit as JSON
						</Button>
					</div>
				</div>
			) : (
				<div className="grid min-w-0 gap-1">
					<FormField form={runForm} name="inputText" label="Input as JSON">
						{(field, meta) => (
							<FormTextarea
								field={field}
								{...meta}
								aria-label="Input as JSON"
								rows={4}
								className="font-mono"
							/>
						)}
					</FormField>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className="w-fit"
						disabled={fieldsFromJson === null}
						title={
							fieldsFromJson === null
								? "Nested JSON can only be edited as JSON"
								: undefined
						}
						onClick={() => {
							if (!fieldsFromJson) return;
							nextFieldId.current = fieldsFromJson.length;
							setFields(fieldsFromJson);
							setMode("fields");
						}}
					>
						Use simple fields
					</Button>
				</div>
			)}
			{run.isError && (
				<Alert variant="destructive">
					<AlertTitle>The run could not start</AlertTitle>
					<AlertDescription>{errorMessage(run.error)}</AlertDescription>
				</Alert>
			)}
			<div className="flex justify-end">
				<Button
					loading={run.isPending}
					type="submit"
					size="sm"
					disabled={run.isPending || activeTedis.length === 0}
				>
					<Play size={14} /> Run
				</Button>
			</div>
		</form>
	);
}

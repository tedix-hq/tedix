import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import type {
	CustomerPage,
	CustomerRecord,
} from "@tedix/api-contract/schemas/customer-page";
import { type FormEvent, type ReactNode, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";

const day = (at: string | null) =>
	at
		? formatDateTime(new Date(at), {
				day: "numeric",
				month: "short",
				year: "numeric",
			})
		: germanCopy("No date", "Ohne Datum");

const sections = () =>
	[
		{ title: germanCopy("Files", "Dateien"), kinds: ["file"] },
		{ title: germanCopy("Tasks", "Aufgaben"), kinds: ["task"] },
		{
			title: germanCopy("Last messages", "Letzte Nachrichten"),
			kinds: ["email", "chat"],
		},
	] as const;

/** Opens a path in the OS without a page load; modified clicks stay native. */
function OpenLink({ href, children }: { href: string; children: ReactNode }) {
	const router = useRouter();
	return (
		<a
			href={href}
			className="text-kumo-link break-words hover:underline"
			onClick={(event) => {
				if (event.button || event.metaKey || event.ctrlKey || event.shiftKey)
					return;
				event.preventDefault();
				router.history.push(href);
			}}
		>
			{children}
		</a>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section aria-label={title} className="flex min-w-0 flex-col gap-2">
			<Text as="h2" role="label" weight="semibold">
				{title}
			</Text>
			{children}
		</section>
	);
}

function RecordRow({
	record,
	deciding,
	decide,
}: {
	record: CustomerRecord;
	deciding: boolean;
	decide: (decision: "confirmed" | "removed") => void;
}) {
	return (
		<li className="flex min-w-0 flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
			<div className="flex min-w-0 flex-col gap-1">
				<OpenLink href={record.href}>{record.title}</OpenLink>
				{record.excerpt ? (
					<Text tone="secondary" className="line-clamp-2 break-words">
						{record.excerpt}
					</Text>
				) : null}
				<Text tone="secondary" role="caption" className="break-words">
					{record.source} · {day(record.at)}
				</Text>
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-2">
				{record.match === "possible" ? (
					<>
						<Badge variant="warning">
							{germanCopy("Possible match", "Mögliche Zuordnung")}
						</Badge>
						<Button
							size="sm"
							variant="outline"
							disabled={deciding}
							onClick={() => decide("confirmed")}
							aria-label={germanCopy(
								`Confirm ${record.title}`,
								`${record.title} bestätigen`,
							)}
						>
							{germanCopy("Confirm", "Bestätigen")}
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={deciding}
							onClick={() => decide("removed")}
							aria-label={germanCopy(
								`Remove ${record.title}`,
								`${record.title} entfernen`,
							)}
						>
							{germanCopy("Remove", "Entfernen")}
						</Button>
					</>
				) : (
					<Badge variant="secondary">
						{record.match === "linked"
							? germanCopy("Linked", "Verknüpft")
							: germanCopy("Confirmed", "Bestätigt")}
					</Badge>
				)}
			</div>
		</li>
	);
}

function PageBody({
	page,
	deciding,
	decide,
}: {
	page: CustomerPage;
	deciding: boolean;
	decide: (record: CustomerRecord, decision: "confirmed" | "removed") => void;
}) {
	return (
		<>
			<Section title={germanCopy("Contact", "Kontakt")}>
				{page.contact.length ? (
					<dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1">
						{page.contact.map(({ label, value }) => (
							<div key={label} className="contents">
								<dt>
									<Text tone="secondary">{label}</Text>
								</dt>
								<dd className="min-w-0 break-words">
									<Text>{value}</Text>
								</dd>
							</div>
						))}
					</dl>
				) : (
					<Text tone="secondary">
						{germanCopy(
							"No row for this name in the customer sheet.",
							"Keine Zeile für diesen Namen in der Kundentabelle.",
						)}
					</Text>
				)}
				{page.sheet?.row ? (
					<Text tone="secondary" role="caption">
						<OpenLink href={page.sheet.href}>{page.sheet.title}</OpenLink>
						{germanCopy(
							`, row ${page.sheet.row} · saved ${day(page.sheet.updatedAt)}`,
							`, Zeile ${page.sheet.row} · gespeichert ${day(page.sheet.updatedAt)}`,
						)}
					</Text>
				) : null}
			</Section>
			<Section title={germanCopy("Open questions", "Offene Fragen")}>
				{page.questions.length ? (
					<ul className="flex flex-col gap-2">
						{page.questions.map((question) => (
							<li key={question.id} className="flex min-w-0 flex-col">
								<OpenLink href={question.href}>{question.title}</OpenLink>
								<Text tone="secondary" role="caption" className="break-words">
									{question.source} · {day(question.at)}
								</Text>
							</li>
						))}
					</ul>
				) : (
					<Text tone="secondary">
						{germanCopy(
							"No open questions for you.",
							"Keine offenen Fragen an dich.",
						)}
					</Text>
				)}
			</Section>
			{sections().map(({ title, kinds }) => {
				const records = page.records.filter((record) =>
					(kinds as readonly string[]).includes(record.kind),
				);
				return (
					<Section key={title} title={title}>
						{records.length ? (
							<ul className="divide-kumo-line flex flex-col divide-y">
								{records.map((record) => (
									<RecordRow
										key={`${record.kind}:${record.id}`}
										record={record}
										deciding={deciding}
										decide={(decision) => decide(record, decision)}
									/>
								))}
							</ul>
						) : (
							<Text tone="secondary">
								{germanCopy(
									"Nothing found that you can open.",
									"Nichts gefunden, das du öffnen kannst.",
								)}
							</Text>
						)}
					</Section>
				);
			})}
		</>
	);
}

export function CustomerPageApp({
	workspaceId,
	sheetOutputId,
}: {
	workspaceId: string;
	sheetOutputId?: string;
}) {
	const navigate = useNavigate();
	const { customer } = useSearch({ strict: false }) as { customer?: string };
	const name = customer && customer.trim().length >= 2 ? customer : undefined;
	const [typed, setTyped] = useState("");
	const [copied, setCopied] = useState(false);
	const queryClient = useQueryClient();
	const scope = {
		workspaceId,
		...(sheetOutputId ? { sheetOutputId } : {}),
	};
	const query = useQuery(
		osQuery.osWorkspaces.customerPages.get.queryOptions({
			input: { ...scope, ...(name ? { name } : {}) },
		}),
	);
	const decision = useMutation({
		...osQuery.osWorkspaces.customerPages.decide.mutationOptions(),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.customerPages.key(),
			}),
	});
	const open = (next: string | undefined) => {
		setCopied(false);
		void navigate({
			to: ".",
			search: (previous: Record<string, unknown>) => ({
				...previous,
				customer: next,
			}),
		} as never);
	};
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (typed.trim().length >= 2) open(typed.trim());
	};
	const page = query.data;
	const nothing =
		!!name &&
		!!page &&
		!page.sheet?.row &&
		!page.contact.length &&
		!page.questions.length &&
		!page.records.length;
	return (
		<div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 p-4">
			<form onSubmit={submit} className="flex flex-wrap items-end gap-2">
				<div className="min-w-0 basis-full sm:flex-1 sm:basis-0">
					<Input
						aria-label={germanCopy("Customer name", "Kundenname")}
						placeholder={germanCopy("Customer name", "Kundenname")}
						value={typed}
						maxLength={120}
						onChange={(event) => setTyped(event.target.value)}
					/>
				</div>
				<Button type="submit">{germanCopy("Open page", "Seite öffnen")}</Button>
				{name ? (
					<Button type="button" variant="ghost" onClick={() => open(undefined)}>
						{germanCopy("All customers", "Alle Kunden")}
					</Button>
				) : null}
			</form>
			{decision.error ? (
				<Text tone="error" role="caption">
					{errorMessage(decision.error)}
				</Text>
			) : null}
			{query.error ? (
				<LoadError
					title={germanCopy(
						"Could not load the customer page",
						"Die Kundenseite konnte nicht geladen werden",
					)}
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			) : !page ? (
				<Loader />
			) : name ? (
				<>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Text as="h1" role="title" className="min-w-0 break-words">
							{name}
						</Text>
						<Button
							size="sm"
							variant="ghost"
							hidden={nothing}
							onClick={() =>
								void navigator.clipboard
									.writeText(window.location.href)
									.then(() => setCopied(true))
							}
						>
							{copied
								? germanCopy("Link copied", "Link kopiert")
								: germanCopy(
										"Copy link for the sheet",
										"Link für die Tabelle kopieren",
									)}
						</Button>
					</div>
					{nothing ? (
						<Text tone="secondary">
							{germanCopy(
								"Nothing found for this name. Check the spelling, or open All customers.",
								"Zu diesem Namen wurde nichts gefunden. Prüfe die Schreibweise oder öffne „Alle Kunden“.",
							)}
						</Text>
					) : (
						<PageBody
							page={page}
							deciding={decision.isPending}
							decide={(record, value) =>
								decision.mutate({
									...scope,
									name,
									kind: record.kind,
									id: record.id,
									decision: value,
								})
							}
						/>
					)}
				</>
			) : (
				<Section title={germanCopy("Customers", "Kunden")}>
					{page.customers.length ? (
						<ul className="divide-kumo-line flex flex-col divide-y">
							{page.customers.map((row) => (
								<li key={row.row}>
									<Button
										variant="ghost"
										className="h-auto w-full justify-start py-2 text-left whitespace-normal break-words"
										onClick={() => open(row.name)}
									>
										{row.name}
									</Button>
								</li>
							))}
						</ul>
					) : (
						<Text tone="secondary">
							{germanCopy(
								"Type a customer name. To list customers here, choose a customer sheet in this app’s settings.",
								"Gib einen Kundennamen ein. Damit hier Kunden aufgelistet werden, wähle in den Einstellungen dieser App eine Kundentabelle.",
							)}
						</Text>
					)}
				</Section>
			)}
			{page?.notRead.length ? (
				<Text tone="secondary" role="caption">
					{germanCopy("Not included", "Nicht enthalten")}:{" "}
					{page.notRead.join(", ")}.
				</Text>
			) : null}
		</div>
	);
}

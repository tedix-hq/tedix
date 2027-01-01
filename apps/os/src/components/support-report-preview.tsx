import type { SupportReport } from "@tedix/api-contract/schemas/support";
import { absoluteTime } from "@/lib/time";

const englishFieldLabels = {
	title: "Summary",
	expected: "What you expected",
	actual: "What happened",
	steps: "Steps to reproduce",
	impact: "Impact",
	page: "Affected page",
	lastError: "Last error",
	observedAt: "Time of report",
	origin: "Where the report came from",
	language: "Reply language",
	diagnosticRefs: "Links to additional diagnostics",
	diagnostics: "Temporary diagnostics",
} satisfies Record<keyof SupportReport, string>;

const germanFieldLabels = {
	title: "Kurzbeschreibung",
	expected: "Was du erwartet hast",
	actual: "Was passiert ist",
	steps: "Schritte zum Nachstellen",
	impact: "Auswirkungen",
	page: "Betroffene Seite",
	lastError: "Letzte Fehlermeldung",
	observedAt: "Zeitpunkt der Meldung",
	origin: "Woher die Meldung kommt",
	language: "Sprache für die Antwort",
	diagnosticRefs: "Verweise auf weitere Diagnosedaten",
	diagnostics: "Vorübergehende Diagnosedaten",
} satisfies Record<keyof SupportReport, string>;

function PreviewField({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<dt className="type-tedix-label">{label}</dt>
			<dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
				{value || "—"}
			</dd>
		</div>
	);
}

export function SupportReportPreview({ report }: { report: SupportReport }) {
	const exact = (
		<pre className="whitespace-pre-wrap [overflow-wrap:anywhere] type-tedix-body">
			{JSON.stringify(report, null, 2)}
		</pre>
	);
	const german = report.language === "de";
	const copy = (en: string, de: string) => (german ? de : en);
	const fieldLabels = german ? germanFieldLabels : englishFieldLabels;
	const { diagnostics } = report;
	const yesNo = (value: boolean) =>
		value ? copy("Yes", "Ja") : copy("No", "Nein");
	const values = {
		title: report.title,
		expected: report.expected,
		actual: report.actual,
		steps: report.steps,
		impact: report.impact,
		page: report.page,
		lastError: report.lastError,
		observedAt: absoluteTime(report.observedAt),
		origin: {
			os: copy("Tedix OS", "Tedix-Oberfläche"),
			agent: "Agent",
			email: copy("Email", "E-Mail"),
		}[report.origin],
		language: { de: "Deutsch", en: "English", es: "Español" }[report.language],
		diagnosticRefs:
			report.diagnosticRefs.join("\n") || copy("None", "Keine Verweise"),
	} satisfies Record<Exclude<keyof SupportReport, "diagnostics">, string>;
	const diagnosticLabels = {
		expiresAt: copy(
			"Tedix Support can view until",
			"Für den Tedix-Support sichtbar bis",
		),
		online: copy("Online", "Mit dem Internet verbunden"),
		cookiesEnabled: copy(
			"Browser cookies enabled",
			"Cookies im Browser erlaubt",
		),
		layout: copy("Window layout", "Fensteransicht"),
		failedRequests: copy(
			"Failed requests, up to 100 counted",
			"Fehlgeschlagene Anfragen, höchstens 100 erfasst",
		),
	} satisfies Record<keyof NonNullable<SupportReport["diagnostics"]>, string>;
	const diagnosticValues = diagnostics && {
		expiresAt: absoluteTime(diagnostics.expiresAt),
		online: yesNo(diagnostics.online),
		cookiesEnabled: yesNo(diagnostics.cookiesEnabled),
		layout:
			diagnostics.layout === "compact"
				? copy("Narrow", "Schmal")
				: copy("Wide", "Breit"),
		failedRequests: String(diagnostics.failedRequests),
	};
	return (
		<section
			aria-label={copy("Report preview", "Vorschau des Berichts")}
			className="grid min-w-0 gap-3"
		>
			<h3 className="type-tedix-section">
				{copy("What will be shared", "Das wird geteilt")}
			</h3>
			<p className="type-tedix-caption">
				{copy(
					"The preview shows your report after detected sensitive details are removed. Brackets mark hidden text.",
					"Die Vorschau zeigt die Angaben nach dem Entfernen erkannter sensibler Daten. Ausgeblendete Stellen sind in eckigen Klammern markiert.",
				)}
			</p>
			<dl className="grid gap-2 type-tedix-body">
				{Object.entries(values).map(([key, value]) => (
					<PreviewField
						key={key}
						label={fieldLabels[key as keyof typeof values]}
						value={value}
					/>
				))}
				<div>
					<dt className="type-tedix-label">{fieldLabels.diagnostics}</dt>
					<dd>
						{diagnosticValues ? (
							<dl className="grid gap-2 ps-3">
								{Object.entries(diagnosticValues).map(([key, value]) => (
									<PreviewField
										key={key}
										label={
											diagnosticLabels[key as keyof typeof diagnosticLabels]
										}
										value={value}
									/>
								))}
							</dl>
						) : (
							copy("No diagnostics selected", "Keine Diagnosedaten ausgewählt")
						)}
					</dd>
				</div>
			</dl>
			<details open={german}>
				<summary className="cursor-pointer type-tedix-control">
					{copy("Show exact report (JSON)", "Exakten Bericht anzeigen (JSON)")}
				</summary>
				{exact}
			</details>
		</section>
	);
}

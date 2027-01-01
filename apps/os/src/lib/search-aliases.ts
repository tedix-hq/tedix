/**
 * Everyday English and German words for things a name does not say. Quick
 * search matches them; nothing shows them. A new feature adds its words here,
 * on the entry that leads to it, instead of adding an entry.
 */

/** By Quick search command id. */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
	"create-task":
		"todo reminder photo camera picture aufgabe erinnerung foto kamera bild",
	"page-chat":
		"pin pinned message compare two models repeatable task reuse hand over share with teammate undo changes correction customer page " +
		"anpinnen anheften nachricht modelle vergleichen wiederholbar vorlage übergeben kollege teilen rückgängig änderungen korrektur kunde kundenseite",
	"page-workspaces":
		"change several tasks at once bulk archive completed tasks client approve draft " +
		"mehrere aufgaben ändern sammelbearbeitung erledigte archivieren kunde freigeben entwurf",
	"page-outputs":
		"public link password end links restore version history copy sheet new year translation " +
		"öffentliche links passwort beenden wiederherstellen versionsverlauf tabelle kopieren neues jahr übersetzung",
	"page-blueprints":
		"onboarding first week new member checklist einarbeitung erste woche neues mitglied vorlage",
	"page-team":
		"email mail attachments file away cover e-mail anhänge ablegen postfach",
	"page-compute":
		"credits spend cost weekly guthaben verbrauch kosten woche ausgaben",
	"page-usage-budgets": "cap limit obergrenze grenze",
	"page-admin-billing":
		"credit cap limit close kreditgrenze obergrenze guthaben",
	"page-schedules":
		"changed since last run cover schedule seit letztem lauf änderungen vertretung zeitplan erinnerung",
	"page-account-settings":
		"theme dark light mode appearance settings away holiday vacation cover " +
		"darstellung dunkel hell einstellungen abwesenheit urlaub vertretung",
	"page-this-mac": "control mac routine actions mac steuern routineaktionen",
};

/** By a workspace app starter's app name, lowercase. */
const STARTER_ALIASES: Readonly<Record<string, string>> = {
	bookings: "room book reserve van camera raum buchen buchung reservieren",
	"team vote": "poll survey choose abstimmung abstimmen umfrage",
	"request form": "form intake anfrage formular",
	"quarter close": "scorecard goals quartal quartalsabschluss ziele",
	"weekly goal check-in": "goal progress risk ziel fortschritt risiko",
	"host agent": "runner provider agenten",
	"sign-off": "signature approval unterschrift freigabe unterschreiben",
	"translation review": "translate german english übersetzung übersetzen",
	"publish handbook": "handbook policy review owner handbuch richtlinie",
	"team absences": "holiday vacation leave urlaub abwesenheit krank",
	"weekly hours": "timesheet time tracking stunden zeiterfassung",
	"workshop tools": "equipment loan borrow werkzeug ausleihen geräte",
	"design review": "feedback picture entwurf gestaltung",
	"receipt review": "expenses trip receipts spesen belege quittung reise",
	"receipt reconciliation": "bank statement belege kontoauszug abgleich",
	"contract reminders": "notice deadline vertrag kündigungsfrist erinnerung",
	"customer updates": "milestone newsletter kunden neuigkeiten meilenstein",
	"letter drafts": "mail merge letter brief serienbrief",
	"collect replies": "questionnaire answers antworten sammeln fragebogen",
	"call follow-ups": "phone name correction anruf telefonat korrektur",
	"event prep": "event planning veranstaltung termin planen",
	"holiday handoff": "vacation cover urlaub übergabe vertretung",
	"month close": "monthly record monatsabschluss",
	"programme notices": "schedule change guests programm änderungen gäste",
	"quote handoff": "order invoice angebot auftrag rechnung",
	"weekly tasks": "due this week fällig diese woche aufgaben",
	"work outcomes": "model compare results ergebnisse modelle",
	"work progress": "blockers status fortschritt stand",
};

export function starterAliases(appName: string): string {
	return STARTER_ALIASES[appName.toLowerCase()] ?? "";
}

/**
 * German for what Control Mac shows. The app keeps every message in English
 * inside: results are compared as codes and read by the planning model. Only
 * the place that puts a message on screen passes it through here. Anything
 * unknown, such as the model's own answer, stays as it is.
 */
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";

/** Why the API refused screen analysis: its own words, then ours. */
export const DENIALS: Record<RuntimeEntitlementDenialCode, [string, string]> = {
	eu_provider_pool_required: [
		"An approved regional provider pool is required.",
		"Ein zugelassener regionaler Anbieterpool ist erforderlich.",
	],
	eu_provider_route_required: [
		"An approved regional model route is required.",
		"Eine zugelassene regionale Modellroute ist erforderlich.",
	],
	eu_provider_credential_required: [
		"A regional provider credential is required.",
		"Ein regionaler Anbieterzugang ist erforderlich.",
	],
	residency_policy_unavailable: [
		"The data residency policy could not be read.",
		"Die Richtlinie zum Speicherort der Daten konnte nicht gelesen werden.",
	],
	entitlement_not_configured: [
		"This organization has no plan yet, so AI is paused.",
		"Diese Organisation hat noch keinen Tarif. KI ist deshalb angehalten.",
	],
	entitlement_inactive: [
		"This organization's plan is not active, so AI is paused.",
		"Der Tarif dieser Organisation ist nicht aktiv. KI ist deshalb angehalten.",
	],
	entitlement_period_inactive: [
		"This organization's trial or billing period has ended, so AI is paused.",
		"Der Test- oder Abrechnungszeitraum dieser Organisation ist abgelaufen. KI ist deshalb angehalten.",
	],
	billing_not_configured: [
		"This organization has no plan yet, so AI is paused.",
		"Diese Organisation hat noch keinen Tarif. KI ist deshalb angehalten.",
	],
	subscription_inactive: [
		"This organization's subscription needs attention, so AI is paused.",
		"Das Abonnement dieser Organisation braucht Aufmerksamkeit. KI ist deshalb angehalten.",
	],
	billing_period_inactive: [
		"This organization's trial or billing period has ended, so AI is paused.",
		"Der Test- oder Abrechnungszeitraum dieser Organisation ist abgelaufen. KI ist deshalb angehalten.",
	],
	monthly_credit_limit_reached: [
		"There aren't enough Tedix credits left for this reply. On Settings > Providers, an organization owner can add the organization's own API key, or turn Tedix credits off so chat uses Claude Code on your own computer. They can also buy a credit pack in Billing.",
		"Das Tedix-Kreditlimit ist erreicht. Ein Inhaber der Organisation kann unter „Abrechnung“ das Limit erhöhen oder Guthaben hinzufügen.",
	],
	credits_set_aside: [
		"The credits left are set aside for replies in progress. Credits they don't use come back when they end. Try again shortly.",
		"Das restliche Guthaben ist für laufende Antworten reserviert. Nicht genutztes Guthaben kommt danach zurück. Versuche es gleich noch einmal.",
	],
	tedi_monthly_credit_cap_reached: [
		"This tedi doesn't have enough credits left under its monthly credit cap. Ask an organization owner or admin to raise it in Billing > Limits > Monthly credit caps.",
		"Dieser Tedi hat unter seinem monatlichen Kreditlimit nicht mehr genug Guthaben. Bitte einen Inhaber oder Admin der Organisation, es unter Billing > Limits > Monthly credit caps zu erhöhen.",
	],
	member_monthly_credit_cap_reached: [
		"You don't have enough credits left under your monthly credit cap. Ask an organization owner or admin to raise it or grant extra credits in Billing > Limits > Monthly credit caps.",
		"Du hast unter deinem monatlichen Kreditlimit nicht mehr genug Guthaben. Bitte einen Inhaber oder Admin der Organisation, es unter Billing > Limits > Monthly credit caps zu erhöhen.",
	],
	pricing_unavailable: [
		"Model pricing is not available yet.",
		"Für das Modell gibt es noch keine Preise.",
	],
	model_tier_not_allowed: [
		"This model tier is not allowed by the current plan.",
		"Diese Modellstufe ist im aktuellen Tarif nicht erlaubt.",
	],
	work_budget_exhausted: [
		"This Work's credit budget is used up. An owner can raise the budget on the Work Item, its project, case or objective.",
		"Das Guthabenbudget dieser Aufgabe ist aufgebraucht. Ein Inhaber kann es am Work Item, Projekt, Fall oder Ziel erhöhen.",
	],
	model_route_unavailable: [
		"The organization's model route could not serve this request. An organization owner can review its model route settings.",
		"Die Modellroute der Organisation konnte diese Anfrage nicht bedienen. Ein Inhaber der Organisation kann die Einstellungen der Modellroute prüfen.",
	],
	provider_key_unavailable: [
		"The organization's own provider key could not be used. An organization owner can test or replace it on Settings > Providers.",
		"Der eigene Anbieterschlüssel der Organisation konnte nicht verwendet werden. Ein Inhaber kann ihn unter Settings > Providers testen oder ersetzen.",
	],
	provider_spend_limit_reached: [
		"The organization's own provider key reached its monthly spend limit. An organization owner can raise or remove the limit on Settings > Providers.",
		"Der eigene Anbieterschlüssel der Organisation hat sein monatliches Ausgabenlimit erreicht. Ein Inhaber kann das Limit unter Settings > Providers erhöhen oder entfernen.",
	],
	tedix_credits_off: [
		"Tedix credits are off for this organization, so Tedix runs no AI for it. Chat answers through Claude Code signed in on your own computer; for anything else, an organization owner can add the organization's own API key on Settings > Providers, or switch Tedix credits back on there.",
		"Tedix-Guthaben ist für diese Organisation ausgeschaltet, deshalb führt Tedix keine KI für sie aus. Der Chat antwortet über Claude Code auf deinem Computer. Für alles andere kann ein Inhaber unter Settings > Providers einen eigenen API-Schlüssel hinterlegen oder Tedix-Guthaben wieder einschalten.",
	],
};

/** Whole messages, as the app writes them. */
const MESSAGES: Record<string, string> = {
	// The approval and the screen.
	"No one answered the approval within 30 seconds. Run the task again.":
		"Innerhalb von 30 Sekunden hat niemand die Freigabe beantwortet. Führe die Aufgabe erneut aus.",
	"The approval expired before the action could run. Run the task again.":
		"Die Freigabe ist abgelaufen, bevor die Aktion ausgeführt werden konnte. Führe die Aufgabe erneut aus.",
	"Cancelled. You declined the approval.":
		"Abgebrochen. Du hast die Freigabe abgelehnt.",
	"Could not get a fresh picture. Try again.":
		"Es kam kein neues Bild an. Versuche es noch einmal.",
	"Tedix Cloud didn’t open the screen analysis stream in time. Check your connection and try again.":
		"Tedix Cloud hat die Bildschirmanalyse nicht rechtzeitig gestartet. Prüfe die Verbindung und versuche es noch einmal.",
	"The connection to Tedix was lost. Try again.":
		"Die Verbindung zu Tedix ist abgebrochen. Versuch es noch einmal.",
	"Screen analysis timed out. Check the screen before retrying.":
		"Die Bildschirmanalyse hat zu lange gedauert. Sieh dir den Bildschirm an, bevor du es noch einmal versuchst.",
	"No organization is open. Open an organization in Tedix, then reopen Control Mac.":
		"Keine Organisation ist geöffnet. Öffne eine Organisation in Tedix und dann Control Mac erneut.",
	// The local model.
	"The local model didn’t finish screen analysis within 60 seconds. Check that the model is loaded and try again.":
		"Das lokale Modell hat die Bildschirmanalyse nicht innerhalb von 60 Sekunden beendet. Prüfe, ob das Modell geladen ist, und versuche es noch einmal.",
	"The connection to the local model failed. Check that the server is running.":
		"Die Verbindung zum lokalen Modell ist fehlgeschlagen. Prüfe, ob der Server läuft.",
	"The local model’s response was cut off. Check the server log and try again.":
		"Die Antwort des lokalen Modells wurde abgeschnitten. Sieh im Serverprotokoll nach und versuche es noch einmal.",
	"The local server returned an error. Check the loaded model and server log.":
		"Der lokale Server hat einen Fehler gemeldet. Prüfe das geladene Modell und das Serverprotokoll.",
	"The local model returned no text. Check that the model supports images and structured output.":
		"Das lokale Modell hat keinen Text geliefert. Prüfe, ob es Bilder und strukturierte Ausgaben unterstützt.",
	"The local model returned an unreadable response. Check that it supports structured output.":
		"Das lokale Modell hat unlesbar geantwortet. Prüfe, ob es strukturierte Ausgaben unterstützt.",
	// Results of a task.
	"Session stopped.": "Sitzung beendet.",
	"Sharing stopped.": "Freigabe beendet.",
	"Screen sharing ended.": "Die Bildschirmfreigabe ist beendet.",
	"Stopped.": "Gestoppt.",
	"You pressed Stop.": "Du hast Stopp gedrückt.",
	"Stopped · Microphone off": "Gestoppt · Mikrofon aus",
	"Task cancelled.": "Aufgabe abgebrochen.",
	"Cancelled. Ask again.": "Abgebrochen. Frag noch einmal.",
	"Cancelled. Wait for a new request.":
		"Abgebrochen. Warte auf eine neue Anfrage.",
	"I didn't start that. Say it again if you still want it.":
		"Ich habe das nicht gestartet. Sag es noch einmal, wenn du es noch willst.",
	"Cancelled, and stopped watching. Wait for a new request.":
		"Abgebrochen, und das Beobachten ist beendet. Warte auf eine neue Anfrage.",
	"Cancelled at the Mac.": "Am Mac abgebrochen.",
	"Step limit reached. Ask to continue.":
		"Die Höchstzahl an Schritten ist erreicht. Bitte darum, weiterzumachen.",
	"You used the mouse or keyboard, so I stopped. Ask again to go on.":
		"Du hast Maus oder Tastatur benutzt, deshalb habe ich angehalten. Frag noch einmal, um weiterzumachen.",
	"Could not check the screen. Try again.":
		"Der Bildschirm konnte nicht geprüft werden. Versuche es noch einmal.",
	"The Mac action was interrupted or unavailable.":
		"Die Mac-Aktion wurde unterbrochen oder ist nicht verfügbar.",
	"No Mac action was taken. I didn't receive a new spoken request.":
		"Auf dem Mac wurde nichts getan. Ich habe keine neue gesprochene Anfrage erhalten.",
	"Could not perform the Mac action.":
		"Die Mac-Aktion konnte nicht ausgeführt werden.",
	"The request was interrupted.": "Die Anfrage wurde unterbrochen.",
	"That request was interrupted.": "Diese Anfrage wurde unterbrochen.",
	"done: That was the last step.": "done: Das war der letzte Schritt.",
	"done: Already done.": "done: Schon erledigt.",
	"done: Already in front.": "done: Ist schon im Vordergrund.",
	"done: Typed the text and pressed Save.":
		"done: Text eingegeben und Speichern gedrückt.",
	"done: Saved the summary in Notes.":
		"done: Zusammenfassung in Notizen gesichert.",
	"Not typed: what I read differs from the text on screen. Check the source and copy it yourself.":
		"Nicht eingegeben: Was ich gelesen habe, weicht vom Text auf dem Bildschirm ab. Prüfe die Quelle und kopiere den Text selbst.",
	"Not typed: I could not find this text in its source. Check the source and copy it yourself.":
		"Nicht eingegeben: Ich habe diesen Text in der Quelle nicht gefunden. Prüfe die Quelle und kopiere den Text selbst.",
	"Not typed: I could not confirm a text in its source. Check what is there and copy the text yourself.":
		"Nicht eingegeben: Ich konnte einen Text nicht in seiner Quelle bestätigen. Prüfe, was dort steht, und kopiere den Text selbst.",
	"Not typed: I could not tell which source value to use. Check the source and copy it yourself.":
		"Nicht eingegeben: Ich konnte nicht feststellen, welcher Wert aus der Quelle gemeint war. Prüfe die Quelle und kopiere den Wert selbst.",
	"Not pasted: I could not tell which source value to use. Check the source and copy it yourself.":
		"Nicht eingefügt: Ich konnte nicht feststellen, welcher Wert aus der Quelle gemeint war. Prüfe die Quelle und kopiere den Wert selbst.",
	"I sent some text input, but could not confirm all requested text. Check the destination and source before continuing.":
		"Ich habe Text gesendet, konnte aber nicht den gesamten angeforderten Text bestätigen. Prüfe das Ziel und die Quelle, bevor du fortfährst.",
	"I typed the text but could not check it against its source. Check it before you use it.":
		"Ich habe den Text eingegeben, konnte ihn aber nicht mit der Quelle abgleichen. Prüfe ihn, bevor du ihn verwendest.",
	"The pointer was on a different control. I stopped before clicking it.":
		"Der Zeiger war auf einem anderen Bedienelement. Ich habe vor dem Klick angehalten.",
	"The model could not say what to do next. Try other words.":
		"Das Modell konnte nicht sagen, wie es weitergeht. Formuliere es anders.",
	"The screen keeps changing. Ask again when it is still.":
		"Der Bildschirm ändert sich ständig. Frag noch einmal, wenn er ruhig ist.",
	"The screen is moving near the target. Ask again when it is still.":
		"Neben dem Ziel bewegt sich etwas. Frag noch einmal, wenn der Bildschirm ruhig ist.",
	"I couldn’t see the region to wait on.":
		"Ich konnte den Bereich nicht sehen, auf den ich warten soll.",
	"I stopped waiting after 30 seconds without a change.":
		"Ich habe nach 30 Sekunden ohne Änderung aufgehört zu warten.",
	"I stopped waiting because the active window changed.":
		"Ich habe aufgehört zu warten, weil sich das aktive Fenster geändert hat.",
	"I stopped waiting because the shared picture changed size or disappeared.":
		"Ich habe aufgehört zu warten, weil sich die Größe des geteilten Bildes geändert hat oder es verschwunden ist.",
	"I stopped waiting because the target changed or the wait expired.":
		"Ich habe aufgehört zu warten, weil sich das Ziel geändert hat oder die Wartezeit abgelaufen ist.",
	"blocked: I couldn’t locate a region to wait on.":
		"blocked: Ich habe keinen Bereich gefunden, auf den ich warten kann.",
	// The window and the target.
	"I could not bring that window to the front. Bring it forward and ask again.":
		"Ich konnte das Fenster nicht nach vorne holen. Hole es selbst nach vorne und frag noch einmal.",
	"I keep switching between two windows that cover each other. Put them side by side and ask again.":
		"Ich wechsle ständig zwischen zwei Fenstern, die sich verdecken. Lege sie nebeneinander und frag noch einmal.",
	"I keep going round the same steps without getting further, so I stopped. Put the windows side by side and ask again.":
		"Ich drehe mich bei denselben Schritten im Kreis, deshalb habe ich aufgehört. Lege die Fenster nebeneinander und frag noch einmal.",
	"Target changed. Check the window and ask again.":
		"Das Ziel hat sich geändert. Prüfe das Fenster und frag noch einmal.",
	"Moved. Check the latest screen.":
		"Das Ziel hat sich verschoben. Sieh dir den aktuellen Bildschirm an.",
	"Changed. A macOS alert was showing.":
		"Geändert. Eine Meldung von macOS war zu sehen.",
	"Could not confirm that the reviewed window has the keyboard. Click into it and ask again.":
		"Ich konnte nicht bestätigen, dass das geprüfte Fenster die Tastatur hat. Klicke hinein und frag noch einmal.",
	"The correction field is open.": "Das Korrekturfeld ist offen.",
	"No matching request.": "Keine passende Anfrage.",
	"Action sent. Check the newly opened page.":
		"Aktion gesendet. Prüfe die neu geöffnete Seite.",
	"Action sent. Check whether the requested window opened before repeating it.":
		"Aktion gesendet. Prüfe vor dem Wiederholen, ob sich das gewünschte Fenster geöffnet hat.",
	"Could not confirm the requested window. Please bring it forward.":
		"Ich konnte das gewünschte Fenster nicht bestätigen. Hole es bitte nach vorne.",
	"The action’s scheduled time passed.":
		"Der geplante Zeitpunkt der Aktion ist vorbei.",
	"This action can’t run at a scheduled time.":
		"Diese Aktion kann nicht zu einer geplanten Zeit laufen.",
	"Could not verify the edit. Check the field before trying again.":
		"Die Änderung konnte nicht geprüft werden. Sieh dir das Feld an, bevor du es noch einmal versuchst.",
	"This field doesn’t support inserting exact text.":
		"In dieses Feld lässt sich kein exakter Text einfügen.",
	"The window changed. Check whether the action went through before trying again.":
		"Das Fenster hat sich geändert. Prüfe vor dem nächsten Versuch, ob die Aktion ausgeführt wurde.",
	"Could not confirm the action. Check what happened before trying again.":
		"Die Aktion konnte nicht bestätigt werden. Prüfe vor dem nächsten Versuch, was passiert ist.",
	"The window changed.": "Das Fenster hat sich geändert.",
	"The window changed. Ask again in the window you mean.":
		"Das Fenster hat sich geändert. Frag im gewünschten Fenster noch einmal.",
	"The active window changed.": "Das aktive Fenster hat sich geändert.",
	"The foreground app changed. Ask again.":
		"Die App im Vordergrund hat sich geändert. Frag noch einmal.",
	"The cursor or selection moved.":
		"Der Cursor oder die Auswahl hat sich bewegt.",
	"Control Mac moved.": "Control Mac wurde verschoben.",
	"There’s no room to move the Control Mac toolbar away from the target.":
		"Die Leiste von Control Mac lässt sich nicht vom Ziel wegschieben.",
	"I only open an app your request names. Say “open” and its name.":
		"Ich öffne nur eine App, die deine Anfrage nennt. Sag „öffne“ und ihren Namen.",
	"The target changed or is protected.":
		"Das Ziel hat sich geändert oder ist geschützt.",
	"Respond to the macOS screen access prompt. If you allow access, run the task again.":
		"Beantworte die macOS-Abfrage zum Bildschirmzugriff. Wenn du den Zugriff erlaubst, starte die Aufgabe erneut.",
	"This would repeat the last step.":
		"Das würde den letzten Schritt wiederholen.",
	"Keep the shared window visible and try again.":
		"Lass das geteilte Fenster sichtbar und versuche es noch einmal.",
	"Bring the app you want to control to the front.":
		"Hole die App, die du steuern willst, nach vorne.",
	"Bring the app you want to control to the front and reopen Control Mac.":
		"Hole die App, die du steuern willst, nach vorne und öffne Control Mac erneut.",
	"The window in front is hidden from me. Bring another one to the front.":
		"Das vordere Fenster ist vor mir ausgeblendet. Hole ein anderes nach vorne.",
	"The window in front is on another display. Click into one on the shared display first.":
		"Das vordere Fenster ist auf einem anderen Bildschirm. Klicke zuerst in eines auf dem geteilten Bildschirm.",
	"Bring the shared window forward before waiting.":
		"Hole vor dem Warten das geteilte Fenster nach vorne.",
	"Bring the shared window to the front before continuing.":
		"Hole das geteilte Fenster nach vorne, bevor es weitergeht.",
	"The action is outside the shared window.":
		"Die Aktion liegt außerhalb des geteilten Fensters.",
	"Waiting for the full request.": "Warte auf die vollständige Anfrage.",
	"Bring the window forward manually. Automatic control is unavailable.":
		"Hole das Fenster selbst nach vorne. Automatische Steuerung ist nicht verfügbar.",
	"This window is hidden or unavailable.":
		"Dieses Fenster ist ausgeblendet oder nicht verfügbar.",
	"That window belongs to an app this task has not used. Bring it to the front and ask again.":
		"Dieses Fenster gehört zu einer App, die diese Aufgabe noch nicht benutzt hat. Hole es nach vorne und frag noch einmal.",
	"Bring that window onto the shared display first.":
		"Ziehe das Fenster zuerst auf den geteilten Bildschirm.",
	"Bring the requested browser forward first.":
		"Hole zuerst den gewünschten Browser nach vorne.",
	"I can’t see that app on the shared display.":
		"Ich sehe diese App nicht auf dem geteilten Bildschirm.",
	"Ask for a summary on the shared display first.":
		"Bitte zuerst um eine Zusammenfassung auf dem geteilten Bildschirm.",
	"Notes is no longer in front.": "Notizen ist nicht mehr im Vordergrund.",
	"Check the new note.": "Prüfe die neue Notiz.",
	"Could not prepare the note.": "Die Notiz konnte nicht vorbereitet werden.",
	"Cannot open that site.": "Diese Seite lässt sich nicht öffnen.",
	"Cannot open that app.": "Diese App lässt sich nicht öffnen.",
	"Cannot focus that window.": "Dieses Fenster lässt sich nicht aktivieren.",
	"Unsupported command.": "Dieser Befehl wird nicht unterstützt.",
	"Background control supports buttons, empty text fields and drags within one window.":
		"Im Hintergrund gehen nur Knöpfe, leere Textfelder und Ziehen innerhalb eines Fensters.",
	"Can't use this control in the background. Turn off “Keep the pointer in place” and try again.":
		"Dieses Bedienelement geht nicht im Hintergrund. Schalte „Mauszeiger an Ort und Stelle lassen“ aus und versuche es noch einmal.",
	"I can't point at something in the background. Turn off background control first.":
		"Im Hintergrund kann ich auf nichts zeigen. Schalte zuerst die Hintergrundsteuerung aus.",
	// Why a step asks first.
	"The window is in the background.": "Das Fenster ist im Hintergrund.",
	"Input Monitoring is unavailable.":
		"Die Eingabeüberwachung ist nicht verfügbar.",
	"Input Monitoring is unavailable. Control Mac cannot pause for your input.":
		"Die Eingabeüberwachung ist nicht verfügbar. Control Mac kann nicht pausieren, wenn du etwas eingibst.",
	"This app or window always needs approval.":
		"Diese App oder dieses Fenster braucht immer eine Freigabe.",
	"Tedix does not act in this app. Do this step yourself.":
		"Tedix handelt in dieser App nicht. Führe diesen Schritt selbst aus.",
	"This repeats the last action.": "Das wiederholt die letzte Aktion.",
	"Opening another app needs approval.":
		"Eine andere App zu öffnen braucht eine Freigabe.",
	"This is a dialog.": "Das ist ein Dialog.",
	"Tedix couldn't verify the control.":
		"Tedix konnte das Bedienelement nicht prüfen.",
	"This text ends with Return, which can send or confirm.":
		"Der Text endet mit der Eingabetaste. Das kann etwas senden oder bestätigen.",
	"Delete outside a text field.": "Löschen außerhalb eines Textfelds.",
	"Return can send or confirm here.":
		"Die Eingabetaste kann hier etwas senden oder bestätigen.",
	"This key combination needs approval.":
		"Diese Tastenkombination braucht eine Freigabe.",
	"Dragging in Finder can move or delete files.":
		"Ziehen im Finder kann Dateien verschieben oder löschen.",
	"The model was not sure this step is routine.":
		"Das Modell war nicht sicher, dass dieser Schritt Routine ist.",
	"Tedix couldn't tell what this control does.":
		"Tedix konnte nicht erkennen, was dieses Bedienelement tut.",
	// Permissions, sign-in and setup.
	"macOS may be asking for screen access. Answer it, then run the task again.":
		"macOS fragt vielleicht nach dem Bildschirmzugriff. Beantworte die Frage und führe die Aufgabe erneut aus.",
	"Screen Recording is not allowed in System Settings.":
		"Die Bildschirmaufnahme ist in den Systemeinstellungen nicht erlaubt.",
	"Allow Tedix to control your Mac in Privacy & Security, then run the task again.":
		"Erlaube Tedix unter „Datenschutz & Sicherheit“, deinen Mac zu steuern, und führe die Aufgabe erneut aus.",
	"Manual review · Input Monitoring unavailable":
		"Manuelle Prüfung · Eingabeüberwachung nicht verfügbar",
	"Could not download the language. Voice still works.":
		"Die Sprache konnte nicht geladen werden. Spracheingabe geht weiterhin.",
	"Mac busy or locked.": "Der Mac ist beschäftigt oder gesperrt.",
	"Reopen Control Mac to start live voice.":
		"Öffne Control Mac erneut, um Live-Sprache zu starten.",
	"Start sharing the display again.": "Starte die Bildschirmfreigabe erneut.",
	"Sign in to Tedix Cloud and reopen Control Mac.":
		"Melde dich bei Tedix Cloud an und öffne Control Mac erneut.",
	"Sign in to Tedix and reopen Control Mac.":
		"Melde dich bei Tedix an und öffne Control Mac erneut.",
	"Reopen Control Mac after signing in to Tedix Cloud.":
		"Melde dich bei Tedix Cloud an und öffne dann Control Mac erneut.",
	"Sign in to Tedix again to use live voice.":
		"Melde dich erneut bei Tedix an, um Live-Sprache zu nutzen.",
	"Voice sign-in failed":
		"Die Anmeldung für die Spracheingabe ist fehlgeschlagen.",
	"Select a running local vision model.":
		"Wähle ein laufendes lokales Modell, das Bilder lesen kann.",
	"Enter your Azure resource name and sign in to Azure CLI, or choose a local vision model.":
		"Gib den Azure-Ressourcennamen ein und melde dich in der Azure CLI an, oder wähle ein lokales Modell, das Bilder lesen kann.",
	"The session ended.": "Die Sitzung ist beendet.",
	"Tedix could not use your Microsoft sign-in for Azure voice.":
		"Tedix konnte deine Microsoft-Anmeldung nicht für Azure-Sprache nutzen.",
	"Could not reach Azure.": "Azure ist nicht erreichbar.",
	"Azure did not return a voice connection.":
		"Azure hat keine Sprachverbindung geliefert.",
	"Could not connect to Azure.": "Keine Verbindung zu Azure möglich.",
	"Unknown error": "Unbekannter Fehler",
	"Finder could not open Downloads.":
		"Der Finder konnte „Downloads“ nicht öffnen.",
	"Opened Downloads in Finder.": "„Downloads“ im Finder geöffnet.",
	"That Finder action is unavailable.":
		"Diese Finder-Aktion ist nicht verfügbar.",
	"No readable PDF was found in Downloads.":
		"In „Downloads“ wurde keine lesbare PDF-Datei gefunden.",
	"Asked Finder to reveal the most recently modified PDF in Downloads.":
		"Der Finder soll die zuletzt geänderte PDF-Datei in „Downloads“ zeigen.",
	// Screen analysis.
	"The model could not read the screen or returned an invalid action.":
		"Das Modell konnte den Bildschirm nicht lesen oder hat keine gültige Aktion geliefert.",
	"The Tedix credit limit has been reached. An organization owner can raise the limit or add credits in Billing.":
		"Das Tedix-Kreditlimit ist erreicht. Ein Inhaber der Organisation kann unter „Abrechnung“ das Limit erhöhen oder Guthaben hinzufügen.",
	"Tedix Cloud couldn’t read the screen. Try again.":
		"Tedix Cloud konnte den Bildschirm nicht lesen. Versuche es noch einmal.",
	"Screen analysis is busy. Try again shortly.":
		"Die Bildschirmanalyse ist ausgelastet. Versuche es gleich noch einmal.",
	"Your workspace did not allow screen analysis.":
		"Dein Workspace hat die Bildschirmanalyse nicht erlaubt.",
	"Tedix sent a reply that couldn’t be read. Try again.":
		"Tedix hat eine unlesbare Antwort gesendet. Versuche es noch einmal.",
	"Azure screen analysis is busy. Azure didn’t say when to retry. Try again shortly.":
		"Die Bildschirmanalyse von Azure ist ausgelastet. Versuche es gleich noch einmal.",
	"Azure screen analysis is busy. You can try again now.":
		"Die Bildschirmanalyse von Azure war ausgelastet. Du kannst es jetzt noch einmal versuchen.",
	"Unsupported background action or missing window":
		"Diese Aktion geht nicht im Hintergrund, oder das Fenster fehlt.",
	"No active application": "Keine App ist aktiv.",
	"Invalid screen context": "Die Bildschirmdaten sind ungültig.",
	"Incomplete Azure screen plan":
		"Azure hat nur einen Teil des Plans geliefert.",
	"No next action": "Es gibt keinen nächsten Schritt.",
	"Invalid microphone frame": "Ungültige Daten vom Mikrofon.",
	// Voice.
	"The connection to Tedix was lost, so the live session ended.":
		"Die Verbindung zu Tedix ist abgebrochen, deshalb ist die Live-Sitzung beendet.",
	"Could not reach Tedix. Check your connection and try again.":
		"Tedix ist nicht erreichbar. Prüfe die Verbindung und versuche es noch einmal.",
	"The live session ended.": "Die Live-Sitzung ist beendet.",
	"Azure reported a voice session error. Reopen Control Mac to try again.":
		"Azure hat einen Fehler in der Sprachsitzung gemeldet. Öffne Control Mac erneut.",
	"The voice connection ended. Reopen the window to try again.":
		"Die Sprachverbindung ist beendet. Öffne das Fenster erneut.",
	"Live voice disconnected. Sharing stopped.":
		"Live-Sprache wurde getrennt. Freigabe beendet.",
	"The voice session ended unexpectedly.":
		"Die Sprachsitzung wurde unerwartet beendet.",
	"Azure did not start the voice session.":
		"Azure hat die Sprachsitzung nicht gestartet.",
	"Sharing ended. Reopen Control Mac to start again.":
		"Die Freigabe ist beendet. Öffne Control Mac erneut.",
	"Live voice stopped. Please try again.":
		"Live-Sprache wurde beendet. Versuche es noch einmal.",
	"Please start again with a shorter request.":
		"Starte noch einmal mit einer kürzeren Anfrage.",
	"Live voice unavailable.": "Live-Sprache ist nicht verfügbar.",
	"Live voice could not reconnect.":
		"Live-Sprache konnte nicht neu verbunden werden.",
	"Voice unavailable. Check your Tedix Cloud connection or type a task.":
		"Spracheingabe nicht verfügbar. Prüfe die Verbindung zu Tedix Cloud oder tippe eine Aufgabe.",
	"Check local speech on port 8081 and your Mac voice.":
		"Prüfe die lokale Spracherkennung auf Port 8081 und die Stimme deines Mac.",
	"Could not transcribe speech.":
		"Die Sprache konnte nicht in Text umgewandelt werden.",
	"I couldn't make out the request. Please say it again.":
		"Ich habe die Anfrage nicht verstanden. Sag sie bitte noch einmal.",
	"Microphone connection interrupted.":
		"Die Verbindung zum Mikrofon wurde unterbrochen.",
	"Could not start sharing.": "Die Freigabe konnte nicht gestartet werden.",
	"Could not interrupt the task. Sharing stopped.":
		"Die Aufgabe ließ sich nicht unterbrechen. Freigabe beendet.",
	"I heard more speech before the previous request finished.":
		"Ich habe weitere Worte gehört, bevor die letzte Anfrage fertig war.",
	"Live voice didn't send a request to Control Mac. ":
		"Live-Sprache hat keine Anfrage an Control Mac gesendet. ",
	// The bar.
	Listening: "Hört zu",
	"Listening · Screen shared": "Hört zu · Bildschirm geteilt",
	"Listening · Live paused": "Hört zu · Live pausiert",
	"Connecting live voice…": "Live-Sprache wird verbunden…",
	"Transcribing…": "Wird in Text umgewandelt…",
	"Transcribing locally…": "Wird lokal in Text umgewandelt…",
	"Cancelled · Listening": "Abgebrochen · Hört zu",
	"Cancelled · Screen shared": "Abgebrochen · Bildschirm geteilt",
	"Speech service changed · Please repeat":
		"Spracherkennung gewechselt · Bitte wiederholen",
	"Watching · Screen shared": "Beobachtet · Bildschirm geteilt",
	"Watching. I'll tell you here.": "Ich beobachte das und sage hier Bescheid.",
	"Working…": "Arbeitet…",
	"Your turn · I wait until you did it":
		"Du bist dran · Ich warte, bis du es getan hast",
	"That moved out of view · Looking again":
		"Das ist aus dem Blick geraten · Ich sehe noch einmal nach",
	"Waiting for the screen": "Warte auf den Bildschirm",
	"Review action · Sharing": "Aktion prüfen · Freigabe läuft",
	"Stopped repeating keys. No visible change.":
		"Tasten werden nicht mehr wiederholt. Es hat sich nichts sichtbar geändert.",
	"Sharing stopped": "Freigabe beendet",
	// Buttons and short lines the page writes itself.
	Draw: "Zeichnen",
	"Erase drawings": "Zeichnungen löschen",
	Dismiss: "Schließen",
	"Clear drawing": "Zeichnung löschen",
	"Try again.": "Versuche es noch einmal.",
	"Open setup": "Einrichtung öffnen",
	"Run request": "Anfrage ausführen",
	"Set up Tedix before using Control Mac. Sign in to Tedix Cloud or choose Try on this Mac.":
		"Richte Tedix ein, bevor du Control Mac nutzt. Melde dich bei Tedix Cloud an oder wähle „Auf diesem Mac ausprobieren“.",
	"A program on this Mac requested control. Run shares the chosen view with the selected model. Stop declines.":
		"Ein Programm auf diesem Mac möchte ihn steuern. „Anfrage ausführen“ teilt die gewählte Ansicht mit dem ausgewählten Modell. Stopp lehnt ab.",
	"The window from your last request is closed. Bring the one you mean to the front and ask again.":
		"Das Fenster deiner letzten Anfrage ist geschlossen. Hole das gewünschte Fenster nach vorne und frag noch einmal.",
	"Bring the shared window to the front, then review your request and select the window again.":
		"Hole das geteilte Fenster nach vorne. Prüfe deine Anfrage und wähle das Fenster erneut aus.",
	"Bring the window you mean to the front. Select Review request, then Run text.":
		"Hole das gemeinte Fenster nach vorne. Wähle „Anfrage prüfen“ und dann „Ausführen“.",
	"Could not fill chat. Copy this draft into a new conversation.":
		"Der Chat konnte nicht ausgefüllt werden. Kopiere den Entwurf in eine neue Unterhaltung.",
	"I can't tell from this picture. Try asking in other words.":
		"Das kann ich auf diesem Bild nicht erkennen. Formuliere die Frage anders.",
	"Could not read the document.": "Das Dokument konnte nicht gelesen werden.",
	// Watching the screen.
	"Nothing is being watched.": "Es wird nichts beobachtet.",
	"Stopped watching.": "Beobachten beendet.",
	"Nothing was handed over. Your last request got no answer, so it may have asked to be shown. Say “never mind” or press Stop, then ask again.":
		"Nichts wurde übergeben. Deine letzte Anfrage blieb ohne Antwort und wollte vielleicht etwas gezeigt bekommen. Sag „vergiss es“ oder drücke Stopp und frag dann noch einmal.",
	"I can't see that on the shared screen.":
		"Das sehe ich auf dem geteilten Bildschirm nicht.",
	"I stopped watching because I could not check the screen. Try again.":
		"Ich habe aufgehört zu beobachten, weil ich den Bildschirm nicht prüfen konnte. Versuche es noch einmal.",
	"Waiting to see the shared window again":
		"Warte, bis das geteilte Fenster wieder zu sehen ist",
	// Jobs handed to an agent.
	"Tedix did not answer. Try again.":
		"Tedix hat nicht geantwortet. Versuche es noch einmal.",
	"What should be done?": "Was soll getan werden?",
	"The account or organization changed, so I left that answer out. Ask again.":
		"Das Konto oder die Organisation hat gewechselt, deshalb habe ich die Antwort weggelassen. Frag noch einmal.",
	"The account or organization changed while I was handing the job over, so I left the answer out. Do not ask for the job again. Go back to where you were and ask “What is it doing?”, or look on the Work page there.":
		"Das Konto oder die Organisation hat gewechselt, während ich den Auftrag übergeben habe, deshalb habe ich die Antwort weggelassen. Gib den Auftrag nicht noch einmal. Geh dorthin zurück, wo du warst, und frag „Was macht der Agent?“, oder sieh dort auf der Work-Seite nach.",
	"The account or organization changed, so I left the stop result out. Check the Work page where you asked to stop.":
		"Das Konto oder die Organisation hat gewechselt. Sieh auf der Work-Seite nach, auf der du den Auftrag anhalten wolltest.",
	"Posted. An owner or admin has to accept it before it starts":
		"Erstellt. Ein Inhaber oder Admin muss es annehmen, bevor es startet",
	"Posted, but not started. Open it to start it":
		"Erstellt, aber nicht gestartet. Öffne es, um es zu starten",
	"Look on the Work page before you ask again.":
		"Sieh auf der Work-Seite nach, bevor du noch einmal fragst.",
	"Choose a folder to work in first. Then a coding app or a tedi can take this.":
		"Wähle zuerst einen Ordner zum Arbeiten. Dann kann eine Coding-App oder ein Tedi das übernehmen.",
	"No coding app or tedi is ready on this Mac yet.":
		"Auf diesem Mac ist noch keine Coding-App und kein Tedi bereit.",
	"Sign in to Tedix first. Then an agent can take this.":
		"Melde dich zuerst bei Tedix an. Dann kann ein Agent das übernehmen.",
	"Tedix may try again.": "Tedix versucht es vielleicht noch einmal.",
	"Tedix has not confirmed that yet.": "Tedix hat das noch nicht bestätigt.",
	"Its run ended without finishing. Open it to start it again.":
		"Sein Lauf ist geendet, ohne fertig zu werden. Öffne ihn, um ihn neu zu starten.",
	"The request was refused.": "Die Anfrage wurde abgelehnt.",
	"There is now a newer run of this job. To stop it, say your stop command again.":
		"Inzwischen gibt es einen neuen Lauf dieses Auftrags. Um ihn anzuhalten, sag deinen Stopp-Befehl noch einmal.",
	"Another account is signed in.": "Ein anderes Konto ist angemeldet.",
	"Open the workspace this belongs to in Tedix, or name a project.":
		"Öffne in Tedix den Workspace, zu dem das gehört, oder nenne ein Projekt.",
};

type Rule = [RegExp, (found: string[]) => string];

const KIND: Record<string, string> = {
	project: "Projekt",
	folder: "Ordner",
	workspace: "Workspace",
};
const JOB: Record<string, string> = {
	"has not started yet": "hat noch nicht angefangen",
	"is working on it": "arbeitet daran",
	"is paused": "ist pausiert",
	"is on hold": "ist zurückgestellt",
	"had a failed run": "hatte einen fehlgeschlagenen Lauf",
	"was asked to stop": "wurde zum Anhalten aufgefordert",
	"needs an answer from you": "braucht eine Antwort von dir",
	"is done": "ist fertig",
	"could not finish": "konnte nicht fertig werden",
	"was stopped": "wurde angehalten",
	"may not have been stopped": "wurde möglicherweise nicht angehalten",
	"may or may not have the job": "hat den Auftrag vielleicht bekommen",
	"did not get the job": "hat den Auftrag nicht bekommen",
};

/** Messages that carry a name, a number or another message. */
const RULES: Rule[] = [
	[/^Dismiss all (\d+)$/, ([count]) => `Alle ${count} schließen`],
	// First: a control, app or project name may read like a job. Each of these
	// starts with words no job message starts with.
	[
		/^Could not keep (.+) out of the picture\. Nothing is shared\.$/,
		([names]) =>
			`${names} ließ sich nicht aus dem Bild nehmen. Es wird nichts geteilt.`,
	],
	[
		/^“([\s\S]+)” needs approval\.$/,
		([name]) => `„${name}“ braucht eine Freigabe.`,
	],
	[
		/^More than one project fits “(.+)”\. Say its full name\.$/,
		([name]) => `Zu „${name}“ passen mehrere Projekte. Nenne den ganzen Namen.`,
	],
	[
		/^I can't find a project named “(.+)”\.$/,
		([name]) => `Ich finde kein Projekt namens „${name}“.`,
	],
	// Next: a job's title and an agent's answer may read like any message below.
	// Who does it has no colon, so the same words inside a title do not match.
	[
		/^([^:\n]+?) (has not started yet|is working on it|is paused|is on hold|had a failed run|was asked to stop|needs an answer from you|is done|could not finish|was stopped|may not have been stopped|may or may not have the job|did not get the job): ([\s\S]+)$/,
		([who, state, rest]) => {
			const [title, ...more] = rest!.split("\n");
			// Only what Control Mac itself adds: an agent's answer stays as written.
			const own =
				state === "has not started yet" ||
				state === "is on hold" ||
				state === "had a failed run" ||
				state === "was asked to stop" ||
				state?.startsWith("may") ||
				state?.startsWith("did not");
			return `${who} ${JOB[state!]}: ${[title, ...(own ? more.map(inGerman) : more)].join("\n")}`;
		},
	],
	// A job message ends with its place, whose name may read like the ones below.
	[
		/^Posted\. An owner or admin has to accept it before it starts: ([\s\S]+)\nIn (project|folder|workspace) (.+)\.$/,
		([title, kind, name]) =>
			`Erstellt. Ein Inhaber oder Admin muss es annehmen, bevor es startet: ${title}\nIn: ${KIND[kind!]} ${name}.`,
	],
	[
		/^Posted, but not started\. Open it to start it: ([\s\S]+)\nIn (project|folder|workspace) (.+)\.$/,
		([title, kind, name]) =>
			`Erstellt, aber nicht gestartet. Öffne es, um es zu starten: ${title}\nIn: ${KIND[kind!]} ${name}.`,
	],
	[
		/^I don't know whether ([^:\n]+?) got the job: ([\s\S]+)\nIn (project|folder|workspace) (.+)\.\nLook on the Work page before you ask again\.$/,
		([who, title, kind, name]) =>
			`Ich weiß nicht, ob ${who} den Auftrag bekommen hat: ${title}\nIn: ${KIND[kind!]} ${name}.\nSieh auf der Work-Seite nach, bevor du noch einmal fragst.`,
	],
	[
		/^([^:\n]+?) has the job: ([\s\S]+)\nIn (project|folder|workspace) (.+)\.$/,
		([who, title, kind, name]) =>
			`${who} hat den Auftrag: ${title}\nIn: ${KIND[kind!]} ${name}.`,
	],
	[
		/^([\s\S]+) Sharing stopped\.$/,
		([a]) => `${inGerman(a!)} Freigabe beendet.`,
	],
	[
		/^done: Brought ([\s\S]+) forward\.$/,
		([app]) => `done: ${app} nach vorne geholt.`,
	],
	[/^done: Requested (.+)\.$/, ([name]) => `done: Angefordert: ${name}.`],
	[
		/^done: Text inserted\.(?: ([\s\S]+))?$/,
		([more]) => `done: Text eingegeben.${more ? ` ${inGerman(more)}` : ""}`,
	],
	[/^Text inserted\.$/, () => "Text eingegeben."],
	[
		/^macOS changed (.+)\.$/,
		([changes]) => `macOS hat ${changes!.replace(/ to /g, " zu ")} geändert.`,
	],
	[
		/^([\s\S]+?) (macOS changed .+\.)$/,
		([before, changed]) => `${inGerman(before!)} ${inGerman(changed!)}`,
	],
	[/^Done: ([\s\S]+)\.$/, ([until]) => `Erledigt: ${until}.`],
	[
		/^I stopped watching\. I did not see this yet: ([\s\S]+)\.$/,
		([until]) =>
			`Ich habe aufgehört zu beobachten. Das habe ich noch nicht gesehen: ${until}.`,
	],
	[
		/^Watching for: ([\s\S]+) · (\d+) min left$/,
		([until, left]) => `Beobachtet: ${until} · noch ${left} Min.`,
	],
	[
		/^I am stuck at this step: ([\s\S]+)\. What should I do instead\?$/,
		([step]) =>
			`Ich komme bei diesem Schritt nicht weiter: ${step}. Was soll ich stattdessen tun?`,
	],
	[/^Hidden: (.+)$/, ([names]) => `Ausgeblendet: ${names}`],
	[
		/^Downloading language · (\d+) %$/,
		([part]) => `Sprache wird geladen · ${part} %`,
	],
	[
		/^The download did not finish\. ([\s\S]+)$/,
		([why]) => `Der Download wurde nicht fertig. ${inGerman(why!)}`,
	],
	[
		/^Azure could not start voice \(HTTP (\d+)\)\.$/,
		([status]) =>
			`Azure konnte die Spracheingabe nicht starten (HTTP ${status}).`,
	],
	[
		/^Screen analysis failed \((\d+)\)$/,
		([status]) => `Die Bildschirmanalyse ist fehlgeschlagen (${status}).`,
	],
	[
		/^Azure screen analysis is busy\. Try again in (\d+) seconds?\.$/,
		([seconds]) =>
			`Die Bildschirmanalyse von Azure ist ausgelastet. Versuche es in ${seconds} ${seconds === "1" ? "Sekunde" : "Sekunden"} noch einmal.`,
	],
	[
		/^There is no job from here\.$/,
		() => "Von hier aus gibt es keinen Auftrag.",
	],
	[/^There is no job to stop\.$/, () => "Es gibt keinen Auftrag zum Anhalten."],
	[
		/^(.+) has no job from here\.$/,
		([who]) => `${who} hat keinen Auftrag von hier.`,
	],
	[
		/^(.+) has no job to stop\.$/,
		([who]) => `${who} hat keinen Auftrag, der angehalten werden kann.`,
	],
	[/^Stopping (.+)\.$/, ([who]) => `${who} wird angehalten.`],
	[
		/^Do you mean the job (.+) has\? Say “.+$/,
		([who]) =>
			`Meinst du den Auftrag von ${who}? Sag „Stoppe ${who}“, um ihn anzuhalten, oder „Was macht ${who}?“ für den Stand. Für den Bildschirm sag, was du öffnen oder anklicken willst.`,
	],
	[
		/^Do you mean the job\? Say “.+$/,
		() =>
			"Meinst du den Auftrag? Sag „Stoppe den Auftrag“, um ihn anzuhalten, oder „Was macht er?“ für den Stand. Für den Bildschirm sag, was du öffnen oder anklicken willst.",
	],
	[
		/^I did not start a job for (.+)\. To start one, say what it should work on\. To stop one, say “Stop .+”\.$/,
		([who]) =>
			`Ich habe für ${who} keinen Auftrag gestartet. Um einen zu starten, sag, woran ${who} arbeiten soll. Um einen anzuhalten, sag „Stoppe ${who}“.`,
	],
	[
		/^I did not stop a job\. To stop one, say “Stop the job”\.$/,
		() =>
			"Ich habe keinen Auftrag angehalten. Um einen anzuhalten, sag „Stoppe den Auftrag“.",
	],
	[
		/^Tedix did not do that: ([\s\S]+)$/,
		([why]) => `Tedix hat das nicht getan: ${inGerman(why!)}`,
	],
	[
		/^(?:(.+) is not ready on this Mac\. )?Who should do it: (.+)\?$/,
		([who, names]) =>
			`${who ? `${who} ist auf diesem Mac nicht bereit. ` : ""}Wer soll das übernehmen: ${names!.replace(/,? or /g, " oder ")}?`,
	],
	[
		/^No computer that runs (.+) is connected to Tedix right now, so nobody can take this\. Tedi can: say “Ask Tedi to …”\.$/,
		([label]) =>
			`Gerade ist kein Computer mit ${label} mit Tedix verbunden, deshalb kann das niemand übernehmen. Tedi kann es: Sag „Ask Tedi to …“.`,
	],
];

function known(text: string): string | undefined {
	if (Object.hasOwn(MESSAGES, text)) return MESSAGES[text];
	for (const [english, german] of Object.values(DENIALS))
		if (text === english) return german;
	for (const [pattern, say] of RULES) {
		const found = pattern.exec(text);
		if (found) return say(found.slice(1));
	}
}

/** Invisible. It starts each job in an answer about several jobs. */
const MARK = "\u2063";

/**
 * Several job answers as one. An agent's own lines may read like another job,
 * so each start is marked with more of MARK than any answer holds. The marks
 * stay inside the app: show, say, cut and send only what `unmarked` or
 * `inGerman` returns.
 */
export function joinAnswers(answers: string[]): string {
	let mark = MARK;
	while (answers.some((answer) => answer.includes(mark))) mark += MARK;
	return marked(answers, mark);
}

const marked = (answers: string[], mark: string) =>
	answers.map((answer) => mark + answer).join("\n");

/** The job answers in a joined one, and their mark. Other text is not split. */
function split(text: string): { answers: string[]; mark: string } {
	const mark = /^\u2063+/.exec(text)?.[0] ?? "";
	const answers = mark ? text.slice(mark.length).split(`\n${mark}`) : [];
	// A joined answer has at least two jobs: a lone mark is someone's own text.
	return answers.length > 1 ? { answers, mark } : { answers: [text], mark };
}

/** A message without job marks. The jobs' own words stay as written. */
export const unmarked = (text: string) => split(text).answers.join("\n");

/** At most `limit` characters besides the job marks, which stay for German. */
export function shorten(text: string, limit: number): string {
	const { answers, mark } = split(text);
	if (answers.length === 1) return text.slice(0, limit);
	const kept: string[] = [];
	let left = limit;
	for (const answer of answers) {
		if (kept.length) left -= 1;
		if (left <= 0) break;
		kept.push(answer.slice(0, left));
		left -= answer.length;
	}
	return kept.length > 1 ? marked(kept, mark) : (kept[0] ?? "");
}

/** A message in German. Words the app did not write stay unchanged. */
export function inGerman(text: string): string {
	const { answers } = split(text);
	if (answers.length > 1) return answers.map(inGerman).join("\n");
	const whole = known(text);
	if (whole !== undefined) return whole;
	// A result the caller marked, shown with or without its mark.
	const marked = /^(done|blocked): ([\s\S]+)$/.exec(text);
	const rest = marked && known(marked[2]!);
	return rest ? `${marked![1]}: ${rest}` : text;
}

/** "Click at 40% across, 20% down" and the other words of one step. */
const STEPS: Rule[] = [
	[
		/^Repeat this action\? ([\s\S]+)$/,
		([step]) => `Diese Aktion wiederholen? ${stepInGerman(step!)}`,
	],
	[/^Bring (.+) forward$/, ([app]) => `${app} nach vorne holen`],
	[/^Brought (.+) forward$/, ([app]) => `${app} nach vorne geholt`],
	[
		/^Fill “(.*)” in the shared (.+) window with ([\s\S]+)\?$/,
		([field, app, text]) =>
			`„${field}“ im geteilten Fenster von ${app} mit ${text} ausfüllen?`,
	],
	[
		/^Press “(.*)” in the shared (.+) window\?$/,
		([button, app]) => `„${button}“ im geteilten Fenster von ${app} drücken?`,
	],
	[
		/^([\s\S]+) in the shared (.+) window\?$/,
		([step, app]) => `${stepInGerman(step!)} im geteilten Fenster von ${app}?`,
	],
	[/^Type in (.+)\n([\s\S]+)$/, ([app, text]) => `In ${app} eingeben\n${text}`],
	[
		/^Repeat (.+) at (\d+) ms per beat in (.+) for (.+) s$/,
		([keys, beat, app, time]) =>
			`${keys!.replaceAll("release", "loslassen")} in ${app} ${time} s lang wiederholen, ${beat} ms je Schlag`,
	],
	[
		/^Press and hold at (\d+)% across, (\d+)% down for (.+) s$/,
		([x, y, time]) =>
			`Bei ${x} % von links, ${y} % von oben ${time} s gedrückt halten`,
	],
	[
		/^Hold (.+) in (.+) for (.+) s$/,
		([keys, app, time]) => `${keys} in ${app} ${time} s gedrückt halten`,
	],
	[
		/^Drag from (\d+)% across, (\d+)% down to (\d+)%, (\d+)%(?: while holding (.+))?$/,
		([x, y, x2, y2, held]) =>
			`Von ${x} % von links, ${y} % von oben nach ${x2} %, ${y2} % ziehen${held ? `, dabei ${held} halten` : ""}`,
	],
	[
		/^Scroll at (\d+)% across, (\d+)% down \((.+)\)$/,
		([x, y, by]) => `Bei ${x} % von links, ${y} % von oben scrollen (${by})`,
	],
	[
		/^(click|right click|double click|move|Click|Move) at (\d+)% across, (\d+)% down(?: while holding (.+))?$/,
		([verb, x, y, held]) => {
			const what = {
				click: "klicken",
				"right click": "rechtsklicken",
				"double click": "doppelklicken",
				move: "den Zeiger bewegen",
			}[verb!.toLowerCase() as "click"];
			return `Bei ${x} % von links, ${y} % von oben ${what}${held ? `, dabei ${held} halten` : ""}`;
		},
	],
	[/^Open (.+)$/, ([what]) => `${what} öffnen`],
	[/^Press (.+) in (.+)$/, ([keys, app]) => `${keys} in ${app} drücken`],
	// What a task did, in the list shown after it.
	[/^Opened (.+)$/, ([what]) => `${what} geöffnet`],
	[/^Pressed (.+) in (.+)$/, ([what, app]) => `${what} in ${app} gedrückt`],
	[
		/^Typed private text in (.+)$/,
		([app]) => `Privaten Text in ${app} eingegeben`,
	],
	[/^Typed “(.*)” in (.+)$/, ([text, app]) => `„${text}“ in ${app} eingegeben`],
	[
		/^Held the pointer or keys in (.+)$/,
		([app]) => `Zeiger oder Tasten in ${app} gehalten`,
	],
	[/^Held (.+) in (.+)$/, ([keys, app]) => `${keys} in ${app} gehalten`],
	[/^Dragged in (.+)$/, ([app]) => `In ${app} gezogen`],
	[/^Scrolled in (.+)$/, ([app]) => `In ${app} gescrollt`],
	[/^Moved the pointer in (.+)$/, ([app]) => `Zeiger in ${app} bewegt`],
	[/^Right-clicked in (.+)$/, ([app]) => `In ${app} rechtsgeklickt`],
	[/^Double-clicked in (.+)$/, ([app]) => `In ${app} doppelgeklickt`],
	[/^Clicked in (.+)$/, ([app]) => `In ${app} geklickt`],
	// The Mac's own name for the control: `Clicked the “Save” button`.
	[
		/^(Right-clicked|Double-clicked|Clicked) (?:the|a) ([\s\S]+)$/,
		([verb, control]) =>
			`${control!
				.replace(
					/\b(button|link|checkbox|radio button|text field|text area|combo box|pop-up button|menu button|menu item|menu|tab|slider)\b(?=[^”]*$)/,
					(kind) => CONTROLS[kind]!,
				)
				.replace(/ in the (.+) panel$/, " im Bereich $1")} ${
				verb === "Clicked"
					? "angeklickt"
					: verb === "Right-clicked"
						? "rechts angeklickt"
						: "doppelt angeklickt"
			}`,
	],
];

const CONTROLS: Record<string, string> = {
	button: "(Knopf)",
	link: "(Link)",
	checkbox: "(Kontrollkästchen)",
	"radio button": "(Optionsfeld)",
	"text field": "(Textfeld)",
	"text area": "(Textbereich)",
	"combo box": "(Kombinationsfeld)",
	"pop-up button": "(Einblendmenü)",
	"menu button": "(Menüknopf)",
	"menu item": "(Menüeintrag)",
	menu: "(Menü)",
	tab: "(Tab)",
	slider: "(Schieberegler)",
};

/**
 * One step, as shown on the approval card and in the list of steps. Only for
 * those places: the same words in a model's answer must stay as written.
 */
export function stepInGerman(step: string): string {
	for (const [pattern, say] of STEPS) {
		const found = pattern.exec(step);
		if (found) return say(found.slice(1).map((part) => part ?? ""));
	}
	return inGerman(step);
}

import {
	createNumberFormatters,
	osLocale,
	osSpreadsheetLocale,
	osTimeZone,
} from "./format";
import { createDateFormatter } from "./time";

export const APP_RUNTIME_FORMATTING_METHOD = "tedix/formatting";
const PREFERENCES_MARKER = "/*__TEDIX_FORMATTING_PREFERENCES__*/null";

export type AppRuntimeFormatters = ReturnType<typeof createNumberFormatters> & {
	date: ReturnType<typeof createDateFormatter>["format"];
	spreadsheetLocale?: () => string | undefined;
};

export function appRuntimeFormattingBootstrap(): string {
	return `
	var preferences=${PREFERENCES_MARKER};
	var locale=function(){return preferences?.locale||document.documentElement.lang;};
	var zone=function(){return preferences?.timeZone;};
	var formatters=Object.assign(
		(${createNumberFormatters.toString()})(locale),
		{
			date:(${createDateFormatter.toString()})(locale,zone).format,
			spreadsheetLocale:function(){return preferences?.spreadsheetLocale;}
		}
	);
	window.addEventListener("message",function(event){
		var data=event.data;
		if(event.source!==window.parent||data?.method!==${JSON.stringify(APP_RUNTIME_FORMATTING_METHOD)})return;
		preferences=data.params;
		window.dispatchEvent(new Event(${JSON.stringify(APP_RUNTIME_FORMATTING_METHOD)}));
	});`;
}

export function appRuntimeFormattingPreferences() {
	return {
		locale: osLocale(),
		timeZone: osTimeZone(),
		spreadsheetLocale: osSpreadsheetLocale(),
	};
}

export function withAppRuntimeFormatting(
	html: string,
	preferences: ReturnType<typeof appRuntimeFormattingPreferences>,
): string {
	const serialized = JSON.stringify(preferences).replaceAll("<", "\\u003c");
	return html.replace(PREFERENCES_MARKER, () => serialized);
}

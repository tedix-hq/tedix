import * as z from "zod";

export const CMS_PROXY_FORM_SCHEMAS = {
	list_forms: {
		input: z.record(z.string(), z.unknown()),
	},
	create_form: {
		input: z.record(z.string(), z.unknown()),
	},
	update_form: {
		input: z.record(z.string(), z.unknown()),
	},
	list_form_submissions: {
		input: z.record(z.string(), z.unknown()),
	},
	get_form_submission: {
		input: z.record(z.string(), z.unknown()),
	},
} as const;

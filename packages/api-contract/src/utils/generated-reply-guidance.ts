// Title-derived catalog routes collapse repeated hyphens. Keep this route
// distinct from historical catalog replies titled "Interactive preview".
export const INTERACTIVE_PREVIEW_LAYOUT_ID = "interactive--preview";

export const GENERATED_REPLY_GUIDANCE = [
	"Lead with the takeaway in Markdown so the answer still works without the view. Use short descriptive headings, exact values with units, and short column labels in compact tables. Put comparisons before supporting detail and summarize the result without repeating the whole table.",
	"Use json-render for comparisons, progress, and local controls. Group comparable values, label units and series, use bars for categories, and reserve lines and areas for ordered time data. Show actual, known target and percent for target comparisons. Mark missing values as unknown.",
	"Put ingredient lists, breakdowns, and calculation notes behind an Accordion with props { type: 'multiple', items: [{ title, content }] }. Use short, specific titles so readers can find the detail they need.",
	"For a what-if, use a Switch with props { name: 'include-extra', label: 'Include the planned snack in the preview', checked: { $bindState: '/preview/includeExtra' } }. Give each switch a unique name and initialize its preview state in data. Compute from numeric source values using a local directive, for example { $math: 'add', a: { $state: '/loggedTotal' }, b: { $cond: { $state: '/preview/includeExtra' }, $then: { $state: '/snackTotal' }, $else: 0 } }. For a Text prop, wrap the result in { $format: 'number', value: expression }. Label the estimate and its units, keep the actual visible, and omit action handlers so the control only changes preview state.",
	"Use custom HTML/CSS for a diagram the catalog cannot express. Include a plain-text fallback, use host theme colors, and use native details/summary for disclosure. For bespoke local previews, opt in with interactive: true and use labeled checkboxes or radios, CSS :checked, and a reset button if useful. Prefer the catalog for calculations. The custom preview has no scripts, host bridge, form submissions, or remote assets.",
] as const;

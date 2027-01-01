export const DOC_TASK_DRAFT_MAX = 1_000;

export type DocTaskRow = { title: string; owner?: string; due?: string };
export type DocTaskDraft = { title: string } | { rows: DocTaskRow[] };

/** The document guest receives only the fields needed to present the link. */
export type DocSourceTask = { id: string; title: string; status: string };
export const DOC_SOURCE_TASKS_METHOD = "tedix/doc-source-tasks";

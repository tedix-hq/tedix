export const DOC_TASK_DRAFT_MAX = 1_000;

export type DocTaskRow = { title: string; owner?: string; due?: string };
export type DocTaskDraft = { title: string } | { rows: DocTaskRow[] };

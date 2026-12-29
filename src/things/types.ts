import { normalizeThingsId, normalizeThingsPayloadReferences } from "./identifiers";

export function unixSecondsToMs(seconds: number): number {
  return seconds * 1000;
}

export function unixSecondsToIso(seconds: number): string {
  return new Date(unixSecondsToMs(seconds)).toISOString();
}

// Entity type discriminator (field "e" in history entries)
export const EntityType = {
  Task: 0,
  ChecklistItem: 1,
  Project: 2,
  Area: 3,
  Tag: 4,
} as const;
export type EntityType = (typeof EntityType)[keyof typeof EntityType];

// History operation type (field "t" in history entries)
export const HistoryOperation = {
  Create: 0,
  Modify: 1,
  Delete: 2,
} as const;
export type HistoryOperation = (typeof HistoryOperation)[keyof typeof HistoryOperation];

// Task schedule field "st"
export const TaskSchedule = {
  Inbox: 0,
  Anytime: 1,
  Someday: 2,
} as const;
export type TaskSchedule = (typeof TaskSchedule)[keyof typeof TaskSchedule];

// Task/checklist status field "ss"
export const TaskStatus = {
  Pending: 0,
  Cancelled: 2,
  Completed: 3,
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

// Task start bucket field "sb" — controls Today/Tonight placement
export const StartBucket = {
  Normal: 0,
  Tonight: 1,
} as const;
export type StartBucket = (typeof StartBucket)[keyof typeof StartBucket];

// Task type field "tp"
export const TaskType = {
  Action: 0,
  Project: 1,
  Heading: 2,
} as const;
export type TaskType = (typeof TaskType)[keyof typeof TaskType];

// Raw payload for task entities. Unknown fields are preserved in payload_json.
export interface RawTaskPayload extends Record<string, unknown> {
  st?: number;   // TaskSchedule
  sr?: number;   // scheduled date, Unix epoch seconds
  tir?: number;  // today index reference date, Unix epoch seconds
  ti?: number;   // today sort index
  sb?: number;   // start bucket, e.g. tonight
  ss?: number;   // TaskStatus
  tp?: number;   // TaskType
  ix?: number;   // sort index within project/area
  pr?: string[]; // parent project UUIDs
  ar?: string[]; // area UUIDs
  agr?: string[];// heading/action group UUIDs
  tg?: string[]; // tag UUIDs
  tr?: boolean;  // in trash
  nt?: unknown;  // notes (rich text)
  rr?: Record<string, unknown> | null; // recurrence rule
  rt?: string[]; // recurrence task IDs
  dd?: number;   // deadline, Unix epoch seconds
  tt?: string;   // title
}

export interface RawAreaPayload extends Record<string, unknown> {
  tt?: string;   // title
  ix?: number;
}

export interface RawTagPayload extends Record<string, unknown> {
  tt?: string;   // title
  pn?: string[]; // parent tag UUIDs
  sh?: string;   // shorthand
  ix?: number;
}

export interface RawChecklistItemPayload extends Record<string, unknown> {
  tt?: string;   // title
  ss?: number;   // status (0=pending, 3=completed)
  ix?: number;   // position
  ts?: string[]; // parent task UUIDs
}

// One entry within a history slot. The UUID is the key in the parent slot dict.
export interface HistoryEntry {
  t: number;                     // HistoryOperation
  e: number | string;            // EntityType or live string discriminator
  p: Record<string, unknown>;    // payload — preserve unknown fields
}

// One slot: a dict mapping one or more entity UUIDs to their history entries.
// The server index advances by slot count, not by flattened entry count.
export type HistorySlot = Record<string, HistoryEntry>;

// Response from GET /history/{id}/items?start-index=N
export interface HistoryPageResponse {
  "current-item-index": number;
  items: HistorySlot[];
  schema?: number;
}

// Response from GET /history/{id}
export interface HistoryMetaResponse {
  latestServerIndex: number;
  "client-id"?: string;
}

// Response from GET /account/{email}/own-history-keys
// Returns an array of history key IDs (strings), or an object with a "keys" field.
export type HistoryKeysResponse = string[] | { keys: string[] };

export function extractHistoryKeyIds(response: HistoryKeysResponse): string[] {
  if (Array.isArray(response)) {
    return response;
  }
  return response.keys === undefined ? [] : response.keys;
}

// Parsed view of a single (uuid, entry) pair extracted from a slot.
export interface ParsedEntry {
  uuid: string;
  operation: number;
  entityType: number;
  originalEntityType: string | number;
  payload: Record<string, unknown>;
  isKnownEntityType: boolean;
  isTombstone: boolean;
}

export function parseHistorySlot(slot: HistorySlot): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  for (const [uuid, entry] of Object.entries(slot)) {
    const entityType = normalizeEntityType(entry.e);
    const isKnownEntityType =
      entityType === EntityType.Task ||
      entityType === EntityType.ChecklistItem ||
      entityType === EntityType.Project ||
      entityType === EntityType.Area ||
      entityType === EntityType.Tag;

    entries.push({
      uuid: normalizeThingsId(uuid),
      operation: entry.t,
      entityType,
      originalEntityType: entry.e,
      payload: normalizeThingsPayloadReferences(entry.p),
      isKnownEntityType,
      isTombstone: entry.t === HistoryOperation.Delete,
    });
  }
  return entries;
}

function normalizeEntityType(entity: number | string): number {
  if (typeof entity === "number") {
    return entity;
  }
  if (entity.startsWith("Task")) {
    return EntityType.Task;
  }
  if (entity.startsWith("ChecklistItem")) {
    return EntityType.ChecklistItem;
  }
  if (entity.startsWith("Area")) {
    return EntityType.Area;
  }
  if (entity.startsWith("Tag")) {
    return EntityType.Tag;
  }
  return Number.NaN;
}

// True when a page response represents an empty/terminal page (no more history).
export function isTerminalPage(page: HistoryPageResponse): boolean {
  return page.items.length === 0;
}

// Next start-index to request after receiving this page.
// The server index is slot-based. Live Things Cloud reports current-item-index
// as a high-water mark, not as the last slot included in this page.
export function nextStartIndex(startIndex: number, page: HistoryPageResponse): number {
  return startIndex + page.items.length;
}

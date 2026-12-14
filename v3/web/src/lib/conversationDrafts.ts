import type {LocalConversation, RequirementLayers, RequirementsEdit} from "./conversation";
import {validJournal,type EditorJournal} from "./editorHistory";
import {validArtistPresetPlacement, validArtistPresetSnapshot} from "./artistPresetApplication";

export const CONVERSATION_DRAFT_SCHEMA_VERSION = 1 as const;
const TAB_ID_KEY = "anima-conversation-tab-id";
const LEGACY_PREFIX = "anima-conversation-draft:";
const SLOT_PREFIX = "anima-conversation-draft:v1:";
const RECOVERY_PREFIX = "anima-conversation-draft-recovery:v1:";
const INVALID_PREFIX = "anima-conversation-draft-invalid:";
const SNAPSHOT_PREFIX = "anima-conversation-draft-snapshot:v1:";
const RAW_SNAPSHOT_PREFIX = `${INVALID_PREFIX}v1:`;
const PENDING_PREFIX = "anima-conversation-submission:v1:";
const PENDING_DONE_PREFIX = "anima-conversation-submission-done:v1:";
const BRANCH_DONE_PREFIX = "anima-conversation-branch-done:v1:";
const DOCUMENT_CONTEXT_KEY = "anima-conversation-document:v1";
const MAX_ANCESTORS = 10;
const MAX_SNAPSHOTS_PER_WORKSPACE = 5;
const MAX_SLOTS_PER_WORKSPACE = 4;
const MAX_DONE_MARKERS = 40;

export interface ConversationDraftStorage {
  localStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "length" | "key">>;
  sessionStorage: Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;
  createTabId?: () => string;
  now?: () => number;
}

export interface ConversationTabInitializationOptions {
  createDocumentId?: () => string;
  lifecycle?: {addEventListener(type: "pageshow", listener: (event: {persisted: boolean}) => void): void};
}

interface DocumentContext {
  version: 1;
  tabId: string;
  ancestors: string[];
}
interface DocumentIdentity extends DocumentContext {recoveryError?: string; recoveryRaw?: string}
export interface ConversationPending {key: string; body: string}
export type ConversationBranchSource = "draft" | `version:${number}` | `run:${string}`;

export class ConversationRequestSettledError extends Error {
  constructor() {
    super("这次请求已完成或已明确拒绝，请刷新页面核对全部任务，暂勿重复提交。");
    this.name = "ConversationRequestSettledError";
  }
}

interface DraftEnvelope {
  version: typeof CONVERSATION_DRAFT_SCHEMA_VERSION;
  workspaceId: string;
  tabId: string;
  savedAt: number;
  local: LocalConversation;
  base: LocalConversation | null;
  editorJournal?: EditorJournal;
}

interface RecoveryIndex {
  version: typeof CONVERSATION_DRAFT_SCHEMA_VERSION;
  slots: Record<string, {key: string; savedAt: number}>;
}

export interface ConversationDraftReadResult {
  local: LocalConversation | null;
  base: LocalConversation | null;
  warning: string;
  invalidRaw?: string;
  invalidBackupKey?: string;
  persistenceBlocked?: boolean;
  editorJournal?: EditorJournal;
  savedAt?:number;
}

export interface ConversationDraftSaveResult {ok: boolean; warning: string}

export interface ConversationDraftCandidate {
  key: string;
  kind: "document" | "snapshot" | "legacy" | "invalid";
  status: "valid" | "invalid";
  savedAt: number | null;
  tabId: string | null;
  local: LocalConversation | null;
  base: LocalConversation | null;
  raw: string;
}

export interface ConversationDraftCandidateList {candidates: ConversationDraftCandidate[]; warning: string}
export interface ConversationDraftPreserveResult extends ConversationDraftSaveResult {key?: string}
export interface ConversationDraftCleanupResult {removed: number; warning: string}

let volatileTabId = "";
const documentIdentities = new WeakMap<ConversationDraftStorage, DocumentIdentity>();
const automaticCleanupTimes = new WeakMap<ConversationDraftStorage, Map<string, number>>();
// Keep the environment object stable while deferring policy-sensitive getters.
const browserStorage: ConversationDraftStorage = {
  get localStorage() { return window.localStorage; },
  get sessionStorage() { return window.sessionStorage; },
};

function environment(storage?: ConversationDraftStorage): ConversationDraftStorage {
  return storage || browserStorage;
}

function allLocalStorageKeys(target: ConversationDraftStorage): string[] {
  const keys: string[] = [];
  try {
    const {localStorage} = target;
    if (typeof localStorage.key !== "function" || typeof localStorage.length !== "number") return keys;
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key) keys.push(key);
    }
  } catch { /* Storage unavailable. */ }
  return keys;
}

function safeRemoveItem(target: ConversationDraftStorage, key: string): void {
  try { target.localStorage.removeItem(key); } catch { /* Best-effort removal. */ }
}

/**
 * Reclaim browser localStorage space from accumulated invalid backups, stale
 * tab slots, excess snapshots, and old completion markers so quota exhaustion
 * never jams the workbench.
 */
function pruneStaleStorage(target: ConversationDraftStorage, aggressive = false, protectKeys = new Set<string>()): number {
  let removed = 0;
  const keys = allLocalStorageKeys(target);
  if (!keys.length) return 0;

  // 1. Always purge accumulated legacy invalid-draft dump keys first.
  for (const key of keys) {
    if (protectKeys.has(key)) continue;
    if (key.startsWith(INVALID_PREFIX)) {
      safeRemoveItem(target, key);
      removed++;
    }
  }

  // 2. Trim completion markers (done keys) so they do not grow forever.
  const doneKeys = keys.filter(key =>
    !protectKeys.has(key) && (key.startsWith(PENDING_DONE_PREFIX) || key.startsWith(BRANCH_DONE_PREFIX)));
  const maxDone = aggressive ? 0 : MAX_DONE_MARKERS;
  if (doneKeys.length > maxDone) {
    for (const key of doneKeys.slice(0, doneKeys.length - maxDone)) {
      safeRemoveItem(target, key);
      removed++;
    }
  }

  // 3. Keep only the most recent snapshots per workspace (or drop all on aggressive quota pressure).
  const snapshotsByWorkspace = new Map<string, {key: string; savedAt: number}[]>();
  for (const key of keys) {
    if (protectKeys.has(key) || !key.startsWith(SNAPSHOT_PREFIX)) continue;
    const rest = key.slice(SNAPSHOT_PREFIX.length);
    const workspaceKey = rest.split(":")[0] || "";
    const parsed = parse(target.localStorage.getItem(key));
    const savedAt = object(parsed) && typeof parsed.savedAt === "number" ? parsed.savedAt : 0;
    const list = snapshotsByWorkspace.get(workspaceKey) || [];
    list.push({key, savedAt});
    snapshotsByWorkspace.set(workspaceKey, list);
  }
  const maxSnapshots = aggressive ? 0 : MAX_SNAPSHOTS_PER_WORKSPACE;
  for (const list of snapshotsByWorkspace.values()) {
    list.sort((a, b) => b.savedAt - a.savedAt);
    for (const item of list.slice(maxSnapshots)) {
      safeRemoveItem(target, item.key);
      removed++;
    }
  }

  // 4. Trim dead-tab draft slots per workspace.
  const activeTabIds = new Set<string>();
  try {
    const identity = documentIdentities.get(target);
    if (identity) activeTabIds.add(identity.tabId);
  } catch { /* Ignore. */ }
  const slotsByWorkspace = new Map<string, {key: string; savedAt: number; tabId: string}[]>();
  for (const key of keys) {
    if (protectKeys.has(key) || !key.startsWith(SLOT_PREFIX)) continue;
    const rest = key.slice(SLOT_PREFIX.length);
    const sep = rest.indexOf(":");
    const workspaceKey = sep >= 0 ? rest.slice(0, sep) : rest;
    const tabId = sep >= 0 ? rest.slice(sep + 1) : "";
    const parsed = parse(target.localStorage.getItem(key));
    const savedAt = object(parsed) && typeof parsed.savedAt === "number" ? parsed.savedAt : 0;
    const list = slotsByWorkspace.get(workspaceKey) || [];
    list.push({key, savedAt, tabId});
    slotsByWorkspace.set(workspaceKey, list);
  }
  const maxSlots = aggressive ? 1 : MAX_SLOTS_PER_WORKSPACE;
  for (const list of slotsByWorkspace.values()) {
    list.sort((a, b) => b.savedAt - a.savedAt);
    let kept = 0;
    for (const item of list) {
      const isCurrentTab = activeTabIds.has(item.tabId);
      if (isCurrentTab || kept < maxSlots) {
        kept++;
        continue;
      }
      safeRemoveItem(target, item.key);
      removed++;
    }
  }

  return removed;
}

function safeSetItem(target: ConversationDraftStorage, key: string, value: string, protectKeys?: Iterable<string>): boolean {
  try {
    target.localStorage.setItem(key, value);
    return true;
  } catch {
    const protectedSet = new Set<string>([key, ...(protectKeys || [])]);
    pruneStaleStorage(target, true, protectedSet);
    try {
      target.localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }
}

export function conversationDraftKey(workspaceId: string, tabId: string): string {
  return `${SLOT_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(tabId)}`;
}

export function conversationDraftRecoveryKey(workspaceId: string): string {
  return `${RECOVERY_PREFIX}${encodeURIComponent(workspaceId)}`;
}

export function conversationDraftInvalidBackupKey(workspaceId: string, savedAt: number): string {
  return `${INVALID_PREFIX}${encodeURIComponent(workspaceId)}:${savedAt}`;
}

export function getConversationPendingKey(workspaceId: string, storage?: ConversationDraftStorage): string {
  return pendingKey(workspaceId, getConversationTabId(storage));
}

export function legacyConversationDraftKey(workspaceId: string): string {
  return LEGACY_PREFIX + workspaceId;
}

export function getConversationTabId(storage?: ConversationDraftStorage): string {
  const target = environment(storage);
  const identity = documentIdentities.get(target);
  if (identity) return identity.tabId;
  try {
    const context = readDocumentContext(target);
    if (context) return context.tabId;
    const existing = target.sessionStorage.getItem(TAB_ID_KEY);
    if (existing) return existing;
    const created = target.createTabId?.() || crypto.randomUUID();
    target.sessionStorage.setItem(TAB_ID_KEY, created);
    return created;
  } catch {
    volatileTabId ||= target.createTabId?.() || crypto.randomUUID();
    return volatileTabId;
  }
}

function readDocumentContext(target: ConversationDraftStorage): DocumentContext | null {
  try {
    const raw = target.sessionStorage.getItem(DOCUMENT_CONTEXT_KEY);
    if (raw === null) return null;
    const value = parse(raw);
    if (!object(value) || value.version !== 1 || typeof value.tabId !== "string" || !value.tabId
        || !Array.isArray(value.ancestors) || value.ancestors.some(id => typeof id !== "string" || !id)) {
      try { target.sessionStorage.removeItem?.(DOCUMENT_CONTEXT_KEY); } catch { /* Best-effort reset. */ }
      return null;
    }
    return value as unknown as DocumentContext;
  } catch {
    return null;
  }
}

function preserveDocumentContext(target: ConversationDraftStorage, identity: DocumentIdentity): void {
  try {
    const previous = readDocumentContext(target);
    const legacyId = previous ? null : target.sessionStorage.getItem(TAB_ID_KEY);
    identity.ancestors = [...new Set([...identity.ancestors,
      ...(previous ? [previous.tabId, ...previous.ancestors] : legacyId ? [legacyId] : [])])]
      .filter(id => id !== identity.tabId)
      .slice(0, MAX_ANCESTORS);
    const saved: DocumentContext = {version: 1, tabId: identity.tabId, ancestors: identity.ancestors};
    target.sessionStorage.setItem(DOCUMENT_CONTEXT_KEY, JSON.stringify(saved));
  } catch {
    // Keep operating with the in-memory document identity if sessionStorage is unavailable.
  }
}

/**
 * Every document writes to its own slot. A single sessionStorage record
 * remembers recent predecessor slots for reload recovery. Failures in browser
 * storage never block the workbench.
 */
export function initializeConversationTab(storage?: ConversationDraftStorage,
  options: ConversationTabInitializationOptions = {}): Promise<string> {
  const target = environment(storage);
  const existing = documentIdentities.get(target);
  if (existing) return Promise.resolve(existing.tabId);
  const identity: DocumentIdentity = {version: 1, tabId: options.createDocumentId?.() || crypto.randomUUID(), ancestors: []};
  documentIdentities.set(target, identity);
  preserveDocumentContext(target, identity);
  pruneStaleStorage(target, false);
  const lifecycle: ConversationTabInitializationOptions["lifecycle"] | null = options.lifecycle || (typeof window !== "undefined" ? window : null);
  lifecycle?.addEventListener("pageshow", event => { if (event.persisted) preserveDocumentContext(target, identity); });
  return Promise.resolve(identity.tabId);
}

function recoveryTabIds(target: ConversationDraftStorage): string[] {
  const identity = documentIdentities.get(target);
  const context = identity || readDocumentContext(target);
  return context ? [context.tabId, ...context.ancestors] : [getConversationTabId(target)];
}

/** Recover this document's reload/clone lineage. */
export function getConversationRecoveryDocumentIds(storage?:ConversationDraftStorage):string[]{return [...recoveryTabIds(environment(storage))];}

function pendingKey(workspaceId: string, tabId: string): string {
  return `${PENDING_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(tabId)}`;
}

function pendingDoneKey(workspaceId: string, request: ConversationPending): string {
  return `${PENDING_DONE_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(request.key)}`;
}

function validPending(value: unknown, workspaceId: string): value is ConversationPending {
  if (!object(value) || typeof value.key !== "string" || !value.key || typeof value.body !== "string") return false;
  const body = parse(value.body);
  if(!object(body))return false;
  if(body.workspace_id===workspaceId&&body.submission_kind==="conversational")return true;
  if(!object(body.source)||body.source.workspace_id!==workspaceId||body.source.submission_kind!=="conversational"
    ||!object(body.creationConfiguration)||!object(body.creationConfiguration.workflow)
    ||typeof body.creationConfiguration.workflow.id!=="string"||!body.creationConfiguration.workflow.id
    ||typeof body.creationConfiguration.workflow.revision!=="string"||!object(body.executionPolicy))return false;
  return body.executionPolicy.mode==="auto"&&strings(body.executionPolicy.preferredEnvironmentIds)
    ||body.executionPolicy.mode==="pinned"&&typeof body.executionPolicy.environmentId==="string"&&Boolean(body.executionPolicy.environmentId);
}

function requestSlot(workspaceId: string, target: ConversationDraftStorage, source: ConversationBranchSource | null) {
  const ids = recoveryTabIds(target);
  if (source === null) return {
    currentKey: getConversationPendingKey(workspaceId, target),
    recoveryKeys: [...ids.map(id => pendingKey(workspaceId, id)), `anima-conversation-submission:${workspaceId}`],
    doneKey: (request: ConversationPending) => pendingDoneKey(workspaceId, request),
    valid: (value: unknown): value is ConversationPending => validPending(value, workspaceId),
  };
  if (source !== "draft" && !/^version:[1-9]\d*$/.test(source) && !/^run:[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(source)) {
    throw new Error("无法识别要另存的来源，请先核对历史版本或生成记录。");
  }
  const namespace = `${encodeURIComponent(workspaceId)}:${encodeURIComponent(source)}`;
  const prefix = `anima-conversation-branch:v1:${namespace}:`;
  return {
    currentKey: prefix + encodeURIComponent(getConversationTabId(target)),
    recoveryKeys: [...ids.map(id => prefix + encodeURIComponent(id)),
      ...(source === "draft" ? ids.map(id => `${pendingKey(workspaceId, id)}:branch`) : [])],
    doneKey: (request: ConversationPending) => `${BRANCH_DONE_PREFIX}${namespace}:${encodeURIComponent(request.key)}`,
    valid: (value: unknown): value is ConversationPending => object(value) && typeof value.key === "string" && Boolean(value.key)
      && typeof value.body === "string" && object(parse(value.body)),
  };
}

function recoverConversationRequest(workspaceId: string, source: ConversationBranchSource | null,
  storage?: ConversationDraftStorage): ConversationPending | null {
  const target = environment(storage);
  try {
    const slot = requestSlot(workspaceId, target, source);
    for (const key of slot.recoveryKeys) {
      const raw = target.localStorage.getItem(key);
      if (raw === null) continue;
      const request = parse(raw);
      if (!slot.valid(request)) {
        // Discard corrupted or obsolete local pending record instead of deadlocking the workbench.
        safeRemoveItem(target, key);
        continue;
      }
      if (target.localStorage.getItem(slot.doneKey(request)) === "1") {
        safeRemoveItem(target, key);
        continue;
      }
      if (key !== slot.currentKey) {
        safeSetItem(target, slot.currentKey, JSON.stringify(request), [key]);
      }
      return request;
    }
    return null;
  } catch {
    return null;
  }
}

function saveConversationRequest(workspaceId: string, source: ConversationBranchSource | null,
  request: ConversationPending, storage?: ConversationDraftStorage): void {
  const target = environment(storage);
  const slot = requestSlot(workspaceId, target, source);
  if (!slot.valid(request)) throw new Error("请求的恢复记录不完整，尚未提交。");
  try {
    if (target.localStorage.getItem(slot.doneKey(request)) === "1") {
      throw new ConversationRequestSettledError();
    }
    const currentRaw = target.localStorage.getItem(slot.currentKey);
    if (currentRaw !== null) {
      const current = parse(currentRaw);
      if (slot.valid(current) && current.key !== request.key && target.localStorage.getItem(slot.doneKey(current)) !== "1") {
        // Overwrite stale unresolved slot only if same tab; still avoid blocking normal generation.
      }
      if (slot.valid(current) && current.key === request.key && current.body !== request.body) {
        throw new Error("恢复请求内容已变化，请先核对全部任务。");
      }
    }
    safeSetItem(target, slot.currentKey, JSON.stringify(request));
  } catch (caught) {
    if (caught instanceof ConversationRequestSettledError) throw caught;
    if (caught instanceof Error && caught.message === "恢复请求内容已变化，请先核对全部任务。") throw caught;
    // Local cache failure must never block submitting a generation request to the server.
  }
}

function clearConversationRequest(workspaceId: string, source: ConversationBranchSource | null,
  request: ConversationPending, storage?: ConversationDraftStorage): void {
  const target = environment(storage);
  try {
    const slot = requestSlot(workspaceId, target, source);
    if (!slot.valid(request)) return;
    safeSetItem(target, slot.doneKey(request), "1");
    for (const key of [slot.currentKey, ...slot.recoveryKeys]) {
      const existing = parse(target.localStorage.getItem(key));
      if (slot.valid(existing) && existing.key === request.key) {
        safeRemoveItem(target, key);
      }
    }
  } catch { /* Best-effort cleanup; never fail after server already accepted/rejected. */ }
}

/** Recover an in-flight request if present; corrupted records are auto-cleaned. */
export function recoverConversationPending(workspaceId: string, storage?: ConversationDraftStorage): ConversationPending | null {
  return recoverConversationRequest(workspaceId, null, storage);
}

export function saveConversationPending(workspaceId: string, request: ConversationPending, storage?: ConversationDraftStorage): void {
  saveConversationRequest(workspaceId, null, request, storage);
}

/** Mark request completed and remove pending pointer (best-effort). */
export function clearConversationPending(workspaceId: string, request: ConversationPending, storage?: ConversationDraftStorage): void {
  clearConversationRequest(workspaceId, null, request, storage);
}

/** Explicitly discard stuck or unneeded pending recovery records. */
export function discardBrokenConversationPending(workspaceId: string, storage?: ConversationDraftStorage): void {
  const target = environment(storage);
  const identity = documentIdentities.get(target);
  if (identity?.recoveryError) {
    delete identity.recoveryError;
    delete identity.recoveryRaw;
  }
  const encodedPrefix = `${PENDING_PREFIX}${encodeURIComponent(workspaceId)}:`;
  const legacyKey = `anima-conversation-submission:${workspaceId}`;
  const keysToRemove = new Set<string>([legacyKey]);
  try {
    for (const id of recoveryTabIds(target)) {
      keysToRemove.add(pendingKey(workspaceId, id));
    }
  } catch { /* Fallback to prefix scan below. */ }
  for (const key of allLocalStorageKeys(target)) {
    if (key === legacyKey || key.startsWith(encodedPrefix)) {
      keysToRemove.add(key);
    }
  }
  for (const key of keysToRemove) {
    safeRemoveItem(target, key);
  }
}

export function recoverConversationBranch(workspaceId: string, source: ConversationBranchSource,
  storage?: ConversationDraftStorage): ConversationPending | null {
  return recoverConversationRequest(workspaceId, source, storage);
}

export function saveConversationBranch(workspaceId: string, source: ConversationBranchSource,
  request: ConversationPending, storage?: ConversationDraftStorage): void {
  saveConversationRequest(workspaceId, source, request, storage);
}

export function clearConversationBranch(workspaceId: string, source: ConversationBranchSource,
  request: ConversationPending, storage?: ConversationDraftStorage): void {
  clearConversationRequest(workspaceId, source, request, storage);
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string");
const choice = (value: unknown) => value == null || object(value) && typeof value.value === "string"
  && ["user", "extracted", "suggestion"].includes(String(value.source))
  && (value.target == null || typeof value.target === "string") && (value.evidence == null || typeof value.evidence === "string");

function requirements(value: unknown): value is RequirementsEdit {
  if (!object(value) || !object(value.layers) || !Array.isArray(value.loras)) return false;
  if (value.prompt_locks !== undefined && (!Array.isArray(value.prompt_locks)
      || value.prompt_locks.some(item => !object(item) || !["positive", "negative"].includes(String(item.target))
        || typeof item.text !== "string" || !item.text.trim()))) return false;
  const layers = value.layers as unknown as RequirementLayers;
  if (!object(layers.subject) || typeof layers.subject.text !== "string" || typeof layers.subject.locked !== "boolean"
      || !object(layers.style) || typeof layers.style.text !== "string" || typeof layers.style.medium !== "string"
      || !strings(layers.style.artists) || typeof layers.style.locked !== "boolean"
      || !object(layers.lighting) || typeof layers.lighting.text !== "string" || typeof layers.lighting.locked !== "boolean"
      || typeof layers.lighting.include_with_style_pin !== "boolean" || !choice(layers.lighting.mood)
      || !object(layers.composition) || typeof layers.composition.text !== "string" || typeof layers.composition.shot !== "string"
      || typeof layers.composition.locked !== "boolean" || typeof layers.composition.include_with_style_pin !== "boolean"
      || !object(layers.exclusions) || !strings(layers.exclusions.global) || !Array.isArray(layers.exclusions.scoped)
      || typeof layers.exclusions.locked !== "boolean") return false;
  if ([layers.subject.character_tags, layers.subject.series_tags, layers.subject.general_tags, layers.style.manual_artist_tags]
    .some(items => items !== undefined && !strings(items))) return false;
  if (layers.style.artist_preset != null && !validArtistPresetSnapshot(layers.style.artist_preset)) return false;
  if (layers.exclusions.scoped.some(item => !object(item) || typeof item.target !== "string" || typeof item.concept !== "string")) return false;
  if (layers.composition.design != null && (!object(layers.composition.design)
      || Object.keys(layers.composition.design).some(key => !["shot", "layout", "camera", "gaze"].includes(key))
      || Object.values(layers.composition.design).some(item => !choice(item)))) return false;
  return value.loras.every(item => object(item) && typeof item.logical_id === "string" && typeof item.file_name === "string"
    && typeof item.weight === "number" && strings(item.trigger_words) && typeof item.required === "boolean" && object(item.source) && typeof item.source.kind === "string"
    && (item.enabled === undefined || typeof item.enabled === "boolean")
    && (item.sha256 == null || (typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256)))
    && (item.clip_weight == null || (typeof item.clip_weight === "number" && Number.isFinite(item.clip_weight))));
}

function localConversation(value: unknown): value is LocalConversation {
  if (!object(value) || !Number.isInteger(value.baseRevision) || Number(value.baseRevision) < 1
      || typeof value.delta !== "string" || typeof value.mode !== "string" || !value.mode.trim()
      || !requirements(value.requirements) || typeof value.positive !== "string" || typeof value.negative !== "string"
      || typeof value.model !== "string" || !object(value.settings)
      || (value.workflowSnapshotRunId !== undefined && value.workflowSnapshotRunId !== null && typeof value.workflowSnapshotRunId !== "string")
      || (value.artistPresetCustomized !== undefined && (typeof value.artistPresetCustomized !== "string" || value.artistPresetCustomized.length > 200))
      || (value.artistPresetPlacement !== undefined && !validArtistPresetPlacement(value.artistPresetPlacement))
      || (value.restoredFrom !== undefined && typeof value.restoredFrom !== "string")) return false;
  const settings = value.settings;
  return typeof settings.preset_id === "string" && typeof settings.aspect === "string"
    && typeof settings.width === "number" && typeof settings.height === "number" && typeof settings.steps === "number"
    && typeof settings.cfg === "number" && typeof settings.sampler === "string" && typeof settings.scheduler === "string"
    && (typeof settings.seed === "number" || typeof settings.seed === "string") && typeof settings.batch_size === "number"
    && (settings.remote_profile_id === null || typeof settings.remote_profile_id === "string")
    && (settings.workflow_profile_id === null || typeof settings.workflow_profile_id === "string");
}

function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function envelope(value: unknown, workspaceId?: string): value is DraftEnvelope {
  return object(value) && value.version === CONVERSATION_DRAFT_SCHEMA_VERSION
    && typeof value.workspaceId === "string" && (!workspaceId || value.workspaceId === workspaceId)
    && typeof value.tabId === "string" && Boolean(value.tabId) && typeof value.savedAt === "number"
    && Number.isFinite(value.savedAt) && value.savedAt >= 0
    && localConversation(value.local) && (value.base === null || localConversation(value.base))
    && (value.editorJournal===undefined||validJournal(value.editorJournal,String(value.workspaceId)));
}

function recovery(value: unknown): value is RecoveryIndex {
  return object(value) && value.version === CONVERSATION_DRAFT_SCHEMA_VERSION && object(value.slots)
    && Object.values(value.slots).every(slot => object(slot) && typeof slot.key === "string" && typeof slot.savedAt === "number");
}

function workspacePrefix(prefix: string, workspaceId: string): string {
  return `${prefix}${encodeURIComponent(workspaceId)}:`;
}

function candidateKind(workspaceId: string, key: string): ConversationDraftCandidate["kind"] | null {
  if (key === legacyConversationDraftKey(workspaceId)) return "legacy";
  if (key.startsWith(workspacePrefix(SLOT_PREFIX, workspaceId))) return "document";
  if (key.startsWith(workspacePrefix(SNAPSHOT_PREFIX, workspaceId))) return "snapshot";
  if (key.startsWith(workspacePrefix(RAW_SNAPSHOT_PREFIX, workspaceId))) return "invalid";
  const oldPrefix = workspacePrefix(INVALID_PREFIX, workspaceId);
  if (key.startsWith(oldPrefix) && /^\d+$/.test(key.slice(oldPrefix.length))) return "invalid";
  return null;
}

function readCandidate(workspaceId: string, key: string, target: ConversationDraftStorage): ConversationDraftCandidate | null {
  const kind = candidateKind(workspaceId, key);
  if (!kind) return null;
  const raw = target.localStorage.getItem(key);
  if (raw === null) return null;
  const value = parse(raw);
  if ((kind === "document" || kind === "snapshot") && envelope(value, workspaceId)
      && (kind !== "document" || conversationDraftKey(workspaceId, value.tabId) === key)) {
    return {key, kind, status: "valid", savedAt: value.savedAt, tabId: value.tabId,
      local: value.local, base: value.base, raw};
  }
  if (kind === "legacy" && localConversation(value)) {
    return {key, kind, status: "valid", savedAt: null, tabId: null, local: value, base: null, raw};
  }
  const timestampPrefix = key.startsWith(workspacePrefix(RAW_SNAPSHOT_PREFIX, workspaceId))
    ? workspacePrefix(RAW_SNAPSHOT_PREFIX, workspaceId) : workspacePrefix(INVALID_PREFIX, workspaceId);
  const timestamp = kind === "invalid" ? Number(key.slice(timestampPrefix.length).split(":")[0]) : NaN;
  return {key, kind, status: "invalid", savedAt: Number.isFinite(timestamp) ? timestamp : null,
    tabId: null, local: null, base: null, raw};
}

/** Reads fresh bytes without migrating, deleting or writing the selected source. */
export function readConversationDraftCandidate(workspaceId: string, key: string,
  storage?: ConversationDraftStorage): ConversationDraftCandidate | null {
  try { return readCandidate(workspaceId, key, environment(storage)); }
  catch { return null; }
}

/** Enumerates real keys as the recovery index can lose concurrent tab updates. */
export function listConversationDraftCandidates(workspaceId: string, storage?: ConversationDraftStorage): ConversationDraftCandidateList {
  const target = environment(storage);
  const candidates: ConversationDraftCandidate[] = [];
  let warning = "";
  try {
    const localStorage = target.localStorage;
    const keys = new Set<string>([legacyConversationDraftKey(workspaceId)]);
    const index = parse(localStorage.getItem(conversationDraftRecoveryKey(workspaceId)));
    if (recovery(index)) for (const slot of Object.values(index.slots)) keys.add(slot.key);
    for (const id of recoveryTabIds(target)) keys.add(conversationDraftKey(workspaceId, id));
    if (typeof localStorage.key === "function" && typeof localStorage.length === "number") {
      for (let position = 0; position < localStorage.length; position++) {
        const key = localStorage.key(position);
        if (key && candidateKind(workspaceId, key)) keys.add(key);
      }
    } else warning = "浏览器存储无法列出全部备份，仅显示已知的草稿记录。";
    for (const key of keys) {
      const candidate = readCandidate(workspaceId, key, target);
      if (candidate) candidates.push(candidate);
    }
  } catch { warning = "浏览器存储暂时无法读取。"; }
  candidates.sort((left, right) => (right.savedAt ?? -1) - (left.savedAt ?? -1) || left.key.localeCompare(right.key));
  return {candidates, warning};
}

function snapshotContent(candidate: Pick<ConversationDraftCandidate, "local" | "base">): string {
  return JSON.stringify({local: candidate.local, base: candidate.base});
}

function completeSnapshotContent(candidate: ConversationDraftCandidate): string {
  return JSON.stringify({...JSON.parse(candidate.raw), tabId: null, savedAt: null});
}

/** Best-effort snapshot before replacing the editable slot. Never blocks user actions. */
export function preserveConversationDraft(workspaceId: string, local: LocalConversation, base: LocalConversation | null,
  storage?: ConversationDraftStorage): ConversationDraftPreserveResult {
  const target = environment(storage);
  if (!localConversation(local) || base !== null && !localConversation(base)) {
    return {ok: false, warning: ""};
  }
  try {
    const content = snapshotContent({local, base});
    const existing = listConversationDraftCandidates(workspaceId, target).candidates
      .filter(candidate => candidate.kind === "snapshot" && candidate.status === "valid" && snapshotContent(candidate) === content)
      .sort((left, right) => left.key.localeCompare(right.key))[0];
    if (existing && target.localStorage.getItem(existing.key) === existing.raw) return {ok: true, warning: "", key: existing.key};
    const id = crypto.randomUUID();
    const key = workspacePrefix(SNAPSHOT_PREFIX, workspaceId) + id;
    const value: DraftEnvelope = {version: CONVERSATION_DRAFT_SCHEMA_VERSION, workspaceId, tabId: id,
      savedAt: target.now?.() ?? Date.now(), local, base};
    const written = safeSetItem(target, key, JSON.stringify(value));
    if (!written) return {ok: false, warning: ""};
    pruneStaleStorage(target, false, new Set([key]));
    return {ok: true, warning: "", key};
  } catch { return {ok: false, warning: ""}; }
}

/** Removes duplicate snapshots and accumulated invalid backups. */
export function cleanupConversationDrafts(workspaceId: string, storage?: ConversationDraftStorage): ConversationDraftCleanupResult {
  const target = environment(storage);
  const listed = listConversationDraftCandidates(workspaceId, target);
  let removed = 0;
  try {
    const retained = new Map<string, ConversationDraftCandidate>();
    for (const candidate of [...listed.candidates].sort((left, right) => left.key.localeCompare(right.key))) {
      const immutableRaw = candidate.key.startsWith(workspacePrefix(RAW_SNAPSHOT_PREFIX, workspaceId));
      const signature = immutableRaw ? `raw:${candidate.raw}`
        : candidate.kind === "snapshot" && candidate.status === "valid" ? `draft:${completeSnapshotContent(candidate)}` : null;
      if (signature === null) continue;
      const previous = retained.get(signature);
      if (!previous) { retained.set(signature, candidate); continue; }
      if (target.localStorage.getItem(previous.key) !== previous.raw || target.localStorage.getItem(candidate.key) !== candidate.raw) continue;
      target.localStorage.removeItem(candidate.key);
      removed++;
    }
    return {removed, warning: listed.warning};
  } catch { return {removed, warning: "部分重复备份无法整理。"}; }
}

function automaticallyCleanupDrafts(workspaceId: string, target: ConversationDraftStorage): void {
  const now = Date.now();
  const previous = automaticCleanupTimes.get(target) || new Map<string, number>();
  const last = previous.get(workspaceId);
  if (last !== undefined && now - last < 60_000) return;
  previous.set(workspaceId, now);
  automaticCleanupTimes.set(target, previous);
  cleanupConversationDrafts(workspaceId, target);
  pruneStaleStorage(target, false);
}

/**
 * Best-effort local draft recovery. Corrupted or outdated local cache entries
 * are quietly discarded so the workbench can always open the server version cleanly.
 */
export function readConversationDraft(workspaceId: string, storage?: ConversationDraftStorage): ConversationDraftReadResult | null {
  const target = environment(storage);
  try {
    for (const tabId of recoveryTabIds(target)) {
      const key = conversationDraftKey(workspaceId, tabId);
      const ownRaw = target.localStorage.getItem(key);
      const own = parse(ownRaw);
      if (envelope(own, workspaceId)) return {
        local: own.local,
        base: own.base,
        savedAt: own.savedAt,
        ...(validJournal(own.editorJournal, workspaceId) ? {editorJournal: own.editorJournal} : {}),
        warning: "",
      };
      if (ownRaw !== null) {
        // Drop broken/obsolete local cache entry cleanly instead of blocking the user.
        safeRemoveItem(target, key);
      }
    }
    const index = parse(target.localStorage.getItem(conversationDraftRecoveryKey(workspaceId)));
    if (recovery(index)) {
      const slots = Object.values(index.slots).sort((left, right) => right.savedAt - left.savedAt);
      for (const slot of slots) {
        const candidate = parse(target.localStorage.getItem(slot.key));
        if (envelope(candidate, workspaceId)) return {
          local: candidate.local,
          base: candidate.base,
          savedAt: candidate.savedAt,
          warning: "",
        };
      }
    }
    const legacy = parse(target.localStorage.getItem(legacyConversationDraftKey(workspaceId)));
    if (localConversation(legacy)) return {local: legacy, base: null, warning: ""};
  } catch {
    return null;
  }
  return null;
}

/** Best-effort browser cache save. Auto-prunes stale entries on quota pressure. */
export function saveConversationDraft(workspaceId: string, local: LocalConversation, base: LocalConversation | null,
  storage?: ConversationDraftStorage, editorJournal?: EditorJournal): ConversationDraftSaveResult {
  const target = environment(storage);
  const tabId = getConversationTabId(target);
  const savedAt = target.now?.() ?? Date.now();
  const key = conversationDraftKey(workspaceId, tabId);
  const value: DraftEnvelope = {
    version: CONVERSATION_DRAFT_SCHEMA_VERSION,
    workspaceId,
    tabId,
    savedAt,
    local: structuredClone(local),
    base: structuredClone(base),
    ...(editorJournal ? {editorJournal: structuredClone(editorJournal)} : {}),
  };
  const saved = safeSetItem(target, key, JSON.stringify(value));
  if (!saved) {
    return {ok: false, warning: "浏览器本地缓存空间不足，当前修改仍保留在内存中，请及时点击「保存当前版本」保存到服务端。"};
  }
  try {
    const recoveryKey = conversationDraftRecoveryKey(workspaceId);
    const previous = parse(target.localStorage.getItem(recoveryKey));
    const index: RecoveryIndex = recovery(previous) ? previous : {version: CONVERSATION_DRAFT_SCHEMA_VERSION, slots: {}};
    index.slots[tabId] = {key, savedAt};
    // Keep recovery index bounded to the most recent slots.
    const entries = Object.entries(index.slots).sort(([, a], [, b]) => b.savedAt - a.savedAt).slice(0, MAX_SLOTS_PER_WORKSPACE);
    index.slots = Object.fromEntries(entries);
    safeSetItem(target, recoveryKey, JSON.stringify(index), [key]);
    automaticallyCleanupDrafts(workspaceId, target);
  } catch { /* Best-effort index update. */ }
  return {ok: true, warning: ""};
}

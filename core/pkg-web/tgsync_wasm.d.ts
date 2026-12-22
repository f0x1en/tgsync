/* tslint:disable */

/**
 * One folder's engine.
 */
export class Engine {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The vault was written to this folder at least once.
     */
    active(): boolean;
    /**
     * Add a member with a role (owner, admin, editor or viewer) in one descriptor.
     */
    addMemberAs(recipient: string, name: string, signer: string | null | undefined, role: string, created: number, seed: Uint8Array | number[]): Uint8Array;
    addMember(recipient: string, name: string, signer: string | null | undefined, created: number, seed: Uint8Array | number[]): Uint8Array;
    addShard(name: string, data: Uint8Array | number[]): void;
    beginPass(): void;
    blocked(): boolean;
    cursor(): number;
    /**
     * Key epoch new data is sealed with.
     */
    epoch(): number | undefined;
    /**
     * Feed message `id` (in increasing id order, after `cursor()`). A message of a kind we do not
     * know (even an empty or long one) is skipped, and the cursor moves past it.
     */
    feed(id: number, kind: string, body: Uint8Array | number[]): void;
    /**
     * The vault key fingerprint to compare out of band (epoch 1, else the lowest held).
     */
    fingerprint(): string | undefined;
    /**
     * End of a pull: returns the report as JSON and queues our rejected edits for re-sending.
     */
    finishPull(): string;
    hasKeys(): boolean;
    /**
     * Message id of the last member list that had `recipient` in it (0: never). A join request older
     * than that was already dealt with (let in, then maybe removed): it is not waiting any more.
     */
    lastListed(recipient: string): number;
    static load(secret: string, recipient: string, signing_hex: string | null | undefined, state: Uint8Array | number[]): Engine;
    /**
     * The ops are done: `synced_json` is the `synced` map `planMaterialize` returned.
     */
    materialized(synced_json: string): void;
    /**
     * JSON `{"members": [{id, name, recipient, signer, admin, owner, role}], "admins": [...] | null, "owners": [...] | null}`.
     * `role`: owner, admin, editor or viewer.
     */
    members(): string;
    /**
     * After `load`: the shards to give back with `addShard` before anything else.
     */
    missingShards(): string[];
    /**
     * Our member id.
     */
    myId(): string;
    /**
     * The last pull stopped at a descriptor made by a newer tgsync.
     */
    needsUpdate(): boolean;
    /**
     * `signing_hex`: our Ed25519 signing key (64 hex), `vault_id`: known vault id, if any.
     */
    constructor(secret: string, recipient: string, signing_hex?: string | null, vault_id?: string | null);
    openChunk(file_id: string, index: number, count: number, blob: Uint8Array | number[]): Uint8Array;
    /**
     * A record's header as JSON `{"author", "seq", "ts", "entries"}` (e.g. to restore an old version).
     */
    openRecord(record: Uint8Array | number[]): string;
    /**
     * JSON `{"<member id>": "<name>"}` of everyone in the membership history (the latest name), so
     * changes by people who are no longer members still show a name.
     */
    pastNames(): string;
    /**
     * `disk_json`: `{path: sha}` of the folder now. Returns JSON ops:
     * `[{"op": "write", "path", "sha", "mtime", "text"?, "blob"}, {"op": "move", "from", "path"}, {"op": "delete" | "mkdir" | "rmdir", "path"}]`.
     */
    planMaterialize(disk_json: string): string;
    /**
     * Plan the next record from the folder listing `disk_json`:
     * `{path: {"sha", "size", "mtime", "text"?: string, "bytes"?: b64, "blob"?: object, "dir"?: true, "keep"?: true, "from"?: string}}`.
     * `from`: a renamed note's path at the last sync (not in the listing itself any more).
     * `keep`: unchanged since the last sync (same sha as `synced()`), so no content is needed.
     * Returns JSON `{"seq", "entries", "done"}` or nothing (`undefined` in JS) if there is nothing to send.
     * `disk_json` null: plan the next record from the same listing (after `pushed`), so a push of
     * many records parses the listing once.
     */
    planPush(disk_json: string | null | undefined, seed: Uint8Array | number[]): string | undefined;
    /**
     * The record is posted: mark its files synced.
     */
    pushed(): void;
    /**
     * We are a viewer here: pulls only, no push.
     */
    readOnly(): boolean;
    /**
     * The payload of a record (small files ride in it; entries point into it with `inline`).
     */
    recordPayload(record: Uint8Array | number[]): Uint8Array;
    removeMember(target: string, created: number, seed: Uint8Array | number[]): Uint8Array;
    removed(): boolean;
    /**
     * [`Engine::save`] without the notes: those are the files `shards()` names, each with content `shard(name)`.
     * Write the new ones first, then this, then delete the ones no longer named.
     */
    saveMain(): Uint8Array;
    save(): Uint8Array;
    sealChunk(file_id: string, index: number, count: number, data: Uint8Array | number[], seed: Uint8Array | number[]): Uint8Array;
    /**
     * Seal the planned record (sets the seq: save the engine before posting).
     */
    sealRecord(ts: number, seed: Uint8Array | number[]): Uint8Array;
    /**
     * Last record seq we posted in this vault. The host also keeps it outside the folder (with the
     * profile) and gives it back with `setSentSeq` after a re-join, so a fresh engine never reuses
     * a seq whose record the group does not show yet.
     */
    sentSeq(): number;
    /**
     * Give a member a role: owner, admin, editor or viewer.
     */
    setRole(target: string, role: string, created: number, seed: Uint8Array | number[]): Uint8Array;
    setSentSeq(seq: number): void;
    shard(name: string): Uint8Array;
    shards(): string[];
    /**
     * JSON `{path: sha}` of what was last synced.
     */
    synced(): string;
    /**
     * A note as it was at text sha `sha` (from `finishPull().text_versions`).
     */
    textAt(doc: string, sha: string): string | undefined;
    /**
     * Text of a merged note.
     */
    text(path: string): string | undefined;
    /**
     * JSON of the tree: `{path: {sha, size, mtime, author, msg_id, doc}}`.
     */
    tree(): string;
    /**
     * A note's current text with edits taken back, newest first: `afters[i]` is the sha right after
     * edit i, `befores[i]` the text right before it. Undefined: a version is no longer kept.
     */
    undoEdits(doc: string, afters: string[], befores: string[]): string | undefined;
    vaultId(): string | undefined;
    /**
     * The vault keys, JSON `{"<epoch>": "<hex key>"}`, for a host that seals and opens big-file
     * chunks itself with the platform's AES-GCM (hardware-accelerated; same format, PROTOCOL.md
     * section 6). Keep them in memory only.
     */
    vaultKeys(): string;
    wantsBody(kind: string, id: number): boolean;
}

/**
 * A new vault's first descriptor. Returns JSON `{"vault_id", "descriptor": b64}`.
 */
export function createVault(secret: string, recipient: string, signing_hex: string, name: string, created: number, seed: Uint8Array | number[]): string;

/**
 * JSON `{"link", "vault_id", "fingerprint", "api": [id, hash] | null}`.
 */
export function decodeInvite(code: string): string;

/**
 * JSON `{"vault_id", "recipient", "name", "signer", "code"}` or `null` if malformed.
 */
export function decodeJoinRequest(body: Uint8Array | number[]): string;

export function encodeInvite(link: string, vault_id: string, fingerprint: string, api_id?: number | null, api_hash?: string | null): string;

export function encodeJoinRequest(vault_id: string, recipient: string, name: string, signer?: string | null): Uint8Array;

export function shortCode(recipient: string): string;

/**
 * Ed25519 public key (b64) of a signing key (64 hex).
 */
export function signerOf(signing_hex: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_engine_free: (a: number, b: number) => void;
    readonly createVault: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
    readonly decodeInvite: (a: number, b: number, c: number) => void;
    readonly decodeJoinRequest: (a: number, b: number, c: number) => void;
    readonly encodeInvite: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
    readonly encodeJoinRequest: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly engine_active: (a: number) => number;
    readonly engine_addMember: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
    readonly engine_addMemberAs: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => void;
    readonly engine_addShard: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly engine_beginPass: (a: number) => void;
    readonly engine_blocked: (a: number) => number;
    readonly engine_cursor: (a: number) => number;
    readonly engine_epoch: (a: number) => number;
    readonly engine_feed: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly engine_fingerprint: (a: number, b: number) => void;
    readonly engine_finishPull: (a: number, b: number) => void;
    readonly engine_hasKeys: (a: number) => number;
    readonly engine_lastListed: (a: number, b: number, c: number) => number;
    readonly engine_load: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly engine_materialized: (a: number, b: number, c: number, d: number) => void;
    readonly engine_members: (a: number, b: number) => void;
    readonly engine_missingShards: (a: number, b: number) => void;
    readonly engine_myId: (a: number, b: number) => void;
    readonly engine_needsUpdate: (a: number) => number;
    readonly engine_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly engine_openChunk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly engine_openRecord: (a: number, b: number, c: number, d: number) => void;
    readonly engine_pastNames: (a: number, b: number) => void;
    readonly engine_planMaterialize: (a: number, b: number, c: number, d: number) => void;
    readonly engine_planPush: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly engine_pushed: (a: number, b: number) => void;
    readonly engine_readOnly: (a: number) => number;
    readonly engine_recordPayload: (a: number, b: number, c: number, d: number) => void;
    readonly engine_removeMember: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly engine_removed: (a: number) => number;
    readonly engine_save: (a: number, b: number) => void;
    readonly engine_saveMain: (a: number, b: number) => void;
    readonly engine_sealChunk: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly engine_sealRecord: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly engine_sentSeq: (a: number) => number;
    readonly engine_setRole: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly engine_setSentSeq: (a: number, b: number, c: number) => void;
    readonly engine_shard: (a: number, b: number, c: number, d: number) => void;
    readonly engine_shards: (a: number, b: number) => void;
    readonly engine_synced: (a: number, b: number) => void;
    readonly engine_text: (a: number, b: number, c: number, d: number) => void;
    readonly engine_textAt: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly engine_tree: (a: number, b: number) => void;
    readonly engine_undoEdits: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly engine_vaultId: (a: number, b: number) => void;
    readonly engine_vaultKeys: (a: number, b: number) => void;
    readonly engine_wantsBody: (a: number, b: number, c: number, d: number) => number;
    readonly shortCode: (a: number, b: number, c: number) => void;
    readonly signerOf: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export4: (a: number) => void;
    readonly __wbindgen_export5: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export6: (a: number) => void;
    readonly __wbindgen_export7: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;

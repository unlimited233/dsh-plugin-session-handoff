/**
 * Project-local handoff artifacts and the durable ledger.
 *
 * Files are written with "write a sibling temporary file, fsync, rename" so
 * readers never observe a half-written handoff or index. The ledger is a
 * plugin-owned marker keyed by session id; DSH 0.3.0-rc.4 has no first-class
 * session tag/metadata field. Old session logs are never modified here.
 */
import type { HandoffDocument, HandoffStatus } from './core.js';
export interface HandoffLedgerEntry {
    handoffId: string;
    previousSessionId: string;
    newSessionId: string | null;
    title: string;
    createdAt: string;
    updatedAt: string;
    handoffDepth: number;
    handoffFile: string;
    handoffJsonFile: string;
    status: HandoffStatus | 'already_handed_off';
    archiveRequested: boolean;
    archivedPrevious: boolean;
    archiveState: string;
}
export interface HandoffLedger {
    version: 1;
    updatedAt: string;
    handoffs: HandoffLedgerEntry[];
}
/** Serialize ledger read-modify-write for one directory within this process. */
export declare function withStoreLock<T>(directory: string, operation: () => Promise<T>): Promise<T>;
export declare function handoffArtifactPaths(directory: string, handoffId: string): {
    handoffFile: string;
    handoffJsonFile: string;
};
export declare function ledgerPath(directory: string): string;
export declare function emptyLedger(now?: Date): HandoffLedger;
/** Create the handoff directory and (by default) a local .gitignore. */
export declare function ensureHandoffDirectory(directory: string, cwd: string, writeGitignore: boolean): Promise<void>;
/**
 * Load the index, merging in any artifact records missing from it.
 *
 * The artifact JSON is the primary durable record; the index makes listing and
 * depth lookup cheap and holds archive progress. Missing/corrupt index data is
 * recovered from the `.handoff.json` files instead of being treated as fatal.
 */
export declare function readLedger(directory: string, now?: Date): Promise<HandoffLedger>;
export declare function writeLedger(directory: string, ledger: HandoffLedger): Promise<void>;
export declare function writeHandoffArtifacts(document: HandoffDocument): Promise<void>;
export declare function readHandoffDocument(file: string): Promise<HandoffDocument | undefined>;
export declare function latestHandoffForSource(ledger: HandoffLedger, previousSessionId: string): HandoffLedgerEntry | undefined;
export declare function latestHandoffForTarget(ledger: HandoffLedger, targetSessionId: string): HandoffLedgerEntry | undefined;
/** Current depth of a session in the chain: the depth it received as a target, else 0. */
export declare function depthForSession(ledger: HandoffLedger, sessionId: string): number;
export declare function updateLedgerEntry(directory: string, handoffId: string, update: (entry: HandoffLedgerEntry) => HandoffLedgerEntry, now?: Date): Promise<HandoffLedgerEntry | undefined>;
export declare function entryFromHandoffDocument(document: HandoffDocument): HandoffLedgerEntry;
/** Persist one ledger entry by id (insert or replace) under the directory lock. */
export declare function upsertLedgerEntry(directory: string, entry: HandoffLedgerEntry, now?: Date): Promise<void>;
/** Synchronous read count convenience for tests without exposing fs details. */
export declare function countHandoffArtifacts(directory: string): Promise<{
    markdown: number;
    json: number;
    index: boolean;
    gitignore: boolean;
}>;

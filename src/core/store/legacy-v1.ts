// Import a v1 ledger (schema scalvert.review/v1) into a review's event log.
//
// The import copies; it never moves, edits or deletes the v1 file, so the
// v1 tools keep working and a rollback needs no repair. The event records
// the file's digest and marks everything in it as legacy: findings and
// dispositions carry over as history, but a legacy round never counts as
// evidence for a policy that came later.
//
// Importing the same bytes as the latest import is a no-op. If the v1 file
// changed since the last import (v1 tools still write it during a
// migration), a new import event records the new content and supersedes the
// old one, even if that content matches an older import.
import { existsSync, readFileSync } from 'node:fs';
import { sha256 } from '../digest.ts';
import type { EventLog } from './event-log.ts';
import { checkReference, type ReviewReference } from './paths.ts';
import { StoreError, INVALID } from './errors.ts';

export const LEGACY_V1_SCHEMA = 'scalvert.review/v1';
export const LEGACY_IMPORTED = 'legacy.v1-imported';

/**
 * A v1 ledger, as the v1 tools wrote it. The import checks its schema, repo
 * and key, and copies the rest as it is.
 */
export interface LegacyLedger {
  schema: typeof LEGACY_V1_SCHEMA;
  repo: string;
  key: string | number;
  rounds?: { head?: unknown }[];
  findings?: unknown[];
  [field: string]: unknown;
}

/**
 * The data of a legacy.v1-imported event.
 */
export interface LegacyImportedData {
  provenance: 'legacy';
  source: { schema: typeof LEGACY_V1_SCHEMA; path: string; digest: string };
  rounds: number;
  findings: number;
  ledger: LegacyLedger;
}

/**
 * What an import did: whether anything was imported, whether it repeated the
 * latest import, the file's digest, the sequence number it is at, and the
 * file. reason says why nothing was imported when there was no file.
 */
export interface LegacyImportResult {
  imported: boolean;
  reason?: string;
  duplicate?: boolean;
  digest?: string;
  seq?: number;
  path: string;
}

/**
 * Imports a v1 ledger into a review's event log, copying it and leaving the
 * v1 file as it was.
 * @param log The review's event log, from openLog.
 * @param reference The review the ledger must belong to.
 * @param v1Path The v1 ledger file.
 * @param options The actor the import event names.
 * @param options.actor The actor the import event names.
 * @returns Whether anything was imported, and the digest and sequence number it is at.
 */
export function importLegacyV1(
  log: Pick<EventLog<unknown>, 'read' | 'append'>,
  reference: ReviewReference,
  v1Path: string,
  { actor = 'system:legacy-import' }: { actor?: string | undefined } = {}
): LegacyImportResult {
  const { repo, key } = checkReference(reference);
  if (!existsSync(v1Path)) return { imported: false, reason: 'no v1 ledger', path: v1Path };
  const bytes = readFileSync(v1Path);
  const digest = sha256(bytes);
  // The file's schema, repo and key are checked below; the rest is copied.
  let ledger: LegacyLedger;
  try {
    ledger = JSON.parse(bytes.toString('utf8')) as LegacyLedger;
  } catch {
    throw new StoreError(INVALID, `${v1Path}: not JSON, so it was not imported`);
  }
  if (ledger.schema !== LEGACY_V1_SCHEMA) {
    throw new StoreError(
      INVALID,
      `${v1Path}: schema ${JSON.stringify(ledger.schema)} is not ${LEGACY_V1_SCHEMA}, so it was not imported`
    );
  }
  if (ledger.repo !== repo || String(ledger.key) !== key) {
    throw new StoreError(
      INVALID,
      `${v1Path}: holds ${ledger.repo} ${ledger.key}, not ${repo} ${key}, so it was not imported`
    );
  }
  // Compare with the latest import of this file, not every earlier one: if
  // the file changed and then changed back, the old content is current again.
  const { events, seq } = log.read();
  const latest = events.findLast(
    (event) =>
      event.type === LEGACY_IMPORTED &&
      (event.data as Partial<LegacyImportedData>).source?.path === v1Path
  );
  if (latest && (latest.data as LegacyImportedData).source.digest === digest)
    return { imported: false, duplicate: true, digest, seq: latest.seq, path: v1Path };
  const data: LegacyImportedData = {
    provenance: 'legacy',
    source: { schema: LEGACY_V1_SCHEMA, path: v1Path, digest },
    rounds: ledger.rounds?.length ?? 0,
    findings: ledger.findings?.length ?? 0,
    ledger,
  };
  const result = log.append(
    [{ type: LEGACY_IMPORTED, actor, data }],
    // The ID names the content and the log position it follows, so a retry
    // of this import is recognized and a later re-import is not.
    { opId: `legacy-v1-import:${digest}:after-${seq}`, expectSeq: seq }
  );
  return {
    imported: !result.duplicate,
    duplicate: result.duplicate,
    digest,
    // An append of one event has one sequence number.
    seq: result.seqs[0] as number,
    path: v1Path,
  };
}

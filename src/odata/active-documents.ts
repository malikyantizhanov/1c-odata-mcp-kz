import { EMPTY_GUID, guidValue } from "./guid.js";

type Row = Record<string, unknown>;

/** A present unknown or contradictory marker is not evidence of an active record. */
export function activeDocument(row: Row, normalized = false): boolean {
  const main = normalized ? row.deleted : row.DeletionMark;
  return (
    main === false &&
    ["DeletionMark", "deletionMark", "deleted"].every((k) => !Object.hasOwn(row, k) || row[k] === false)
  );
}

export function inactiveRefs(rows: Row[], normalized = false): Set<string | undefined> {
  return new Set(
    rows
      .filter((row) => !activeDocument(row, normalized))
      .map((row) => guidValue(normalized ? row.id : row.Ref_Key)),
  );
}

/** Only confirmed active records qualify. A conflicting row disqualifies the shared reference. */
export function activeDocuments<T extends Row>(rows: T[], normalized = false): T[] {
  const id = (row: T) => guidValue(normalized ? row.id : row.Ref_Key);
  const active = (row: T) => activeDocument(row, normalized);
  const unconfirmed = inactiveRefs(rows, normalized);
  return rows.filter((row) => {
    const ref = id(row);
    return !!ref && ref !== EMPTY_GUID && active(row) && !unconfirmed.has(ref);
  });
}

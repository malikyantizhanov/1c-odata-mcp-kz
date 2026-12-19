import { EMPTY_GUID, guidValue } from "./guid.js";

type Row = Record<string, unknown>;

/** A present unknown or contradictory marker is not evidence of an active record. */
export function documentDeletion(row: Row, normalized = false): boolean | null {
  const pending = [row];
  const seen = new Set<Row>();
  let verified = (normalized ? row.deleted : row.DeletionMark) === false;
  while (pending.length) {
    const part = pending.pop()!;
    if (seen.has(part)) continue;
    seen.add(part);
    for (const key of ["DeletionMark", "deletionMark", "deleted"]) {
      if (!Object.hasOwn(part, key)) continue;
      if (part[key] === true) return true;
      if (part[key] !== false) verified = false;
    }
    for (const key of ["document", "fields", "attributes"]) {
      const child = part[key];
      if (child && typeof child === "object" && !Array.isArray(child)) pending.push(child as Row);
    }
  }
  return verified ? false : null;
}

export function activeDocument(row: Row, normalized = false): boolean {
  return documentDeletion(row, normalized) === false;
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

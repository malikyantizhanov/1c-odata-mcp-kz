import { KZ_WRITE_TOOLS } from "../tools/write-kz.js";

export const knownWrites: ReadonlySet<string> = new Set(KZ_WRITE_TOOLS);

export function sharedToolFilter(name: string, writes: ReadonlySet<string> = new Set()): boolean {
  if (name.startsWith("write."))
    return (
      knownWrites.has(name) &&
      (writes.has(name) ||
        (name === "write.operation.status" && [...writes].some((tool) => knownWrites.has(tool))))
    );
  return true;
}

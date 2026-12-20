import { z } from "zod";

const validDate = z.union([z.iso.date(), z.iso.datetime({ local: true, offset: true })]);

/** 1C empty date is not a bank value date. Keep the original local calendar date. */
export function externalDate(value: unknown): string | undefined {
  return typeof value === "string" && !value.startsWith("0001-01-01") && validDate.safeParse(value).success
    ? value
    : undefined;
}

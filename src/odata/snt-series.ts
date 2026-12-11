import type { ODataClient } from "./client.js";
import { and, buildQuery, cmp, contains, odataGuid, odataString, or } from "./query.js";
import type { ODataEntity } from "../types/odata.js";
import { InputError } from "../errors.js";

export const numericSntNumber = (number: string) =>
  /^\d+$/.test(number) ? number.replace(/^0+(?=\d)/, "") : number;

/** Внутренний и короткий номера принадлежат одной годовой серии исходящих СНТ организации. */
export async function sntNumberConflict(client: ODataClient, doc: ODataEntity): Promise<string | undefined> {
  const year = String(doc.Date).slice(0, 4),
    org = String(doc.Организация_Key ?? "");
  const number = String(doc.Number ?? ""),
    short = String(doc.НомерСНТ ?? "");
  if (!org || !/^\d{4}$/.test(year) || !number)
    throw new InputError("Уточните организацию, дату и номер СНТ.");
  const filter = and(
    cmp("Организация_Key", "eq", odataGuid(org)),
    cmp("Date", "ge", "datetime'" + year + "-01-01T00:00:00'"),
    cmp("Date", "lt", "datetime'" + (Number(year) + 1) + "-01-01T00:00:00'"),
    or(
      cmp("Number", "eq", odataString(number)),
      ...(short ? [contains("НомерСНТ", numericSntNumber(short))] : []),
    ),
  );
  for (let skip = 0; ; skip += 50) {
    const page = await client.getCollection(
      "Document_СНТ" +
        buildQuery({
          filter,
          select: ["Ref_Key", "DeletionMark", "Направление", "Number", "НомерСНТ"],
          top: 50,
          skip,
        }),
    );
    const match = page.value.find(
      (r) =>
        !r.DeletionMark &&
        r.Направление === "Исходящий" &&
        String(r.Ref_Key).toLowerCase() !== String(doc.Ref_Key ?? "").toLowerCase() &&
        (r.Number === number || (short && numericSntNumber(String(r.НомерСНТ)) === numericSntNumber(short))),
    );
    if (match) {
      const occupied = "Номер СНТ " + (short || number) + " занят другой СНТ № " + match.Number + ".";
      return (
        occupied +
        (doc.Ref_Key
          ? " Исправьте номер в 1С перед привязкой."
          : " Номер изменился после согласования. Новый предпросмотр подберёт следующий свободный номер.")
      );
    }
    if (page.value.length < 50) return undefined;
  }
}

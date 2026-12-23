import type { Connection } from "../../context.js";
import type { ODataEntity } from "../../types/odata.js";
import { fetchAll } from "../../odata/pagination.js";
import { and, cmp, odataGuid, odataString } from "../../odata/query.js";
import { INVOICE, documentRef, receiptStatuses } from "../../tools/kz-records.js";

const ESF = "Document_ЭСФ";
const DAYS = 92;
const LIMIT = 50;
const text = (value: unknown) => String(value ?? "").trim() || undefined;
const day = (value: unknown) => text(value)?.slice(0, 10);

export type IncomingEsf = NonNullable<Awaited<ReturnType<typeof incomingEsfWithoutReceipt>>>;

/**
 * Входящие ЭСФ поставщика, по которым ещё нет поступления: строки, НДС и договор уже в них, вводить их не нужно.
 * Один отбор журнала и один запрос связей; в базе без ЭСФ — ничего.
 */
export async function incomingEsfWithoutReceipt(
  conn: Connection,
  { party, organization, date }: { party: string; organization: string; date: string },
) {
  const props = new Set((await conn.getMetadata()).entities.get(ESF)?.properties.map((p) => p.name));
  if (!["СчетФактура", "СчетФактура_Type", "Контрагент_Key", "Направление"].every((name) => props.has(name)))
    return;
  const from = new Date(Date.parse(date + "T00:00:00Z") - DAYS * 86_400_000).toISOString().slice(0, 10);
  const { rows } = await fetchAll(
    conn.client,
    ESF,
    {
      filter: and(
        cmp("DeletionMark", "eq", "false"),
        cmp("Организация_Key", "eq", odataGuid(organization)),
        cmp("Контрагент_Key", "eq", odataGuid(party)),
        cmp("Направление", "eq", odataString("Входящий")),
        cmp("Date", "ge", `datetime'${from}T00:00:00'`),
      ),
      select: [
        "Ref_Key",
        "Number",
        "Date",
        "СуммаДокумента",
        "СчетФактура",
        "СчетФактура_Type",
        ...["РегистрационныйНомер", "ДатаОборота", "Статус", "Состояние"].filter((name) => props.has(name)),
      ],
      orderby: "Date desc,Ref_Key",
    },
    conn.behavior.pageSize,
    LIMIT + 1,
  );
  const links = rows.map((row: ODataEntity) => documentRef(row, "СчетФактура", INVOICE));
  const statuses = await receiptStatuses(conn, links, organization);
  const items = rows
    // Связь прочитана и поступления в ней нет. Непонятную связь за «нет поступления» не выдаём.
    .filter((_, i) => links[i] === null || (links[i] && statuses.get(links[i])?.receiptLinked === false))
    .map((row: ODataEntity) => ({
      id: String(row.Ref_Key),
      number: text(row.Number),
      date: day(row.Date),
      turnoverDate: day(row.ДатаОборота),
      registrationNumber: text(row.РегистрационныйНомер),
      amount: Number(row.СуммаДокумента ?? 0),
      status: text(row.Статус),
      state: text(row.Состояние),
    }));
  return { from, complete: rows.length <= LIMIT, items };
}

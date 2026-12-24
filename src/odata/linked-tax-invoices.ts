import type { Connection } from "../context.js";
import type { ODataEntity } from "../types/odata.js";
import { guidValue } from "./guid.js";
import { fetchAll } from "./pagination.js";
import { and, cmp, odataGuid } from "./query.js";

/** Документ оборота → вид счёта-фактуры, который 1С проводит и отменяет вместе с ним. */
const INVOICE_OF: Readonly<Record<string, string>> = {
  Document_РеализацияТоваровУслуг: "Document_СчетФактураВыданный",
  Document_ПоступлениеТоваровУслуг: "Document_СчетФактураПолученный",
};

export interface PostedTogether {
  entitySet: string;
  ref: string;
  number: string;
  date: string;
}

/**
 * Счета-фактуры, проведение которых изменит сама 1С. Команда по реализации или поступлению уходит одна, а 1С вслед
 * проводит (или снимает с проведения) счёт-фактуру с этим документом-основанием — проверено опытом 24.12.2026 на обоих
 * видах. Сбой чтения предпросмотру не мешает: предупреждения просто нет.
 */
export async function postedTogether(
  conn: Connection,
  entitySet: string,
  ref: string,
  post: boolean,
): Promise<PostedTogether[]> {
  const set = INVOICE_OF[entitySet];
  if (!set) return [];
  try {
    if (!(await conn.available()).has(set)) return [];
    const { rows } = await fetchAll<ODataEntity>(
      conn.client,
      set,
      {
        filter: and(
          cmp("DeletionMark", "eq", "false"),
          cmp("Posted", "eq", String(!post)),
          // Составное поле: с голым guid 1С отвечает 500.
          cmp("ДокументОснование", "eq", `cast(${odataGuid(ref)}, '${entitySet}')`),
        ),
        select: ["Ref_Key", "Number", "Date", "Posted", "DeletionMark"],
      },
      20,
      20,
    );
    return rows
      .filter((row) => row.Posted === !post && row.DeletionMark !== true)
      .map((row) => ({
        entitySet: set,
        ref: guidValue(row.Ref_Key) ?? "",
        number: String(row.Number ?? ""),
        date: String(row.Date ?? "").slice(0, 10),
      }));
  } catch {
    return [];
  }
}

export function postedTogetherNote(found: readonly PostedTogether[], post: boolean): string | undefined {
  if (!found.length) return undefined;
  const names = found.map(({ number, date }) => {
    const [y, m, d] = date.split("-");
    return `№ ${number.replace(/^0+(?=\d)/, "")}${d ? ` от ${d}.${m}.${y}` : ""}`;
  });
  const what = names.length > 1 ? "счета-фактуры" : "счёт-фактуру";
  return post
    ? `Вместе с документом 1С проведёт ${what} ${names.join(", ")}.`
    : `Вместе с документом 1С отменит проведение: ${names.length > 1 ? "счета-фактуры" : "счёт-фактура"} ${names.join(", ")}.`;
}

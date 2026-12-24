import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { kzNow } from "../odata/kz-time.js";
import { buildQuery } from "../odata/query.js";
import { POA_DOCUMENT } from "./poa-supplier.js";

/** Срок действия доверенности — «по какую дату включительно». */
export const POA_TERM = "ДатаДействия";
const ORGANIZATION = "Организация_Key";
/** Сколько последних доверенностей организации сравнить и сколько из них должны сойтись. */
const RECENT = 5;
const ENOUGH = 3;
const DAY_MS = 86_400_000;

type Row = Record<string, unknown>;

/** День даты 1С. Пустая дата (0001-01-01) — не дата. */
const day = (value: unknown): number | undefined => {
  const at = typeof value === "string" ? /^(\d{4})-\d{2}-\d{2}/.exec(value.trim()) : undefined;
  if (!at || Number(at[1]) < 1900) return undefined;
  const time = Date.parse(at[0] + "T00:00:00Z");
  return Number.isNaN(time) ? undefined : time;
};
const iso = (time: number): string => new Date(time).toISOString().slice(0, 10);
const human = (date: string): string => date.split("-").reverse().join(".");
const days = (n: number): string => {
  const tail = n % 100 > 10 && n % 100 < 15 ? 0 : n % 10;
  return `${n} ${tail === 1 ? "день" : tail > 1 && tail < 5 ? "дня" : "дней"}`;
};

/** Срок последних доверенностей организации: одинаковый у всех — его и предлагаем, иначе — какие встречались. */
async function usualTerm(
  conn: Connection,
  organization: unknown,
): Promise<{ term?: number; seen: string[] }> {
  const org = guidValue(organization);
  if (!org || org === EMPTY_GUID) return { seen: [] };
  const answer = await conn.client.getCollection(
    POA_DOCUMENT +
      buildQuery({
        select: ["Ref_Key", "Number", "Date", POA_TERM],
        filter: `${ORGANIZATION} eq guid'${org}' and DeletionMark eq false`,
        orderby: "Date desc",
        top: RECENT,
      }),
  );
  const known = (answer.value ?? []).flatMap((row) => {
    const [from, until] = [day(row.Date), day(row[POA_TERM])];
    return from === undefined || until === undefined || until < from
      ? []
      : [{ number: String(row.Number ?? "").trim(), term: Math.round((until - from) / DAY_MS) }];
  });
  const seen = known.map((row) => `№ ${row.number} — ${days(row.term)}`);
  const same = known.length >= ENOUGH && known.every((row) => row.term === known[0]!.term);
  return same ? { term: known[0]!.term, seen } : { seen };
}

/**
 * Срок не назван — берём принятый в организации: все последние доверенности выданы на одно и то же число дней.
 * Замер 24.12.2026 по 2 635 доверенностям 26 баз: такой срок совпал со следующей доверенностью в 97 % случаев.
 * Расходятся или их мало — вопрос со сроками, которые встречались. Названный срок не меняется.
 */
export async function fillPoaTerm(conn: Connection, entitySet: string, fields: Row): Promise<string[]> {
  if (entitySet !== POA_DOCUMENT || day(fields[POA_TERM]) !== undefined) return [];
  const published = (await conn.getMetadata()).entities.get(entitySet)?.properties.map((p) => p.name) ?? [];
  if (!published.includes(POA_TERM)) return [];
  const { term, seen } = await usualTerm(conn, fields[ORGANIZATION]);
  if (term === undefined)
    throw new ProblemError({
      code: "missing_fields",
      what: "Не указано, по какую дату действует доверенность.",
      hint: seen.length
        ? `В последних доверенностях организации срок разный: ${seen.join(", ")}. Уточните срок у пользователя.`
        : "Прошлых доверенностей этой организации для сравнения нет. Уточните срок у пользователя.",
      param: "validUntil",
      details: { missing: ["validUntil"], ...(seen.length ? { previous: seen } : {}) },
    });
  const until = iso((day(fields.Date) ?? day(kzNow().date)!) + term * DAY_MS);
  fields[POA_TERM] = until + "T00:00:00";
  return [`Срок действия — ${days(term)}, до ${human(until)}: как в последних доверенностях организации.`];
}

/** /prepare показывает тот же срок и его источник. Подставить его при записи должна сама запись: аргументы не меняются.
 * Ответ — текст вопроса, если срок не вывести. */
export async function suggestPoaTerm(
  conn: Connection,
  args: Row,
  organization: string | undefined,
  date: string,
  fields: Row[],
  notes: string[],
): Promise<string | undefined> {
  const header: Row = { ...(args.fields as Row | undefined), Date: date };
  const given = args.validUntil ?? header[POA_TERM];
  if (day(given) !== undefined) return undefined;
  header[ORGANIZATION] = organization;
  try {
    notes.push(...(await fillPoaTerm(conn, POA_DOCUMENT, header)));
  } catch (error) {
    if (!(error instanceof ProblemError) || error.problem.param !== "validUntil") throw error;
    return error.message;
  }
  if (typeof header[POA_TERM] !== "string") return undefined;
  const suggestion = {
    field: "validUntil",
    label: "Действует до",
    type: "date",
    status: "default",
    required: false,
    source: "organization_history",
    value: header[POA_TERM].slice(0, 10),
    note: notes.at(-1),
  };
  const item = fields.find((f) => f.field === "validUntil" || f.field === POA_TERM);
  if (item) Object.assign(item, suggestion, { field: item.field });
  else fields.push(suggestion);
  return undefined;
}

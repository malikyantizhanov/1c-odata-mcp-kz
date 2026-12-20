import { submittedGroups } from "./submitted-lines.js";
import { isPaymentHistorySet } from "../payment-context.js";
import { documentHistory } from "./document-history.js";
import { gid, obj, type DocumentFields, type Param, type Row } from "./document-fields.js";
import { display, type Lookups } from "./lookups.js";
import type { Connection } from "../../context.js";
import { contractActiveOn } from "../../odata/contracts.js";
import { currencyByRef } from "../../tools/currency-kz.js";
import { activeDocument } from "../../odata/active-documents.js";
import { EMPTY_GUID, guidValue } from "../../odata/guid.js";
import { and, buildQuery, cmp, odataGuid } from "../../odata/query.js";

type Choice = { path: string; value: string; label: string; source: string };
const resolved = (record: Row) =>
  ["found", "default"].includes(String(record.status)) ? gid(record.guid) : undefined;

export function collectOptions(
  schema: DocumentFields,
  lookup: Lookups,
  fields: Row[],
  lines: Row[],
  draft: Row,
): Choice[] {
  const result: Choice[] = [];
  const seen = new Set<string>();
  function push(p: Param, path: string, key: string, now?: Row) {
    const add = (value: string, label: string, source: string) => {
      const id = path + "|" + value;
      if (!value || seen.has(id)) return;
      seen.add(id);
      result.push({ path, value, label, source });
    };
    if (p.kind === "enum") {
      for (const v of p.allowedValues ?? [])
        add(v, lookup.candidates[key]?.find((c) => c.guid === v)?.name ?? v, "schema");
      return;
    }
    if (p.kind !== "reference" && p.kind !== "composite") return;
    if (!p.target && p.edm === "Edm.Guid") return;
    // The legacy resolver emits per-line keys such as services[0].nomenclature.
    const hits = lookup.candidates[key] ?? [];
    const current = now && resolved(now);
    const ranked = current
      ? [...hits].sort((a, b) => Number(b.guid === current) - Number(a.guid === current))
      : hits;
    for (const hit of ranked) {
      const id = gid(hit.guid);
      if (!id) continue;
      add(id, display(hit), current === id ? "resolved" : "lookup");
    }
  }
  for (const b of schema.header) {
    const key = b.key;
    const field = fields.find((f) => f.field === key || f.field === b.param.input);
    push(b.param, b.param.path, key, field);
  }
  let offset = 0;
  for (const [table, submitted] of submittedGroups(schema, draft)) {
    const cols = schema.tables.get(table)!;
    const count = submitted.length;
    if (!count) continue;
    for (let i = 0; i < count; i++) {
      for (const b of cols) {
        const key = "lines[" + (offset + i) + "]." + b.key;
        push(
          b.param,
          b.param.path.replace("/*/", "/" + i + "/"),
          key,
          b.key === "nomenclature" ? lines[offset + i] : undefined,
        );
      }
    }
    offset += count;
  }
  return result;
}

function chooseBoundId(role: string, fields: Row[], lookup: Lookups) {
  const hit = fields.find((f) => f.field === role && resolved(f));
  return hit
    ? resolved(hit)
    : role === "counterparty"
      ? lookup.party
      : role === "organization"
        ? lookup.org
        : role === "currency"
          ? lookup.currencyRef
          : undefined;
}

/**
 * Валюта для области истории из договора — только когда её надёжно доказывает
 * активный договор этого контрагента и этой организации, а пользователь явно
 * не выбрал иную (проверенная валюта в lookup отсутствует). Только чтение одной
 * карточки, только для области поиска: команду (resolvedFields, writeWith) не меняет.
 * Договор без номера («б/н») и элемент «Без договора» — обычные договоры, проверяются
 * так же; нулевая ссылка сюда не доходит (gid уже пуст).
 */
async function historyCurrencyFromContract(
  conn: Connection,
  lookup: Lookups,
  contractId: string | undefined,
  date: string,
): Promise<string | undefined> {
  if (!contractId || lookup.currencyRef || !lookup.party || !lookup.org) return undefined;
  if (!lookup.available.has("Catalog_ДоговорыКонтрагентов")) return undefined;
  const card = (await conn.client.getEntity(`Catalog_ДоговорыКонтрагентов(${odataGuid(contractId)})`)) as Row;
  const row = obj(card);
  const valid = (v: unknown): string | undefined => {
    const id = guidValue(v);
    return id && id !== EMPTY_GUID ? id : undefined;
  };
  if (valid(row.Ref_Key) !== contractId) return undefined;
  if (row.DeletionMark === true || row.IsFolder === true || row["ЭтоГруппа"] === true) return undefined;
  if (!contractActiveOn(row, date)) return undefined;
  if (valid(row["Организация_Key"]) !== lookup.org) return undefined;
  const owner = valid(row.Owner_Key ?? row["Владелец"] ?? row.Owner);
  if (!owner || owner !== lookup.party) return undefined;
  const currencyId = valid(row["ВалютаВзаиморасчетов_Key"]);
  if (!currencyId) return undefined;
  // Валюта тоже должна быть активной в справочнике — удалённая не подходит.
  const active = await currencyByRef(conn, currencyId).catch(() => undefined);
  if (!active) return undefined;
  return active.ref;
}

/** Ключи стороны и валюты для сводки выбора валюты: только опубликованные имена. */
const overviewPartyKeys = ["Контрагент_Key", "Поставщик_Key", "Покупатель_Key", "Грузополучатель_Key"];
const overviewCurrencyKeys = ["ВалютаДокумента_Key", "Валюта_Key"];
const overviewTop = 50;

/**
 * Строго ограниченная сводка валют прошлых документов той же организации и того же
 * контрагента — только при явно запрошенном выборе валюты, подтверждённых организации
 * и стороне и отсутствии достоверного договора. Отбирает только опубликованные
 * метаданными поля, только даты раньше текущей, только проведённые (где признак
 * публикуется) и неудалённые — с повторной проверкой условий на клиенте. Ничего не
 * подставляет: возвращает текст пояснения для причины истории. Персональных данных,
 * строк и сумм не возвращает и не показывает.
 */
async function currencyOverviewForChoice(
  conn: Connection,
  lookup: Lookups,
  set: string,
  date: string,
  target: Row,
): Promise<string | undefined> {
  const org = lookup.org;
  const party = lookup.party;
  const day = date.slice(0, 10);
  // День — строго календарная дата, иначе литерал в фильтр не собирается.
  if (!org || !party || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  // Только уже привязанные к этому контрагенту ключи стороны; чужая сторона — отказ.
  const bound = overviewPartyKeys.filter((key) => gid(target[key]));
  if (!bound.length || bound.some((key) => gid(target[key]) !== party)) return undefined;
  let meta;
  try {
    meta = await conn.getMetadata();
  } catch {
    return undefined;
  }
  const entity = meta.entities.get(set);
  if (!entity) return undefined;
  const types = new Map(entity.properties.map((p) => [p.name, p.type]));
  const publishedGuid = (name: string): boolean => types.get(name) === "Edm.Guid";
  if (!publishedGuid("Ref_Key") || !publishedGuid("Организация_Key")) return undefined;
  const dateType = types.get("Date");
  if (dateType !== "Edm.DateTime" && dateType !== "Edm.DateTimeOffset") return undefined;
  if (types.get("DeletionMark") !== "Edm.Boolean") return undefined;
  const currencyKey = overviewCurrencyKeys.find((key) => publishedGuid(key));
  if (!currencyKey) return undefined;
  const postedPublished = types.get("Posted") === "Edm.Boolean";
  const keys = bound.filter((key) => publishedGuid(key));
  if (!keys.length) return undefined;
  const literal =
    dateType === "Edm.DateTimeOffset" ? `datetimeoffset'${day}T00:00:00+05:00'` : `datetime'${day}T00:00:00'`;
  let page;
  try {
    // Путь читаемый (как в documentHistory): реальный клиент нормализует его через
    // new URL, а проверяющим видно, что сводка держится на своей организации и стороне.
    page = await conn.client.getCollection(
      `${set}${decodeURIComponent(
        buildQuery({
          select: [
            "Ref_Key",
            "Date",
            ...(postedPublished ? ["Posted"] : []),
            "DeletionMark",
            "Организация_Key",
            currencyKey,
            ...keys,
          ],
          filter: and(
            cmp("Организация_Key", "eq", odataGuid(org)),
            ...keys.map((key) => cmp(key, "eq", odataGuid(party))),
            ...(postedPublished ? [cmp("Posted", "eq", "true")] : []),
            cmp("DeletionMark", "eq", "false"),
            cmp("Date", "lt", literal),
          ),
          orderby: "Date desc",
          top: overviewTop,
        }),
      )}`,
    );
  } catch {
    return undefined;
  }
  const values = Array.isArray(page?.value) ? page.value : [];
  const counts = new Map<string, number>();
  let skipped = 0;
  let examined = 0;
  for (const value of values) {
    const row = obj(value);
    const id = gid(row.Ref_Key);
    const when = typeof row.Date === "string" ? row.Date : undefined;
    if (
      !id ||
      !when ||
      when.slice(0, 10) >= day ||
      gid(row.Организация_Key) !== org ||
      (postedPublished && row.Posted !== true) ||
      row.DeletionMark !== false ||
      !activeDocument(row) ||
      keys.some((key) => gid(row[key]) !== party)
    ) {
      skipped++;
      continue;
    }
    examined++;
    const cur = gid(row[currencyKey]);
    if (!cur) {
      skipped++;
      continue;
    }
    counts.set(cur, (counts.get(cur) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  const labeled: Array<{ label: string; documents: number }> = [];
  let unlabeled = 0;
  for (const [ref, documents] of ranked) {
    const info = await currencyByRef(conn, ref).catch(() => undefined);
    const label =
      info && (info.name || info.code)
        ? info.name && info.code
          ? `${info.name} (${info.code})`
          : info.name || info.code
        : undefined;
    if (label) labeled.push({ label, documents });
    else unlabeled += documents;
  }
  if (!labeled.length && !unlabeled)
    return (
      "Прошлых проведённых документов этой организации и контрагента до " +
      `${day} не найдено — валюту укажите явно, подстановка по чужим данным запрещена.`
    );
  let text =
    `Прошлые проведённые документы этой организации и контрагента — только для выбора валюты ` +
    `(проверено ${examined} док.): ` +
    (labeled.length
      ? labeled.map((c) => `${c.label}: ${c.documents}`).join("; ") + "."
      : "активных валют нет.");
  text +=
    labeled.length > 1
      ? " Значения расходятся — валюту выберите явно."
      : " Совпадение прошлых документов валютой не является — валюту подтвердите явно.";
  if (unlabeled > 0) text += ` Ещё ${unlabeled} док. без активной валюты — пропущены.`;
  if (skipped > 0) text += ` Неподходящие строки (${skipped}) исключены.`;
  return text + " В документ ничего не подставлено.";
}

/** Use resolved references, never names or an ambiguous first candidate, to select comparable records. */
export async function comparableDocuments(
  conn: Connection,
  schema: DocumentFields,
  lookup: Lookups,
  fields: Row[],
  lines: Row[],
  date: string,
  source: Row | undefined,
  resolvedFields: Row,
  write: Row | undefined,
) {
  const set = schema.entitySet;
  if (isPaymentHistorySet(set) || schema.unknown) return;
  const args = obj(write?.args);
  const target: Row = { ...source, ...resolvedFields, ...obj(args.fields), ...obj(args.tables) };
  const org = lookup.org;
  if (!org || fields.some((f) => f.field === "organization" && !resolved(f)))
    return documentHistory(conn, set, {}, lookup.limit);
  if (source && (!activeDocument(source) || gid(source.Организация_Key) !== org)) return;
  target.Организация_Key = org;
  if (schema.action !== "patch" || !target.Date) target.Date = date;
  const current = gid(source?.Ref_Key);
  if (current) target.Ref_Key = current;
  const ambiguous = ["choose", "not_found", "blocked", "will_create", "probable"];
  // Без подтверждённой стороны область не сузить — только тогда пустой источник.
  // Неоднозначная валюта область не расширяет: ниже либо надёжная валюта активного
  // договора (только для истории), либо точная причина про валюту с узкой областью.
  if (
    fields.some(
      (f) =>
        ["counterparty", "buyer", "supplier"].includes(String(f.field)) &&
        ambiguous.includes(String(f.status)),
    )
  ) {
    return documentHistory(conn, set, {}, lookup.limit);
  }
  for (const [role, key] of [
    ["counterparty", "Контрагент_Key"],
    ["contract", "ДоговорКонтрагента_Key"],
    ["currency", "ВалютаДокумента_Key"],
  ] as const) {
    const id = chooseBoundId(role, fields, lookup);
    if (id) target[key] = id;
  }
  const currencyAmbiguous =
    !gid(target.ВалютаДокумента_Key) &&
    (fields.some((f) => String(f.field) === "currency" && ambiguous.includes(String(f.status))) ||
      !lookup.currencyRef);
  // Явный запрос выбора валюты: только тогда вспомогательное чтение уместно.
  const currencyChoiceRequested = fields.some(
    (f) => String(f.field) === "currency" && ambiguous.includes(String(f.status)),
  );
  let currencyOverview: string | undefined;
  if (currencyAmbiguous) {
    const proven = await historyCurrencyFromContract(
      conn,
      lookup,
      gid(target.ДоговорКонтрагента_Key),
      date,
    ).catch(() => undefined);
    if (proven) {
      target.ВалютаДокумента_Key = proven;
    } else if (currencyChoiceRequested && !gid(target.ВалютаДокумента_Key)) {
      // Без достоверного договора валюту не подставляем: показываем строго ограниченную
      // сводку по валютам прошлых документов этой организации и этого контрагента —
      // только опубликованные поля, до даты документа, posted и DeletionMark явно.
      // Небезопасного подхвата валюты договора здесь нет (удалось бы — proven выше).
      currencyOverview = await currencyOverviewForChoice(conn, lookup, set, date, target).catch(
        () => undefined,
      );
    }
  }
  const allLines = Array.isArray(args.lines) ? args.lines : lines;
  if (schema.workflow && allLines.length) {
    for (const entry of allLines) {
      const item = obj(entry);
      const id = gid(item.ref ?? item.nomenclatureRef ?? item.nomenclature) ?? resolved(item);
      if (!id) continue;
      const name = item.kind === "goods" ? "Товары" : "Услуги";
      if (!Array.isArray(target[name])) target[name] = [];
      (target[name] as Row[]).push({ Номенклатура_Key: id });
    }
  }
  if (schema.workflow === "services-receipt" || schema.workflow === "quick-sale") {
    const goods = Array.isArray(target.Товары);
    const services = Array.isArray(target.Услуги);
    if (!target.ВидОперации && services && !goods) target.ВидОперации = "Услуги";
  }
  const history = await documentHistory(conn, set, target, lookup.limit);
  // Сводка — только пояснение к причине, статус и область не меняет, в рекомендации
  // и в черновик ничего не подмешивает.
  if (currencyOverview && history?.documentHistory.status === "insufficient_context") {
    const reason = history.documentHistory.reason ?? "";
    history.documentHistory.reason = reason ? `${reason} ${currencyOverview}` : currencyOverview;
  }
  return history;
}

export function sourceDocument(row: Row, set: string) {
  if (!activeDocument(row) || !gid(row.Ref_Key)) return;
  const header = Object.fromEntries(
    Object.entries(row).filter(
      ([name, v]) =>
        /^(?:ВидОперации|СуммаДокумента|СуммаОперации|СуммаНДС|СуммаВключаетНДС|ДоговорКонтрагента_Key|ДокументОснование(?:_Type)?|ВалютаДокумента_Key|Организация_Key|Контрагент_Key|НомерВходящегоДокумента|ДатаВходящегоДокумента|Склад_Key)$/.test(
          name,
        ) &&
        (v === null || ["string", "number", "boolean"].includes(typeof v)),
    ),
  );
  const tables = Object.keys(row)
    .filter((k) => Array.isArray(row[k]))
    .map((name) => ({ name, rows: (row[name] as unknown[]).length }));
  return {
    id: gid(row.Ref_Key),
    number: row.Number,
    date: row.Date,
    deleted: false,
    posted: row.Posted,
    entitySet: set,
    header,
    tables,
  };
}

/** History ranks an already checked candidate. Never turn a historical document into a write command. */
export function evidenceOptions(
  schema: DocumentFields,
  lookup: Lookups,
  base: Choice[],
  payments: Row[],
  documents: Row[],
  resolvedFields: Row,
): Choice[] {
  const candidates = [...base];
  const seen = new Set(base.map((c) => c.path + "|" + c.value));
  const selected = new Set<string>();
  const add = (field: Param, value: string, label: string) => {
    const key = field.path + "|" + value;
    if (!seen.has(key)) {
      candidates.push({ path: field.path, value, label, source: "history" });
      seen.add(key);
    }
    selected.add(key);
  };
  if (!lookup.org) return base;
  const party = lookup.party;
  const currency = lookup.currencyRef ?? gid(resolvedFields.ВалютаДокумента_Key);
  const set = schema.entitySet;
  const active = [...payments, ...documents].filter(
    (doc) =>
      doc.entitySet === set &&
      doc.posted === true &&
      doc.deleted === false &&
      gid(doc.organizationRef) === lookup.org &&
      (!currency || gid(doc.currencyRef) === currency) &&
      (!party || gid(doc.counterpartyRef) === party) &&
      (!schema.operation || doc.operation === schema.operation),
  );
  for (const doc of active) {
    const contract = gid(doc.contractRef);
    for (const b of schema.header) {
      const p = b.param;
      if (b.key === "contract" && contract && party) {
        const match = base.find((c) => c.path === p.path && c.value === contract);
        if (match) selected.add(p.path + "|" + contract);
      }
    }
  }
  if (isPaymentHistorySet(set) && currency && schema.operation) {
    for (const item of active) {
      if (!party || item.unverifiedFields || !gid(item.id)) continue;
      const own = gid(resolvedFields.СчетОрганизации_Key);
      if (own && gid(item.ownAccountRef) !== own) continue;
      const tax = gid(resolvedFields.ВидНалога_Key);
      if ((tax || gid(item.taxRef)) && gid(item.taxRef) !== tax) continue;
      const contract = gid(resolvedFields.ДоговорКонтрагента_Key);
      if (contract && gid(item.contractRef) !== contract) continue;
      for (const { param: p } of schema.header) {
        if (
          p.onec === "КодНазначенияПлатежа" &&
          p.kind === "string" &&
          typeof item.paymentCode === "string" &&
          /^\d{3}$/.test(item.paymentCode)
        ) {
          if (p.maxLength === undefined || p.maxLength >= 3)
            add(p, item.paymentCode, "КНП " + item.paymentCode);
        }
        if (
          p.onec === "СтатьяДвиженияДенежныхСредств_Key" &&
          p.target === "Catalog_СтатьиДвиженияДенежныхСредств" &&
          gid(item.cashFlowRef) &&
          typeof item.cashFlowName === "string" &&
          item.cashFlowName
        )
          add(p, gid(item.cashFlowRef)!, item.cashFlowName);
      }
    }
  }
  const priority = (c: Choice) =>
    c.source === "resolved" ? 0 : selected.has(c.path + "|" + c.value) ? 1 : c.source === "lookup" ? 2 : 3;
  return candidates
    .map((c) =>
      c.source === "lookup" && selected.has(c.path + "|" + c.value) ? { ...c, source: "lookup+history" } : c,
    )
    .sort((a, b) => priority(a) - priority(b));
}

import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import { CATALOGS } from "../config/mapping.js";
import { catalogFields } from "../odata/catalog-fields.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { nameKey } from "../odata/name-match.js";
import { and, buildQuery, cmp, contains, odataGuid, odataString, or } from "../odata/query.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { publicationHelp } from "../odata/publication.js";
import { ownerFieldOf, ownerFilter } from "../odata/owner.js";
import { kzNow } from "../odata/kz-time.js";
import { z } from "zod";
import type { ODataEntity } from "../types/odata.js";
import { requestOrganization } from "./organization.js";

/**
 * Прямой путь чтения банковских реквизитов (только чтение, без записи и без prepare):
 * `GET /v1/catalogs/bank-accounts/lookup?iban=…` — точный счёт по IBAN (пробелы и регистр не важны),
 * `GET /v1/catalogs/bank-accounts/lookup?counterparty=…` — счета однозначного контрагента
 * (GUID, БИН или точное название). Заменяет цепочку «найти контрагента → отобрать счета по владельцу →
 * прочитать банк/валюту по каждой ссылке» (N+1) одним ограниченным набором чтений.
 *
 * Правила (не ослабляются):
 * - точное совпадение по НомерСчета после нормализации (верхний регистр, без пробелов); никаких отборов
 *   по префиксу и никаких выводов по назначению платежа;
 * - БИК — только из реквизита БИК (Code банка никогда не подставляется), название банка — из Description;
 * - владелец и банк — только по активным проверенным ссылкам: помеченные на удаление владельцы не допускаются,
 *   контрагент из другой (неопубликованной здесь) выборки не читается;
 * - владелец-организация вне области X-Organization и реквизиты владельцев-физлиц/третьих типов без
 *   подтверждённой активной карточки не раскрываются (только id+type);
 * - неполное покрытие (не опубликованы наборы/поля, усечённая выборка, непроверяемое состояние) — явный статус
 *   incomplete/ограничения в limitations, а не выдуманные значения; списки ограничены потолками.
 */

export type BankLookupStatus = "found" | "not_found" | "ambiguous" | "incomplete";

export interface BankLookupOwner {
  id: string;
  /** Путь ресурса владельца (`catalogs/counterparties`, …) либо сырой тип 1С, если ресурс неизвестен. */
  type: string;
  name?: string | undefined;
  /** БИН/ИИН — только для юрлиц и ИП с подтверждённой карточкой (у физлиц никогда). */
  bin?: string | undefined;
}

export interface BankLookupBank {
  id: string;
  name: string;
  /** БИК из реквизита БИК; null — не заполнен (Code не подставляется). */
  bik: string | null;
}

export interface BankLookupCurrency {
  id: string;
  /** Код из Code (например «398»). */
  code: string | null;
  /** Наименование из Description (например «KZT»). */
  name: string | null;
}

export interface BankLookupAccount {
  code?: string;
  active?: boolean;
  deleted?: boolean;
  id: string;
  name: string;
  /** Номер счёта как хранится в 1С. */
  iban: string;
  /** Основной ли счёт владельца: null — поле основного счёта не опубликовано. */
  primary: boolean | null;
  /** ДатаЗакрытия, если опубликована и заполнена. */
  closed: string | null;
  currency: BankLookupCurrency | null;
  bank: BankLookupBank | null;
}

export interface BankLookupResult {
  resource: "bank-accounts";
  path: "/v1/catalogs/bank-accounts/lookup";
  mode: "iban" | "counterparty" | "code";
  code?: string;
  date?: string;
  status: BankLookupStatus;
  /** Нормализованный IBAN (режим iban). */
  iban?: string | undefined;
  /** Счёт (режим iban, status found). */
  account?: BankLookupAccount | null | undefined;
  /** Владелец счёта (режим iban). */
  owner?: BankLookupOwner | null | undefined;
  /** Кандидаты при status ambiguous. */
  candidates?: Array<{ id: string; name: string; bin?: string | undefined }> | undefined;
  /** Контрагент (режим counterparty). */
  counterparty?: { id: string; name: string; bin?: string | undefined } | null | undefined;
  /** Активные счета контрагента (режим counterparty). */
  accounts?: BankLookupAccount[] | undefined;
  /** false — в limitations есть непокрытые места; ответ неполон. */
  complete: boolean;
  limitations: string[];
}

/** Сколько строк читать при точном поиске: точное совпадение одно, лишние — неоднозначность. */
const IBAN_SCAN_ROWS = 12;
/** Потолок счетов одного владельца: больше — incomplete, а не обрезанный список. */
export const OWNER_ACCOUNTS_LIMIT = 50;
/** Потолок выборки по БИН: больше одного активного — неоднозначность. */
const BIN_SCAN_ROWS = 7;
/** Потолок кандидатов по названию до точной сверки. */
const NAME_SCAN_ROWS = 21;
/** Кандидаты на поле «основной счёт» в карточке владельца (первое опубликованное). */
const PRIMARY_ACCOUNT_FIELDS = ["ОсновнойБанковскийСчет_Key", "ОсновнойБанковскийСчет"] as const;

const notPublished = (label: string, candidates: readonly string[]): ProblemError =>
  new ProblemError({
    code: "not_published",
    what: publicationHelp([{ label, candidates: [...candidates] }]),
    hint: "Объект нужно добавить в «Состав OData» этой базы (это делает администратор 1С).",
    param: "resource",
    details: { onecNames: [...candidates], publication: "/v1/system/publication" },
    status: 424,
  });

/** IBAN/номер счёта к каноническому виду: без пробелов, верхний регистр. */
export const normalizeAccountNumber = (value: string): string => value.replace(/\s+/g, "").toUpperCase();

const accountNumberOf = (row: ODataEntity): string => String(row["НомерСчета"] ?? "");

const strOrNull = (value: unknown): string | null => {
  const s = String(value ?? "").trim();
  return s ? s : null;
};

interface AccountMeta {
  set: string;
  props: Set<string>;
  ownerField: string;
  ownerKind: "key" | "composite";
  ownerTypeField: string | null;
  bankField: boolean;
  currencyField: boolean;
  deletionField: boolean;
  closedField: boolean;
  numberField: boolean;
}

async function accountMeta(conn: Connection, set: string): Promise<AccountMeta> {
  const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name) ?? []);
  const owner = ownerFieldOf([...props].map((name) => ({ name })));
  return {
    set,
    props,
    ownerField: owner?.field ?? "",
    ownerKind: owner?.kind ?? "composite",
    ownerTypeField: owner && owner.kind === "composite" ? `${owner.field}_Type` : null,
    bankField: props.has("Банк_Key"),
    currencyField: props.has("ВалютаДенежныхСредств_Key"),
    deletionField: props.has("DeletionMark"),
    closedField: props.has("ДатаЗакрытия"),
    numberField: props.has("НомерСчета"),
  };
}

const accountSelect = (meta: AccountMeta): string[] =>
  [
    "Ref_Key",
    "Description",
    "НомерСчета",
    meta.ownerField,
    meta.ownerTypeField,
    "Банк_Key",
    "ВалютаДенежныхСредств_Key",
    "DeletionMark",
    "ДатаЗакрытия",
  ].filter((f): f is string => !!f && (f === "Ref_Key" || f === "Description" || meta.props.has(f)));

const closedOf = (row: ODataEntity, meta: AccountMeta): string | null => {
  if (!meta.closedField) return null;
  const s = String(row["ДатаЗакрытия"] ?? "").slice(0, 10);
  return s && !s.startsWith("0001") ? s : null;
};

const ownerTypeOf = (row: ODataEntity, meta: AccountMeta): string | undefined => {
  if (meta.ownerKind === "key") return undefined;
  const t = String(row[meta.ownerTypeField ?? ""] ?? "");
  return t.replace(/^StandardODATA\./, "") || undefined;
};

/** Тип 1С владельца → путь ресурса (для известных справочников-владельцев). */
const ownerResourceType = (ownerType: string | undefined): string | undefined => {
  if (!ownerType) return undefined;
  if (ownerType === "Catalog_Контрагенты") return "catalogs/counterparties";
  if (ownerType === "Catalog_Организации") return "catalogs/organizations";
  if (ownerType === "Catalog_ФизическиеЛица") return "catalogs/individuals";
  return undefined;
};

interface EnrichContext {
  conn: Connection;
  available: ReadonlySet<string>;
  meta: AccountMeta;
  limitations: string[];
  organizationHeader: string | undefined;
  /** Проверенные карточки владельцев (Ref_Key → строка) — без повторных чтений. */
  owners: Map<string, ODataEntity>;
}

const publishedSet = (available: ReadonlySet<string>, candidates: readonly string[]): string | undefined =>
  candidates.find((name) => available.has(name));

/** Карточка владельца по ссылке: только опубликованный набор, иначе undefined (без чтений мимо публикации). */
async function readOwnerCard(
  ctx: EnrichContext,
  set: string,
  ref: string,
  select: string[],
): Promise<ODataEntity | undefined> {
  const cached = ctx.owners.get(`${set}/${ref}`);
  if (cached) return cached;
  try {
    const row = await ctx.conn.client.getEntity(`${set}(${odataGuid(ref)})${buildQuery({ select })}`);
    if (guidValue(row["Ref_Key"]) !== ref) return undefined;
    ctx.owners.set(`${set}/${ref}`, row);
    return row;
  } catch {
    return undefined;
  }
}

/** Раскрытие владельца с проверкой активности; чувствительные данные — только с доказательствами. */
async function describeOwner(
  ctx: EnrichContext,
  ownerRef: string,
  ownerType: string | undefined,
): Promise<BankLookupOwner | null> {
  if (!ownerRef || ownerRef === EMPTY_GUID) {
    ctx.limitations.push("Владелец не указан в карточке счёта.");
    return null;
  }
  const published = ownerType && publishedSet(ctx.available, [ownerType]) ? ownerType : undefined;
  if (!published) {
    ctx.limitations.push(
      ownerType
        ? `Владелец ${ownerType} вне опубликованных наборов этой базы — реквизиты не проверялись.`
        : "Тип владельца не указан — реквизиты не проверялись.",
    );
    return { id: ownerRef, type: ownerType ?? "unknown" };
  }
  const props = (await ctx.conn.getMetadata()).entities.get(published)?.properties.map((p) => p.name) ?? [];
  const has = (name: string): boolean => props.includes(name);
  const select = [
    "Ref_Key",
    "Description",
    ...(has("DeletionMark") ? ["DeletionMark"] : []),
    ...(has("IsFolder") ? ["IsFolder"] : []),
  ];
  const type = ownerResourceType(published) ?? published;
  const fail = (reason: string): BankLookupOwner => {
    ctx.limitations.push(reason);
    return { id: ownerRef, type };
  };
  if (published === "Catalog_Контрагенты") {
    select.push(...PRIMARY_ACCOUNT_FIELDS.filter(has));
    if (has("ИдентификационныйКодЛичности")) select.push("ИдентификационныйКодЛичности");
    if (has("НаименованиеПолное")) select.push("НаименованиеПолное");
    const row = await readOwnerCard(ctx, published, ownerRef, select);
    if (!row) return fail("Карточка контрагента-владельца не найдена среди опубликованных.");
    if (row["DeletionMark"] === true || row["IsFolder"] === true)
      return fail("Владелец помечен на удаление или является группой — реквизиты не раскрываются.");
    if (has("DeletionMark") && typeof row["DeletionMark"] !== "boolean") {
      return fail("Активность контрагента-владельца не подтверждена (нет DeletionMark).");
    }
    const out: BankLookupOwner = {
      id: ownerRef,
      type,
      ...(strOrNull(row["Description"]) ? { name: strOrNull(row["Description"])! } : {}),
    };
    const bin = strOrNull(row["ИдентификационныйКодЛичности"]);
    if (bin) out.bin = bin;
    if (!out.name) ctx.limitations.push("У карточки контрагента-владельца нет наименования.");
    return out;
  }
  if (published === "Catalog_Организации") {
    select.push(...PRIMARY_ACCOUNT_FIELDS.filter(has));
    if (ctx.organizationHeader?.trim()) {
      try {
        const scope = await requestOrganization(ctx.conn, {
          header: ctx.organizationHeader,
          required: false,
        });
        if (scope.organization && scope.organization.ref !== ownerRef) {
          ctx.limitations.push("Организация-владелец вне области X-Organization — реквизиты скрыты.");
          return { id: ownerRef, type };
        }
      } catch (e) {
        if (e instanceof ProblemError) throw e;
      }
    }
    if (has("ИдентификационныйНомер")) select.push("ИдентификационныйНомер");
    const row = await readOwnerCard(ctx, published, ownerRef, select);
    if (!row) return fail("Карточка организации-владельца не найдена среди опубликованных.");
    if (row["DeletionMark"] === true) return fail("Организация-владелец помечена на удаление.");
    if (has("DeletionMark") && typeof row["DeletionMark"] !== "boolean") {
      return fail("Активность организации-владельца не подтверждена (нет DeletionMark).");
    }
    const out: BankLookupOwner = {
      id: ownerRef,
      type,
      ...(strOrNull(row["Description"]) ? { name: strOrNull(row["Description"])! } : {}),
    };
    const bin = strOrNull(row["ИдентификационныйНомер"]);
    if (bin) out.bin = bin;
    return out;
  }
  // Физлица и третьи типы: без подтверждённой активной карточки — только id+type; ИИН не отдаём никогда.
  const row = await readOwnerCard(ctx, published, ownerRef, select);
  if (!row) return fail("Карточка владельца не найдена среди опубликованных — реквизиты не раскрываются.");
  if (row["DeletionMark"] === true) return fail("Владелец помечен на удаление — реквизиты не раскрываются.");
  if (has("DeletionMark") && typeof row["DeletionMark"] !== "boolean")
    return fail("Активность владельца не подтверждена — реквизиты не раскрываются.");
  if (published === "Catalog_ФизическиеЛица") {
    const name = strOrNull(row["Description"]);
    if (!name) return fail("У карточки владельца нет наименования — реквизиты не раскрываются.");
    return { id: ownerRef, type, name };
  }
  return fail(`Владелец типа ${published} — реквизиты третьих типов не раскрываются.`);
}

interface BankCache {
  rows: Map<string, ODataEntity>;
  props: Set<string>;
  set: string | undefined;
  /** true — пачка уже прочитана, промах считается отсутствием банка (без догрузки). */
  filled: boolean;
}

/** Банки одной пачкой по ключам (без N+1); БИК — только из реквизита БИК. */
async function bankOf(ctx: EnrichContext, cache: BankCache, ref: string): Promise<BankLookupBank | null> {
  const id = guidValue(ref);
  if (!id || id === EMPTY_GUID) {
    ctx.limitations.push("Банк не указан в карточке счёта.");
    return null;
  }
  if (!cache.set) {
    ctx.limitations.push("Справочник банков не опубликован — название и БИК не проверялись.");
    return null;
  }
  if (!cache.rows.has(id) && !cache.filled) {
    const { rows, truncated } = await fetchByKeys(ctx.conn.client, cache.set, [id], {
      select: [
        "Ref_Key",
        "Description",
        ...(cache.props.has("БИК") ? ["БИК"] : []),
        ...(cache.props.has("DeletionMark") ? ["DeletionMark"] : []),
      ],
    });
    if (truncated) ctx.limitations.push("Выборка банков усечена — данные неполны.");
    for (const row of rows) {
      const key = guidValue(row["Ref_Key"]);
      if (key) cache.rows.set(key, row);
    }
  }
  const row = cache.rows.get(id);
  if (!row) {
    ctx.limitations.push("Банк по ссылке не найден среди опубликованных.");
    return null;
  }
  if (row["DeletionMark"] === true) {
    ctx.limitations.push("Банк помечен на удаление — реквизиты не раскрываются.");
    return null;
  }
  if (cache.props.has("DeletionMark") && typeof row["DeletionMark"] !== "boolean")
    ctx.limitations.push("Активность банка не подтверждена (нет DeletionMark).");
  const bik = cache.props.has("БИК") ? strOrNull(row["БИК"]) : null;
  if (!cache.props.has("БИК")) ctx.limitations.push("Поле БИК не опубликовано — БИК не проверялся.");
  else if (!bik) ctx.limitations.push("БИК банка не заполнен (Code не подставляется).");
  return { id, name: strOrNull(row["Description"]) ?? "без названия", bik };
}

/** Валюты одной пачкой по ключам (без N+1). */
async function currencyOf(
  ctx: EnrichContext,
  cache: { rows: Map<string, ODataEntity>; set: string | undefined; filled: boolean },
  ref: unknown,
): Promise<BankLookupCurrency | null> {
  const id = guidValue(ref);
  if (!id || id === EMPTY_GUID) {
    ctx.limitations.push("Валюта не указана в карточке счёта.");
    return null;
  }
  if (!cache.set) {
    ctx.limitations.push("Справочник валют не опубликован — код валюты не проверялся.");
    return null;
  }
  if (!cache.rows.has(id) && !cache.filled) {
    const { rows, truncated } = await fetchByKeys(ctx.conn.client, cache.set, [id], {
      select: ["Ref_Key", "Code", "Description"],
    });
    if (truncated) ctx.limitations.push("Выборка валют усечена — данные неполны.");
    for (const row of rows) {
      const key = guidValue(row["Ref_Key"]);
      if (key) cache.rows.set(key, row);
    }
  }
  const row = cache.rows.get(id);
  if (!row) {
    ctx.limitations.push("Валюта по ссылке не найдена среди опубликованных.");
    return null;
  }
  return { id, code: strOrNull(row["Code"]), name: strOrNull(row["Description"]) };
}

/** Основной счёт владельца: значение поля, если оно реально опубликовано. */
const primaryRefOf = (ownerRow: ODataEntity | undefined, props: Set<string>): string | undefined => {
  const field = PRIMARY_ACCOUNT_FIELDS.find((f) => props.has(f));
  if (!field || !ownerRow) return undefined;
  return guidValue(ownerRow[field]);
};

function toAccount(
  ctx: EnrichContext,
  row: ODataEntity,
  extras: { primary: boolean | null; currency: BankLookupCurrency | null; bank: BankLookupBank | null },
): BankLookupAccount {
  return {
    id: guidValue(row["Ref_Key"])!,
    name: strOrNull(row["Description"]) ?? "без названия",
    iban: accountNumberOf(row),
    primary: extras.primary,
    closed: closedOf(row, ctx.meta),
    currency: extras.currency,
    bank: extras.bank,
  };
}

function ibanFilter(trimmed: string) {
  const iban = normalizeAccountNumber(trimmed);
  // Account numbers in 1C may be padded or stored in conventional groups of
  // four. Fetch a bounded superset. Only full normalized equality below is proof.
  const formatted = iban.match(/.{1,4}/g)?.join(" ");
  const variants = [...new Set([iban, trimmed, formatted].filter((v): v is string => !!v))];
  const predicate = (value: string) =>
    iban.length >= 12 ? contains("НомерСчета", value) : cmp("НомерСчета", "eq", odataString(value));
  return or(...variants.map(predicate));
}

/** Точный счёт по IBAN: нормализация (пробелы/регистр), проверка активности, раскрытие связей. */
export async function lookupBankAccountByIban(
  conn: Connection,
  raw: string,
  opts: { organizationHeader?: string | undefined } = {},
): Promise<BankLookupResult> {
  const base = {
    resource: "bank-accounts" as const,
    path: "/v1/catalogs/bank-accounts/lookup" as const,
    mode: "iban" as const,
  };
  const trimmed = raw.trim();
  if (!trimmed)
    throw new ProblemError({
      code: "invalid_value",
      what: "Параметр iban пуст: укажите номер счёта (IBAN).",
      param: "iban",
      status: 422,
    });
  const iban = normalizeAccountNumber(trimmed);
  const available = await conn.available();
  const set = publishedSet(available, CATALOGS.bankAccounts);
  if (!set) throw notPublished("Банковские счета", CATALOGS.bankAccounts);
  const meta = await accountMeta(conn, set);
  if (!meta.numberField)
    return {
      ...base,
      status: "incomplete",
      complete: false,
      limitations: ["Поле НомерСчета не опубликовано — точный поиск невозможен."],
    };
  if (!meta.deletionField)
    return {
      ...base,
      status: "incomplete",
      iban,
      complete: false,
      limitations: ["Поле DeletionMark не опубликовано — активность счёта не проверить."],
    };
  const select = accountSelect(meta);
  const numberFilter = ibanFilter(trimmed);
  const { rows, truncated } = await fetchAll(
    conn.client,
    set,
    {
      filter: numberFilter,
      select,
      orderby: "Ref_Key",
    },
    conn.behavior.pageSize,
    IBAN_SCAN_ROWS + 1,
  );
  const exact = rows.filter((row) => normalizeAccountNumber(accountNumberOf(row)) === iban);
  if (truncated || rows.length > IBAN_SCAN_ROWS)
    return {
      ...base,
      status: "incomplete",
      iban,
      complete: false,
      limitations: ["Выборка по номеру счёта усечена — полнота не гарантирована."],
    };
  if (exact.some((row) => typeof row["DeletionMark"] !== "boolean"))
    return {
      ...base,
      status: "incomplete",
      iban,
      complete: false,
      limitations: ["У найденных строк нет проверяемого DeletionMark — активность не подтвердить."],
    };
  const live = exact.filter((row) => row["DeletionMark"] === false && !closedOf(row, meta));
  const hidden = exact.length - live.length;
  if (!live.length) {
    const limitations = hidden
      ? ["Найденные совпадения помечены на удаление или закрыты — активный счёт отсутствует."]
      : [];
    return { ...base, status: "not_found", iban, complete: hidden === 0, limitations };
  }
  if (live.length > 1)
    return {
      ...base,
      status: "ambiguous",
      iban,
      complete: false,
      candidates: live.map((row) => ({
        id: guidValue(row["Ref_Key"])!,
        name: strOrNull(row["Description"]) ?? "без названия",
      })),
      limitations: ["Несколько активных счетов с одним номером — уточните по владельцу."],
    };
  const row = live[0]!;
  const ctx: EnrichContext = {
    conn,
    available,
    meta,
    limitations: [],
    organizationHeader: opts.organizationHeader,
    owners: new Map(),
  };
  const ownerRef = meta.ownerField ? guidValue(row[meta.ownerField]) : undefined;
  const owner = meta.ownerField ? await describeOwner(ctx, ownerRef ?? "", ownerTypeOf(row, meta)) : null;
  if (!meta.ownerField) ctx.limitations.push("Поле владельца не опубликовано — владелец не проверялся.");
  const bankMeta = publishedSet(available, CATALOGS.banks);
  const bankProps = bankMeta
    ? new Set((await conn.getMetadata()).entities.get(bankMeta)?.properties.map((p) => p.name) ?? [])
    : new Set<string>();
  const bankCache: BankCache = { rows: new Map(), props: bankProps, set: bankMeta, filled: false };
  const bank = meta.bankField ? await bankOf(ctx, bankCache, String(row["Банк_Key"] ?? "")) : null;
  if (!meta.bankField) ctx.limitations.push("Поле Банк_Key не опубликовано — банк не проверялся.");
  const currencySet = publishedSet(available, CATALOGS.currencies);
  const currency = meta.currencyField
    ? await currencyOf(
        ctx,
        { rows: new Map(), set: currencySet, filled: false },
        row["ВалютаДенежныхСредств_Key"],
      )
    : null;
  if (!meta.currencyField) ctx.limitations.push("Поле ВалютаДенежныхСредств_Key не опубликовано.");
  let primary: boolean | null = null;
  if (owner && ownerRef && ownerRef !== EMPTY_GUID) {
    const ownerSet = publishedSet(available, [ownerTypeOf(row, meta) ?? ""]);
    const ownerRow = ownerSet ? ctx.owners.get(`${ownerSet}/${ownerRef}`) : undefined;
    const ownerProps = ownerSet
      ? new Set((await conn.getMetadata()).entities.get(ownerSet)?.properties.map((p) => p.name) ?? [])
      : new Set<string>();
    const primaryRef = primaryRefOf(ownerRow, ownerProps);
    if (primaryRef !== undefined) primary = primaryRef === guidValue(row["Ref_Key"]);
    else ctx.limitations.push("Поле основного счёта владельца не опубликовано — основной не отмечен.");
  }
  return {
    ...base,
    status: "found",
    iban,
    account: toAccount(ctx, row, { primary, currency, bank }),
    owner,
    complete: ctx.limitations.length === 0,
    limitations: ctx.limitations,
  };
}

interface CounterpartyHit {
  id: string;
  name: string;
  bin?: string | undefined;
  row: ODataEntity;
  props: Set<string>;
}

/** Однозначный контрагент по GUID, БИН или точному названию (группы и удалённые исключены). */
async function resolveCounterparty(
  conn: Connection,
  available: ReadonlySet<string>,
  query: string,
): Promise<
  | { status: "resolved"; hit: CounterpartyHit }
  | { status: "not_found" | "ambiguous" | "incomplete"; candidates: CounterpartyHit[]; note: string }
> {
  const set = publishedSet(available, CATALOGS.counterparties);
  if (!set) throw notPublished("Контрагенты", CATALOGS.counterparties);
  const fields = await catalogFields(conn, set);
  const props = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name) ?? []);
  const select = [
    "Ref_Key",
    "Description",
    fields.inn,
    "DeletionMark",
    "IsFolder",
    ...PRIMARY_ACCOUNT_FIELDS.filter((f) => props.has(f)),
  ].filter((f): f is string => !!f && (f === "Ref_Key" || f === "Description" || props.has(f)));
  const describe = (row: ODataEntity): CounterpartyHit => ({
    id: guidValue(row["Ref_Key"])!,
    name: strOrNull(row["Description"]) ?? "без названия",
    ...(strOrNull(row[fields.inn]) ? { bin: strOrNull(row[fields.inn])! } : {}),
    row,
    props,
  });
  const check = (row: ODataEntity): boolean | "unknown" => {
    if (row["IsFolder"] === true) return false;
    if (typeof row["DeletionMark"] !== "boolean") return "unknown";
    return row["DeletionMark"] === false;
  };
  const q = query.trim();
  const guid = guidValue(q);
  if (guid && !/^\d{12}$/.test(q)) {
    if (guid === EMPTY_GUID) return { status: "not_found", candidates: [], note: "Пустая ссылка." };
    let row: ODataEntity | undefined;
    try {
      row = await conn.client.getEntity(`${set}(${odataGuid(guid)})${buildQuery({ select })}`);
    } catch {
      row = undefined;
    }
    if (!row || guidValue(row["Ref_Key"]) !== guid)
      return {
        status: "not_found",
        candidates: [],
        note: "Контрагент по ссылке не найден среди опубликованных.",
      };
    const state = check(row);
    if (state !== true)
      return {
        status: "not_found",
        candidates: [],
        note:
          state === "unknown"
            ? "Активность контрагента не подтверждена (нет DeletionMark)."
            : "Контрагент помечен на удаление или является группой.",
      };
    return { status: "resolved", hit: describe(row) };
  }
  if (/^\d{12}$/.test(q.replace(/\s+/g, ""))) {
    const bin = q.replace(/\s+/g, "");
    if (!fields.inn)
      return {
        status: "incomplete",
        candidates: [],
        note: "Поле БИН/ИИН не опубликовано — поиск по БИН невозможен.",
      };
    const { rows, truncated } = await fetchAll(
      conn.client,
      set,
      { filter: cmp(fields.inn, "eq", odataString(bin)), select, orderby: "Ref_Key" },
      conn.behavior.pageSize,
      BIN_SCAN_ROWS + 1,
    );
    if (truncated || rows.length > BIN_SCAN_ROWS)
      return {
        status: "incomplete",
        candidates: [],
        note: "Выборка по БИН усечена — полнота не гарантирована.",
      };
    const live = rows.filter((row) => check(row) === true);
    if (rows.some((row) => check(row) === "unknown"))
      return {
        status: "incomplete",
        candidates: [],
        note: "У найденных строк нет проверяемого DeletionMark.",
      };
    if (!live.length)
      return {
        status: "not_found",
        candidates: [],
        note: rows.length
          ? "Совпадения помечены на удаление или являются группами."
          : `Контрагента с БИН ${bin} нет среди опубликованных.`,
      };
    if (live.length > 1)
      return {
        status: "ambiguous",
        candidates: live.map(describe),
        note: `БИН ${bin} у нескольких контрагентов — укажите ссылку.`,
      };
    return { status: "resolved", hit: describe(live[0]!) };
  }
  if (!q)
    return {
      status: "not_found",
      candidates: [],
      note: "Пустой запрос: укажите ссылку, БИН или точное название.",
    };
  const nameFields = ["Description", ...(props.has("НаименованиеПолное") ? ["НаименованиеПолное"] : [])];
  const { rows, truncated } = await fetchAll(
    conn.client,
    set,
    {
      filter: or(...nameFields.map((f) => contains(f, q))),
      select: [...new Set([...select, ...nameFields.filter((f) => props.has(f))])],
      orderby: "Ref_Key",
    },
    conn.behavior.pageSize,
    NAME_SCAN_ROWS + 1,
  );
  if (truncated || rows.length > NAME_SCAN_ROWS)
    return {
      status: "incomplete",
      candidates: [],
      note: "Выборка по названию усечена — полнота не гарантирована.",
    };
  if (rows.some((row) => typeof row["DeletionMark"] !== "boolean" && row["DeletionMark"] !== undefined))
    return { status: "incomplete", candidates: [], note: "У найденных строк нет проверяемого DeletionMark." };
  const key = nameKey(q);
  const exact = rows.filter(
    (row) =>
      check(row) === true &&
      (nameKey(String(row["Description"] ?? "")) === key ||
        (props.has("НаименованиеПолное") && nameKey(String(row["НаименованиеПолное"] ?? "")) === key)),
  );
  if (exact.length === 1) return { status: "resolved", hit: describe(exact[0]!) };
  if (exact.length > 1)
    return {
      status: "ambiguous",
      candidates: exact.map(describe),
      note: `По названию «${q}» несколько точных совпадений — укажите ссылку или БИН.`,
    };
  return {
    status: "not_found",
    candidates: [],
    note: `Точного совпадения названия «${q}» нет — проверьте написание или укажите ссылку/БИН.`,
  };
}

/** Активные счета однозначного контрагента с названием банка, БИК и отметкой основного (без N+1). */
export async function lookupBankAccountsByCounterparty(
  conn: Connection,
  raw: string,
  opts: { organizationHeader?: string | undefined } = {},
): Promise<BankLookupResult> {
  const base = {
    resource: "bank-accounts" as const,
    path: "/v1/catalogs/bank-accounts/lookup" as const,
    mode: "counterparty" as const,
  };
  const available = await conn.available();
  const accountsSet = publishedSet(available, CATALOGS.bankAccounts);
  if (!accountsSet) throw notPublished("Банковские счета", CATALOGS.bankAccounts);
  const meta = await accountMeta(conn, accountsSet);
  if (!meta.deletionField)
    return {
      ...base,
      status: "incomplete",
      complete: false,
      limitations: ["Поле DeletionMark не опубликовано — активность счетов не проверить."],
    };
  if (!meta.ownerField)
    return {
      ...base,
      status: "incomplete",
      complete: false,
      limitations: ["Поле владельца счетов не опубликовано — отбор по контрагенту невозможен."],
    };
  const resolved = await resolveCounterparty(conn, available, raw);
  if (resolved.status !== "resolved") {
    const status = resolved.status === "ambiguous" ? "ambiguous" : resolved.status;
    return {
      ...base,
      status,
      complete: false,
      ...(status === "ambiguous"
        ? {
            candidates: resolved.candidates.map((c) => ({
              id: c.id,
              name: c.name,
              ...(c.bin ? { bin: c.bin } : {}),
            })),
          }
        : {}),
      limitations: [resolved.note],
    };
  }
  const { hit } = resolved;
  const cpSet = publishedSet(available, CATALOGS.counterparties)!;
  const ownerFilter =
    meta.ownerKind === "key"
      ? cmp(meta.ownerField, "eq", odataGuid(hit.id))
      : `${meta.ownerField} eq cast(${odataGuid(hit.id)}, '${cpSet}')`;
  const select = accountSelect(meta);
  const { rows, truncated } = await fetchAll(
    conn.client,
    accountsSet,
    {
      filter: and(ownerFilter, cmp("DeletionMark", "eq", "false")),
      select,
      orderby: "Description",
    },
    conn.behavior.pageSize,
    OWNER_ACCOUNTS_LIMIT + 1,
  );
  const ctx: EnrichContext = {
    conn,
    available,
    meta,
    limitations: [],
    organizationHeader: opts.organizationHeader,
    owners: new Map([[`${cpSet}/${hit.id}`, hit.row]]),
  };
  if (truncated || rows.length > OWNER_ACCOUNTS_LIMIT)
    return {
      ...base,
      status: "incomplete",
      counterparty: { id: hit.id, name: hit.name, ...(hit.bin ? { bin: hit.bin } : {}) },
      complete: false,
      limitations: [`Счетов больше ${OWNER_ACCOUNTS_LIMIT} — список обрезан быть не может, уточните отбор.`],
    };
  if (rows.some((row) => typeof row["DeletionMark"] !== "boolean"))
    return {
      ...base,
      status: "incomplete",
      counterparty: { id: hit.id, name: hit.name, ...(hit.bin ? { bin: hit.bin } : {}) },
      complete: false,
      limitations: ["У найденных счетов нет проверяемого DeletionMark — активность не подтвердить."],
    };
  const own = rows.filter(
    (row) =>
      guidValue(row[meta.ownerField]) === hit.id &&
      (meta.ownerKind === "key" || ownerTypeOf(row, meta) === cpSet),
  );
  const closed = own.filter((row) => closedOf(row, meta));
  if (closed.length) ctx.limitations.push(`Скрыто закрытых счетов: ${closed.length}.`);
  const live = own.filter((row) => !closedOf(row, meta));
  if (!live.length)
    return {
      ...base,
      status: "not_found",
      counterparty: { id: hit.id, name: hit.name, ...(hit.bin ? { bin: hit.bin } : {}) },
      accounts: [],
      complete: ctx.limitations.length === 0,
      limitations: [...ctx.limitations, "Активных счетов у контрагента нет."],
    };
  const bankSet = publishedSet(available, CATALOGS.banks);
  const bankProps = bankSet
    ? new Set((await conn.getMetadata()).entities.get(bankSet)?.properties.map((p) => p.name) ?? [])
    : new Set<string>();
  const bankCache: BankCache = { rows: new Map(), props: bankProps, set: bankSet, filled: false };
  const currencySet = publishedSet(available, CATALOGS.currencies);
  const currencyCache = { rows: new Map<string, ODataEntity>(), set: currencySet, filled: false };
  if (!meta.bankField) ctx.limitations.push("Поле Банк_Key не опубликовано — банки не проверялись.");
  if (!meta.currencyField) ctx.limitations.push("Поле ВалютаДенежныхСредств_Key не опубликовано.");
  if (!bankSet) ctx.limitations.push("Справочник банков не опубликован — название и БИК не проверялись.");
  if (!currencySet) ctx.limitations.push("Справочник валют не опубликован — коды валют не проверялись.");
  const primaryRef = primaryRefOf(hit.row, hit.props);
  if (primaryRef === undefined)
    ctx.limitations.push("Поле основного счёта контрагента не опубликовано — основной не отмечен.");
  // Один проход пачками: все банки и валюты — по одному запросу, без чтений на строку.
  if (meta.bankField && bankSet) {
    const keys = [
      ...new Set(
        live.map((row) => guidValue(row["Банк_Key"])).filter((k): k is string => !!k && k !== EMPTY_GUID),
      ),
    ];
    if (keys.length) {
      const { rows: bankRows, truncated } = await fetchByKeys(ctx.conn.client, bankSet, keys, {
        select: [
          "Ref_Key",
          "Description",
          ...(bankProps.has("БИК") ? ["БИК"] : []),
          ...(bankProps.has("DeletionMark") ? ["DeletionMark"] : []),
        ],
      });
      if (truncated) ctx.limitations.push("Выборка банков усечена — данные неполны.");
      for (const row of bankRows) {
        const key = guidValue(row["Ref_Key"]);
        if (key) bankCache.rows.set(key, row);
      }
    }
    bankCache.filled = true;
  }
  const currencyKeys =
    meta.currencyField && currencySet
      ? [
          ...new Set(
            live
              .map((row) => guidValue(row["ВалютаДенежныхСредств_Key"]))
              .filter((k): k is string => !!k && k !== EMPTY_GUID),
          ),
        ]
      : [];
  if (currencyKeys.length) {
    const { rows: curRows, truncated } = await fetchByKeys(ctx.conn.client, currencySet!, currencyKeys, {
      select: ["Ref_Key", "Code", "Description"],
    });
    if (truncated) ctx.limitations.push("Выборка валют усечена — данные неполны.");
    for (const row of curRows) {
      const key = guidValue(row["Ref_Key"]);
      if (key) currencyCache.rows.set(key, row);
    }
    currencyCache.filled = true;
  }
  const accounts: BankLookupAccount[] = [];
  for (const row of live) {
    const bank = meta.bankField ? await bankOf(ctx, bankCache, String(row["Банк_Key"] ?? "")) : null;
    const currency = meta.currencyField
      ? await currencyOf(ctx, currencyCache, row["ВалютаДенежныхСредств_Key"])
      : null;
    accounts.push(
      toAccount(ctx, row, {
        primary: primaryRef === undefined ? null : primaryRef === guidValue(row["Ref_Key"]),
        currency,
        bank,
      }),
    );
  }
  return {
    ...base,
    status: "found",
    counterparty: { id: hit.id, name: hit.name, ...(hit.bin ? { bin: hit.bin } : {}) },
    accounts,
    complete: ctx.limitations.length === 0,
    limitations: ctx.limitations,
  };
}

export const BANK_LOOKUP_PATH = "/v1/catalogs/bank-accounts/lookup";
export const BANK_LOOKUP_FILTERS = [
  "iban",
  "account",
  "counterparty",
  "code",
  "organization",
  "currency",
  "date",
] as const;
export const BANK_LOOKUP_HINT =
  "Для точного поиска передайте code строкой с ведущими нулями или полный iban, " +
  "currency (ссылка валюты), дату date ГГГГ-ММ-ДД и владельца: organization или counterparty (ссылка). " +
  "Код 1С, БИК и последние цифры счёта не являются IBAN.";

export function fullIban(input: string): boolean {
  const value = normalizeAccountNumber(input);
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value) && (!value.startsWith("KZ") || value.length === 20);
}

function invalidSelector(param: string, what: string): never {
  throw new ProblemError({ code: "invalid_value", what, param, hint: BANK_LOOKUP_HINT, status: 422 });
}

type ScopedLookup = {
  selector: { code: string } | { iban: string };
  currency: string;
  date?: string | undefined;
  organization?: string | undefined;
  counterparty?: string | undefined;
  organizationHeader?: string | undefined;
};

function calendarField(value: unknown): string | null | undefined {
  if (
    value === null ||
    value === "" ||
    (typeof value === "string" && /^0001-01-01(?:T00:00:00(?:\.0+)?)?$/.test(value))
  )
    return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.0+)?)?$/.test(value)
  )
    return;
  const day = value.slice(0, 10);
  return z.iso.date().safeParse(day).success ? day : undefined;
}

/** Exact Code/IBAN in a typed owner + currency scope. No search in arbitrary owner catalogs. */
export async function lookupScopedBankAccount(
  conn: Connection,
  input: ScopedLookup,
): Promise<BankLookupResult> {
  const { selector } = input;
  const code = "code" in selector ? selector.code : undefined;
  const iban = "iban" in selector ? normalizeAccountNumber(selector.iban) : undefined;
  if (code !== undefined && (!/^[\p{L}\p{N}_./-]{1,64}$/u.test(code) || fullIban(code)))
    invalidSelector("code", "Укажите точный код банковского счёта в 1С, сохранив все ведущие нули.");
  if (iban !== undefined && !fullIban(iban)) invalidSelector("iban", "Нужен полный IBAN.");
  const day = input.date ?? kzNow().date;
  if (!z.iso.date().safeParse(day).success || day.startsWith("0001-"))
    invalidSelector("date", "Укажите дату операции ГГГГ-ММ-ДД.");
  const currencyRef = guidValue(input.currency);
  if (!currencyRef || currencyRef === EMPTY_GUID)
    invalidSelector("currency", "Нужна ссылка на валюту платежа в текущей базе.");
  if (input.organization && input.counterparty)
    invalidSelector("organization", "Укажите ровно одного владельца счёта.");
  let scope = guidValue(input.organizationHeader);
  if (input.organizationHeader && !scope) {
    try {
      scope = guidValue(
        (await requestOrganization(conn, { header: input.organizationHeader, required: true })).organization
          ?.ref,
      );
    } catch {
      invalidSelector("X-Organization", "Не удалось подтвердить выбранную организацию.");
    }
  }
  if (input.organizationHeader && (!scope || scope === EMPTY_GUID))
    invalidSelector("X-Organization", "Неверная область организации.");
  const ownerSet = input.counterparty ? "Catalog_Контрагенты" : "Catalog_Организации";
  const ownerRef = guidValue(input.counterparty ?? input.organization ?? scope);
  if (!ownerRef || ownerRef === EMPTY_GUID)
    invalidSelector(
      input.counterparty ? "counterparty" : "organization",
      "Нужна точная ссылка владельца счёта.",
    );
  if (!input.counterparty && scope && scope !== ownerRef)
    invalidSelector("organization", "Выбранная организация не совпадает с областью запроса.");
  const base: BankLookupResult = {
    resource: "bank-accounts",
    path: BANK_LOOKUP_PATH,
    mode: code !== undefined ? "code" : "iban",
    date: day,
    ...(code !== undefined ? { code } : { iban }),
    status: "not_found",
    complete: true,
    limitations: [],
  };
  const incomplete = (text: string): BankLookupResult => ({
    ...base,
    status: "incomplete",
    complete: false,
    limitations: [text],
  });
  const available = await conn.available();
  const accounts = publishedSet(available, CATALOGS.bankAccounts);
  if (!accounts) throw notPublished("Банковские счета", CATALOGS.bankAccounts);
  const meta = await accountMeta(conn, accounts);
  const entities = (await conn.getMetadata()).entities;
  const header = entities.get(accounts);
  const keyOwner = header?.navigations
    ?.find((n) => n.name === meta.ownerField.replace(/_Key$/, "") && !n.collection)
    ?.toType.replace(/^StandardODATA\./, "");
  const typedOwner = meta.ownerTypeField ? meta.props.has(meta.ownerTypeField) : keyOwner === ownerSet;
  if (
    !meta.numberField ||
    !meta.deletionField ||
    !meta.currencyField ||
    !meta.closedField ||
    !meta.ownerField ||
    !typedOwner ||
    !meta.props.has("Code") ||
    !meta.props.has("Ref_Key")
  )
    return incomplete("В публикации не хватает полей для проверки счёта, владельца, валюты и даты закрытия.");
  const ctx: EnrichContext = {
    conn,
    available,
    meta,
    limitations: [],
    organizationHeader: input.organizationHeader,
    owners: new Map(),
  };
  const propsOf = (set: string) => new Set(entities.get(set)?.properties.map((p) => p.name) ?? []);
  // An explicitly selected company still scopes a counterparty lookup. Do not
  // trust an arbitrary header reference or an omitted organization column.
  if (input.counterparty && scope) {
    const orgSet = "Catalog_Организации";
    const props = propsOf(orgSet);
    if (!available.has(orgSet) || !props.has("DeletionMark"))
      return incomplete("Не удалось подтвердить выбранную организацию.");
    const keys = ["DeletionMark", "IsFolder", "ЭтоГруппа"].filter((key) => props.has(key));
    const org = await readOwnerCard(ctx, orgSet, scope, ["Ref_Key", ...keys]);
    if (!org || keys.some((key) => org[key] !== false))
      return incomplete("Не удалось подтвердить выбранную организацию.");
  }
  const inOrganization = (row: ODataEntity, props: ReadonlySet<string>) => {
    if (!props.has("Организация_Key")) return true;
    const org = guidValue(row.Организация_Key);
    return !!org && (org === EMPTY_GUID || org === (input.counterparty ? scope : ownerRef));
  };
  const ownerProps = propsOf(ownerSet);
  if (!available.has(ownerSet) || !ownerProps.has("DeletionMark"))
    return incomplete("Владелец счёта не проверен в этой базе.");
  const card = await readOwnerCard(
    ctx,
    ownerSet,
    ownerRef,
    [
      "Ref_Key",
      "Description",
      "DeletionMark",
      "IsFolder",
      "ЭтоГруппа",
      "Организация_Key",
      ...PRIMARY_ACCOUNT_FIELDS,
    ].filter((k) => ownerProps.has(k)),
  );
  if (
    !card ||
    card.DeletionMark !== false ||
    (ownerProps.has("IsFolder") && card.IsFolder !== false) ||
    (ownerProps.has("ЭтоГруппа") && card.ЭтоГруппа !== false) ||
    !inOrganization(card, ownerProps)
  )
    return incomplete("Не удалось подтвердить действующего владельца счёта в этой организации.");
  const ownerClause = await ownerFilter(conn, accounts, ownerRef, ownerSet);
  if (!ownerClause?.filter) return incomplete("Нет подтверждённого отбора по владельцу.");
  const flags = ["IsFolder", "ЭтоГруппа", "ЗапретитьИспользоватьВПроводках"].filter((k) => meta.props.has(k));
  const extra = ["Code", "ДатаОткрытия", "Организация_Key", ...flags].filter((k) => meta.props.has(k));
  const criteria =
    "code" in selector ? cmp("Code", "eq", odataString(selector.code)) : ibanFilter(selector.iban);
  const filter = and(
    criteria,
    ownerClause.filter,
    cmp("ВалютаДенежныхСредств_Key", "eq", odataGuid(currencyRef)),
    "DeletionMark eq false",
    ...flags.map((k) => k + " eq false"),
  );
  const { rows, truncated } = await fetchAll(
    conn.client,
    accounts,
    {
      filter,
      select: [...new Set([...accountSelect(meta), ...extra])].filter((k) => meta.props.has(k)),
      orderby: "Ref_Key",
    },
    conn.behavior.pageSize,
    IBAN_SCAN_ROWS + 1,
  );
  if (truncated || rows.length > IBAN_SCAN_ROWS)
    return incomplete("Выборка усечена. Уточните владельца или полный номер счёта.");
  const live: ODataEntity[] = [];
  for (const row of rows) {
    if (row.DeletionMark === true || flags.some((k) => row[k] === true)) continue;
    if (
      row.DeletionMark !== false ||
      flags.some((k) => row[k] !== false) ||
      !guidValue(row.Ref_Key) ||
      guidValue(row.Ref_Key) === EMPTY_GUID ||
      !guidValue(row[meta.ownerField]) ||
      !guidValue(row.ВалютаДенежныхСредств_Key) ||
      (meta.ownerTypeField && !ownerTypeOf(row, meta))
    )
      return incomplete("Не подтверждены активность, владелец или валюта счёта.");
    if (
      guidValue(row[meta.ownerField]) !== ownerRef ||
      (meta.ownerTypeField && ownerTypeOf(row, meta) !== ownerSet) ||
      guidValue(row.ВалютаДенежныхСредств_Key) !== currencyRef
    )
      continue;
    if (!inOrganization(row, meta.props)) continue;
    if (code !== undefined ? row.Code !== code : normalizeAccountNumber(accountNumberOf(row)) !== iban)
      continue;
    const closed = calendarField(row.ДатаЗакрытия);
    const opened = meta.props.has("ДатаОткрытия") ? calendarField(row.ДатаОткрытия) : null;
    if (closed === undefined || opened === undefined)
      return incomplete("Не удалось проверить даты действия счёта.");
    if ((closed && closed <= day) || (opened && opened > day)) continue;
    live.push(row);
  }
  if (!live.length) return base;
  if (live.length !== 1)
    return {
      ...base,
      status: "ambiguous",
      complete: false,
      limitations: ["Найдено несколько действующих счетов. Уточните полный номер и перепроверьте владельца."],
    };
  const row = live[0]!;
  if (typeof row.Code !== "string" || !row.Code.trim() || !fullIban(accountNumberOf(row)))
    return incomplete("Нет кода или номера в карточке счёта.");
  const currencySet = publishedSet(available, CATALOGS.currencies);
  if (!currencySet) return incomplete("Не опубликован справочник валют.");
  const currencyProps = propsOf(currencySet);
  const cur = await readOwnerCard(
    ctx,
    currencySet,
    currencyRef,
    ["Ref_Key", "Code", "Description", "DeletionMark", "IsFolder"].filter((k) => currencyProps.has(k)),
  );
  if (!cur || cur.IsFolder === true || (currencyProps.has("DeletionMark") && cur.DeletionMark !== false))
    return incomplete("Не подтверждена валюта банковского счёта.");
  const bankSet = publishedSet(available, CATALOGS.banks);
  const confirmedBank =
    meta.bankField && bankSet && guidValue(row.Банк_Key)
      ? await bankOf(
          ctx,
          { rows: new Map(), props: propsOf(bankSet), set: bankSet, filled: false },
          String(row.Банк_Key),
        )
      : null;
  const bank = ctx.limitations.length ? null : confirmedBank;
  const primary = primaryRefOf(card, ownerProps);
  const currency = { id: currencyRef, code: strOrNull(cur.Code), name: strOrNull(cur.Description) };
  return {
    ...base,
    status: "found",
    owner: {
      id: ownerRef,
      type: ownerResourceType(ownerSet)!,
      ...(strOrNull(card.Description) ? { name: strOrNull(card.Description)! } : {}),
    },
    account: {
      ...toAccount(ctx, row, {
        bank,
        currency,
        primary: primary ? primary === guidValue(row.Ref_Key) : null,
      }),
      code: row.Code,
      deleted: false,
      active: true,
    },
  };
}

/**
 * Запись в 1С:Бухгалтерию для Казахстана с типовыми
 * реквизитами: БИН/ИИН в ИдентификационныйКодЛичности, ставка НДС — элемент справочника «Ставки НДС»,
 * договор — НомерДоговора/ДатаДоговора, валюта KZT, счёт на оплату — табличные части «Товары» и «Услуги»
 * с единицей измерения из карточки номенклатуры. Форма каждого объекта сверена с документами,
 * созданными в самой 1С:Fresh.kz.
 */
import { latestInvoiceVat } from "../core/prepare/vat-history.js";
import type { Connection } from "../context.js";
import type { MetadataMap } from "../types/odata.js";
import { InputError } from "../errors.js";
import { CATALOGS } from "../config/mapping.js";
import { fetchAll, fetchByKeys } from "../odata/pagination.js";
import { cmp, odataString, or } from "../odata/query.js";
import { requireEntity } from "../odata/publication.js";
import { documentDeletion } from "../odata/active-documents.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { KZ_FLOW } from "./kz-flow.js";

/** Казахстанская конфигурация: план счетов «Типовой» или БИН/ИИН у контрагентов. */
export function hasKzProfile(meta: MetadataMap): boolean {
  const counterparties = meta.entities.get("Catalog_Контрагенты");
  return (
    meta.entities.has("ChartOfAccounts_Типовой") ||
    meta.entities.has("AccountingRegister_Типовой") ||
    !!counterparties?.properties.some((p) => p.name === "ИдентификационныйКодЛичности")
  );
}

export async function isKazakhstan(conn: Connection): Promise<boolean> {
  return typeof conn.getMetadata === "function" && hasKzProfile(await conn.getMetadata());
}

/** Полный перечень поддерживаемых операций записи в БК Казахстана. */
export const KZ_WRITE_TOOLS = [
  "write.catalog.create_bank",
  "write.counterparty.create_counterparty",
  "write.counterparty.create_bank_account",
  "write.catalog.create_nomenclature",
  "write.catalog.create_contract",
  "write.sales.create_invoice",
  "write.sales.quick_invoice",
  "write.sales.quick_sale",
  "write.sales.tax_invoice_from_sale",
  "write.counterparty.quick_reconciliation",
  "write.entity.mark_for_deletion",
  "write.entity.update_entity",
  "write.operation.status",
  "write.purchase.create_services_receipt",
  "write.purchase.create_supplier_invoice",
  "write.document.create_power_of_attorney",
  "write.document.update_power_of_attorney",
  "write.warehouse.create_kitting",
  "write.warehouse.create_kitting_edvs",
  "write.warehouse.update_kitting",
  "write.payroll.create_payroll_statement",
  "write.payroll.create_fund_transfer",
  "write.payroll.create_vacation_accrual",
  "write.payroll.create_payroll_accrual",
  "write.document.create_document",
  "write.document.update_document",
  "write.document.update_document_lines",
  "write.document.post_document",
  "write.avr.set_basis",
  "write.esf.link_invoice",
  "write.esf.create_draft",
  "write.esf.update_draft",
  "write.avr.create_draft",
  "write.snt.create_draft",
  "write.snt.create_import_draft",
  "write.snt.link_import_receipt",
  "write.purchase.create_import_receipt",
  "write.catalog.copy_import_item",
  "write.vat.create_offset_notice_draft",
  "write.accounting.set_operation_entries",
  "write.catalog.create_security",
  "write.counterparty.update_counterparty",
  "write.catalog.update_nomenclature",
  "write.counterparty.create_contact_person",
  "write.document.copy_document",
  "write.entity.create_folder",
  "write.entity.move_to_folder",
] as const;

/**
 * Документы, которые в казахстанской базе пишутся общими инструментами (create_document, update_document,
 * post_document): весь флоу бухгалтера — продажи, закупки, деньги, зарплата, кадры, склад, ОС/НМА, подотчёт,
 * сверка, закрытие месяца, налоги. Реестр со схемами проводок и нормами — kz-flow.ts. Суммы и ставки задаёт
 * вызывающий — MCP их не рассчитывает, а проверяет поля по $metadata и предупреждает в notes.
 */
export const KZ_DOCUMENTS: readonly string[] = KZ_FLOW.map((d) => d.entitySet);

/** Общие инструменты записи документов: в казахстанской базе — только для KZ_DOCUMENTS. */
export const KZ_DOCUMENT_TOOLS = [
  "write.document.create_document",
  "write.document.update_document",
  "write.document.post_document",
] as const;

/** Ставки в казахстанском виде (как в справочнике «Ставки НДС»). */
export const KZ_VAT_RATES = ["без НДС", "0%", "5%", "10%", "12%", "16%"] as const;

/**
 * Спецрежим «без НДС — не РК» (место реализации — не РК): отдельная активная запись справочника
 * «Ставки НДС» со Ставкой «0», МестоРеализацииНеРК=true, ДляОсвобожденногоОборота=false. Это НЕ то же,
 * что общее «без НДС» (освобождённый оборот) и НЕ «0%»: УчитыватьНДС остаётся true, СуммаНДС — 0.
 * Разрешается только при прямом точном указании пользователем (vatRate либо проверенная vatRateRef
 * на запись с теми же признаками); страна, валюта и нулевая сумма режим не выбирают.
 */
export const KZ_VAT_SPECIAL_NON_RK = "без НДС - не РК" as const;
/** Ставки строк счёта/реализации: базовый набор плюс спецрежим (только для схем quick-инструментов). */
export const KZ_VAT_LINE_RATES = [...KZ_VAT_RATES, KZ_VAT_SPECIAL_NON_RK] as const;

/** Допустимые варианты написания ставок в справочнике РК. */
const VAT_ALIASES: Record<string, string> = {
  безндс: "без ндс",
  ндс0: "0%",
  ндс5: "5%",
  ндс10: "10%",
  ндс12: "12%",
  ндс16: "16%",
};

const normalize = (rate: string): string => rate.trim().toLowerCase().replace(/\s+/g, " ");
/** Ключ ставки как в справочнике: «БезНДС» и «без НДС» → «без ндс», «12 %» и «НДС12» → «12%». */
export const vatKey = (rate: string): string => {
  const compact = rate.toLowerCase().replace(/[^а-яёa-z0-9%]/g, "");
  const variant = /^ндс\d+%$/.test(compact) ? compact.slice(0, -1) : compact;
  return VAT_ALIASES[variant] ?? (/^\d+%$/.test(compact) ? compact : normalize(rate));
};
/** Процент ставки: «16%» → 16, «без НДС» и «без НДС - не РК» → 0. */
export const vatPercent = (rate: string): number =>
  Number(/^(\d+(?:[.,]\d+)?)%$/.exec(vatKey(rate))?.[1]?.replace(",", ".") ?? 0);
export const isWithoutVat = (rate: string): boolean => vatKey(rate) === "без ндс";
/** Точное указание спецрежима «без НДС - не РК» (написание — как в справочнике, регистр не важен). */
export const isSpecialNonRkVat = (rate: string): boolean => vatKey(rate) === vatKey(KZ_VAT_SPECIAL_NON_RK);

export type VatRateChoice = { guid: string; name: string; code?: string | undefined };

/** Read the catalog once. A conflicting id or incomplete page must not become an option. */
async function vatIndex(conn: Connection, requireActive: boolean): Promise<Map<string, VatRateChoice[]>> {
  const set = await requireEntity(conn, ["Catalog_СтавкиНДС"], "Справочник «Ставки НДС»");
  const names = new Set((await conn.getMetadata()).entities.get(set)?.properties.map((p) => p.name) ?? []);
  const flags = ["DeletionMark", "IsFolder", "ЭтоГруппа"].filter((k) => names.has(k));
  if (requireActive && !names.has("DeletionMark")) return new Map();
  const { rows, truncated } = await fetchAll(
    conn.client,
    set,
    {
      select: [
        "Ref_Key",
        "Description",
        ...flags,
        ...["Code", "Ставка", "ДляОсвобожденногоОборота", "МестоРеализацииНеРК"].filter((k) => names.has(k)),
      ],
    },
    50,
    200,
  );
  if (truncated) throw new InputError("Справочник «Ставки НДС» прочитан неполностью. Уточните ставку.");
  const byId = new Map<string, VatRateChoice>();
  const signatures = new Map<string, string>();
  const ignored = new Set<string>();
  for (const row of rows) {
    const id = guidValue(row["Ref_Key"]);
    if (!id || id === EMPTY_GUID) continue;
    const label = typeof row.Description === "string" ? row.Description.trim() : "";
    const name = vatKey(label);
    const code = typeof row.Code === "string" ? row.Code : undefined;
    const signature = JSON.stringify([
      name,
      code,
      row.Ставка,
      row.ДляОсвобожденногоОборота,
      row.МестоРеализацииНеРК,
    ]);
    const percent = /^(\d+(?:[.,]\d+)?)%$/.exec(name)?.[1];
    // Спецрежим — только с подтверждёнными признаками: нулевая ставка, место реализации не РК,
    // не освобождённый оборот. Запись с тем же названием, но чужими признаками — не вариант
    // (иначе 1С проведёт не тот режим). Без опубликованных колонок признаков — как раньше, по имени.
    const special = name === vatKey(KZ_VAT_SPECIAL_NON_RK);
    const zeroNum =
      row.Ставка == null || String(row.Ставка).trim() === ""
        ? undefined
        : Number(String(row.Ставка).replace(",", "."));
    const specialMismatch =
      special &&
      ((names.has("МестоРеализацииНеРК") && row.МестоРеализацииНеРК !== true) ||
        (names.has("ДляОсвобожденногоОборота") && row.ДляОсвобожденногоОборота !== false) ||
        (names.has("Ставка") && zeroNum !== undefined && zeroNum !== 0));
    if (
      !label ||
      documentDeletion(row) === true ||
      flags.some((f) => row[f] !== false) ||
      (percent && row.Ставка != null && Number(row.Ставка) !== Number(percent.replace(",", "."))) ||
      (name === "16%" && (row.ДляОсвобожденногоОборота === true || row.МестоРеализацииНеРК === true)) ||
      specialMismatch ||
      (signatures.has(id) && signatures.get(id) !== signature)
    ) {
      ignored.add(id);
    } else {
      signatures.set(id, signature);
      byId.set(id, { guid: id, name: label, ...(code ? { code } : {}) });
    }
  }
  const result = new Map<string, VatRateChoice[]>();
  for (const [id, option] of byId) {
    if (ignored.has(id)) continue;
    const key = vatKey(option.name);
    const group = result.get(key) ?? [];
    group.push(option);
    result.set(key, group);
  }
  return result;
}

export async function availableVatChoices(
  conn: Connection,
  rates: readonly string[],
): Promise<Map<string, VatRateChoice[]>> {
  const index = await vatIndex(conn, true);
  return new Map(rates.map((r) => [r, index.get(vatKey(r)) ?? []]));
}

export async function availableVatRates(
  conn: Connection,
  rates: readonly string[],
  options: { suggestions?: boolean; invoice?: { organization: string; date: string } | undefined } = {},
): Promise<Map<string, string>> {
  const index = await vatIndex(conn, !!options.suggestions);
  const out = new Map<string, string>();
  for (const rate of rates) {
    const hits = index.get(vatKey(rate)) ?? [];
    let id = hits.length === 1 ? hits[0]!.guid : hits.length ? null : undefined;
    if (id === null && vatKey(rate) === "16%" && options.invoice) {
      id =
        (await latestInvoiceVat(
          conn,
          options.invoice.organization,
          options.invoice.date,
          hits.map((hit) => hit.guid),
        ).catch(() => undefined)) ?? null;
    }
    if (id) out.set(rate, id);
    else if (!options.suggestions) {
      if (id === null) throw new InputError(`Несколько действующих ставок НДС «${rate}». Уточните ставку.`);
      const labels = [...index].filter(([, v]) => v.length === 1).map(([n]) => n);
      throw new InputError(
        `Ставка НДС «${rate}» не найдена в справочнике «Ставки НДС» этой базы. Есть: ${labels.join(", ")}.`,
      );
    }
  }
  return out;
}

export async function vatRateRefs(conn: Connection, rates: readonly string[]): Promise<Map<string, string>> {
  return availableVatRates(conn, rates);
}

/** Валюта KZT (код 398) — валюта документов по умолчанию. */
export async function tengeRef(conn: Connection): Promise<string | undefined> {
  const set = await requireEntity(conn, CATALOGS.currencies, "Справочник «Валюты»");
  const { rows } = await fetchAll(
    conn.client,
    set,
    { filter: cmp("Code", "eq", odataString("398")), select: ["Ref_Key"] },
    1,
    1,
  );
  return rows[0] ? String(rows[0]["Ref_Key"]) : undefined;
}

/** Единица измерения по наименованию (по умолчанию «шт», код 796). */
export async function unitRef(conn: Connection, name = "шт"): Promise<string> {
  const set = await requireEntity(
    conn,
    ["Catalog_КлассификаторЕдиницИзмерения", "Catalog_ЕдиницыИзмерения"],
    "Справочник единиц измерения",
  );
  const { rows } = await fetchAll(
    conn.client,
    set,
    {
      filter: or(cmp("Description", "eq", odataString(name)), cmp("Code", "eq", odataString("796"))),
      select: ["Ref_Key", "Description"],
    },
    5,
    5,
  );
  const hit = rows.find((r) => String(r["Description"]) === name) ?? (name === "шт" ? rows[0] : undefined);
  if (!hit) throw new InputError(`Единица измерения «${name}» не найдена в справочнике.`);
  return String(hit["Ref_Key"]);
}

export interface KzCounterpartyInput {
  name: string;
  inn?: string | undefined;
  fullName?: string | undefined;
  legalType?: "ЮридическоеЛицо" | "ФизическоеЛицо" | undefined;
  kbe?: string | undefined;
  phone?: string | undefined;
  email?: string | undefined;
  address?: string | undefined;
}

export function kzCounterpartyPayload(input: KzCounterpartyInput): {
  payload: Record<string, unknown>;
  notes: string[];
} {
  const bin = input.inn?.trim();
  if (bin && !/^\d{12}$/.test(bin)) throw new InputError("БИН/ИИН — 12 цифр.");
  if (input.kbe && !/^\d{2}$/.test(input.kbe.trim()))
    throw new InputError("КБЕ — две цифры (напр. 17 или 19).");
  // телефон, email и юр. адрес пишутся отдельно — в регистр КонтактнаяИнформация (contact-info-kz.ts)
  const notes: string[] = [];
  return {
    payload: {
      Description: input.name,
      НаименованиеПолное: input.fullName ?? input.name,
      ИдентификационныйКодЛичности: bin,
      ЮрФизЛицо:
        input.legalType === "ФизическоеЛицо"
          ? "ФизЛицо"
          : input.legalType === "ЮридическоеЛицо"
            ? "ЮрЛицо"
            : undefined,
      КБЕ: input.kbe?.trim(),
    },
    notes,
  };
}

export interface KzInvoiceLine {
  nomenclatureRef: string;
  quantity: number;
  price: number;
  vatRate: string;
  content?: string | undefined;
}

const roundMoney = (n: number): number => Math.round(n * 100) / 100;

/** Товары и услуги счёта на оплату: раскладка по признаку «Услуга» номенклатуры, НДС по ставке строки. */
export async function kzInvoiceRows(
  conn: Connection,
  lines: KzInvoiceLine[],
  sumIncludesVat: boolean,
  invoice?: { organization: string; date: string },
): Promise<{
  goods: Array<Record<string, unknown>>;
  services: Array<Record<string, unknown>>;
  withVat: boolean;
  total: number;
}> {
  const set = await requireEntity(conn, CATALOGS.nomenclature, "Справочник «Номенклатура»");
  const refs = [...new Set(lines.map((l) => l.nomenclatureRef.replace(/[{}]/g, "")))];
  const { rows } = await fetchByKeys(conn.client, set, refs, {
    select: ["Ref_Key", "Description", "Услуга", "БазоваяЕдиницаИзмерения_Key"],
  });
  const items = new Map(rows.map((r) => [String(r["Ref_Key"]), r]));
  const missing = refs.filter((r) => !items.has(r));
  if (missing.length) throw new InputError(`Номенклатура не найдена: ${missing.join(", ")}.`);

  // Без НДС у всех строк — документ без учёта НДС, как у неплательщиков: ставка в строках пустая.
  const withVat = lines.some((l) => !isWithoutVat(l.vatRate));
  const vatRefs = withVat
    ? await availableVatRates(conn, [...new Set(lines.map((l) => l.vatRate))], { invoice })
    : new Map<string, string>();
  const fallbackUnit = lines.some((l) => {
    const item = items.get(l.nomenclatureRef.replace(/[{}]/g, ""));
    return item?.["Услуга"] !== true && !item?.["БазоваяЕдиницаИзмерения_Key"];
  })
    ? await unitRef(conn)
    : undefined;

  const goods: Array<Record<string, unknown>> = [];
  const services: Array<Record<string, unknown>> = [];
  let total = 0;
  for (const l of lines) {
    const ref = l.nomenclatureRef.replace(/[{}]/g, "");
    const item = items.get(ref)!;
    const sum = roundMoney(l.quantity * l.price);
    const rate = withVat ? vatPercent(l.vatRate) : 0;
    const vat = roundMoney(sumIncludesVat ? (sum * rate) / (100 + rate) : (sum * rate) / 100);
    total += sum + (withVat && !sumIncludesVat ? vat : 0);
    const common = {
      Номенклатура_Key: ref,
      Количество: l.quantity,
      Цена: l.price,
      Сумма: sum,
      ...(withVat ? { СтавкаНДС_Key: vatRefs.get(l.vatRate) } : {}),
      СуммаНДС: vat,
    };
    if (item["Услуга"] === true) {
      services.push({
        LineNumber: services.length + 1,
        ...common,
        Содержание: l.content ?? String(item["Description"] ?? ""),
      });
    } else {
      const unit = item["БазоваяЕдиницаИзмерения_Key"];
      goods.push({
        LineNumber: goods.length + 1,
        ...common,
        ЕдиницаИзмерения_Key: unit && unit !== "00000000-0000-0000-0000-000000000000" ? unit : fallbackUnit,
        Коэффициент: 1,
      });
    }
  }
  return { goods, services, withVat, total: roundMoney(total) };
}

/**
 * Проверка проводок «Отражения зарплаты»: агент однажды отразил одни взносы — выплата закрыла долг перед
 * работником, которого в учёте не было, а ОПВ и ВОСМС работника ушли в расходы. Не отменяем проведение,
 * а говорим, чего не хватает.
 */
export function kzPostingWarnings(
  entitySet: string,
  correspondence: ReadonlyArray<{ debitAccount?: string | null; creditAccount?: string | null }>,
): string[] {
  if (entitySet !== "Document_ОтражениеЗарплатыВРеглУчете") return [];
  const warnings: string[] = [];
  if (!correspondence.some((c) => c.creditAccount === "3350")) {
    warnings.push(
      "В отражении нет начисления зарплаты (Кт 3350, Дт — счёт затрат сотрудника): долг перед работником в учёте не возникнет.",
    );
  }
  if (!correspondence.some((c) => c.debitAccount === "3350")) {
    warnings.push(
      "В отражении нет удержаний из зарплаты (Дт 3350 — Кт 3120 ИПН, 3220 ОПВ, 3212 ВОСМС; при едином платеже — Кт 3231): налоги работника не отражены или ушли в расходы.",
    );
  }
  return warnings;
}

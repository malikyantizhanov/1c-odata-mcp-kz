import { afterAll, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Connection } from "../../src/context.js";
import type { Behavior } from "../../src/config/env.js";
import { ODataError } from "../../src/odata/errors.js";
import { createServer } from "../../src/mcp/server.js";

/**
 * «1С в памяти» для тестов инструментов записи: настоящий Connection/ODataClient/журнал записи, подменён только
 * HTTP-запрос (request). Фильтры $filter вычисляются (eq/ge/le/substringof, and/or) — как отбирает 1С.
 */

export const tmpRoots: string[] = [];
export const tmp = () => {
  // realpath: на macOS tmpdir() — ссылка /var → /private/var, а сохранение возвращает реальный путь каталога.
  const d = realpathSync(mkdtempSync(join(tmpdir(), "1c-quick-test-")));
  tmpRoots.push(d);
  return d;
};
afterAll(() => tmpRoots.forEach((d) => rmSync(d, { recursive: true, force: true })));

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ORG = id(1);
export const BUYER = id(2);
export const CONTRACT = id(3);
export const SERVICE = id(4);
export const BANK_ACC = id(5);
export const BANK = id(6);
export const KZT = id(7);
export const UNIT = id(8);
export const VAT16 = id(9);
export const VAT_NONE = id(10);
export const BIN = "240440007327";
export const SERVICE_NAME = "Разработка программного обеспечения";

export type Row = Record<string, unknown>;
export type Store = Record<string, Row[]>;

/** Идентификаторы российской базы (пакет B10): диапазон id(51x–55x), с KZ-базой не пересекаются. */
export const RU_ORG = id(510);
export const RU_BUYER = id(511);
export const RU_SUPPLIER = id(512);
export const RU_BUY_CONTRACT = id(513);
export const RU_SUP_CONTRACT = id(514);
export const RU_GOODS = id(515);
export const RU_SERVICE = id(516);
export const RU_BANK_ACC = id(517);
export const RU_RUB = id(518);
export const RU_UNIT = id(519);
export const RU_WH_MAIN = id(520);
export const RU_WH_SHOP = id(521);
export const RU_CASH = id(522);
export const RU_NOMGROUP = id(523);
export const RU_CASHFLOW = id(524);
export const RU_SALE_BASE = id(525);
export const RU_PURCHASE_BASE = id(526);
export const RU_EDITABLE = id(527);
export const RU_INVENTORY_DOC = id(528);
export const RU_INN_ORG = "7712345678";
export const RU_INN_BUYER = "7723456789";
export const RU_INN_SUPPLIER = "7734567890";
export const RU_KPP_BUYER = "772301001";
export const RU_KPP_SUPPLIER = "773401001";

/**
 * Минимальная база «1С:Бухгалтерия предприятия» (РФ) для инструментов пакета B10.
 * План счетов — «Хозрасчетный» (счета 41/60/62/90/91/94); у контрагентов — ИНН/КПП
 * (поля ИдентификационныйКодЛичности нет — isKazakhstan даёт false). Остальные наборы —
 * только те, что читают/пишут 18 инструментов и правки строк (write.ts).
 */
export function ruStore(): Store {
  // Счета сохранённых строк входят в снимок документа для правки.
  const savedAccounts = {
    СчетУчета_Key: id(540),
    СчетДоходов_Key: id(550),
    СчетРасходов_Key: id(551),
    СчетУчетаНДСПоРеализации_Key: id(552),
  };
  const chart = (n: number, code: string): Row => ({
    Ref_Key: id(540 + n),
    Code: code,
    Description: `Счёт ${code}`,
    DeletionMark: false,
  });
  return {
    // План счетов РФ: дефолты goodsAccounts/goodsOnlyAccounts/buildSettlementRow.
    ChartOfAccounts_Хозрасчетный: [
      "41.01",
      "41",
      "60.01",
      "60",
      "60.02",
      "19.03",
      "19",
      "62.01",
      "62",
      "62.02",
      "90.01.1",
      "90.02.1",
      "90.03",
      "91.01",
      "94",
    ].map((code, i) => chart(i, code)),
    Catalog_Организации: [
      {
        Ref_Key: RU_ORG,
        Description: 'ООО "Ромашка"',
        НаименованиеПолное: 'Общество с ограниченной ответственностью "Ромашка"',
        ИНН: RU_INN_ORG,
        КПП: "771201001",
        ОсновнойБанковскийСчет_Key: RU_BANK_ACC,
        DeletionMark: false,
      },
    ],
    Catalog_Контрагенты: [
      {
        Ref_Key: RU_BUYER,
        Description: 'ООО "Покупатель"',
        НаименованиеПолное: 'Общество с ограниченной ответственностью "Покупатель"',
        ИНН: RU_INN_BUYER,
        КПП: RU_KPP_BUYER,
        DeletionMark: false,
      },
      {
        Ref_Key: RU_SUPPLIER,
        Description: 'ООО "Поставщик"',
        НаименованиеПолное: 'Общество с ограниченной ответственностью "Поставщик"',
        ИНН: RU_INN_SUPPLIER,
        КПП: RU_KPP_SUPPLIER,
        DeletionMark: false,
      },
    ],
    Catalog_ДоговорыКонтрагентов: [
      {
        Ref_Key: RU_BUY_CONTRACT,
        Description: "Договор с покупателем № 12",
        НомерДоговора: "12",
        ДатаДоговора: "2026-09-01T00:00:00",
        Owner_Key: RU_BUYER,
        Организация_Key: RU_ORG,
        ВидДоговора: "СПокупателем",
        DeletionMark: false,
      },
      {
        Ref_Key: RU_SUP_CONTRACT,
        Description: "Договор с поставщиком № 34",
        НомерДоговора: "34",
        ДатаДоговора: "2026-09-05T00:00:00",
        Owner_Key: RU_SUPPLIER,
        Организация_Key: RU_ORG,
        ВидДоговора: "СПоставщиком",
        DeletionMark: false,
      },
    ],
    Catalog_Номенклатура: [
      {
        Ref_Key: RU_GOODS,
        Code: "00000000021",
        Description: "Товар тестовый",
        НаименованиеПолное: "Товар тестовый",
        Услуга: false,
        IsFolder: false,
        DeletionMark: false,
      },
      {
        Ref_Key: RU_SERVICE,
        Code: "00000000022",
        Description: "Услуга тестовая",
        НаименованиеПолное: "Услуга тестовая",
        Услуга: true,
        IsFolder: false,
        DeletionMark: false,
      },
    ],
    Catalog_Склады: [
      { Ref_Key: RU_WH_MAIN, Description: "Основной склад", DeletionMark: false },
      { Ref_Key: RU_WH_SHOP, Description: "Розничный склад", DeletionMark: false },
    ],
    Catalog_Кассы: [{ Ref_Key: RU_CASH, Description: "Основная касса", DeletionMark: false }],
    Catalog_БанковскиеСчета: [
      {
        Ref_Key: RU_BANK_ACC,
        Description: "Расчётный в Сбербанке",
        НомерСчета: "40702810900000000001",
        Банк_Key: BANK,
        Owner: RU_ORG,
        Owner_Type: "StandardODATA.Catalog_Организации",
        DeletionMark: false,
      },
    ],
    Catalog_Валюты: [{ Ref_Key: RU_RUB, Code: "643", Description: "руб.", DeletionMark: false }],
    Catalog_НоменклатурныеГруппы: [
      { Ref_Key: RU_NOMGROUP, Description: "Основная номенклатурная группа", DeletionMark: false },
    ],
    Catalog_СтатьиДвиженияДенежныхСредств: [
      { Ref_Key: RU_CASHFLOW, Description: "Оплата от покупателей", DeletionMark: false },
    ],
    // Реализация-основание для счёта-фактуры выданного (НДС в строке — для invoiceBasis).
    Document_РеализацияТоваровУслуг: [
      {
        Ref_Key: RU_SALE_BASE,
        Number: "00000000042",
        Date: "2026-10-08T10:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: RU_ORG,
        Контрагент_Key: RU_BUYER,
        ДоговорКонтрагента_Key: RU_BUY_CONTRACT,
        СуммаДокумента: 1200,
        Товары: [
          {
            LineNumber: 1,
            Номенклатура_Key: RU_GOODS,
            Количество: 1,
            Цена: 1000,
            Сумма: 1000,
            СуммаНДС: 200,
            СтавкаНДС: "НДС20",
          },
        ],
      },
      // Документ для add/remove_document_line (две строки — удаление одной оставляет одну).
      {
        Ref_Key: RU_EDITABLE,
        Number: "00000000043",
        Date: "2026-10-09T10:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: RU_ORG,
        Контрагент_Key: RU_BUYER,
        ДоговорКонтрагента_Key: RU_BUY_CONTRACT,
        СуммаДокумента: 3000,
        Товары: [
          {
            ...savedAccounts,
            LineNumber: 1,
            Номенклатура_Key: RU_GOODS,
            Количество: 2,
            Цена: 1000,
            Сумма: 2000,
            СуммаНДС: 400,
            СтавкаНДС: "НДС20",
          },
          {
            ...savedAccounts,
            LineNumber: 2,
            Номенклатура_Key: RU_GOODS,
            Количество: 1,
            Цена: 1000,
            Сумма: 1000,
            СуммаНДС: 200,
            СтавкаНДС: "НДС20",
          },
        ],
      },
    ],
    // Поступление-основание для счёта-фактуры полученного.
    Document_ПоступлениеТоваровУслуг: [
      {
        Ref_Key: RU_PURCHASE_BASE,
        Number: "00000000044",
        Date: "2026-10-07T10:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: RU_ORG,
        Контрагент_Key: RU_SUPPLIER,
        ДоговорКонтрагента_Key: RU_SUP_CONTRACT,
        СуммаДокумента: 1200,
        Товары: [
          {
            LineNumber: 1,
            Номенклатура_Key: RU_GOODS,
            Количество: 1,
            Цена: 1000,
            Сумма: 1000,
            СуммаНДС: 200,
            СтавкаНДС: "НДС20",
          },
        ],
      },
    ],
    // Инвентаризация-основание для оприходования.
    Document_ИнвентаризацияТоваровНаСкладе: [
      {
        Ref_Key: RU_INVENTORY_DOC,
        Number: "00000000045",
        Date: "2026-10-06T10:00:00",
        Posted: false,
        DeletionMark: false,
        Организация_Key: RU_ORG,
        Склад_Key: RU_WH_MAIN,
        Товары: [],
      },
    ],
    Document_СчетНаОплатуПоставщика: [],
    Document_ПоступлениеНаРасчетныйСчет: [],
    Document_СписаниеСРасчетногоСчета: [],
    Document_ПлатежноеПоручение: [],
    Document_ПриходныйКассовыйОрдер: [],
    Document_РасходныйКассовыйОрдер: [],
    Document_СчетФактураВыданный: [],
    Document_СчетФактураПолученный: [],
    Document_АктОбОказанииПроизводственныхУслуг: [],
    Document_ВозвратТоваровОтПокупателя: [],
    Document_ВозвратТоваровПоставщику: [],
    Document_ПеремещениеТоваров: [],
    Document_ОприходованиеТоваров: [],
    Document_СписаниеТоваров: [],
  };
}

export function baseStore(): Store {
  return {
    Catalog_Организации: [
      {
        Ref_Key: ORG,
        Description: "Aru Market ИП",
        НаименованиеПолное: "ИП Aru Market",
        ИдентификационныйНомер: "123123123123",
        КБЕ: "19",
        ЮрФизЛицо: "ФизЛицо",
        ОсновнойБанковскийСчет_Key: BANK_ACC,
        НомерСвидетельстваПоНДС: "",
        СерияСвидетельстваПоНДС: "",
        ДатаПостановкиНаУчетПоНДС: "0001-01-01T00:00:00",
        DeletionMark: false,
      },
    ],
    Catalog_Контрагенты: [
      {
        Ref_Key: BUYER,
        Description: 'ТОО "TRADESPACE"',
        НаименованиеПолное: 'ТОО "TRADESPACE"',
        ИдентификационныйКодЛичности: BIN,
        ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
        DeletionMark: false,
      },
    ],
    Catalog_ДоговорыКонтрагентов: [
      {
        Ref_Key: CONTRACT,
        Description: "Договор б/н",
        НомерДоговора: "б/н",
        ДатаДоговора: "2026-10-08T00:00:00",
        Owner_Key: BUYER,
        Организация_Key: ORG,
        ВидДоговора: "СПокупателем",
        ДатаНачалаДействияДоговора: "0001-01-01T00:00:00",
        ДатаОкончанияДействияДоговора: "0001-01-01T00:00:00",
        IsFolder: false,
        DeletionMark: false,
      },
    ],
    Catalog_Номенклатура: [
      {
        Ref_Key: SERVICE,
        Code: "00000000013",
        Description: SERVICE_NAME,
        НаименованиеПолное: SERVICE_NAME,
        Услуга: true,
        БазоваяЕдиницаИзмерения_Key: UNIT,
        IsFolder: false,
        DeletionMark: false,
      },
      {
        Ref_Key: id(11),
        Code: "00000000014",
        Description: "Разработка сайта",
        НаименованиеПолное: "",
        Услуга: true,
        IsFolder: false,
        DeletionMark: false,
      },
    ],
    Catalog_БанковскиеСчета: [
      {
        Ref_Key: BANK_ACC,
        Description: "Основной",
        НомерСчета: "KZ86125KZT1004100100",
        Банк_Key: BANK,
        Owner: ORG,
        Owner_Type: "StandardODATA.Catalog_Организации",
      },
    ],
    Catalog_Банки: [
      { Ref_Key: BANK, Description: 'АО "Банк ЦентрКредит"', БИК: "KCJBKZKX", Город: "Алматы" },
    ],
    Catalog_Валюты: [
      {
        Ref_Key: KZT,
        Code: "398",
        Description: "KZT",
        ПараметрыПрописиНаРусском: "теңге, теңге, теңге, м, тиын, тиын, тиын, м, 2",
      },
    ],
    Catalog_КлассификаторЕдиницИзмерения: [
      { Ref_Key: UNIT, Code: "796", Description: "шт", НаименованиеПолное: "Штука" },
    ],
    Catalog_СтавкиНДС: [
      { Ref_Key: VAT16, Description: "16%" },
      { Ref_Key: VAT_NONE, Description: "без НДС" },
    ],
    Document_СчетНаОплатуПокупателю: [],
  };
}

/** Вычисляет $filter OData v3 в объёме, который строит MCP: eq/ne/ge/le/gt/lt, substringof, and/or, скобки. */
export function matches(row: Row, filter: string | undefined): boolean {
  if (!filter) return true;
  const f = filter.trim();
  const split = (s: string, sep: string): string[] | undefined => {
    let depth = 0;
    let quote = false;
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === "'") quote = !quote;
      if (quote) continue;
      if (c === "(") depth++;
      if (c === ")") depth--;
      if (depth === 0 && s.startsWith(sep, i)) {
        parts.push(s.slice(start, i));
        start = i + sep.length;
      }
    }
    if (!parts.length) return undefined;
    parts.push(s.slice(start));
    return parts;
  };
  const ors = split(f, " or ");
  if (ors) return ors.some((p) => matches(row, p));
  const ands = split(f, " and ");
  if (ands) return ands.every((p) => matches(row, p));
  if (f.startsWith("(") && f.endsWith(")")) return matches(row, f.slice(1, -1));
  // startswith(Поле, 'префикс') — отбор счетов по первым цифрам кода, как в 1С.
  const sw = /^startswith\((\S+),\s*'((?:[^']|'')*)'\)$/.exec(f);
  if (sw) return String(row[sw[1]!] ?? "").startsWith(sw[2]!.replace(/''/g, "'"));
  const sub = /^substringof\('((?:[^']|'')*)',\s*(\S+)\)$/.exec(f);
  if (sub)
    return String(row[sub[2]!] ?? "")
      .toLowerCase()
      .includes(sub[1]!.replace(/''/g, "'").toLowerCase());
  // Составное поле: «Объект eq cast(guid'…', 'Catalog_…')» — ссылка и тип (Объект_Type = StandardODATA.Catalog_…).
  const cast = /^(\S+) eq cast\(guid'([^']*)', '([^']*)'\)$/.exec(f);
  if (cast)
    return row[cast[1]!] === cast[2] && String(row[`${cast[1]!}_Type`] ?? "").endsWith(`.${cast[3]!}`);
  const m = /^(\S+) (eq|ne|ge|le|gt|lt) (?:guid|datetime)?'?((?:[^']|'')*?)'?$/.exec(f);
  if (!m) throw new Error(`Фильтр не поддержан тестом: ${f}`);
  const [, field, op, raw] = m;
  // Как настоящая 1С (прод 09.11.2026): составное поле (рядом есть «Поле_Type») с голым guid'…' не сравнивается —
  // 500 «Нельзя сравнивать поля неограниченной длины и поля несовместимых типов»; нужно cast(guid'…', '<тип>').
  if (/ guid'/.test(f) && `${field!}_Type` in row)
    throw new ODataError({
      kind: "server",
      status: 500,
      message: `Ошибка сервера 1С (500): Неверные параметры в операции сравнения. Нельзя сравнивать поля неограниченной длины и поля несовместимых типов (${field!}).`,
    });
  const v = raw!.replace(/''/g, "'");
  const actual = row[field!];
  if (typeof actual === "number" && v.trim() !== "" && Number.isFinite(Number(v))) {
    // числа — числами, как в 1С (строкой «149000» <= «20000»)
    const n = Number(v);
    return op === "eq"
      ? actual === n
      : op === "ne"
        ? actual !== n
        : op === "ge"
          ? actual >= n
          : op === "le"
            ? actual <= n
            : op === "gt"
              ? actual > n
              : actual < n;
  }
  const a = typeof actual === "boolean" ? String(actual) : String(actual ?? "");
  switch (op) {
    case "eq":
      return field === "Description" ? a.toLowerCase() === v.toLowerCase() : a === v;
    case "ne":
      return a !== v;
    case "ge":
      return a >= v;
    case "le":
      return a <= v;
    case "gt":
      return a > v;
    default:
      return a < v;
  }
}

export type FakeEntityMeta = {
  entitySet?: string | undefined;
  class?: string | undefined;
  properties: Array<{ name: string; type?: string }>;
  navigations?: Array<{ name: string; toType: string; collection: boolean }>;
};

// Два клиента одного Store видят одну публикацию, независимые базы имеют разные URL.
const storeUrls = new WeakMap<Store, string>();
let nextDatabase = 0;

export function fake1C(
  opts: {
    writable?: boolean;
    readOnly?: boolean;
    store?: Store;
    /** Явные метаданные объектов (типы полей, табличные части, связи) поверх выведенных из store. */
    entities?: Record<string, FakeEntityMeta>;
    /**
     * Файл метаданных в формате дискового кеша (src/odata/metadata-cache.ts): сущности, свойства и навигации
     * берутся из него, поверх — выведенные из store наборы (которых нет в файле) и явные entities. В репозиторий
     * файл не копируем — путь приходит из переменной окружения (ONEC_METADATA_FILE).
     */
    metadataFile?: string | undefined;
    /**
     * Набор записей регистра: настоящая 1С субконто (ExtDimension…) в строках набора молча отбрасывает. true —
     * «платформа их хранит» (такой мы не видели; ветка кода под неё остаётся).
     */
    keepSubconto?: boolean;
    /** Методы записи набора, на которые подставная 1С отвечает 405 (проверка перехода к следующему способу). */
    refuseSetMethods?: Array<"POST" | "PATCH">;
    /** false — общий HTTP-режим: при создании PDF не печатается. */
    printOnCreate?: boolean;
    /** false — общий HTTP-режим: на диск не пишем, PDF/файлы идут только ресурсом. */
    printToDisk?: boolean | undefined;
    /** Как настоящая 1С: в ответе на выборку — только поля из $select (иначе строки целиком). */
    honorSelect?: boolean;
  } = {},
) {
  const store = opts.store ?? baseStore();
  if (!storeUrls.has(store)) storeUrls.set(store, "https://1c.test/odata/base-" + ++nextDatabase + "/");
  const behavior: Behavior = {
    timeoutMs: 1000,
    retries: 0,
    pageSize: 100,
    maxRows: 1000,
    analyticsMaxRows: 1000,
    readOnly: opts.readOnly ?? false,
    writeJournalDir: tmp(),
    printDir: tmp(),
    writeOperationMarker: false,
    ...(opts.printOnCreate === false ? { printOnCreate: false } : {}),
    ...(opts.printToDisk === false ? { printToDisk: false } : {}),
  };
  const conn = new Connection(
    {
      name: "default",
      baseUrl: storeUrls.get(store)!,
      username: "u",
      password: "p",
      writable: opts.writable ?? true,
    },
    behavior,
  );
  // Класс объекта выводим из префикса имени — как в настоящей базе (нужен проверкам isDocument и карте объектов).
  const docClass = (set: string): string => {
    if (set.startsWith("Document_")) return "document";
    if (set.startsWith("Catalog_")) return "catalog";
    if (set.startsWith("InformationRegister_")) return "informationRegister";
    if (set.startsWith("AccumulationRegister_")) return "accumulationRegister";
    if (set.startsWith("AccountingRegister_")) return "accountingRegister";
    if (set.startsWith("ChartOfAccounts_")) return "chartOfAccounts";
    if (set.startsWith("ChartOfCharacteristicTypes_")) return "chartOfCharacteristicTypes";
    return "other";
  };
  const props = (set: string) => ({
    entitySet: set.split("/")[0]!,
    class: docClass(set.split("/")[0]!),
    properties: [
      ...new Set([
        ...(set === "Document_СчетФактураВыданный" && store.ChartOfAccounts_Хозрасчетный
          ? ["Date", "ДатаВыставления"]
          : []),
        ...(store[set] ?? []).flatMap((r) => Object.keys(r)),
      ]),
    ].map((name) => ({
      name,
      ...(name === "Date" || name.startsWith("Дата") ? { type: "Edm.DateTime" } : {}),
    })),
  });
  const fromFile = new Map<string, FakeEntityMeta>();
  if (opts.metadataFile) {
    const raw = readFileSync(opts.metadataFile, "utf8");
    const cached = JSON.parse(raw) as {
      entities?: Array<{
        entitySet?: string;
        properties?: Array<{ name?: string; type?: string }>;
        navigations?: Array<{ name?: string; toType?: string; collection?: boolean }>;
      }>;
    };
    for (const e of cached.entities ?? []) {
      if (!e.entitySet) continue;
      fromFile.set(e.entitySet, {
        entitySet: e.entitySet,
        ...(typeof (e as { class?: unknown }).class === "string"
          ? { class: (e as { class: string }).class }
          : {}),
        properties: (e.properties ?? [])
          .filter((p) => typeof p.name === "string")
          .map((p) => ({ name: p.name as string, ...(p.type ? { type: p.type } : {}) })),
        navigations: (e.navigations ?? [])
          .filter((n) => typeof n.name === "string" && typeof n.toType === "string")
          .map((n) => ({
            name: n.name as string,
            toType: n.toType as string,
            collection: n.collection === true,
          })),
      });
    }
  }
  const entities = new Map<string, FakeEntityMeta>([
    ...fromFile,
    ...Object.keys(store)
      .map((s) => [s, props(s)] as [string, FakeEntityMeta])
      .filter(([s]) => !fromFile.has(s)),
    // Дефолт для баз РК без своего плана счетов в store (baseStore и его наследники):
    // российская база (ruStore) несёт ChartOfAccounts_Хозрасчетный — Типовой ей не публикуем,
    // иначе isKazakhstan всегда давал бы true и по подмене нельзя было бы отличить базы.
    ...(!fromFile.has("ChartOfAccounts_Типовой") &&
    !Object.keys(store).some((s) => s.startsWith("ChartOfAccounts_"))
      ? [["ChartOfAccounts_Типовой", { properties: [] }] as [string, FakeEntityMeta]]
      : []),
    ...Object.entries(opts.entities ?? {}),
  ]);
  vi.spyOn(conn, "getMetadata").mockResolvedValue({ entities } as never);
  // Bound-действия Post/Unpost идут сырым fetch (client.actionRaw → send), мимо мока request — эмулируем здесь:
  // переворачиваем Posted у строки и отвечаем 200, как провела бы 1С.
  const initialVersion = Buffer.alloc(8).toString("base64");
  function advance(row: Row) {
    const bytes = Buffer.from(String(row.DataVersion ?? initialVersion), "base64");
    if (bytes.length !== 8) return;
    bytes.writeBigUInt64BE(bytes.readBigUInt64BE() + 1n);
    row.DataVersion = bytes.toString("base64");
  }
  const rawSend = conn.client as unknown as {
    send: (url: string, init: RequestInit) => Promise<Response>;
  };
  const origSend = rawSend.send.bind(conn.client);
  vi.spyOn(rawSend, "send").mockImplementation(async (url: string, init?: RequestInit) => {
    const act = /([^/()]+)\(guid'([^']+)'\)\/(Post|Unpost)$/.exec(
      decodeURIComponent(String(url).split("?")[0]!),
    );
    if (!act) return origSend(url, init as RequestInit);
    const [, set, ref, actionName] = act;
    const row = (store[set!] ?? []).find(
      (r) =>
        String(r["Ref_Key"] ?? "")
          .replace(/[{}]/g, "")
          .toLowerCase() === ref!.toLowerCase(),
    );
    if (!row) return { ok: false, status: 404, text: async () => "" } as Response;
    advance(row);
    row["Posted"] = actionName === "Post";
    return { ok: true, status: 200, text: async () => "" } as Response;
  });
  const posts: Array<{ set: string; body: Row }> = [];
  const patches: Array<{ set: string; ref: string; body: Row }> = [];
  const gets: string[] = [];
  const sets: Array<{ method: string; path: string; body: Row }> = [];
  const actions: string[] = [];
  let failNext: ((set: string) => Error | undefined) | undefined;
  let failGet: ((path: string) => Error | undefined) | undefined;
  // В ответе и при последующем GET пустое значение составного типа Undefined — пустая строка.
  function storedFields(body: Row): Row {
    const saved = { ...body };
    for (const [key, value] of Object.entries(body)) {
      if (Array.isArray(value))
        saved[key] = value.map((v) => (v && typeof v === "object" ? storedFields(v) : v));
      else if (
        body[key + "_Type"] === "StandardODATA.Undefined" &&
        (value === null || value === "00000000-0000-0000-0000-000000000000")
      )
        saved[key] = "";
    }
    return saved;
  }
  let counter = 0;
  vi.spyOn(conn.client, "request").mockImplementation((async (path: string, method = "GET", body?: Row) => {
    const p = decodeURIComponent(path);
    const set = /^[^(?]+/.exec(p)![0];
    // Как 1С на 1cfresh (замер 10.12.2026): $filter из 75+ условий or — 500 «Превышение допустимой вложенности
    // операций», адрес длиннее ~8 КБ — 414 от веб-сервера. Ссылки списком читаются пачками (fetchByKeys).
    if (method === "GET") {
      if (path.length > 8000)
        throw new ODataError({ kind: "unknown", status: 414, message: "Неожиданный ответ OData (414)" });
      const where = new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("$filter") ?? "";
      // В БК КЗ это строка неограниченной длины. 1С отклоняет всё условие до отбора строк.
      if (
        (set === "Catalog_Номенклатура" || set === "Catalog_Контрагенты") &&
        /(?:^|[\s(])НаименованиеПолное\s+eq\s/i.test(where.replace(/'(?:[^']|'')*'/g, "''"))
      )
        throw new ODataError({
          kind: "server",
          status: 500,
          message:
            "Неверные параметры в операции сравнения. Нельзя сравнивать поля неограниченной длины и поля несовместимых типов. ( sourceAlias.НаименованиеПолное ) = ( &fc_param3 )",
        });
      if (where.split(" or ").length > 70)
        throw new ODataError({
          kind: "unknown",
          status: 500,
          message: "Ошибка 1С: Превышение допустимой вложенности операций",
        });
    }
    // Набор записей регистра по регистратору: AccountingRegister_X(Recorder=guid'…',Recorder_Type='…').
    const recorder = /\(Recorder=guid'([^']+)'/.exec(p)?.[1];
    // Запись набора записей регистра — как стандартный OData 1С (проверено на 1cfresh.kz 10.11.2026):
    //  • PUT не поддерживается: 405, код 19 «Использованный HTTP метод запрещен в данном контексте»;
    //  • POST в регистр создаёт набор (у документа без проводок набора нет: GET по ключу — 404), PATCH по ключу — заменяет;
    //  • коллекция RecordSet в JSON разбирается только с явным типом ("RecordSet@odata.type"), иначе 400 «код 4: RecordSet»;
    //  • субконто (ExtDimension…) в строках набора молча отбрасываются.
    const notAllowed = () =>
      new ODataError({
        kind: "unknown",
        status: 405,
        message: "Неожиданный ответ OData (405): Использованный HTTP метод запрещен в данном контексте",
      });
    if (recorder && method === "PUT") throw notAllowed();
    const setWrite =
      (recorder !== undefined && method === "PATCH") ||
      (method === "POST" && !p.includes("(") && body !== undefined && "RecordSet" in body);
    if (setWrite) {
      const err = failNext?.(`${set}/${method}`);
      if (err) throw err;
      if (opts.refuseSetMethods?.includes(method as "POST" | "PATCH")) throw notAllowed();
      if (body?.["RecordSet@odata.type"] !== `Collection(StandardODATA.${set}_RowType)`)
        throw new ODataError({
          kind: "bad_request",
          status: 400,
          message: "Некорректный запрос к 1С (400): RecordSet",
        });
      const owner = recorder ?? String(body?.["Recorder"]);
      sets.push({ method, path: p, body: body ?? {} });
      const rows = ((body?.["RecordSet"] as Row[] | undefined) ?? []).map((r) =>
        opts.keepSubconto
          ? { ...r }
          : Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("ExtDimension"))),
      );
      const ext = `${set}/RecordsWithExtDimensions`;
      store[ext] = [...(store[ext] ?? []).filter((r) => r["Recorder"] !== owner), ...rows];
      return {};
    }
    // Запись регистра сведений по составному ключу: InformationRegister_X(Объект='…',Тип='…',…) — как 1С
    // (проверено на тестовой базе 26.11.2026): GET/PATCH по ключу (нет записи — 404), POST в набор создаёт запись,
    // повторный POST с теми же измерениями — 400 «Запись с такими полями уже существует».
    if (set.startsWith("InformationRegister_") && !set.includes("/") && !recorder) {
      const keyText = /^[^(?]+\(([^)]*=[^)]*)\)/.exec(p)?.[1];
      const pairs = keyText
        ? [...keyText.matchAll(/([^,=\s]+)='([^']*)'/g)].map((m) => [m[1]!, m[2]!] as const)
        : [];
      const find = () => (store[set] ?? []).find((r) => pairs.every(([k, v]) => String(r[k] ?? "") === v));
      if (pairs.length && (method === "GET" || method === "PATCH")) {
        const row = find();
        if (!row) {
          gets.push(p);
          throw new ODataError({ kind: "not_found", status: 404, message: `${set} запись не найдена` });
        }
        if (method === "PATCH") {
          const err = failNext?.(`${set}/PATCH`);
          if (err) throw err;
          Object.assign(row, body);
          patches.push({ set, ref: keyText!, body: body ?? {} });
        } else gets.push(p);
        return { ...row };
      }
      if (method === "POST" && !pairs.length && body && !("RecordSet" in body)) {
        const err = failNext?.(`${set}/POST`);
        if (err) throw err;
        const dims = ["Объект", "Объект_Type", "Тип", "Вид", "Вид_Type"].filter((k) => k in body);
        if (dims.length && (store[set] ?? []).some((r) => dims.every((k) => r[k] === body[k])))
          throw new ODataError({
            kind: "bad_request",
            status: 400,
            message: "Некорректный запрос к OData (400): Запись с такими полями уже существует",
          });
        (store[set] ??= []).push({ ...body });
        posts.push({ set, body });
        return { ...body };
      }
    }
    const act = /\(guid'([^']+)'\)\/(Post|Unpost)/.exec(p);
    if (method === "POST" && act) {
      const err = failNext?.(`${set}/${act[2]!}`);
      if (err) throw err;
      actions.push(`${set}/${act[2]!}`);
      const row = (store[set] ?? []).find((r) => r["Ref_Key"] === act[1]);
      if (!row)
        throw new ODataError({ kind: "not_found", status: 404, message: `${set}(${act[1]}) не найден` });
      advance(row);
      row["Posted"] = act[2] === "Post";
      return {};
    }
    if (method === "POST") {
      const err = failNext?.(set);
      if (err) throw err;
      const ref = (body?.["Ref_Key"] as string) ?? id(900 + ++counter);
      if ((store[set] ?? []).some((row) => row.Ref_Key === ref))
        throw new ODataError({
          kind: "bad_request",
          status: 409,
          message: "Объект с таким Ref_Key уже существует",
        });
      const created: Row = { ...storedFields(body ?? {}), Ref_Key: ref };
      if (set.startsWith("Document_")) created["Number"] ??= String(++counter).padStart(11, "0");
      else created["Code"] ??= String(++counter).padStart(11, "0");
      // Для бумажного акта 1С заполняет дату подписания из Date вместе со временем.
      if (
        set === "Document_РеализацияТоваровУслуг" &&
        created.СпособВыпискиАктовВыполненныхРабот === "ВБумажномВиде" &&
        typeof created.Date === "string" &&
        (created.ДатаПодписанияГЗ == null ||
          created.ДатаПодписанияГЗ === created.Date.slice(0, 10) + "T00:00:00")
      )
        created.ДатаПодписанияГЗ = created.Date;
      // Публикуемый итог счёта 1С заполняет по строкам, даже когда в POST его нет.
      if (set === "Document_СчетНаОплатуПокупателю" && created.СуммаДокумента === undefined) {
        const lines = [created.Товары, created.Услуги].filter(Array.isArray).flat();
        if (lines.length && lines.every((r) => r.Сумма != null))
          created.СуммаДокумента =
            lines.reduce(
              (n, r) =>
                n +
                Math.round(Number(r.Сумма) * 100) +
                (created.СуммаВключаетНДС ? 0 : Math.round(Number(r.СуммаНДС ?? 0) * 100)),
              0,
            ) / 100;
      }
      created["DeletionMark"] ??= false;
      created["IsFolder"] ??= false;
      (store[set] ??= []).push(created);
      posts.push({ set, body: body ?? {} });
      return created;
    }
    if (method === "PATCH") {
      const ref = /\(guid'([^']+)'\)/.exec(p)?.[1];
      const row = (store[set] ?? []).find((r) => r["Ref_Key"] === ref);
      if (!ref || !row)
        throw new ODataError({ kind: "not_found", status: 404, message: `${set}(${ref}) не найден` });
      advance(row);
      Object.assign(row, storedFields(body ?? {}));
      patches.push({ set, ref, body: body ?? {} });
      return { ...row };
    }
    gets.push(p);
    const getErr = failGet?.(p);
    if (getErr) throw getErr;
    if (recorder) {
      const rows = (store[`${set}/RecordsWithExtDimensions`] ?? []).filter((r) => r["Recorder"] === recorder);
      if (!rows.length)
        throw new ODataError({
          kind: "not_found",
          status: 404,
          message: `${set}(Recorder=${recorder}) не найден`,
        });
      return { Recorder: recorder, RecordSet: rows.map((r) => ({ ...r })) };
    }
    // Срез последних регистра сведений: если набор среза не задан в store явно — считаем его по записям регистра
    // (Period ≤ даты среза, отбор Condition, по каждой валюте — последняя запись), как 1С.
    if (set.endsWith("/SliceLast") && !store[set]) {
      const at = /Period=datetime'([^']+)'/.exec(p)?.[1] ?? "9999-12-31T23:59:59";
      const cond = /Condition='((?:[^']|'')*)'/.exec(p)?.[1]?.replace(/''/g, "'");
      const latest = new Map<string, Row>();
      for (const r of store[set.replace(/\/SliceLast$/, "")] ?? []) {
        if (String(r["Period"]) > at || !matches(r, cond)) continue;
        const k = String(r["Валюта_Key"]);
        const prev = latest.get(k);
        if (!prev || String(prev["Period"]) < String(r["Period"])) latest.set(k, r);
      }
      return { value: [...latest.values()].map((r) => ({ ...r })) };
    }
    const key = /\(guid'([^']+)'\)/.exec(p)?.[1];
    if (key) {
      const row = (store[set] ?? []).find((r) => r["Ref_Key"] === key);
      if (!row) throw new ODataError({ kind: "not_found", status: 404, message: `${set}(${key}) не найден` });
      return { ...(/^(Document|Catalog)_/.test(set) ? { DataVersion: initialVersion } : {}), ...row };
    }
    const q = new URLSearchParams(p.slice(p.indexOf("?") + 1).replace(/\+/g, "%2B"));
    const all = (store[set] ?? []).filter((r) => matches(r, q.get("$filter") ?? undefined));
    const skip = Number(q.get("$skip") ?? 0);
    const top = Number(q.get("$top") ?? all.length);
    const sel = opts.honorSelect ? q.get("$select")?.split(",") : undefined;
    const page = all.slice(skip, skip + top);
    return {
      value: sel
        ? page.map((r) => Object.fromEntries(sel.filter((k) => k in r).map((k) => [k, r[k]])))
        : page,
    };
  }) as never);
  const tools = (
    createServer({
      db: () => conn,
      defaultName: "default",
      databases: () => [{ name: "default", isDefault: true }],
    } as never) as unknown as {
      _registeredTools: Record<string, { handler: (a: Row, e: Row) => Promise<CallToolResult> }>;
    }
  )._registeredTools;
  const call = (name: string, args: Row) => tools[name]!.handler({ database: "default", ...args }, {});
  return {
    conn,
    store,
    posts,
    patches,
    gets,
    sets,
    actions,
    call,
    quick: (args: Row) => call("write.sales.quick_invoice", args),
    failOn: (fn: typeof failNext) => (failNext = fn),
    failGetOn: (fn: typeof failGet) => (failGet = fn),
  };
}

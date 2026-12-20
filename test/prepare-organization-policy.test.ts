import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { decode, encode } from "@toon-format/toon";
import type { Connection } from "../src/context.js";
import { describeResource } from "../src/core/describe.js";
import { loadMetadata } from "../src/odata/metadata.js";
import type { ODataClient } from "../src/odata/client.js";
import { isOrganizationPolicySet, organizationPolicy } from "../src/core/prepare/organization-policy.js";
import { prepareRest } from "../src/core/prepare/rest.js";
import type { EntityMeta, MetaProperty } from "../src/types/odata.js";
import { baseStore, fake1C, id, ORG } from "./support/fake-1c.js";

/**
 * Учётная политика организации на дату в ответе prepare (rest.ts + новый модуль
 * organization-policy.ts). Все данные синтетические: GUID вида id(n), выдуманные
 * режимы и периоды. Реальных баз, дат и клиентов здесь нет.
 */

const TAX = "InformationRegister_УчетнаяПолитикаНалоговыйУчет";
const ACCOUNTING = "InformationRegister_УчетнаяПолитикаБухгалтерскийУчет";
const ORG_A = id(501);
const ORG_B = id(502);
const DAY = "2026-12-16";

type Row = Record<string, unknown>;

function metaFor(entitySet: string, fields: Array<[string, string]>): EntityMeta {
  const properties: MetaProperty[] = fields.map(([name, type]) => ({ name, type, nullable: true }));
  return {
    entitySet,
    properties,
    entityType: entitySet,
    class: "informationRegister",
    shortName: entitySet,
    keys: [],
    navigations: [],
  };
}

const TAX_META = metaFor(TAX, [
  ["Организация_Key", "Edm.Guid"],
  ["Period", "Edm.DateTime"],
  ["ОрганизацияЯвляетсяПлательщикомНДС", "Edm.Boolean"],
  ["РежимНалогообложения", "Edm.String"],
  ["НДСМетодОтнесенияВЗачет", "Edm.String"],
]);
const ACCOUNTING_META = metaFor(ACCOUNTING, [
  ["Организация_Key", "Edm.Guid"],
  ["Period", "Edm.DateTime"],
  ["ОпределятьДоходОтРеализацииПоКурсуАванса", "Edm.Boolean"],
]);

const taxRow = (changes: Row = {}): Row => ({
  Организация_Key: ORG_A,
  Period: "2026-01-05T00:00:00",
  ОрганизацияЯвляетсяПлательщикомНДС: true,
  РежимНалогообложения: "Общеустановленный",
  НДСМетодОтнесенияВЗачет: "Раздельный",
  ...changes,
});
const accountingRow = (changes: Row = {}): Row => ({
  Организация_Key: ORG_A,
  Period: "2026-01-05T00:00:00",
  ОпределятьДоходОтРеализацииПоКурсуАванса: false,
  ...changes,
});

function setupConn(metas: EntityMeta[], rows: Record<string, Row[]>, fail?: Set<string>) {
  const calls: string[] = [];
  const getCollection = vi.fn(async (path: string) => {
    calls.push(path);
    if (fail?.has(path.split("?")[0]!)) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { value: rows[path.split("?")[0]!] ?? [] };
  });
  const getMetadata = vi.fn(async () => ({ entities: new Map(metas.map((m) => [m.entitySet, m])) }));
  const conn = { client: { getCollection }, getMetadata } as unknown as Connection;
  return { conn, getCollection, getMetadata, calls };
}

const paramsOf = (call: string): URLSearchParams => new URL(call, "http://internal.invalid").searchParams;

describe("organizationPolicy: срез двух регистров", () => {
  it("берёт свежий срез своей организации на конец дня: две организации и временные срезы", async () => {
    const { conn, getCollection, calls } = setupConn([TAX_META, ACCOUNTING_META], {
      [TAX]: [
        taxRow({ Period: "2025-03-01T00:00:00", ОрганизацияЯвляетсяПлательщикомНДС: false }),
        taxRow(),
        // Будущий срез — не в счёт; чужая организация — не в счёт.
        taxRow({ Period: "2027-02-01T00:00:00", ОрганизацияЯвляетсяПлательщикомНДС: false }),
        taxRow({ Организация_Key: ORG_B, ОрганизацияЯвляетсяПлательщикомНДС: false }),
      ],
      [ACCOUNTING]: [accountingRow()],
    });
    const policy = await organizationPolicy(conn, { organization: ORG_A, date: DAY });
    expect(policy).toMatchObject({
      status: "found",
      needsChoice: false,
      organizationRef: ORG_A,
      date: DAY,
      vatPayer: true,
      taxRegime: "Общеустановленный",
      vatCreditMethod: "Раздельный",
      advanceRateIncome: false,
      asOf: { tax: "2026-01-05T00:00:00", accounting: "2026-01-05T00:00:00" },
      conflict: null,
    });
    expect(policy?.incomplete).toEqual([]);
    expect(policy?.note).toMatch(/не определяет ставку/);
    // Минимум запросов: ровно по одному на регистр, оба с точным фильтром и лимитом.
    expect(getCollection).toHaveBeenCalledTimes(2);
    expect(new Set(calls.map((c) => c.split("?")[0]))).toEqual(new Set([TAX, ACCOUNTING]));
    for (const call of calls) {
      const params = paramsOf(call);
      expect(params.get("$filter")).toContain(`Организация_Key eq guid'${ORG_A}'`);
      expect(params.get("$filter")).toContain(`Period le datetime'${DAY}T23:59:59'`);
      expect(params.get("$orderby")).toBe("Period desc");
      expect(params.get("$top")).toBe("3");
    }
    // TOON без потерь: штатный кодек возвращает то же значение.
    const raw = JSON.parse(JSON.stringify(policy));
    expect(
      isDeepStrictEqual(raw, decode(Buffer.from(encode(policy)).toString("utf8"), { strict: true })),
    ).toBe(true);
  });

  it("явный конфликт срезов одного периода: значений нет, needsChoice и текст конфликта", async () => {
    const { conn } = setupConn([TAX_META, ACCOUNTING_META], {
      [TAX]: [
        taxRow({ ОрганизацияЯвляетсяПлательщикомНДС: true }),
        taxRow({ ОрганизацияЯвляетсяПлательщикомНДС: false, НДСМетодОтнесенияВЗачет: "Пропорциональный" }),
      ],
      [ACCOUNTING]: [accountingRow()],
    });
    const policy = await organizationPolicy(conn, { organization: ORG_A, date: DAY });
    expect(policy).toMatchObject({
      status: "conflict",
      needsChoice: true,
      vatPayer: null,
      taxRegime: null,
      vatCreditMethod: null,
      advanceRateIncome: false,
      asOf: { tax: null, accounting: "2026-01-05T00:00:00" },
    });
    expect(policy?.conflict).toContain(TAX);
    expect(policy?.note).toContain("Конфликт срезов");
  });

  it("без доказанной организации или даты: запросов нет, блок опускается", async () => {
    const { conn, getCollection, getMetadata } = setupConn([TAX_META, ACCOUNTING_META], {
      [TAX]: [taxRow()],
      [ACCOUNTING]: [accountingRow()],
    });
    expect(await organizationPolicy(conn, { organization: undefined, date: DAY })).toBeUndefined();
    expect(await organizationPolicy(conn, { organization: ORG_A, date: undefined })).toBeUndefined();
    expect(
      await organizationPolicy(conn, { organization: "00000000-0000-0000-0000-000000000000", date: DAY }),
    ).toBeUndefined();
    expect(await organizationPolicy(conn, { organization: ORG_A, date: "16.12.2026" })).toBeUndefined();
    expect(getMetadata).not.toHaveBeenCalled();
    expect(getCollection).not.toHaveBeenCalled();
  });

  it("регистры не опубликованы: unavailable без запросов и ложных значений", async () => {
    const { conn, getCollection } = setupConn([], {});
    const policy = await organizationPolicy(conn, { organization: ORG_A, date: DAY });
    expect(policy).toMatchObject({ status: "unavailable", vatPayer: null, advanceRateIncome: null });
    expect(policy?.incomplete).toEqual(expect.arrayContaining([TAX, ACCOUNTING]));
    expect(getCollection).not.toHaveBeenCalled();
  });

  it("нет ключевых колонок у одного регистра: второй всё равно читается", async () => {
    const taxNoPeriod = metaFor(TAX, [
      ["Организация_Key", "Edm.Guid"],
      ["ОрганизацияЯвляетсяПлательщикомНДС", "Edm.Boolean"],
    ]);
    const { conn, getCollection } = setupConn([taxNoPeriod, ACCOUNTING_META], {
      [TAX]: [taxRow()],
      [ACCOUNTING]: [accountingRow()],
    });
    const policy = await organizationPolicy(conn, { organization: ORG_A, date: DAY });
    expect(policy).toMatchObject({ status: "found", vatPayer: null, advanceRateIncome: false });
    expect(policy?.incomplete).toEqual(expect.arrayContaining([expect.stringContaining(TAX)]));
    expect(getCollection).toHaveBeenCalledTimes(1);
  });

  it("отказ чтения (403): недоступная сторона — unavailable, вторая — как есть", async () => {
    const both = setupConn(
      [TAX_META, ACCOUNTING_META],
      { [TAX]: [taxRow()], [ACCOUNTING]: [accountingRow()] },
      new Set([TAX, ACCOUNTING]),
    );
    expect(await organizationPolicy(both.conn, { organization: ORG_A, date: DAY })).toMatchObject({
      status: "unavailable",
    });

    const taxDenied = setupConn(
      [TAX_META, ACCOUNTING_META],
      { [TAX]: [taxRow()], [ACCOUNTING]: [accountingRow()] },
      new Set([TAX]),
    );
    const partial = await organizationPolicy(taxDenied.conn, { organization: ORG_A, date: DAY });
    expect(partial).toMatchObject({ status: "found", vatPayer: null, advanceRateIncome: false });
    expect(partial?.incomplete).toEqual(expect.arrayContaining([expect.stringContaining("отклонено")]));
  });

  it("срезов нет и значения не того типа: none и null вместо выдумки", async () => {
    const empty = setupConn([TAX_META, ACCOUNTING_META], {});
    expect(await organizationPolicy(empty.conn, { organization: ORG_A, date: DAY })).toMatchObject({
      status: "none",
      vatPayer: null,
      taxRegime: null,
      vatCreditMethod: null,
      advanceRateIncome: null,
    });

    const odd = setupConn([TAX_META, ACCOUNTING_META], {
      [TAX]: [taxRow({ ОрганизацияЯвляетсяПлательщикомНДС: "да", РежимНалогообложения: 42 })],
      [ACCOUNTING]: [accountingRow()],
    });
    const policy = await organizationPolicy(odd.conn, { organization: ORG_A, date: DAY });
    expect(policy).toMatchObject({
      status: "found",
      vatPayer: null,
      taxRegime: null,
      vatCreditMethod: "Раздельный",
    });
    expect(policy?.incomplete).toEqual(
      expect.arrayContaining([
        expect.stringContaining("ОрганизацияЯвляетсяПлательщикомНДС"),
        expect.stringContaining("РежимНалогообложения"),
      ]),
    );
  });

  it("isOrganizationPolicySet: только документы", () => {
    expect(isOrganizationPolicySet("Document_ПоступлениеТоваровУслуг")).toBe(true);
    expect(isOrganizationPolicySet("Document_ПлатежноеПоручениеИсходящее")).toBe(true);
    expect(isOrganizationPolicySet("Catalog_Контрагенты")).toBe(false);
    expect(isOrganizationPolicySet(TAX)).toBe(false);
  });
});

// --- Интеграция: фактический ответ prepareRest ---

const purchases = "Document_ПоступлениеТоваровУслуг";
const base = {
  Ref_Key: "Guid",
  DataVersion: "String",
  Number: "String",
  Date: "DateTime",
  Posted: "Boolean",
  DeletionMark: "Boolean",
  Организация_Key: "Guid",
  ВалютаДокумента_Key: "Guid",
  Контрагент_Key: "Guid",
  ВидОперации: "String",
  СуммаДокумента: "Double",
};
const props = (obj: Record<string, string>) =>
  Object.entries(obj)
    .map(([k, t]) => '<Property Name="' + k + '" Type="Edm.' + t + '" Nullable="' + (k !== "Ref_Key") + '"/>')
    .join("");
const xml = () =>
  '<Edmx><DataServices><Schema Namespace="StandardODATA">' +
  '<EntityType Name="' +
  purchases +
  '"><Key><PropertyRef Name="Ref_Key"/></Key>' +
  props({ ...base, КурсВзаиморасчетов: "Double", СуммаВключаетНДС: "Boolean" }) +
  '<Property Name="Услуги" Type="Collection(StandardODATA.' +
  purchases +
  '_Услуги_RowType)"/>' +
  "</EntityType>" +
  '<ComplexType Name="' +
  purchases +
  '_Услуги_RowType">' +
  props({
    Ref_Key: "Guid",
    Номенклатура_Key: "Guid",
    Количество: "Double",
    Цена: "Double",
    Сумма: "Double",
  }) +
  "</ComplexType>" +
  '<EntityContainer><EntitySet Name="' +
  purchases +
  '" EntityType="StandardODATA.' +
  purchases +
  '"/></EntityContainer>' +
  "</Schema></DataServices></Edmx>";

async function setupPrepare(tax: Row[], accounting: Row[]) {
  const s = baseStore();
  s[purchases] = [];
  s[TAX] = tax;
  s[ACCOUNTING] = accounting;
  const f = fake1C({ store: s, readOnly: true, honorSelect: true });
  const live = await loadMetadata({ getText: async () => xml() } as unknown as ODataClient);
  const meta = await f.conn.getMetadata();
  meta.entities.set(purchases, live.entities.get(purchases)!);
  vi.mocked(f.conn.getMetadata).mockResolvedValue(meta);
  await describeResource("purchases", f.conn);
  return f;
}

describe("prepareRest: organizationPolicy рядом с историей", () => {
  it("документ с доказанной организацией: блок в ответе, TOON без потерь, в writeWith его нет", async () => {
    const f = await setupPrepare(
      [
        {
          Организация_Key: ORG,
          Period: "2026-01-05T00:00:00",
          ОрганизацияЯвляетсяПлательщикомНДС: true,
          РежимНалогообложения: "Общеустановленный",
          НДСМетодОтнесенияВЗачет: "Раздельный",
        },
      ],
      [
        {
          Организация_Key: ORG,
          Period: "2026-01-05T00:00:00",
          ОпределятьДоходОтРеализацииПоКурсуАванса: false,
        },
      ],
    );
    const result = (await prepareRest(f.conn, {
      target: "purchases",
      organization: ORG,
      date: "2026-12-16",
      draft: {},
    })) as unknown as Record<string, unknown>;
    const policy = result.organizationPolicy as Record<string, unknown>;
    expect(policy).toMatchObject({
      status: "found",
      needsChoice: false,
      organizationRef: ORG,
      date: "2026-12-16",
      vatPayer: true,
      taxRegime: "Общеустановленный",
      vatCreditMethod: "Раздельный",
      advanceRateIncome: false,
    });
    expect(String(policy.note)).toMatch(/не определяет ставку/);
    const raw = JSON.parse(JSON.stringify(policy));
    expect(
      isDeepStrictEqual(raw, decode(Buffer.from(encode(policy)).toString("utf8"), { strict: true })),
    ).toBe(true);
    // Справка не утекает в команду записи.
    expect(JSON.stringify(result.writeWith ?? {})).not.toContain("organizationPolicy");
    expect(JSON.stringify(result.writeWith ?? {})).not.toContain("УчетнаяПолитика");
    // Регистры читались точным фильтром, дублей запросов нет.
    const policyGets = f.gets.filter((p) => p.includes("УчетнаяПолитика"));
    expect(policyGets).toHaveLength(2);
    for (const p of policyGets) {
      const params = new URL(p, "http://internal.invalid").searchParams;
      expect(params.get("$filter")).toContain(`Организация_Key eq guid'${ORG}'`);
      expect(params.get("$filter")).toContain("Period le datetime'2026-12-16T23:59:59'");
    }
    // Только чтение: записи в 1С нет.
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
  });

  it("дата раньше срезов: честный none без значений", async () => {
    const f = await setupPrepare(
      [
        {
          Организация_Key: ORG,
          Period: "2026-01-05T00:00:00",
          ОрганизацияЯвляетсяПлательщикомНДС: true,
          РежимНалогообложения: "Общеустановленный",
          НДСМетодОтнесенияВЗачет: "Раздельный",
        },
      ],
      [],
    );
    const result = (await prepareRest(f.conn, {
      target: "purchases",
      organization: ORG,
      date: "2025-01-10",
      draft: {},
    })) as unknown as Record<string, unknown>;
    expect(result.organizationPolicy).toMatchObject({
      status: "none",
      vatPayer: null,
      advanceRateIncome: null,
    });
  });

  it("выбор каталога: запросов к регистрам нет и блока нет", async () => {
    const f = await setupPrepare([], []);
    const result = (await prepareRest(f.conn, { target: "counterparties", draft: {} })) as unknown as Record<
      string,
      unknown
    >;
    expect(result).not.toHaveProperty("organizationPolicy");
    expect(f.gets.filter((p) => p.includes("УчетнаяПолитика"))).toEqual([]);
  });
});

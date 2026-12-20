/* eslint-disable @typescript-eslint/no-explicit-any -- разбор строк payload в тестах */
import { describe, expect, it } from "vitest";
import { CONTRACT, KZT, fake1C, id } from "./support/fake-1c.js";
import { USD, usdStore } from "./support/usd-store.js";
import { InputError } from "../src/errors.js";
import { fillSettlementRates } from "../src/tools/settlement-rate.js";

/**
 * Правило «KZT→KZT — 1/1» для строк с подтверждёнными валютами:
 * недостающее доводится до 1/1 и равной суммы расчётов, неверная кратность при явно
 * заданном курсе чинится, устаревший курс из истории блокируется до записи.
 * KZT не присваивается неизвестному, обмену валют, недоступному/удалённому договору,
 * чужой валюте в строке и пустой служебной строке. Синтетика, без привязок к реальным данным.
 */

const PP = "Document_ПлатежноеПоручениеИсходящее";
const KZT_CONTRACT = id(90);
const NO_CUR_CONTRACT = id(91);
const DELETED_CONTRACT = id(92);
const BROKEN_CONTRACT = id(93);

function setup() {
  const store = usdStore();
  store["Catalog_ДоговорыКонтрагентов"]!.push(
    { Ref_Key: KZT_CONTRACT, Description: "тенговый", ВалютаВзаиморасчетов_Key: KZT },
    { Ref_Key: NO_CUR_CONTRACT, Description: "без валюты" },
    {
      Ref_Key: DELETED_CONTRACT,
      Description: "удалённый",
      ВалютаВзаиморасчетов_Key: KZT,
      DeletionMark: true,
    },
  );
  const f = fake1C({ store });
  const p = (name: string, type = "Edm.String") => ({ name, type });
  const em = {
    entitySet: PP,
    properties: [
      p("Date"),
      p("ВалютаДокумента_Key"),
      p("ВидОперации"),
      p("РасшифровкаПлатежа", `Collection(StandardODATA.${PP}_РасшифровкаПлатежа_RowType)`),
    ],
  };
  const rowMeta = {
    properties: [
      p("ДоговорКонтрагента_Key"),
      p("ВалютаВзаиморасчетов_Key"),
      p("СуммаПлатежа", "Edm.Double"),
      p("КурсВзаиморасчетов", "Edm.Double"),
      p("КратностьВзаиморасчетов"),
      p("СуммаВзаиморасчетов", "Edm.Double"),
    ],
    navigations: [
      { name: "ДоговорКонтрагента", toType: "StandardODATA.Catalog_ДоговорыКонтрагентов", collection: false },
    ],
  };
  return { f, em, rowMeta };
}

async function fill(
  docCur: string,
  rows: Array<Record<string, unknown>>,
  opts: { date?: string; operation?: string; rateType?: string; failReads?: boolean } = {},
) {
  const { f, em, rowMeta } = setup();
  if (opts.failReads) f.failGetOn(() => new Error("база недоступна"));
  const meta = await f.conn.getMetadata();
  const rm =
    opts.rateType && opts.rateType !== "Edm.Double"
      ? {
          ...rowMeta,
          properties: rowMeta.properties.map((c) =>
            c.name === "КурсВзаиморасчетов" ? { ...c, type: opts.rateType } : c,
          ),
        }
      : rowMeta;
  (meta.entities as Map<string, unknown>).set(`${PP}_РасшифровкаПлатежа`, rm);
  return fillSettlementRates(f.conn, em as any, {
    Date: `${opts.date ?? "2026-10-07"}T00:00:00`,
    ...(opts.operation ? { ВидОперации: opts.operation } : {}),
    ВалютаДокумента_Key: docCur,
    РасшифровкаПлатежа: rows,
  });
}

const line = (r: { payload: Record<string, unknown> }, n = 0) => (r.payload as any).РасшифровкаПлатежа[n];

describe("KZT→KZT 1/1: явный курс и пропуски", () => {
  it("чинит числовую кратность 0 при явно заданном курсе и добивает отсутствующую сумму", async () => {
    const r = await fill(KZT, [
      {
        ДоговорКонтрагента_Key: KZT_CONTRACT,
        СуммаПлатежа: 20880,
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: 0,
      },
    ]);
    expect(line(r)).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 20880,
    });
    expect(r.notes.join(" ")).toMatch(/КратностьВзаиморасчетов исправлена на 1/);
  });

  it("чинит строковую кратность 10 при явно заданном курсе", async () => {
    const r = await fill(KZT, [
      {
        ДоговорКонтрагента_Key: KZT_CONTRACT,
        СуммаПлатежа: 100,
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: "10",
        СуммаВзаиморасчетов: 100,
      },
    ]);
    expect(line(r)).toMatchObject({ КурсВзаиморасчетов: 1, КратностьВзаиморасчетов: "1" });
  });

  it("блокирует устаревший курс из истории при подтверждённой паре KZT→KZT", async () => {
    const err = await fill(KZT, [
      { ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 20880, КурсВзаиморасчетов: 500 },
    ]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InputError);
    expect(String((err as Error)?.message)).toMatch(/строка 1/);
    expect(String((err as Error)?.message)).toMatch(/KZT→KZT/);
    expect(String((err as Error)?.message)).toMatch(/на 1/);
  });

  it("явный курс 1 с нулевой суммой оставляет на проверку ниже (не затирает, не падает)", async () => {
    const r = await fill(KZT, [
      {
        ДоговорКонтрагента_Key: KZT_CONTRACT,
        СуммаПлатежа: 10000,
        СуммаВзаиморасчетов: 0,
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: "1",
      },
    ]);
    expect(line(r)).toMatchObject({
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 0,
    });
  });

  it("явный валютный курс не трогает даже при расхождении с историей", async () => {
    const r = await fill(USD, [
      {
        ДоговорКонтрагента_Key: CONTRACT,
        СуммаПлатежа: 1000,
        КурсВзаиморасчетов: 470,
        КратностьВзаиморасчетов: "1",
      },
    ]);
    expect(line(r)).toMatchObject({ КурсВзаиморасчетов: 470, КратностьВзаиморасчетов: "1" });
    expect(r.notes).toEqual([]);
  });

  it("чужую валюту в строке не перезаписывает тенгой", async () => {
    const r = await fill(KZT, [
      {
        ДоговорКонтрагента_Key: KZT_CONTRACT,
        ВалютаВзаиморасчетов_Key: USD,
        СуммаПлатежа: 100,
        КурсВзаиморасчетов: 1,
        КратностьВзаиморасчетов: "1",
      },
    ]);
    expect(line(r).КурсВзаиморасчетов).toBe(1);
    expect(r.notes.join(" ")).toMatch(/расходится с валютой договора/);
  });

  it("не подставляет KZT недоступному договору", async () => {
    const r = await fill(KZT, [{ ДоговорКонтрагента_Key: BROKEN_CONTRACT, СуммаПлатежа: 500 }]);
    expect(line(r).КурсВзаиморасчетов).toBeUndefined();
    expect(r.notes.join(" ")).toMatch(/договор контрагента недоступен/);
  });

  it("не подставляет KZT удалённому договору", async () => {
    const r = await fill(KZT, [{ ДоговорКонтрагента_Key: DELETED_CONTRACT, СуммаПлатежа: 500 }]);
    expect(line(r).КурсВзаиморасчетов).toBeUndefined();
    expect(r.notes.join(" ")).toMatch(/договор контрагента недоступен/);
  });

  it("не подставляет KZT при операции обмена валюты", async () => {
    const r = await fill(KZT, [{ ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 500 }], {
      operation: "ПриобретениеИностраннойВалюты",
    });
    expect(line(r).КурсВзаиморасчетов).toBeUndefined();
    expect(r.notes.join(" ")).toMatch(/обмена валюты/);
  });

  it("не трогает пустые служебные строки без суммы", async () => {
    const empty = { СуммаПлатежа: 0 };
    const withContract = { ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 0 };
    const r = await fill(KZT, [empty, withContract]);
    expect(line(r, 0)).toEqual(empty);
    expect(line(r, 1)).toEqual(withContract);
  });

  it("явную строку не трогает при недоступной базе", async () => {
    const row = {
      ДоговорКонтрагента_Key: CONTRACT,
      СуммаПлатежа: 1000,
      КурсВзаиморасчетов: 470,
      КратностьВзаиморасчетов: "1",
    };
    const r = await fill(USD, [row], { failReads: true });
    expect(line(r)).toEqual(row);
  });

  it("пишет курс строкой, если в метаданных колонка строковая", async () => {
    const r = await fill(KZT, [{ ДоговорКонтрагента_Key: KZT_CONTRACT, СуммаПлатежа: 100 }], {
      rateType: "Edm.String",
    });
    expect(line(r)).toMatchObject({
      КурсВзаиморасчетов: "1",
      КратностьВзаиморасчетов: "1",
      СуммаВзаиморасчетов: 100,
    });
  });
});

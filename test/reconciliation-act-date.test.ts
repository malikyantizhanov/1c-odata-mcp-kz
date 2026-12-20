import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { BIN, BUYER, CONTRACT, ORG, baseStore, fake1C, id, type Row, type Store } from "./support/fake-1c.js";

/**
 * Дата документа акта сверки: предпросмотр всегда показывает точную согласуемую дату акта
 * (включая умолчание), отдельно от периода сверки; confirm возвращает в act.date дату реально
 * созданного документа, идентичную предпросмотру, включая смену дня. Только абсолютные даты.
 */

const TOOL = "write.counterparty.quick_reconciliation";
const T_CP = id(500);
const T_CONTRACT = id(501);
const A1210 = id(510);
const A6010 = id(512);
const A1030 = id(513);
const SALE = id(520);
const PAY = id(521);
const cpType = "StandardODATA.Catalog_Контрагенты";
const contractType = "StandardODATA.Catalog_ДоговорыКонтрагентов";

function store(): Store {
  const s = baseStore();
  const both = [{ ExtDimensionType_Key: T_CP }, { ExtDimensionType_Key: T_CONTRACT }];
  const rec = (r: Row): Row => ({ Организация_Key: ORG, Active: true, ...r });
  return {
    ...s,
    ChartOfCharacteristicTypes_ВидыСубконтоТиповые: [
      { Ref_Key: T_CP, PredefinedDataName: "Контрагенты" },
      { Ref_Key: T_CONTRACT, PredefinedDataName: "Договоры" },
    ],
    ChartOfAccounts_Типовой: [
      { Ref_Key: A1210, Code: "1210", ExtDimensionTypes: both },
      { Ref_Key: A6010, Code: "6010", ExtDimensionTypes: [] },
      { Ref_Key: A1030, Code: "1030", ExtDimensionTypes: [] },
    ],
    "AccountingRegister_Типовой/RecordsWithExtDimensions": [
      rec({
        Period: "2026-10-05T10:00:00",
        Recorder: SALE,
        Recorder_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
        AccountDr_Key: A1210,
        ExtDimensionDr1: BUYER,
        ExtDimensionDr1_Type: cpType,
        ExtDimensionDr2: CONTRACT,
        ExtDimensionDr2_Type: contractType,
        AccountCr_Key: A6010,
        Сумма: 1000,
      }),
      rec({
        Period: "2026-10-07T09:00:00",
        Recorder: PAY,
        Recorder_Type: "StandardODATA.Document_ПлатежноеПоручениеВходящее",
        AccountDr_Key: A1030,
        AccountCr_Key: A1210,
        ExtDimensionCr1: BUYER,
        ExtDimensionCr1_Type: cpType,
        ExtDimensionCr2: CONTRACT,
        ExtDimensionCr2_Type: contractType,
        Сумма: 400,
      }),
    ],
    "AccountingRegister_Типовой/Balance": [
      {
        Account_Key: A1210,
        ExtDimension1: BUYER,
        ExtDimension1_Type: cpType,
        ExtDimension2: CONTRACT,
        ExtDimension2_Type: contractType,
        Организация_Key: ORG,
        СуммаBalance: 250,
      },
    ],
    Document_РеализацияТоваровУслуг: [{ Ref_Key: SALE, Number: "00000000019", Date: "2026-10-05T10:00:00" }],
    Document_ПлатежноеПоручениеВходящее: [
      { Ref_Key: PAY, Number: "00000000007", Date: "2026-10-07T09:00:00" },
    ],
    Document_АктСверкиВзаиморасчетов: [],
  };
}

/**
 * operationId с зашитым моментом предпросмотра: withPreviewClock замораживает часы на нём,
 * поэтому дата по умолчанию детерминирована. 2026-10-09T19:00:00Z — это уже 2026-10-10
 * по Алматы (смена дня относительно UTC).
 */
function fixedOperationId(iso: string): string {
  const secs = Math.floor(Date.parse(iso) / 1000)
    .toString(16)
    .padStart(8, "0");
  const base = randomUUID();
  return `${secs}${base.slice(8, 14)}8${base.slice(15)}`;
}

describe("дата документа акта сверки — предпросмотр и квитанция", () => {
  it("без явной даты: предпросмотр показывает дату акта по умолчанию, отдельно от периода", async () => {
    const f = fake1C({ store: store() });
    const operationId = fixedOperationId("2026-10-09T19:00:00Z");
    const preview = (
      await f.call(TOOL, {
        counterparty: BIN,
        contract: "б/н",
        from: "2026-10-01",
        to: "2026-10-09",
        operationId,
      })
    ).structuredContent!;
    // Дата акта (Алматы уже 10.10) отличается от конца периода сверки (09.10).
    expect(preview).toMatchObject({
      ready: true,
      date: "2026-10-10",
      period: { from: "2026-10-01", to: "2026-10-09" },
    });
    // Шапка и строки чисел и Дт/Кт неизменны.
    expect(preview).toMatchObject({
      opening: 250,
      closing: 850,
      rows: [
        { date: "2026-10-05", debit: 1000, credit: 0 },
        { date: "2026-10-07", debit: 0, credit: 400 },
      ],
    });
  });

  it("без явной даты: confirm пишет и возвращает ту же дату из реально созданного акта", async () => {
    const f = fake1C({ store: store() });
    const operationId = fixedOperationId("2026-10-09T19:00:00Z");
    const args = {
      counterparty: BIN,
      contract: "б/н",
      from: "2026-10-01",
      to: "2026-10-09",
      operationId,
    };
    const preview = (await f.call(TOOL, args)).structuredContent!;
    expect(preview.date).toBe("2026-10-10");

    const done = (await f.call(TOOL, { ...args, confirm: true, operationId })).structuredContent!;
    expect(done).toMatchObject({ created: true });
    // В 1С ушёл Date предпросмотра (тот же замороженный день).
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject({
      Date: expect.stringMatching(/^2026-10-10T/),
    });
    // Квитанция подтверждает дату из созданного документа, а не генерирует заново.
    expect(done.act).toMatchObject({ date: "2026-10-10", posted: false });
    const stored = f.store.Document_АктСверкиВзаиморасчетов!.find(
      (r) => r.Ref_Key === (done.act as Row).ref,
    )!;
    expect(String(stored.Date).slice(0, 10)).toBe("2026-10-10");

    // Повтор confirm — та же дата из того же документа, второй записи нет.
    const again = (await f.call(TOOL, { ...args, confirm: true, operationId })).structuredContent!;
    expect(again).toMatchObject({
      created: true,
      replayed: true,
      act: { date: "2026-10-10" },
    });
    expect(f.posts).toHaveLength(1);
  });

  it("с явной датой: предпросмотр, запись и квитанция несут именно её", async () => {
    const f = fake1C({ store: store() });
    const args = {
      counterparty: BUYER,
      contract: CONTRACT,
      from: "2026-10-01",
      to: "2026-10-09",
      date: "2026-10-20",
    };
    const preview = (await f.call(TOOL, args)).structuredContent!;
    expect(preview).toMatchObject({
      ready: true,
      date: "2026-10-20",
      period: { from: "2026-10-01", to: "2026-10-09" },
    });

    const done = (
      await f.call(TOOL, {
        ...args,
        confirm: true,
        operationId: preview.operationId as string,
      })
    ).structuredContent!;
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]!.body).toMatchObject({
      Date: expect.stringMatching(/^2026-10-20T/),
      ДатаНачала: "2026-10-01T00:00:00",
      ДатаОкончания: "2026-10-09T00:00:00",
    });
    expect(done.act).toMatchObject({ date: "2026-10-20", posted: false });
  });
});

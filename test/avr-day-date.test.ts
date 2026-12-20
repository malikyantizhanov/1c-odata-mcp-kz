/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it, vi } from "vitest";
import { dayDate, docDate } from "../src/odata/kz-time.js";
import { verifyCreated, WriteReview } from "../src/odata/write-verification.js";
import {
  BANK_ACC,
  BUYER,
  CONTRACT,
  KZT,
  ORG,
  SERVICE,
  VAT16,
  baseStore,
  fake1C,
  id,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * write.avr.create_draft: 1С хранит Date ЭАВР только как день.
 *
 * Реальный сбой: day-only ввод («2026-..-..» или «сегодня») docDate превращал в
 * «деньTтекущее-время-Алматы» (…T03:34:19). 1С отбрасывала время (…T00:00:00 той же
 * даты), а строгая сверка создания видела чужое время и отвечала creation_conflict
 * «По назначенной ссылке найден объект с другими реквизитами...» → на REST confirm
 * это outcome_unknown при единственном верном документе по plannedId.
 *
 * Фикс — на подготовке: Date ЭАВР всегда «деньT00:00:00» (dayDate), как 1С и вернёт.
 * Сверка не ослаблена: тот же день проходит по существующей ветке «отправлена полночь»,
 * другой день / чужое время где поддерживается / чужая ссылка / копейки / чужие услуги
 * остаются ошибкой. Всё на синтетике (fake1C, вымышленные записи), без сети.
 */

const AVR = "Document_ЭлектронныйАктВыполненныхРабот";
const SALE = "Document_РеализацияТоваровУслуг";
const SALE_REF = id(81);

const sc = (r: any) => r.structuredContent as Record<string, any>;
const postsOf = (f: ReturnType<typeof fake1C>, set: string) =>
  f.posts.filter((p) => p.set === set).map((p) => p.body as Record<string, any>);

// Фиксированное «сейчас»: 10:20:30 UTC = 15:20:30 Алматы. Детерминированно, без привязки к дате.
const FIXED_NOW = new Date(Date.UTC(2026, 9, 8, 10, 20, 30));

const saleRow = (o: Row = {}): Row => ({
  Ref_Key: SALE_REF,
  Number: "00000000016",
  Date: "2026-10-08T10:00:00",
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CONTRACT,
  БанковскийСчетОрганизации_Key: BANK_ACC,
  ВалютаДокумента_Key: KZT,
  СуммаВключаетНДС: false,
  СуммаДокумента: 203000,
  Товары: [],
  Услуги: [
    {
      LineNumber: "1",
      Номенклатура_Key: SERVICE,
      Содержание: "",
      Количество: 1,
      Цена: 100000,
      Сумма: 100000,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: 16000,
    },
    {
      LineNumber: "2",
      Номенклатура_Key: SERVICE,
      Содержание: "",
      Количество: 2,
      Цена: 50000,
      Сумма: 100000,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: 16000,
    },
    {
      LineNumber: "3",
      Номенклатура_Key: SERVICE,
      Содержание: "",
      Количество: 0.5,
      Цена: 6000,
      Сумма: 3000,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: 480,
    },
  ],
  ...o,
});

function avrFixture(): ReturnType<typeof fake1C> {
  return fake1C({
    store: {
      ...baseStore(),
      [SALE]: [saleRow()],
      [AVR]: [],
    },
  });
}

// ---------------------------------------------------------------------------
// Корень: day-only ввод получал время, 1С его отбрасывала, сверка падала
// ---------------------------------------------------------------------------

describe("dayDate: день без времени для документов day-only", () => {
  it("docDate day-only вводу дописывает время Алматы — так ЭАВР уходил с T03:34:19", () => {
    expect(docDate("2026-10-08", FIXED_NOW)).toBe("2026-10-08T15:20:30");
  });

  it("dayDate возвращает полночь того же дня при любом вводе", () => {
    expect(dayDate("2026-10-08", FIXED_NOW)).toBe("2026-10-08T00:00:00");
    expect(dayDate("2026-10-08T03:34:19", FIXED_NOW)).toBe("2026-10-08T00:00:00");
    expect(dayDate(undefined, FIXED_NOW)).toBe("2026-10-08T00:00:00");
    expect(dayDate("не дата", FIXED_NOW)).toBe("не дата");
  });
});

const REF = id(161);
const ORG2 = id(171);
const CP2 = id(172);
const VAT2 = id(173);

const avrLines = (): Row[] => [
  {
    LineNumber: 1,
    УслугаНаименование: "Услуга один",
    ЕдиницаИзмеренияНаименование: "услуга",
    ЕдиницаИзмеренияКод: "796",
    Количество: 1,
    Цена: 100000,
    СтоимостьБезУчетаКосвенныхНалогов: 100000,
    РазмерОборота: 100000,
    СтавкаНДС_Key: VAT2,
    СуммаНДС: 16000,
    СтоимостьСУчетомКосвенныхНалогов: 116000,
  },
  {
    LineNumber: 2,
    УслугаНаименование: "Услуга два",
    ЕдиницаИзмеренияНаименование: "услуга",
    ЕдиницаИзмеренияКод: "796",
    Количество: 2,
    Цена: 50000,
    СтоимостьБезУчетаКосвенныхНалогов: 100000,
    РазмерОборота: 100000,
    СтавкаНДС_Key: VAT2,
    СуммаНДС: 16000,
    СтоимостьСУчетомКосвенныхНалогов: 116000,
  },
  {
    LineNumber: 3,
    УслугаНаименование: "Услуга три",
    ЕдиницаИзмеренияНаименование: "услуга",
    ЕдиницаИзмеренияКод: "796",
    Количество: 0.5,
    Цена: 6000,
    СтоимостьБезУчетаКосвенныхНалогов: 3000,
    РазмерОборота: 3000,
    СтавкаНДС_Key: VAT2,
    СуммаНДС: 480,
    СтоимостьСУчетомКосвенныхНалогов: 3480,
  },
];

const avrCommand = (date: string): Row => ({
  Date: date,
  Организация_Key: ORG2,
  Направление: "Исходящий",
  ТипАВР: "Первичный",
  ДокументОснование: SALE_REF,
  ДокументОснование_Type: "StandardODATA.Document_РеализацияТоваровУслуг",
  Контрагент: CP2,
  Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
  ДатаВыполненияРабот: "2026-10-08T00:00:00",
  БезДоговора: false,
  ИтогоСтоимостьБезУчетаКосвенныхНалогов: 203000,
  ИтогоСуммаНДС: 32480,
  ИтогоСтоимостьСУчетомКосвенныхНалогов: 235480,
  ИтогоРазмерОборота: 203000,
  Услуги: avrLines(),
});

/** Как 1С хранит отправленное: те же реквизиты, Date — полночь, Number — пустая строка. */
const storedBy1C = (command: Row, date: string): Row => ({
  ...command,
  Ref_Key: REF,
  Number: "",
  Date: date,
});

describe("корень сбоя: отправлено время, 1С вернула полночь того же дня", () => {
  it("время в команде против полуночи в 1С — creation_conflict с текстом прода", () => {
    const command = avrCommand("2026-10-08T03:34:19");
    expect(() => verifyCreated(AVR, REF, command, storedBy1C(command, "2026-10-08T00:00:00"))).toThrow(
      expect.objectContaining({
        report: expect.objectContaining({
          outcome: "creation_conflict",
          differingFields: ["Date"],
          problem:
            "По назначенной ссылке найден объект с другими реквизитами. Зависимые записи остановлены. Сверьте объект в 1С.",
        }),
      }),
    );
  });

  it("полночь в команде против полуночи в 1С — сверка проходит, пустой Number не ошибка", () => {
    const command = avrCommand("2026-10-08T00:00:00");
    const check = verifyCreated(AVR, REF, command, storedBy1C(command, "2026-10-08T00:00:00"));
    expect(check.ok).toBe(true);
    expect(check.compared).toContain("Date");
  });
});

describe("строгая проверка ЭАВР не ослаблена", () => {
  const command = avrCommand("2026-10-08T00:00:00");
  const good = () => storedBy1C(command, "2026-10-08T00:00:00");

  it("другой календарный день — ошибка", () => {
    expect(() => verifyCreated(AVR, REF, command, good()).ok).not.toThrow();
    expect(() => verifyCreated(AVR, REF, command, storedBy1C(command, "2026-10-09T00:00:00"))).toThrow(
      expect.objectContaining({
        report: expect.objectContaining({ differingFields: expect.arrayContaining(["Date"]) }),
      }),
    );
  });

  it("другая ссылка — ошибка", () => {
    expect(() => verifyCreated(AVR, REF, command, { ...good(), Ref_Key: id(162) })).toThrow(
      expect.objectContaining({
        report: expect.objectContaining({ differingFields: expect.arrayContaining(["Ref_Key"]) }),
      }),
    );
  });

  it("копейки в итогах — ошибка", () => {
    expect(() => verifyCreated(AVR, REF, command, { ...good(), ИтогоСуммаНДС: 32480.01 })).toThrow(
      WriteReview,
    );
  });

  it("изменённая услуга — ошибка с путём строки", () => {
    const changed = good();
    changed["Услуги"] = avrLines().map((r, i) => (i === 1 ? { ...r, Количество: 3 } : r));
    expect(() => verifyCreated(AVR, REF, command, changed)).toThrow(
      expect.objectContaining({
        report: expect.objectContaining({
          differingFields: expect.arrayContaining(["Услуги[2].Количество"]),
        }),
      }),
    );
  });

  it("время там, где оно поддерживается, по-прежнему строгое", () => {
    const other = "Document_РеализацияТоваровУслуг";
    const cmd = { Date: "2026-10-08T10:00:00", СуммаДокумента: 100 };
    expect(() =>
      verifyCreated(other, REF, cmd, { ...cmd, Ref_Key: REF, Date: "2026-10-08T00:00:00" }),
    ).toThrow(
      expect.objectContaining({
        report: expect.objectContaining({ differingFields: expect.arrayContaining(["Date"]) }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Подготовка: карточка ЭАВР уже содержит полночь, confirm — один POST
// ---------------------------------------------------------------------------

/** Добавляет в мок $metadata тип Posted=Edm.Boolean и все ключи тела для набора set. */
async function withPostedInMetadata(f: ReturnType<typeof fake1C>, set: string, keys: string[]) {
  const meta = (await f.conn.getMetadata()) as unknown as {
    entities: Map<string, any>;
  };
  const entities = new Map(meta.entities);
  entities.set(set, {
    entitySet: set,
    properties: keys.map((name) => (name === "Posted" ? { name, type: "Edm.Boolean" } : { name })),
  });
  vi.mocked(f.conn.getMetadata).mockResolvedValue({ entities } as never);
}

describe("write.avr.create_draft: Date — день, confirm — один POST без повторной записи", () => {
  it("day-only ввод даёт полночь в карточке; confirm пишет один черновик и сверяется", async () => {
    const f = avrFixture();
    const pre = sc(await f.call("write.avr.create_draft", { basisRef: SALE_REF, date: "2026-10-08" }));
    expect(pre["payload"]).toMatchObject({ Date: "2026-10-08T00:00:00" });
    expect(JSON.stringify(pre)).toContain("хранит только день");

    await withPostedInMetadata(f, AVR, [...Object.keys(pre["payload"] as Record<string, unknown>), "Posted"]);
    const preview = sc(await f.call("write.avr.create_draft", { basisRef: SALE_REF, date: "2026-10-08" }));
    expect(preview["payload"]).toMatchObject({ Date: "2026-10-08T00:00:00", Posted: false });

    const done = sc(
      await f.call("write.avr.create_draft", {
        basisRef: SALE_REF,
        date: "2026-10-08",
        confirm: true,
        operationId: preview["operationId"],
      }),
    );
    expect(done.isError).toBeFalsy();
    expect(postsOf(f, AVR)).toHaveLength(1);
    expect(postsOf(f, AVR)[0]).toMatchObject({ Date: "2026-10-08T00:00:00", Posted: false });
    const stored = f.store[AVR]![0]!;
    expect(stored).toMatchObject({ Date: "2026-10-08T00:00:00", Posted: false });
    expect(done).toMatchObject({ posted: false });
    expect(f.actions).toEqual([]);
  });

  it("дефолтная дата — сегодня полночью, а не текущим временем", async () => {
    const f = avrFixture();
    const pre = sc(await f.call("write.avr.create_draft", { basisRef: SALE_REF }));
    expect(pre["payload"]["Date"]).toMatch(/^20\d\d-\d\d-\d\dT00:00:00$/);
  });
});

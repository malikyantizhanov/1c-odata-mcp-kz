import { describe, expect, it, vi } from "vitest";
import {
  EDVS,
  ESF,
  ITEMS,
  SOURCES,
  VS,
  ZERO,
  rows,
  type Plan,
  type OriginChoice,
  typeOf,
} from "../src/tools/edvs-plan.js";
import { args, balance, first, fixture, READ, second, wh } from "./support/edvs.js";
import { id, type Row } from "./support/fake-1c.js";

type Fake = ReturnType<typeof fixture>;

async function read(f: Fake, override: Row = {}) {
  const reply = await f.call(READ, { ...args, ...override });
  expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy();
  return reply.structuredContent as {
    status: string;
    message?: string;
    plan?: Plan;
    warehouses?: Row[];
    choices?: OriginChoice[];
  };
}

describe("Партии, происхождение и комплектность карточки", () => {
  it("смена классификации изделия в 1С видна до согласования", async () => {
    const f = fixture();
    const revised = id(8040);
    Object.assign(f.store[ITEMS]![0]!, { ГСВС_Key: revised, КодТНВЭД: "9900000001", GTIN: "0000000000024" });
    f.store.Catalog_ГСВС!.push({ Ref_Key: revised, СоставнойКод: "99.01-9900000001" });
    const reply = await read(f);
    if (reply.status === "review") {
      expect(reply.message).toMatch(/ГСВС|ТН.?ВЭД|классифик|реквизит|GTIN/i);
      return;
    }
    expect(reply.status).toBe("ready");
    expect(rows(reply.plan!.document.Товары)[0]).toMatchObject({
      ГСВС_Key: revised,
      СоставнойКодГСВС: "99.01-9900000001",
      КодТНВЭД: "9900000001",
      GTIN: "0000000000024",
    });
  });

  it("комплектующее получает текущие ГСВС, ТН ВЭД и GTIN, заявление остаётся у выбранной партии", async () => {
    const f = fixture();
    const gs = id(8062);
    Object.assign(f.store[ITEMS]![1]!, { ГСВС_Key: gs, КодТНВЭД: "9900000002", GTIN: "0000000000031" });
    f.store.Catalog_ГСВС!.push({ Ref_Key: gs, СоставнойКод: "99.02-9900000002" });
    for (const source of f.store[SOURCES]!) source.НомерЗаявленияВРамкахТС = "TEST-A";
    const result = await read(f);
    expect(result.status).toBe("ready");
    for (const row of rows(result.plan!.document.ИсходныеТовары))
      expect(row).toMatchObject({
        ГСВС_Key: gs,
        СоставнойКодГСВС: "99.02-9900000002",
        КодТНВЭД: "9900000002",
        GTIN: "0000000000031",
        НомерЗаявленияВРамкахТС: "TEST-A",
      });
  });

  it.each(["ТипПроисхождения", "НомерЗаявленияВРамкахТС"])(
    "изменение %s требует выбора с вариантом прошлого происхождения",
    async (field) => {
      const f = fixture();
      f.store[SOURCES]![0]![field] = field === "ТипПроисхождения" ? "Импорт" : "TEST-B";
      f.store[VS + "/Balance"] = [balance(first, 3), balance(second, 1)];
      const pending = await read(f);
      expect(pending.status).toBe("origin");
      expect(pending.plan).toBeUndefined();
      const [q] = pending.choices!;
      expect(q!.options).toMatchObject([
        { value: second, recommended: true },
        { value: first, recommended: false },
      ]);
      expect(q!.options[0]!.label).toContain("Как в прошлый раз");
      const approved = await read(f, { lotChoices: { [q!.field]: first } });
      expect(approved.status).toBe("ready");
      expect(rows(approved.plan!.document.ИсходныеТовары)).toMatchObject([
        { ИсточникПроисхождения_Key: first, Количество: 3 },
      ]);
    },
  );

  it("читает последний опубликованный срез классификации до даты ЭДВС", async () => {
    const f = fixture();
    const register = "InformationRegister_СведенияОНоменклатуреГСВС";
    const dated = id(8063),
      future = id(8064);
    const item = f.store[ITEMS]![0]!;
    const meta = await f.conn.getMetadata();
    const template = meta.entities.get(ITEMS)!;
    const properties = ["Period", "Номенклатура_Key", "ГСВС_Key", "КодТНВЭД", "GTIN"].map((name) => ({
      name,
      type: "Edm.String",
      nullable: true,
    }));
    vi.spyOn(f.conn, "getMetadata").mockResolvedValue({
      ...meta,
      entities: new Map(meta.entities).set(register, {
        ...template,
        entitySet: register,
        class: "informationRegister",
        properties,
      }),
    });
    f.store[register] = [
      {
        Номенклатура_Key: item.Ref_Key,
        Period: "2026-05-01T00:00:00",
        ГСВС_Key: dated,
        КодТНВЭД: "9900000003",
        GTIN: "9521234500070",
      },
      {
        Номенклатура_Key: item.Ref_Key,
        Period: "2026-07-01T00:00:00",
        ГСВС_Key: future,
        КодТНВЭД: "9900000004",
        GTIN: "9521234500087",
      },
    ];
    f.store.Catalog_ГСВС!.push({ Ref_Key: dated, СоставнойКод: "99.03-9900000003" });
    const result = await read(f);
    expect(result.status).toBe("ready");
    expect(rows(result.plan!.document.Товары)[0]).toMatchObject({
      ГСВС_Key: dated,
      КодТНВЭД: "9900000003",
      GTIN: "9521234500070",
    });
  });

  it("при смене партии можно оставить её остаток и выбрать другой тип происхождения на недостающее количество", async () => {
    const f = fixture();
    const imported = id(8065);
    f.store[SOURCES]!.push({
      ...f.store[SOURCES]![0]!,
      Ref_Key: imported,
      ТипПроисхождения: "Импорт",
      НомерЗаявленияВРамкахТС: "TEST-C",
    });
    rows(f.store[ESF]![0]!.Товары).push({
      ...rows(f.store[ESF]![0]!.Товары)[0],
      LineNumber: 4,
      ИсточникПроисхождения_Key: imported,
      ПризнакПроисхождения: "2",
    });
    f.store[VS + "/Balance"] = [balance(second, 1), balance(first, 3), balance(imported, 3)];
    const pending = await read(f);
    expect(pending.status).toBe("origin");
    const q = pending.choices![0]!;
    expect(q.question).toContain("осталось распределить 2");
    expect(q.options.find((o) => o.value === imported)?.hint).toMatch(/1 — ЭСФ.*2 — ЭСФ.*Импорт/);
    const result = await read(f, { lotChoices: { [q.field]: imported } });
    expect(rows(result.plan!.document.ИсходныеТовары)).toMatchObject([
      { ИсточникПроисхождения_Key: second, Количество: 1 },
      { ИсточникПроисхождения_Key: imported, Количество: 2 },
    ]);
  });

  it("показывает название из ЭСФ в вопросе и сохраняет исходное распределение", async () => {
    const f = fixture();
    delete f.store[ITEMS]![1]!.Description;
    f.store[SOURCES]![0]!.ТипПроисхождения = "Импорт";
    const q = (await read(f)).choices![0]!;
    expect(q.question).toContain("«Деталь»");
    expect(q.options[0]!.label).toContain("Исходное распределение");
    const given = await read(f, { lotChoices: { [q.field]: q.options[0]!.value } });
    expect(
      rows(given.plan!.document.ИсходныеТовары).map((r) => [r.ИсточникПроисхождения_Key, r.Количество]),
    ).toEqual([
      [second, 1],
      [first, 2],
    ]);
  });

  it("выбор конкретного источника сохраняет порядок всех остальных партий", async () => {
    const f = fixture();
    const [a, b, c] = [id(8071), id(8072), id(8073)] as const;
    const src = f.store[SOURCES]![0]!;
    const lines = rows(f.store[ESF]![0]!.Товары);
    for (const [i, key] of [a, b, c].entries()) {
      f.store[SOURCES]!.push({ ...src, Ref_Key: key, НомерЗаявленияВРамкахТС: i ? "TEST-A" : "TEST-B" });
      lines.push({ ...lines[0], LineNumber: i + 4, ИсточникПроисхождения_Key: key });
    }
    f.store[VS + "/Balance"] = [balance(a, 1), balance(b, 1), balance(c, 1)];
    const baseline = await read(f);
    expect(baseline.status).toBe("ready");
    const expense = (p: Plan) => rows(p.document.ИсходныеТовары).map((r) => r.ИсточникПроисхождения_Key);
    expect(expense(baseline.plan!)).toEqual([a, b, c]);
    const field = "lot_" + src.Номенклатура + "_" + f.kit.ЕдиницаИзмерения_Key;
    expect(expense((await read(f, { lotChoices: { [field]: c } })).plan!)).toEqual([c, a, b]);
  });
  it("при нулевом остатке история смешанного расхода не доказывает отсутствие партионного учёта", async () => {
    const f = fixture();
    const prior = rows(f.history.ИсходныеТовары)[0]!;
    f.history.ИсходныеТовары = [
      { ...prior, LineNumber: 1 },
      { ...prior, LineNumber: 2, ИсточникПроисхождения_Key: ZERO },
    ];
    f.store[VS + "/Balance"] = [];
    const reply = await read(f);
    expect(reply.status).toBe("review");
    expect(reply.message).toContain("нужно 3");
  });

  it("дефицит существующей партии не превращается в беспартионный расход", async () => {
    const f = fixture();
    f.store[ITEMS]![1]!.ПризнакУчетаНаВиртуальномСкладе = false;
    f.store[VS + "/Balance"] = [balance(first, -1)];
    const reply = await read(f);
    expect(reply.status).toBe("review");
    expect(reply.message).toContain("нужно 3");
  });

  it("неиспользуемый неподтверждённый остаток не мешает полностью подтверждённым партиям", async () => {
    const f = fixture();
    f.store[VS + "/Balance"] = [balance(second, 3), balance(id(8041), 5)];
    const reply = await read(f);
    expect(reply.status).toBe("ready");
    expect(rows(reply.plan!.document.ИсходныеТовары).map((r) => r.ИсточникПроисхождения_Key)).toEqual([
      second,
    ]);
  });

  it("после исчерпания последней строки выбирает другую ЭСФ раньше возврата к началу той же ЭСФ", async () => {
    const f = fixture();
    const earlier = id(8042);
    const src = id(8043);
    f.store[SOURCES]!.push({ ...f.store[SOURCES]![0]!, Ref_Key: src, ДокументПартии: earlier });
    f.store[ESF]!.push({
      ...f.store[ESF]![0]!,
      Ref_Key: earlier,
      Number: "EARLY",
      ДатаОборота: "2026-04-01T00:00:00",
      Товары: [{ ...rows(f.store[ESF]![0]!.Товары)[0], LineNumber: 1, ИсточникПроисхождения_Key: src }],
    });
    // В последней использованной строке (second) остаток кончился. Обе другие партии достаточны.
    f.store[VS + "/Balance"] = [
      balance(first, 3),
      { ...balance(src, 3), ДокументПартии: earlier, ДокументПартии_Type: typeOf(ESF) },
    ];
    const reply = await read(f);
    expect(reply.status).toBe("ready");
    expect(rows(reply.plan!.document.ИсходныеТовары)[0]!.ИсточникПроисхождения_Key).toBe(src);
  });

  it.each([
    [{ Posted: false }, "не проведена"],
    [{ DeletionMark: true }, "удаление"],
    [{ Организация_Key: id(8044) }, "другой организации"],
  ] as const)("основание проверяется до подбора партий %o", async (fields, text) => {
    const f = fixture();
    Object.assign(f.kit, fields);
    const reply = await read(f);
    expect(reply).toMatchObject({ status: "review", message: expect.stringContaining(text) });
    expect(f.gets.some((p) => p.includes("/Balance("))).toBe(false);
  });

  it("для первого документа спрашивает ВС, затем использует выбранный", async () => {
    const f = fixture();
    f.store[EDVS] = [];
    expect(await read(f)).toMatchObject({ status: "warehouse", warehouses: [{ ref: wh }] });
    const reply = await read(f, { warehouseRef: wh });
    expect(reply.status).toBe("ready");
    expect(reply.plan!.document.СкладОтправитель_Key).toBe(wh);
  });

  it("цена и суммы партий берутся только из проводок основания", async () => {
    const f = fixture();
    const postings = f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]!;
    postings.push({ ...postings[0]!, Recorder: id(8045), Сумма: 999 });
    const result = await read(f);
    expect(result.status).toBe("ready");
    const doc = result.plan!.document;
    expect(rows(doc.ИсходныеТовары).map((r) => [r.Цена, r.Сумма])).toEqual([
      [33.34, 33.34],
      [33.34, 66.67],
    ]);
    expect(rows(doc.Товары)[0]).toMatchObject({ Количество: 2, Цена: 50.01, Сумма: 100.01 });
  });
});

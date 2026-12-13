import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ITEM, RECEIPT } from "../src/tools/import-goods.js";
import { catalogField, SntForm } from "../src/tools/snt-questions.js";
import { SNT } from "../src/tools/snt-create.js";
import { fake1C, id, ORG, VAT16, type Row } from "./support/fake-1c.js";
import {
  basisRef,
  copyArgs,
  draftArgs,
  ekRef,
  importBase,
  importStore,
  newSntRef,
  on,
  receiptArgs,
  vsRef,
  weights,
  zeroVat,
} from "./support/snt-import.js";

const DRAFT = "write.snt.create_import_draft";
const LINK = "write.snt.link_import_receipt";
const PURCHASE = "write.purchase.create_import_receipt";
const COPY = "write.catalog.copy_import_item";
const data = (r: CallToolResult) => {
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  return r.structuredContent as Row;
};
const fails = (r: CallToolResult, pattern: RegExp) => {
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).toMatch(pattern);
};
const base = (change: (store: Record<string, Row[]>) => void) => {
  const store = importStore();
  change(store);
  return fake1C({ store, honorSelect: true });
};
const rows = (r: Row, k: string) => r[k] as Row[];
async function create(f: ReturnType<typeof fake1C>, tool: string, args: Row) {
  const p = data(await f.call(tool, args));
  return data(await f.call(tool, { ...args, confirm: true, operationId: p.operationId }));
}

describe("СНТ на ввоз", () => {
  it("по номеру без ведущих нулей и дате находит именно поступление Импорт организации", async () => {
    const f = base((s) => {
      const receipt = s[RECEIPT]![0]!;
      s[RECEIPT]!.push(
        { ...receipt, Ref_Key: id(451), ВидОперации: "Покупка" },
        { ...receipt, Ref_Key: id(452), Date: "2026-03-07T12:00:00" },
      );
    });
    const found = data(
      await f.call("read.document.search_documents", {
        entitySet: RECEIPT,
        operationKind: "Импорт",
        organization: "Получатель",
        number: "78",
        from: "2026-03-10",
        to: "2026-03-10",
        limit: 20,
      }),
    );
    expect((found.rows as Row[]).map((r) => r.ref)).toEqual([basisRef]);
    expect(data(await f.call(DRAFT, { ...draftArgs, basisRef: (found.rows as Row[])[0]!.ref })).dryRun).toBe(
      true,
    );
  });
  it("собирает обе части в RUB по каталогу и массе каждой строки, не переносит данные перевозки и обмена", async () => {
    const f = importBase(),
      result = data(await f.call(DRAFT, draftArgs)),
      p = result.payload as Row;
    expect(p).toMatchObject({
      ТипСНТ: "Первичная",
      ВидОперации: "Ввоз",
      ВидВвоза: "Импорт",
      Статус: "Черновик",
      Состояние: "Сформирован",
      Направление: "Исходящий",
      ВалютаКод: "RUB",
      КурсВалюты: 5.6,
      НомерСНТ: "5",
      ДокументОснование: basisRef,
      ДокументОснование_Type: `StandardODATA.${RECEIPT}`,
      ДатаОтгрузкиТовара: on + "T00:00:00",
      Товары: [],
      ЕстьТоварыЭК: true,
      СуммаДокумента: 70,
      АвтомобильныйТранспорт: false,
      ПоставщикКодСтраны: "RU",
      Грузополучатель: ORG,
      СкладПолучатель_Type: "StandardODATA.Catalog_ВиртуальныеСклады",
    });
    for (const k of [
      "НомерТС",
      "Водитель",
      "Перевозчик",
      "ЭЦП",
      "РегистрационныйНомерИСЭСФ",
      "СведенияОГрузе",
      "Posted",
    ])
      expect(p).not.toHaveProperty(k);
    const vs = rows(p, "ТоварыВС"),
      ek = rows(p, "ТоварыЭкспортныйКонтроль");
    expect(vs).toHaveLength(1);
    expect(ek).toHaveLength(1);
    expect(vs[0]).toMatchObject({
      Товар: vsRef,
      КодТНВЭД: "3922100000",
      GTIN: "00100",
      НомерСтрокиСНТ: 1,
      ПризнакПроисхождения: "2",
      ВесНетто: 8.5,
    });
    expect(ek[0]).toMatchObject({
      Товар: ekRef,
      КодТНВЭД: "8481801100",
      // как 1С при заполнении по поступлению: в разделе ЭК GTIN не ставится
      GTIN: "",
      НомерСтрокиСНТ: 1,
      ПризнакПроисхождения: "1",
      ВесНетто: 0.45,
    });
    for (const row of [...vs, ...ek]) {
      expect(row).toMatchObject({
        СтавкаНДС_Key: zeroVat,
        БезНДС: false,
        ЕдиницаИзмеренияКод: "796",
        КоэффициентПересчета: 1,
      });
      expect(row.Сумма).toBe(row.ОборотПоРеализации);
      expect(row.Сумма).toBe(row.СуммаБезНалогов);
    }
    expect(f.posts).toHaveLength(0);
    const saved = data(await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: result.operationId }));
    expect(f.posts.map((x) => x.set)).toEqual([SNT]);
    expect(f.posts[0]!.body).toMatchObject({ ...p, Date: expect.stringMatching(new RegExp("^" + on)) });
    expect(saved.sntNumber).toBe("5");
    data(await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: result.operationId }));
    expect(f.posts).toHaveLength(1);
    expect(data(await f.call(DRAFT, { basisRef }))).toMatchObject({
      existing: true,
      sntNumber: "5",
      note: expect.stringMatching(/уже есть СНТ № 5/),
    });
  });
  it("пересчитывает существующую СНТ по предыдущим образцам и внешним массам, сравнение недоступно для записи", async () => {
    const f = importBase(true);
    const target = f.store[SNT]![1]!;
    target.ТоварыВС = [{ Товар: ekRef, КодТНВЭД: "8481801100", ПризнакПроисхождения: "9", ВесНетто: 111 }];
    target.ТоварыЭкспортныйКонтроль = [];
    expect(data(await f.call(DRAFT, { basisRef }))).toMatchObject({
      existing: true,
      sntNumber: "5",
      note: expect.stringMatching(/уже есть СНТ № 5/),
    });
    const args = { ...draftArgs, comparisonRef: newSntRef },
      result = data(await f.call(DRAFT, args));
    const p = result.payload as Row;
    expect(p.Number).toBe(target.Number);
    expect(p.Date).toBe(target.Date);
    expect(rows(p, "ТоварыЭкспортныйКонтроль")[0]).toMatchObject({
      ПризнакПроисхождения: "1",
      ВесНетто: 0.45,
    });
    fails(
      await f.call(DRAFT, { ...args, confirm: true, operationId: result.operationId }),
      /только без записи/,
    );
    expect(f.posts).toHaveLength(0);
  });
  it("использует сквозные номера при таком образце", async () => {
    const f = base((s) => {
      rows(s[SNT]![0]!, "ТоварыЭкспортныйКонтроль")[0]!.НомерСтрокиСНТ = 2;
    });
    const p = data(await f.call(DRAFT, draftArgs)).payload as Row;
    expect(rows(p, "ТоварыЭкспортныйКонтроль")[0]).toMatchObject({ LineNumber: "1", НомерСтрокиСНТ: 2 });
  });
  it("сверяет все строки ТОРГ-12 и сопоставляет массу по артикулу, количеству, цене и сумме", async () => {
    const f = importBase();
    const args = {
      basisRef,
      date: on,
      invoiceTotal: 70,
      invoiceLines: [
        { article: "200", quantity: 2, price: 20, amount: 40, grossKg: 3 },
        { article: "100", quantity: 3, price: 10, amount: 30, grossKg: 7 },
      ],
    };
    const p = data(await f.call(DRAFT, args)).payload as Row;
    expect(rows(p, "ТоварыВС")[0]?.ВесНетто).toBe(7);
    fails(await f.call(DRAFT, { ...args, invoiceTotal: 71 }), /итог ТОРГ-12 расходятся/);
    fails(
      await f.call(DRAFT, {
        ...args,
        invoiceLines: args.invoiceLines.map((l) => ({ ...l, article: "200" })),
      }),
      /нет совпадения/,
    );
  });
  it("при образце другой стороны берёт реквизиты своего поставщика и договора", async () => {
    const f = base((s) => {
      const sample = s[SNT]![0]!;
      Object.assign(sample, {
        Поставщик: id(499),
        Грузоотправитель: id(499),
        Контрагент_Key: id(499),
        АдресОтправки: "Чужая отправка",
        ДоговорПоставки_Key: id(491),
      });
      Object.assign(s.Catalog_ДоговорыКонтрагентов![0]!, {
        ДатаДоговора: "2025-05-01T00:00:00",
        УсловияПоставки: "DAP",
        УсловияОплаты: "Аванс",
      });
    });
    const p = data(await f.call(DRAFT, draftArgs)).payload as Row;
    expect(p).toMatchObject({
      АдресОтправки: "Отправка",
      ДоговорПоставкиУсловияПоставки: "DAP",
      ДоговорПоставкиУсловияОплаты: "Аванс",
    });
    expect(p).not.toHaveProperty("УникальныйНомерВалютногоКонтроля");
  });
  it("останавливается при недостающих или повторных массах, другом типе операции, сумме, ТН ВЭД или ставке", async () => {
    fails(await importBase().call(DRAFT, { basisRef }), /массу брутто.*1, 2/);
    fails(await importBase().call(DRAFT, { basisRef, weights: [weights[0], weights[0]] }), /повторяется/);
    for (const [set, change, pattern] of [
      [RECEIPT, { ВидОперации: "Покупка" }, /видом операции/],
      [RECEIPT, { СуммаДокумента: 71 }, /расходится/],
      [ITEM, { КодТНВЭД: "" }, /ТН ВЭД/],
      [ITEM, { КодТНВЭД: "6810990000" }, /раздел/],
    ] as const) {
      const f = base((s) => {
        Object.assign(s[set]![0]!, change);
      });
      fails(await f.call(DRAFT, draftArgs), pattern);
      expect(f.posts).toEqual([]);
    }
    fails(
      await base((s) => {
        s.Catalog_СтавкиНДС = s.Catalog_СтавкиНДС!.filter((r) => r.Ref_Key !== zeroVat);
      }).call(DRAFT, draftArgs),
      /0%.*не найдена/,
    );
  });
  it("сверяет поставщика и номер контракта накладной с готовым поступлением", async () => {
    const f = importBase();
    fails(await f.call(DRAFT, { ...draftArgs, contractNumber: "T-2" }), /Договор поступления отличается/);
    fails(
      await f.call(DRAFT, { ...draftArgs, supplierName: "Второй поставщик" }),
      /Поставщик в ТОРГ-12 отличается/,
    );
    expect(f.posts).toHaveLength(0);
  });
  it("разрешает спорный код только с уточнением по конкретной строке", async () => {
    const f = base((s) => {
      s[ITEM]![0]!.КодТНВЭД = "6810990000";
    });
    fails(await f.call(DRAFT, draftArgs), /Уточните раздел.*строки 1/);
    const result = data(
      await f.call(DRAFT, { ...draftArgs, lineDecisions: [{ line: 1, section: "ЭК", origin: "2" }] }),
    );
    const lines = rows(result.payload as Row, "ТоварыЭкспортныйКонтроль");
    expect(lines.map((l) => l.Товар)).toEqual([vsRef, ekRef]);
    expect(lines[0]?.ПризнакПроисхождения).toBe("2");
  });
  it("раздел решают последние СНТ с кодом: старое правило и давний перенос не дают вопроса", async () => {
    const fresh = id(441),
      old = id(442),
      other = id(443);
    const line = (item: string, code: string, origin: string) => ({
      LineNumber: "1",
      НомерСтрокиСНТ: 1,
      Товар: item,
      КодТНВЭД: code,
      ПризнакПроисхождения: origin,
    });
    const f = base((s) => {
      const sample = s[SNT]![0]!;
      const past = (n: number, date: string, vs: Row[], ek: Row[]) =>
        s[SNT]!.push({
          ...sample,
          Ref_Key: id(450 + n),
          Number: `-И-0000${n}`,
          НомерСНТ: String(n),
          Date: date,
          Статус: "Подтвержден",
          ТоварыВС: vs,
          ТоварыЭкспортныйКонтроль: ek,
        });
      // До смены правила код клапанов шёл в ВС, в последних СНТ — только в ЭК.
      for (const [n, date] of [
        [1, "2023-05-01T10:00:00"],
        [2, "2023-06-01T10:00:00"],
        [3, "2023-07-01T10:00:00"],
      ] as const)
        past(n, date, [line(old, "8481801100", "1")], []);
      past(4, "2026-02-01T10:00:00", [], [line(ekRef, "8481801100", "1")]);
      past(5, "2026-02-15T10:00:00", [], [line(ekRef, "8481801100", "1")]);
      // Давний разовый перенос этого же товара в ЭК; последние СНТ с кодом — в ВС.
      past(6, "2023-08-01T10:00:00", [], [line(other, "3922100000", "2")]);
      past(7, "2026-02-20T10:00:00", [line(vsRef, "3922100000", "2")], []);
      past(8, "2026-01-20T10:00:00", [line(vsRef, "3922100000", "2")], []);
      const items = s[ITEM]!;
      items.push(
        { ...items[1]!, Ref_Key: fresh, Артикул: "500", Description: "Клапан новый (500)" },
        { ...items[0]!, Ref_Key: other, Артикул: "600", Description: "Деталь другая (600)" },
      );
      const goods = rows(s[RECEIPT]![0]!, "Товары");
      goods[0]!.Номенклатура_Key = other;
      goods[1]!.Номенклатура_Key = fresh;
    });
    const p = data(await f.call(DRAFT, draftArgs)).payload as Row;
    expect(rows(p, "ТоварыВС").map((l) => l.Товар)).toEqual([other]);
    expect(rows(p, "ТоварыЭкспортныйКонтроль").map((l) => l.Товар)).toEqual([fresh]);
  });
  it("признак происхождения нового товара берёт из последних СНТ с его кодом в том же разделе, не из другого раздела", async () => {
    const fresh = id(446);
    const f = base((s) => {
      const sample = s[SNT]![0]!;
      // Образец (последняя СНТ поставщика) — только ВС с признаком 2; код клапанов в ЭК раньше шёл с признаком 1.
      s[SNT]!.push({
        ...sample,
        Ref_Key: id(461),
        Date: "2026-02-01T10:00:00",
        Статус: "Подтвержден",
        ТоварыВС: [],
        ТоварыЭкспортныйКонтроль: [
          {
            LineNumber: "1",
            НомерСтрокиСНТ: 1,
            Товар: id(447),
            КодТНВЭД: "8481801100",
            ПризнакПроисхождения: "1",
          },
        ],
      });
      sample.ТоварыЭкспортныйКонтроль = [];
      const items = s[ITEM]!;
      items.push({ ...items[1]!, Ref_Key: fresh, Артикул: "800", Description: "Клапан новый (800)" });
      rows(s[RECEIPT]![0]!, "Товары")[1]!.Номенклатура_Key = fresh;
    });
    const p = data(await f.call(DRAFT, draftArgs)).payload as Row;
    expect(rows(p, "ТоварыЭкспортныйКонтроль")[0]).toMatchObject({
      Товар: fresh,
      ПризнакПроисхождения: "1",
      GTIN: "",
    });
    expect(rows(p, "ТоварыВС")[0]).toMatchObject({ Товар: vsRef, ПризнакПроисхождения: "2", GTIN: "00100" });
  });
  it("при расхождении последних СНТ решает этот же товар, у нового спрашивает с причиной", async () => {
    const fresh = id(444);
    const f = (withFresh: boolean) =>
      base((s) => {
        const sample = s[SNT]![0]!;
        s[SNT]!.push({
          ...sample,
          Ref_Key: id(460),
          Date: "2026-03-01T10:00:00",
          Статус: "Подтвержден",
          ТоварыВС: [],
          ТоварыЭкспортныйКонтроль: [
            {
              LineNumber: "1",
              НомерСтрокиСНТ: 1,
              Товар: id(445),
              КодТНВЭД: "3922100000",
              ПризнакПроисхождения: "2",
            },
          ],
        });
        if (withFresh) {
          const items = s[ITEM]!;
          items.push({ ...items[0]!, Ref_Key: fresh, Артикул: "700", Description: "Деталь новая (700)" });
          rows(s[RECEIPT]![0]!, "Товары")[0]!.Номенклатура_Key = fresh;
        }
      });
    const p = data(await f(false).call(DRAFT, draftArgs)).payload as Row;
    expect(rows(p, "ТоварыВС").map((l) => l.Товар)).toEqual([vsRef]);
    fails(
      await f(true).call(DRAFT, draftArgs),
      /Уточните раздел.*строки 1.*в последних СНТ этот код был в обоих разделах/,
    );
  });
  it("НДС строк — как в последних СНТ организации: «Без НДС» там, где так оформляют; разнобой — 0 %", async () => {
    const without = id(448);
    const history = (flags: boolean[]) =>
      base((s) => {
        s.Catalog_СтавкиНДС!.push({ Ref_Key: without, Description: "Без НДС" });
        const sample = s[SNT]![0]!;
        const mark = (doc: Row, flag: boolean) => {
          for (const k of ["ТоварыВС", "ТоварыЭкспортныйКонтроль"])
            for (const r of rows(doc, k))
              Object.assign(r, { БезНДС: flag, СтавкаНДС_Key: flag ? without : zeroVat });
        };
        flags.forEach((flag, i) => {
          if (i === 0) return mark(sample, flag);
          const doc = structuredClone(sample);
          Object.assign(doc, { Ref_Key: id(470 + i), Date: `2026-02-0${i}T10:00:00`, Статус: "Подтвержден" });
          mark(doc, flag);
          s[SNT]!.push(doc);
        });
      });
    const lines = async (flags: boolean[]) => {
      const p = data(await history(flags).call(DRAFT, draftArgs)).payload as Row;
      return [...rows(p, "ТоварыВС"), ...rows(p, "ТоварыЭкспортныйКонтроль")];
    };
    for (const l of await lines([true, true, true]))
      expect(l).toMatchObject({ БезНДС: true, СтавкаНДС_Key: without });
    for (const l of await lines([true, false, true]))
      expect(l).toMatchObject({ БезНДС: false, СтавкаНДС_Key: zeroVat });
  });
  it("предупреждает о пустой перевозке, если в последних СНТ организации был автомобильный транспорт", async () => {
    const note = /автомобильный транспорт; в черновике перевозка пуста/;
    expect(JSON.stringify(data(await importBase().call(DRAFT, draftArgs)))).toMatch(note);
    const f = base((s) => {
      s[SNT]![0]!.АвтомобильныйТранспорт = false;
    });
    expect(JSON.stringify(data(await f.call(DRAFT, draftArgs)))).not.toMatch(note);
  });
  it("параллельные подтверждения с разными operationId создают один черновик", async () => {
    const f = importBase();
    const p = data(await f.call(DRAFT, draftArgs));
    const q = data(await f.call(DRAFT, draftArgs));
    const calls = await Promise.all(
      [p, q].map((x) => f.call(DRAFT, { ...draftArgs, confirm: true, operationId: x.operationId })),
    );
    const facts = calls.map(data);
    expect(facts.filter((x) => x.created)).toHaveLength(1);
    expect(facts.filter((x) => x.existing)).toHaveLength(1);
    expect(facts[0]!.ref).toBe(facts[1]!.ref);
    expect(f.posts.map((x) => x.set)).toEqual([SNT]);
  });
  it("при сбое записи восстанавливает проведение; при сбое проведения повторяет только незавершённый шаг", async () => {
    const f = importBase(true);
    const args = { basisRef, sntRef: newSntRef, confirm: true };
    vi.spyOn(f.conn.client, "patch").mockRejectedValueOnce(new Error("тест записи"));
    fails(await f.call(LINK, args), /Проведение поступления восстановлено/);
    const receipt = f.store[RECEIPT]![0]!;
    expect(receipt.Posted).toBe(true);
    expect(receipt.НомерВходящегоДокумента).toBe("I-8");
    const action = f.conn.client.action.bind(f.conn.client);
    vi.spyOn(f.conn.client, "action")
      .mockImplementationOnce(action)
      .mockRejectedValueOnce(new Error("тест проведения"));
    fails(await f.call(LINK, args), /перепроведение поступления не подтверждено/);
    expect(receipt).toMatchObject({ Posted: false, НомерВходящегоДокумента: "5" });
    data(await f.call(LINK, args));
    expect(receipt.Posted).toBe(true);
    expect(f.patches).toHaveLength(1);
  });
  it("игнорирует отозванную СНТ и отсекает СНТ чужого поступления при привязке", async () => {
    const f = importBase(true);
    f.store[SNT]![1]!.Статус = "Отозван";
    expect(data(await f.call(DRAFT, draftArgs)).dryRun).toBe(true);
    fails(await f.call(LINK, { basisRef, sntRef: newSntRef }), /действующую СНТ/);
  });
});

describe("ТОРГ-12 и входящий документ", () => {
  it("копия товара проверяет полное название, совпадение части артикула или названия не мешает", async () => {
    const f = importBase();
    const items = f.store[ITEM]!;
    items.push({
      ...items[0]!,
      Ref_Key: id(470),
      Артикул: "3000",
      Description: "Другой товар",
      НаименованиеПолное: copyArgs.name + " набор",
    });
    const pre = data(await f.call(COPY, copyArgs));
    expect(pre.operationId).toBeTruthy();
    expect(pre.existing).not.toBe(true);
    const filters = f.gets.filter((q) => q.startsWith(ITEM + "?")).join(" ");
    expect(filters).toContain("substringof('300', Артикул)");
    expect(filters).not.toContain("Артикул eq");
    expect(filters).toContain("substringof('" + copyArgs.name + "', НаименованиеПолное)");
    items.push({
      ...items[0]!,
      Ref_Key: id(471),
      Артикул: "400",
      Description: "Позиция",
      НаименованиеПолное: "  ДЕТАЛЬ  малая (300) ",
    });
    expect(data(await f.call(COPY, copyArgs))).toMatchObject({ existing: true, ref: id(471) });
    expect(f.posts).toHaveLength(0);
  });

  it.each([
    [ITEM, "Артикул", "100"],
    ["Catalog_ДоговорыКонтрагентов", "НомерДоговора", "T-1"],
  ] as const)(
    "выбор по полю %s.%s находит полный ключ за первой страницей частичных совпадений",
    async (set, field, value) => {
      const f = importBase();
      const rows = f.store[set]!;
      const original = rows[0]!;
      rows.unshift(
        ...Array.from({ length: 52 }, (_, i) => ({
          ...original,
          Ref_Key: id(1000 + i),
          [field]: value + "-" + i,
        })),
      );
      const selected = await catalogField(
        f.conn,
        new SntForm({ "snt.pick": value }),
        set,
        "pick",
        "Выберите карточку",
      );
      expect(selected?.Ref_Key).toBe(original.Ref_Key);
      const queries = f.gets.filter((q) => q.startsWith(set + "?"));
      expect(queries[0]).toContain("substringof('" + value + "', " + field + ")");
      expect(queries[0]).not.toContain(field + " eq");
      expect(queries[1]).toContain("$skip=51");
    },
  );

  it("при поступлении отбрасывает соседние артикулы до проверки уникальности", async () => {
    const f = importBase();
    const items = f.store[ITEM]!;
    items.unshift(
      ...["1000", "1001"].map((article, i) => ({
        ...items[0]!,
        Ref_Key: id(480 + i),
        Артикул: article,
        Услуга: true,
      })),
    );
    f.conn.behavior.pageSize = 2;
    const pre = data(await f.call(PURCHASE, receiptArgs));
    expect(rows(pre.payload as Row, "Товары")[0]!.Номенклатура_Key).toBe(vsRef);
    expect(f.gets.some((q) => q.includes("substringof('T-2', НомерВходящегоДокумента)"))).toBe(true);
  });

  it("проверяет дубли до создания номенклатуры и сохраняет источник после замены входящего номера", async () => {
    const f = importBase(),
      args = { ...receiptArgs, lines: [{ ...receiptArgs.lines[0], name: "Деталь малая (300)" }] };
    const pending = data(await f.call(PURCHASE, args));
    expect(pending).toMatchObject({ ready: false, pendingItems: [copyArgs] });
    fails(
      await f.call(PURCHASE, { ...args, confirm: true, operationId: pending.operationId }),
      /Сначала создайте/,
    );
    expect(f.posts).toHaveLength(0);
    await create(f, COPY, copyArgs);
    const item = f.store[ITEM]!.at(-1)!;
    expect(item).toMatchObject({ КодТНВЭД: "3922100000", СтавкаНДС_Key: VAT16, Артикул: "300" });
    expect(item).not.toHaveProperty("КодНацКаталога");
    const purchase = data(await f.call(PURCHASE, args));
    const planned = purchase.payload as Row;
    expect(planned).toMatchObject({ ВидОперации: "Импорт", СуммаДокумента: 100, КурсВзаиморасчетов: 5.7 });
    expect(rows(planned, "Товары")[0]).toMatchObject({
      Номенклатура_Key: item.Ref_Key,
      Количество: 4,
      Цена: 25,
      Сумма: 100,
      СтавкаНДС_Key: VAT16,
    });
    const receipt = data(
      await f.call(PURCHASE, { ...args, confirm: true, operationId: purchase.operationId }),
    );
    const ref = String(receipt.ref);
    data(
      await f.call("write.document.post_document", { entitySet: RECEIPT, ref, post: true, confirm: true }),
    );
    const draft = await create(f, DRAFT, { basisRef: ref, date: on, weights: [{ line: 1, grossKg: 5 }] });
    const link = { basisRef: ref, sntRef: draft.ref };
    expect(data(await f.call(LINK, link)).fields).toEqual({
      ВидВходящегоДокумента: "СНТ",
      НомерВходящегоДокумента: "5",
      ДатаВходящегоДокумента: on + "T00:00:00",
    });
    expect(f.patches).toHaveLength(0);
    data(await f.call(LINK, { ...link, confirm: true }));
    expect(f.store[RECEIPT]!.at(-1)).toMatchObject({
      Posted: true,
      НомерВходящегоДокумента: "5",
      Комментарий: expect.stringContaining("T-2"),
    });
    expect(data(await f.call(PURCHASE, args))).toMatchObject({
      existing: true,
      ref: f.store[RECEIPT]!.at(-1)!.Ref_Key,
      note: expect.stringMatching(/уже есть поступление/),
    });
    expect(f.posts.map((x) => x.set)).toEqual([ITEM, RECEIPT, SNT]);
  });
  it("готовит полный проект СНТ до создания нового артикула и останавливается при закрытой публикации", async () => {
    const args = {
      ...receiptArgs,
      checkSnt: true,
      lines: [{ ...receiptArgs.lines[0], name: "Деталь малая (300)" }],
    };
    const f = importBase();
    const result = data(await f.call(PURCHASE, args));
    expect(result.ready).toBe(false);
    expect((result.sntPreview as Row).payload).toMatchObject({
      ДокументОснование: "@receipt",
      СуммаДокумента: 100,
      ТоварыВС: [expect.objectContaining({ ВесНетто: 5, Товар: "@item_1" })],
    });
    const closed = base((s) => {
      delete s[SNT];
    });
    fails(await closed.call(PURCHASE, args), /СНТ/);
    expect(closed.posts).toHaveLength(0);
    expect(data(await closed.call(PURCHASE, { ...args, checkSnt: false })).pendingItems).toHaveLength(1);
  });
  it("сверяет округление до копеек при дробном количестве", async () => {
    const f = importBase();
    const args = {
      ...receiptArgs,
      total: 10.08,
      lines: [{ ...receiptArgs.lines[0], quantity: 0.5, price: 20.15, amount: 10.08 }],
    };
    expect(data(await f.call(PURCHASE, args)).payload).toMatchObject({ СуммаДокумента: 10.08 });
    fails(await f.call(PURCHASE, { ...args, total: 10.081 }), /до копейки/);
  });
  it("при расхождении суммы, неизвестном договоре или артикуле с неверным кодом запись не начинается", async () => {
    const f = importBase();
    fails(await f.call(PURCHASE, { ...receiptArgs, total: 101 }), /Итог строк/);
    fails(await f.call(PURCHASE, { ...receiptArgs, contractNumber: "другой" }), /Сверьте договор/);
    f.store[ITEM]![0]!.КодТНВЭД = "";
    fails(await f.call(PURCHASE, receiptArgs), /код ТН ВЭД/);
    expect(f.posts).toHaveLength(0);
  });
});

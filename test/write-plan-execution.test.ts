import { expect, it, vi } from "vitest";

import { checkingPreview } from "../src/odata/write-operation-context.js";
import { baseStore, BUYER, ORG, SERVICE_NAME, fake1C, id, type Row } from "./support/fake-1c.js";

const invoice = "Document_СчетНаОплатуПокупателю";
const esfRef = id(604),
  invoiceRef = id(605);
const link = "write.esf.link_invoice";
function esfFixture() {
  const common = {
    Date: "2026-10-07T00:00:00",
    DeletionMark: false,
    Posted: true,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    СуммаДокумента: 100,
    DataVersion: "AAAAAAAAAAA=",
  };
  return fake1C({
    store: {
      Document_ЭСФ: [
        {
          ...common,
          Ref_Key: esfRef,
          Number: "000007",
          Направление: "Входящий",
          Статус: "Доставленный",
          Состояние: "ПринятОтПоставщика",
          РегистрационныйНомер: "ESF-1-20261007-1",
          СчетФактура: "",
          СчетФактура_Type: "StandardODATA.Undefined",
        },
      ],
      Document_СчетФактураПолученный: [{ ...common, Ref_Key: invoiceRef, Number: "000006" }],
      Document_СчетФактураВыданный: [],
      Catalog_ДоговорыКонтрагентов: [],
      InformationRegister_АктуальныеЭСФ: [],
      InformationRegister_ИсторияЭСФ: [],
      InformationRegister_ОчередьОтправкиЭСФ: [],
      InformationRegister_АктуальныеЭСФПоПервичнымДокументам: [],
    },
  });
}
// Наблюдаем только интервал между сверкой и первой отправкой.
// Контрольные чтения после POST/PATCH не участвуют в построении плана.
function observeConfirmation(f: ReturnType<typeof fake1C>) {
  const request = vi.mocked(f.conn.client.request);
  const send = request.getMockImplementation()!;
  const observed = { checked: 0, outside: 0, sent: false };
  request.mockImplementation(async (...req) => {
    if ((req[1] ?? "GET") !== "GET") observed.sent = true;
    else if (!observed.sent) {
      if (checkingPreview()) observed.checked++;
      else observed.outside++;
    }
    return send(...req);
  });
  return observed;
}
it.each(["before", "same"])("change linked invoice %s", async (mode) => {
  const f = esfFixture();
  f.conn.behavior.legacyEditConfirm = false;
  const input = { esfRef, invoiceRef, repost: true };
  const pre = await f.call(link, input);
  expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
  const inv = f.store.Document_СчетФактураПолученный![0]!;
  const edit = () => {
    inv.СуммаДокумента = 250;
    inv.DataVersion = "AAAAAAAAAAE=";
  };
  if (mode === "before") edit();
  const observed = observeConfirmation(f);
  const result = await f.call(link, {
    ...input,
    confirm: true,
    operationId: pre.structuredContent!.operationId,
  });
  expect(observed.checked).toBeGreaterThan(0);
  expect(observed.outside).toBe(0);
  expect(observed.sent).toBe(mode === "same");
  if (mode === "same") expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  else {
    expect(f.patches, JSON.stringify(result.structuredContent)).toHaveLength(0);
    expect(result.isError).toBe(true);
  }
});

it.each(["quick_invoice", "quick_sale"])(
  "%s выполняет проверенный план без повторного построения",
  async (name) => {
    const store = baseStore(),
      set = name === "quick_invoice" ? invoice : "Document_РеализацияТоваровУслуг";
    store[set] = [];
    const f = fake1C({ store, printOnCreate: false });
    const vals = {
      buyer: BUYER,
      date: "2026-10-08",
      lines: [{ name: SERVICE_NAME, quantity: 1, price: 47, kind: "service" }],
    };
    const tool = "write.sales." + name;
    const pre = await f.call(tool, vals);
    expect(pre.structuredContent?.possibleDuplicates, JSON.stringify(pre.content)).toEqual([]);
    const observed = observeConfirmation(f);
    const insert = () => {
      store[set]!.push({
        Ref_Key: id(913),
        Number: "7",
        Posted: false,
        DeletionMark: false,
        Date: "2026-10-08T10:10:10",
        Контрагент_Key: BUYER,
        Организация_Key: ORG,
        СуммаДокумента: 47,
        Услуги: [],
      });
    };
    const click = () =>
      f.call(tool, { ...vals, confirm: true, operationId: pre.structuredContent!.operationId });
    insert();
    expect((await click()).isError).toBe(true);
    expect(observed.sent).toBe(false);
    store[set]!.pop();
    const result = await click();
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(observed.checked).toBeGreaterThan(0);
    expect(observed.outside).toBe(0);
    expect(f.posts).toHaveLength(1);
  },
);
it.each(["same", "keys", "lines", "format", "date-time"])(
  "copy source semantically unchanged %s",
  async (mode) => {
    const store = baseStore();
    const set = "Document_СчетНаОплатуПокупателю";
    const ref = id(893);
    const rows = [
      { LineNumber: 1, Сумма: 10 },
      { LineNumber: 2, Сумма: 5 },
    ];
    const source: Row = {
      Ref_Key: ref,
      DeletionMark: false,
      Number: "0006",
      Date: "2026-10-08T10:11:00",
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      СуммаДокумента: 15,
      Услуги: rows,
      Posted: false,
      DataVersion: "AAAAAAAAAAA=",
    };
    store[set] = [source];
    const db = fake1C({
      store,
      entities: {
        [set]: {
          class: "document",
          properties: [{ name: "СуммаДокумента", type: "Edm.Decimal" }],
          navigations: [],
        },
      },
    });
    const tool = "write.document.copy_document";
    const vals = { entitySet: set, ref };
    const pre = await db.call(tool, vals);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    if (mode === "keys") store[set] = [Object.fromEntries(Object.entries(source).reverse())];
    if (mode === "lines") rows.reverse();
    if (mode === "format") source.СуммаДокумента = "15.00";
    if (mode === "date-time") source.Date = "2026-10-08T10:31:00";
    const res = await db.call(tool, {
      ...vals,
      operationId: pre.structuredContent!.operationId,
      confirm: true,
    });
    if (mode === "date-time") {
      expect(res.isError).toBe(true);
      expect(db.posts).toHaveLength(0);
    } else expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  },
);
it.each(["quick_invoice", "quick_sale"])("same duplicates in reverse tie order %s", async (part) => {
  const store = baseStore();
  const set =
    part === "quick_invoice" ? "Document_СчетНаОплатуПокупателю" : "Document_РеализацияТоваровУслуг";
  store[set] = [1, 2].map((n) => ({
    Ref_Key: id(895 + n),
    Number: String(n),
    Posted: false,
    DeletionMark: false,
    Date: "2026-10-08T10:10:10",
    Контрагент_Key: BUYER,
    Организация_Key: ORG,
    СуммаДокумента: 47,
    Услуги: [],
  }));
  const db = fake1C({ store, printOnCreate: false });
  const tool = "write.sales." + part;
  const vals = {
    buyer: BUYER,
    date: "2026-10-08",
    lines: [{ name: SERVICE_NAME, quantity: 1, price: 47, kind: "service" }],
  };
  const pre = await db.call(tool, vals);
  expect(pre.structuredContent?.possibleDuplicates, JSON.stringify(pre.content)).toHaveLength(2);
  store[set]!.reverse();
  const result = await db.call(tool, {
    ...vals,
    operationId: pre.structuredContent!.operationId,
    confirm: true,
  });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
});

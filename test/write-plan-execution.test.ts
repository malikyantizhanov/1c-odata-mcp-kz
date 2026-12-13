import { expect, it, vi } from "vitest";

import { checkingPreview } from "../src/odata/write-operation-context.js";
import { baseStore, BUYER, ORG, SERVICE_NAME, fake1C, id } from "./support/fake-1c.js";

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

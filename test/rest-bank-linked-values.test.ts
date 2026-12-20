import { expect, it } from "vitest";
import { dispatch } from "../src/rest/router.js";
import { externalDate } from "../src/core/bank-dates.js";
import { baseStore, fake1C, id, KZT, ORG, BUYER } from "./support/fake-1c.js";

const invoice = "Document_СчетНаОплатуПокупателю";
const order = "Document_ПлатежноеПоручениеВходящее";
const shared = {
  Posted: true,
  DeletionMark: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ВалютаДокумента_Key: KZT,
  СуммаДокумента: 684,
  Date: "2026-04-25T12:00:00",
};

async function detail(extra: Record<string, unknown> = {}) {
  const store = baseStore();
  store.Catalog_Валюты = [
    { Ref_Key: KZT, Code: "398", Description: "KZT", БуквенныйКод: "KZT", DeletionMark: false, ...extra },
  ];
  store[invoice] = [{ ...shared, Number: "INV-51", Ref_Key: id(820) }];
  store[order] = [
    {
      ...shared,
      Number: "1C-42",
      Ref_Key: id(821),
      НомерВходящегоДокумента: "00073",
      ДатаВходящегоДокумента: "2026-04-24T00:00:00",
      ВидОперации: "ОплатаПокупателя",
      ДокументОснование: id(820),
      ДокументОснование_Type: "StandardODATA." + invoice,
      РасшифровкаПлатежа: [{ СчетНаОплату_Key: id(820), СуммаПлатежа: 684 }],
    },
  ];
  const f = fake1C({ store, honorSelect: true });
  const response = await dispatch(
    { conn: f.conn, channel: "http" },
    { method: "GET", path: "/v1/documents/customer-invoices/" + id(820) },
  );
  expect(response.status).toBe(200);
  expect(f.posts).toHaveLength(0);
  const records = (response.body as { linkedPayments: Record<string, unknown>[] }).linkedPayments;
  expect(records).toHaveLength(1);
  return records[0]!;
}
it("keeps external reference, 1C ID, posting date, incoming date and currency tied to the linked payment", async () => {
  expect(await detail()).toMatchObject({
    id: id(821),
    number: "1C-42",
    incomingNumber: "00073",
    date: shared.Date,
    incomingDate: "2026-04-24T00:00:00",
    currency: "398",
    currencyLabel: "KZT",
  });
});
it("does not adopt a deleted or contradictory currency label", async () => {
  expect((await detail({ DeletionMark: true })).currencyLabel).toBeUndefined();
  expect((await detail({ БуквенныйКод: "USD" })).currencyLabel).toBeUndefined();
});
it.each(["0001-01-01T00:00:00", "2026-02-29", "2026-12-01T26:00:00", "unknown", false, null])(
  "invalid or empty date %s",
  (value) => {
    expect(externalDate(value)).toBeUndefined();
  },
);

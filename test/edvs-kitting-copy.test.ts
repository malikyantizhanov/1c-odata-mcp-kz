import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { baseStore, fake1C, id, ORG, type Row } from "./support/fake-1c.js";

const copy = "write.document.copy_document";
const sourceRef = id(81001);
const newDate = "2026-05-09T09:15:00";
const goods = [{ LineNumber: 1, Номенклатура_Key: id(81002), Количество: 3, Цена: 8, Сумма: 24 }];
const inputs = [
  {
    set: "Document_СчетНаОплатуПокупателю",
    fields: { ДоговорКонтрагента_Key: id(81003) },
    rows: { Товары: goods },
  },
  { set: "Document_РеализацияТоваровУслуг", fields: { Склад_Key: id(81004) }, rows: { Товары: goods } },
  {
    set: "Document_ПоступлениеТоваровУслуг",
    fields: { НомерВходящегоДокумента: "INV-X", ДатаВходящегоДокумента: newDate },
    rows: { Товары: goods },
  },
  {
    set: "Document_ПлатежноеПоручениеИсходящее",
    fields: { НазначениеПлатежа: "Оплата по учебному договору", СуммаДокумента: 24 },
    rows: {},
  },
  { set: "Document_СНТ", fields: { ТипСНТ: "Первичная", Получатель: ORG }, rows: { Товары: goods } },
];

function data(response: CallToolResult) {
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return response.structuredContent as Row;
}

function sample(c: (typeof inputs)[number]) {
  const store = baseStore();
  const original = {
    Ref_Key: sourceRef,
    Number: "SAMPLE-A",
    Date: "2026-05-01T10:00:00",
    Posted: true,
    DeletionMark: false,
    DataVersion: "source-version",
    Организация_Key: ORG,
    Комментарий: "Образец",
    ...c.fields,
    ...structuredClone(c.rows),
  };
  store[c.set] = [original];
  return { f: fake1C({ store }), original };
}

it.each(inputs)("законные реквизиты и правки сохраняются при копировании $set", async (c) => {
  const { f, original } = sample(c);
  const before = structuredClone(original);
  const hasGoods = !!c.rows.Товары;
  const input = {
    entitySet: c.set,
    ref: sourceRef,
    date: newDate,
    changes: { Комментарий: "Передано через changes" },
    fields: { Комментарий: "Новая копия" },
    ...(hasGoods ? { lines: [{ lineNumber: 1, fields: { Количество: 4, Сумма: 32 } }] } : {}),
  };
  const pre = data(await f.call(copy, input));
  expect(f.posts).toHaveLength(0);
  const confirm = { ...input, confirm: true, operationId: pre.operationId };
  const saved = data(await f.call(copy, confirm));
  expect(data(await f.call(copy, confirm)).ref).toBe(saved.ref);
  expect(saved.ref).not.toBe(sourceRef);
  expect(f.posts).toHaveLength(1);
  for (const doc of [pre.payload as Row, f.posts[0]!.body]) {
    expect(doc).toMatchObject({
      ...c.fields,
      Date: newDate,
      Организация_Key: ORG,
      Комментарий: "Новая копия",
      Posted: false,
    });
    if (hasGoods) expect(doc.Товары).toEqual([{ ...goods[0], Количество: 4, Сумма: 32 }]);
  }
  expect(original).toEqual(before);
  expect(f.actions).toEqual([]);
});

it.each(inputs)("служебные поля не переносятся на стадии просмотра и отправки $set", async (c) => {
  const { f } = sample(c);
  const service = {
    Ref_Key: sourceRef,
    Number: "OLD-NUMBER",
    Posted: true,
    DeletionMark: true,
    DataVersion: "old-version",
    СсылочныйИдентификатор: "old-id",
    "odata.etag": "old-tag",
  };
  const input = {
    entitySet: c.set,
    ref: sourceRef,
    fields: service,
    changes: { ...service, Комментарий: "Правка" },
  };
  const pre = data(await f.call(copy, input));
  data(await f.call(copy, { ...input, confirm: true, operationId: pre.operationId }));
  for (const doc of [pre.payload as Row, f.posts[0]!.body]) {
    expect(doc.Posted).toBe(false);
    expect(doc.Ref_Key).not.toBe(sourceRef);
    for (const k of ["Number", "DeletionMark", "DataVersion", "СсылочныйИдентификатор", "odata.etag"])
      expect(doc).not.toHaveProperty(k);
    expect(doc.Комментарий).toBe("Правка");
  }
});

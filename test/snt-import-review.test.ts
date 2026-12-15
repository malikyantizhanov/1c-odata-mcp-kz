import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fromHttpStatus, ODataError } from "../src/odata/errors.js";
import { WriteOperationJournal } from "../src/odata/write-journal.js";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { ITEM, RECEIPT } from "../src/tools/import-goods.js";
import { SNT } from "../src/tools/snt-create.js";
import { invoiceKey, receiptFingerprint } from "../src/tools/import-state.js";
import { BUYER, CONTRACT, fake1C, id, ORG, UNIT, VAT16, type Row } from "./support/fake-1c.js";
import {
  basisRef,
  copyArgs,
  zeroVat,
  draftArgs,
  ekRef,
  importBase,
  importStore,
  newSntRef,
  on,
  receiptArgs,
  vsRef,
} from "./support/snt-import.js";

const DRAFT = "write.snt.create_import_draft";
const LINK = "write.snt.link_import_receipt";
const PURCHASE = "write.purchase.create_import_receipt";
const COPY = "write.catalog.copy_import_item";
const POST = "write.document.post_document";
const SALE = "Document_РеализацияТоваровУслуг";
const message = (r: CallToolResult) => JSON.stringify(r.content);
const data = (r: CallToolResult) => {
  expect(r.isError, message(r)).toBeFalsy();
  return r.structuredContent as Row;
};
const lines = (r: Row, field: string) => r[field] as Row[];
const confirm = async (f: ReturnType<typeof fake1C>, tool: string, args: Row) => {
  const plan = data(await f.call(tool, args));
  return data(await f.call(tool, { ...args, confirm: true, operationId: plan.operationId }));
};

it("one live SNT per receipt even when the polymorphic OData filter silently misses it", async () => {
  const f = importBase(true);
  const read = f.conn.client.getCollection.bind(f.conn.client);
  vi.spyOn(f.conn.client, "getCollection").mockImplementation(async <T extends Row>(path: string) => {
    const filter = new URLSearchParams(path.split("?")[1]).get("$filter") ?? "";
    if (path.startsWith(SNT + "?") && filter.includes("ДокументОснование eq cast")) return { value: [] };
    return read<T>(path);
  });
  const plan = await f.call(DRAFT, draftArgs);
  if (!plan.isError)
    await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: data(plan).operationId });
  expect(
    f.store[SNT]!.filter((snt) => snt.ДокументОснование === basisRef).map((snt) => snt.НомерСНТ),
  ).toEqual(["5"]);
});

function saleStore() {
  const store = importStore();
  store.Catalog_ДоговорыКонтрагентов![0]!.ВидДоговора = "СПокупателем";
  return store;
}

it("a sale after an import uses the earlier sale sample for the same partner", async () => {
  const store = saleStore();
  const saleRef = id(801);
  store[SALE] = [
    {
      Ref_Key: saleRef,
      Date: "2026-03-13T10:00:00",
      Number: "16",
      Posted: true,
      DeletionMark: false,
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      Товары: [{ ...lines(store[RECEIPT]![0]!, "Товары")[0] }],
      СуммаДокумента: 30,
    },
  ];
  const imported = store[SNT]![0]!;
  store[SNT]!.push({
    ...imported,
    Ref_Key: id(802),
    Number: "-И-00003",
    НомерСНТ: "3",
    Date: "2026-03-01T10:00:00",
    ВидОперации: "Вывоз",
    ДокументОснование: id(803),
    ДокументОснование_Type: "StandardODATA." + SALE,
    Получатель: BUYER,
    Поставщик: ORG,
    ТоварыЭкспортныйКонтроль: [],
    ЕстьТоварыЭК: false,
  });
  const f = fake1C({ store, honorSelect: true });
  await confirm(f, DRAFT, draftArgs);
  await confirm(f, "write.snt.create_draft", { basisRef: saleRef, date: "2026-03-13" });
  const saleSnt = store[SNT]!.find((snt) => snt.ДокументОснование === saleRef)!;
  expect({
    operation: saleSnt.ВидОперации,
    customer: saleSnt.Получатель,
    extraGoods: lines(saleSnt, "ТоварыЭкспортныйКонтроль").map((r) => r.Товар),
  }).toEqual({ operation: "Вывоз", customer: BUYER, extraGoods: [] });
});

it("matching totals do not permit linking after the actual receipt goods change", async () => {
  const f = importBase();
  const saved = await confirm(f, DRAFT, draftArgs);
  const receipt = f.store[RECEIPT]![0]!;
  lines(receipt, "Товары")[0]!.Номенклатура_Key = ekRef;
  const args = { basisRef, sntRef: saved.ref };
  const preview = await f.call(LINK, args);
  if (!preview.isError) await f.call(LINK, { ...args, confirm: true });
  expect({
    posted: receipt.Posted,
    incoming: receipt.НомерВходящегоДокумента,
    patches: f.patches.length,
  }).toEqual({ posted: true, incoming: "I-8", patches: 0 });
});

it("a lost Unpost response leaves a posted receipt or reports that it is unposted", async () => {
  const f = importBase(true);
  const action = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementationOnce(async (path) => {
    await action(path);
    throw new Error("Соединение закрыто после выполнения команды");
  });
  const result = await f.call(LINK, { basisRef, sntRef: newSntRef, confirm: true });
  expect(result.isError).toBe(true);
  const receipt = f.store[RECEIPT]![0]!;
  expect(
    receipt.Posted === true || /требует проведения|не проведено|проведение отменено/i.test(message(result)),
    JSON.stringify({ posted: receipt.Posted, message: message(result) }),
  ).toBe(true);
});

it("repeated waybill lines with different printed masses can finish after preflight", async () => {
  const f = importBase();
  const good = receiptArgs.lines[0]!;
  const args = { ...receiptArgs, total: 200, lines: [good, { ...good, grossKg: 5.3 }] };
  const preflight = data(await f.call(PURCHASE, { ...args, checkSnt: true }));
  expect(lines((preflight.sntPreview as Row).payload as Row, "ТоварыВС").map((r) => r.ВесНетто)).toEqual([
    5, 5.3,
  ]);
  const receipt = await confirm(f, PURCHASE, args);
  data(await f.call(POST, { entitySet: RECEIPT, ref: receipt.ref, post: true, confirm: true }));
  expect(f.store[RECEIPT]!.at(-1)!.Posted).toBe(true);
  const snt = await f.call(DRAFT, {
    basisRef: receipt.ref,
    date: on,
    invoiceTotal: 200,
    invoiceLines: args.lines.map((r) => ({
      article: "100",
      quantity: r.quantity,
      price: r.price,
      amount: r.amount,
      grossKg: r.grossKg,
    })),
  });
  expect(lines(data(snt).payload as Row, "ТоварыВС").map((r) => r.ВесНетто)).toEqual([5, 5.3]);
});

it("a generic word shared by towels and gaskets does not choose the gasket as a copy template", async () => {
  const store = importStore();
  const gasket = store[ITEM]![0]!;
  Object.assign(gasket, { Description: "Комплект прокладок (100)", КодТНВЭД: "4016930005" });
  Object.assign(lines(store[SNT]![0]!, "ТоварыВС")[0]!, { КодТНВЭД: gasket.КодТНВЭД });
  const f = fake1C({ store, honorSelect: true });
  const args = {
    ...receiptArgs,
    checkSnt: true,
    lines: [{ ...receiptArgs.lines[0], name: "Комплект полотенец (300)" }],
  };
  const proposal = await f.call(PURCHASE, args);
  if (!proposal.isError) {
    const items = data(proposal).pendingItems as Row[];
    if (items?.length) await confirm(f, COPY, items[0]!);
  }
  expect(
    store[ITEM]!.filter((item) => item.Артикул === "300").map((r) => [r.Description, r.КодТНВЭД]),
  ).toEqual([]);
});

it("a different identified delivery may repeat the same basket at the same price", async () => {
  const f = importBase();
  const old = f.store[RECEIPT]![0]!;
  Object.assign(old, {
    Комментарий: "ТОРГ-12 № A-1 от 2026-03-01",
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "4",
  });
  const args = {
    ...receiptArgs,
    invoiceNumber: "A-2",
    invoiceDate: on,
    total: 70,
    lines: [
      { name: "Деталь малая (100)", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { name: "Клапан сборный (200)", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  expect(data(await f.call(PURCHASE, { ...args, checkSnt: true })).payload).toMatchObject({
    НомерВходящегоДокумента: "A-2",
  });
});

it("section F satisfies the explicitly requested FCA or stops for clarification", async () => {
  const f = importBase();
  f.store[SNT]![0]!.ДоговорПоставкиУсловияПоставки = "DAP";
  f.store.Catalog_ДоговорыКонтрагентов![0]!.УсловияПоставки = "FCA";
  const result = await f.call(DRAFT, draftArgs);
  if (!result.isError) expect((data(result).payload as Row).ДоговорПоставкиУсловияПоставки).toBe("FCA");
});

it("different delivery warehouses of the same organization require matching the receipt warehouse", async () => {
  const store = importStore();
  const recent = store[SNT]![0]!;
  const receipt = store[RECEIPT]![0]!;
  const olderBasis = id(811);
  store[RECEIPT]!.push(
    {
      ...receipt,
      Ref_Key: olderBasis,
      Number: "70",
      НомерВходящегоДокумента: "I-70",
      Date: "2026-03-01T09:00:00",
    },
    {
      ...receipt,
      Ref_Key: recent.ДокументОснование,
      Number: "71",
      НомерВходящегоДокумента: "I-71",
      Date: "2026-03-06T09:00:00",
      Склад_Key: id(812),
    },
  );
  store[SNT]!.push({
    ...recent,
    Ref_Key: id(813),
    Number: "-И-00003",
    НомерСНТ: "3",
    Date: "2026-03-01T11:00:00",
    ДокументОснование: olderBasis,
    СкладПолучатель: id(814),
    АдресДоставки: "Склад А",
    СкладДоставкиИдентификатор: "A",
  });
  Object.assign(recent, { АдресДоставки: "Склад Б", СкладДоставкиИдентификатор: "B" });
  const f = fake1C({ store, honorSelect: true });
  const result = await f.call(DRAFT, draftArgs);
  if (!result.isError)
    expect(data(result).payload).toMatchObject({ АдресДоставки: "Склад А", СкладПолучатель: id(814) });
});

it("one delivery address in the whole history is taken even for another receipt warehouse, with a note", async () => {
  const store = importStore();
  const recent = store[SNT]![0]!;
  const receipt = store[RECEIPT]![0]!;
  store[RECEIPT]!.push({
    ...receipt,
    Ref_Key: recent.ДокументОснование,
    Number: "71",
    НомерВходящегоДокумента: "I-71",
    Date: "2026-03-06T09:00:00",
    Склад_Key: id(812),
  });
  const f = fake1C({ store, honorSelect: true });
  const result = await f.call(DRAFT, draftArgs);
  expect(result.isError).not.toBe(true);
  expect(data(result).payload).toMatchObject({
    АдресДоставки: recent.АдресДоставки,
    СкладПолучатель: recent.СкладПолучатель,
  });
  expect(JSON.stringify(data(result).notes)).toContain("один адрес получателя");
});

it("an old SNT with the same warehouse written another way does not make the address ambiguous", async () => {
  const store = importStore();
  const recent = store[SNT]![0]!;
  for (let n = 0; n < 3; n++)
    store[SNT]!.push({
      ...recent,
      Ref_Key: id(830 + n),
      Number: "-И-0000" + String(n + 5),
      НомерСНТ: String(n + 5),
      Date: `2026-0${n + 1}-01T11:00:00`,
      ...(n === 0
        ? {
            АдресДоставки: "Казахстан, обл., с. Село, ул. Улица 7 д. 3",
            СкладДоставкиИдентификатор: "OLD",
            Date: "2022-10-13T11:00:00",
          }
        : {}),
    });
  const f = fake1C({ store, honorSelect: true });
  const result = await f.call(DRAFT, draftArgs);
  expect(result.isError).not.toBe(true);
  expect(data(result).payload).toMatchObject({ АдресДоставки: recent.АдресДоставки });
});

it("conflicting origin attributes of the very same item need a decision", async () => {
  const store = importStore();
  const recent = store[SNT]![0]!;
  store[SNT]!.push({
    ...recent,
    Ref_Key: id(821),
    Number: "-И-00003",
    Date: "2026-03-01T11:00:00",
    ТоварыВС: [{ ...lines(recent, "ТоварыВС")[0], Товар: vsRef, ПризнакПроисхождения: "1" }],
  });
  const f = fake1C({ store, honorSelect: true });
  const automatic = await f.call(DRAFT, draftArgs);
  const clarified = await f.call(DRAFT, { ...draftArgs, lineDecisions: [{ line: 1, origin: "1" }] });
  const chosen = automatic.isError
    ? undefined
    : lines(data(automatic).payload as Row, "ТоварыВС")[0]!.ПризнакПроисхождения;
  expect({ automatic: chosen, clarified: !clarified.isError }).toEqual({
    automatic: undefined,
    clarified: true,
  });
});

it("a manual receipt awaiting SNT, with identical supplier, date, rows and total, is a duplicate candidate", async () => {
  const f = importBase();
  const old = f.store[RECEIPT]![0]!;
  Object.assign(old, {
    Date: on + "T08:00:00",
    НомерВходящегоДокумента: "",
    ВидВходящегоДокумента: "",
    ДатаВходящегоДокумента: "0001-01-01T00:00:00",
    Комментарий: "",
  });
  const args = {
    ...receiptArgs,
    total: 70,
    lines: [
      { name: "Деталь малая (100)", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { name: "Клапан сборный (200)", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  const preflight = await f.call(PURCHASE, { ...args, checkSnt: true });
  if (!preflight.isError && !data(preflight).possibleDuplicates) await confirm(f, PURCHASE, args);
  expect(f.store[RECEIPT]!.map((r) => r.СуммаДокумента)).toEqual([70]);
});

it("an ordinary replay saves one article, one receipt on account 1330 and one linked draft", async () => {
  const f = importBase();
  const args = { ...receiptArgs, lines: [{ ...receiptArgs.lines[0]!, name: "Деталь малая (300)" }] };
  const first = data(await f.call(PURCHASE, { ...args, checkSnt: true }));
  const copy = (first.pendingItems as Row[])[0]!;
  const saveTwice = async (tool: string, input: Row) => {
    const preview = data(await f.call(tool, input));
    const request = { ...input, confirm: true, operationId: preview.operationId };
    const saved = data(await f.call(tool, request));
    expect(data(await f.call(tool, request)).ref).toBe(saved.ref);
    return saved;
  };
  const item = await saveTwice(COPY, copy);
  const receipt = await saveTwice(PURCHASE, args);
  data(await f.call(POST, { entitySet: RECEIPT, ref: receipt.ref, post: true, confirm: true }));
  const draft = await saveTwice(DRAFT, {
    basisRef: receipt.ref,
    date: on,
    weights: [{ line: 1, grossKg: 5 }],
  });
  const link = { basisRef: receipt.ref, sntRef: draft.ref, confirm: true };
  data(await f.call(LINK, link));
  data(await f.call(LINK, link));

  const record = f.store[RECEIPT]!.find((r) => r.Ref_Key === receipt.ref)!;
  const account = f.store.ChartOfAccounts_Типовой!.find((r) => r.Code === "1330")!;
  const rub = f.store.Catalog_Валюты!.find((r) => r.Code === "643")!;
  expect(record).toMatchObject({
    Posted: true,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: rub.Ref_Key,
    КурсВзаиморасчетов: 5.7,
    СуммаДокумента: 100,
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "5",
    ДатаВходящегоДокумента: on + "T00:00:00",
  });
  expect(lines(record, "Товары")).toMatchObject([
    { Номенклатура_Key: item.ref, СчетУчетаБУ_Key: account.Ref_Key },
  ]);
  expect(f.posts.map((p) => p.set)).toEqual([ITEM, RECEIPT, SNT]);
  expect(f.patches).toHaveLength(1);
});

it("a replay exposes the same short number and currency as the first confirmation", async () => {
  const f = importBase();
  const plan = data(await f.call(DRAFT, draftArgs));
  const request = { ...draftArgs, confirm: true, operationId: plan.operationId };
  const saved = data(await f.call(DRAFT, request));
  const replay = data(await f.call(DRAFT, request));
  expect(saved).toMatchObject({ sntNumber: "5", currency: "RUB" });
  expect(replay).toMatchObject({
    replayed: true,
    ref: saved.ref,
    total: 70,
    sntNumber: "5",
    currency: "RUB",
  });
});

it("a supplier identifier contradicted by the current counterparty card is not copied from history", async () => {
  const f = importBase();
  f.store.Catalog_Контрагенты![0]!.ИдентификационныйКодЛичности = "2".repeat(10);
  const result = await f.call(DRAFT, draftArgs);
  if (!result.isError) expect((data(result).payload as Row).ПоставщикИдентификатор).toBe("2".repeat(10));
});

it("checks the approved receipt before posting and the approved SNT before changing the incoming number", async () => {
  const f = importBase();
  const purchase = await confirm(f, PURCHASE, { ...receiptArgs, inspectExisting: true });
  const doc = f.store[RECEIPT]!.at(-1)!;
  const post = {
    entitySet: RECEIPT,
    ref: purchase.ref,
    post: true,
    confirm: true,
    expectedImport: purchase.basisFingerprint,
  };
  const rate = doc.КурсВзаиморасчетов;
  doc.КурсВзаиморасчетов = 6.1;
  expect((await f.call(POST, post)).isError).toBe(true);
  expect(doc.Posted).toBeFalsy();
  doc.КурсВзаиморасчетов = rate;
  data(await f.call(POST, post));
  const args = {
    basisRef: purchase.ref,
    date: on,
    inspectExisting: true,
    weights: [{ line: 1, grossKg: 5 }],
  };
  const saved = await confirm(f, DRAFT, args);
  const link = {
    basisRef: purchase.ref,
    sntRef: saved.ref,
    expectedReceipt: saved.basisFingerprint,
    expectedSnt: saved.sntFingerprint,
    confirm: true,
  };
  const row = lines(f.store[SNT]!.at(-1)!, "ТоварыВС")[0]!;
  row.ВесНетто = 6;
  expect((await f.call(LINK, link)).isError).toBe(true);
  expect(doc.НомерВходящегоДокумента).toBe(receiptArgs.invoiceNumber);
  row.ВесНетто = 5;
  data(await f.call(LINK, link));
  expect(data(await f.call(DRAFT, { basisRef: purchase.ref, inspectExisting: true }))).toMatchObject({
    existingSnt: { number: saved.sntNumber, status: "Черновик" },
    linked: true,
    receipt: { posted: true },
  });
  expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
});

it("accepts a checked manual match, distinguishes an identified delivery and still checks every line", async () => {
  const f = importBase();
  const original = f.store[RECEIPT]![0]!;
  const input = {
    ...draftArgs,
    invoiceNumber: "T-3",
    invoiceDate: on,
    invoiceTotal: 70,
    invoiceLines: [
      { article: "100", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { article: "200", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  expect((await f.call(DRAFT, { ...input, matchedReceiptRef: basisRef })).isError).toBe(true);
  original.НомерВходящегоДокумента = "";
  expect((await f.call(DRAFT, input)).isError).toBe(true);
  data(await f.call(DRAFT, { ...input, matchedReceiptRef: basisRef }));
  expect(
    (
      await f.call(DRAFT, {
        ...input,
        matchedReceiptRef: basisRef,
        invoiceLines: input.invoiceLines.map((r) => ({ ...r, article: "100" })),
      })
    ).isError,
  ).toBe(true);
});

it("keeps both repeated invoice masses in an explicit line mapping and rejects a mass outside the waybill", async () => {
  const f = importBase(),
    doc = f.store[RECEIPT]![0]!;
  const row = lines(doc, "Товары")[0]!;
  doc.Товары = [row, { ...row, LineNumber: "2" }];
  doc.СуммаДокумента = 60;
  const input = {
    basisRef,
    date: on,
    invoiceTotal: 60,
    invoiceLines: [3.5, 7].map((grossKg) => ({
      article: "100",
      quantity: 3,
      price: 10,
      amount: 30,
      grossKg,
    })),
  };
  expect((await f.call(DRAFT, input)).isError).toBe(true);
  const args = {
    ...input,
    weights: [
      { line: 1, grossKg: 7 },
      { line: 2, grossKg: 3.5 },
    ],
  };
  const p = data(await f.call(DRAFT, args)).payload as Row;
  expect(lines(p, "ТоварыВС").map((r) => r.ВесНетто)).toEqual([7, 3.5]);
  expect(
    (
      await f.call(DRAFT, {
        ...args,
        weights: [
          { line: 1, grossKg: 7 },
          { line: 2, grossKg: 7 },
        ],
      })
    ).isError,
  ).toBe(true);
});

it("prefers the current tax registration to history and refuses a contradictory printed INN", async () => {
  const f = importBase(),
    party = f.store.Catalog_Контрагенты![0]!,
    sample = f.store[SNT]![0]!;
  party.ИдентификационныйКодЛичности = "";
  party.НомерНалоговойРегистрацииВСтранеРезидентства = "2".repeat(10);
  expect(data(await f.call(DRAFT, draftArgs)).payload).toMatchObject({
    ПоставщикИдентификатор: "2".repeat(10),
  });
  expect((await f.call(DRAFT, { ...draftArgs, supplierInn: "1".repeat(10) })).isError).toBe(true);
  party.НомерНалоговойРегистрацииВСтранеРезидентства = "";
  sample.ПоставщикИдентификатор = "";
  expect(data(await f.call(DRAFT, draftArgs)).payload).toMatchObject({
    ПоставщикИдентификатор: sample.ГрузоотправительИдентификатор,
  });
  sample.ГрузоотправительИдентификатор = "";
  expect(data(await f.call(DRAFT, { ...draftArgs, supplierInn: "3".repeat(10) })).payload).toMatchObject({
    ПоставщикИдентификатор: "3".repeat(10),
  });
});

it("accepts an unambiguous article before a size in a waybill line", async () => {
  const f = importBase();
  expect(
    data(
      await f.call(PURCHASE, {
        ...receiptArgs,
        lines: [{ ...receiptArgs.lines[0], name: "Деталь (100) DN20" }],
      }),
    ).payload,
  ).toMatchObject({ Товары: [{ Номенклатура_Key: vsRef }] });
});

it("rejects an explicitly supplied import sample for a sale, and an outgoing sample with the wrong parties", async () => {
  const store = saleStore(),
    sample = store[SNT]![0]!,
    receipt = store[RECEIPT]![0]!,
    saleRef = id(880);
  store[SALE] = [{ ...receipt, Ref_Key: saleRef, Товары: [lines(receipt, "Товары")[0]] }];
  const f = fake1C({ store, honorSelect: true });
  const args = { basisRef: saleRef, date: on, sampleRef: sample.Ref_Key };
  expect((await f.call("write.snt.create_draft", args)).isError).toBe(true);
  Object.assign(sample, { ДокументОснование_Type: "StandardODATA." + SALE, ВидОперации: "Вывоз" });
  expect((await f.call("write.snt.create_draft", args)).isError).toBe(true);
  expect(f.posts).toHaveLength(0);
});

it("replays current facts and preserves the originally recorded number and amount after later edits in 1C", async () => {
  const f = importBase();
  const plan = data(await f.call(DRAFT, draftArgs));
  const args = { ...draftArgs, confirm: true, operationId: plan.operationId };
  const saved = data(await f.call(DRAFT, args));
  Object.assign(f.store[SNT]!.at(-1)!, { НомерСНТ: "6", СуммаДокумента: 77 });
  expect(data(await f.call(DRAFT, args))).toMatchObject({
    ref: saved.ref,
    sntNumber: "6",
    currency: "RUB",
    total: 77,
    recorded: { sntNumber: "5", total: 70, currency: "RUB" },
    problem: expect.stringMatching(/№ 6.*№ 5/),
    replayed: true,
  });
  expect(f.posts).toHaveLength(1);
});

it("checks the sale operation and rejects an incomplete sale before building any goods tables", async () => {
  const store = importStore();
  const receipt = store[RECEIPT]![0]!;
  const sample = store[SNT]![0]!;
  Object.assign(sample, {
    ВидОперации: "Вывоз",
    ДокументОснование_Type: "StandardODATA." + SALE,
    Поставщик: ORG,
    Получатель: BUYER,
  });
  const sale = {
    ...receipt,
    Ref_Key: id(887),
    ВидОперацииСНТ: "Реализация",
    Товары: [lines(receipt, "Товары")[0]!],
  };
  store[SALE] = [sale];
  const f = fake1C({ store, honorSelect: true });
  const args = { basisRef: sale.Ref_Key, date: on, sampleRef: sample.Ref_Key };
  expect((await f.call("write.snt.create_draft", args)).isError).toBe(true);
  sale.ВидОперацииСНТ = "Вывоз";
  sale.Товары.push({ Количество: 1, Сумма: 10 });
  const missing = await f.call("write.snt.create_draft", args);
  expect(missing.isError).toBe(true);
  expect(message(missing)).toMatch(/номенклатуру в строках реализации/);
  expect(f.posts).toHaveLength(0);
});

it("finds the latest import in descending date order without reading older pages", async () => {
  const f = importBase();
  Object.assign(f.conn.behavior, { pageSize: 1 });
  const latest = f.store[RECEIPT]![0]!;
  f.store[RECEIPT]!.push({ ...latest, Ref_Key: id(892), Date: "2025-01-01T00:00:00" });
  const read = vi.spyOn(f.conn.client, "getCollection");
  const found = data(
    await f.call("read.document.search_documents", {
      entitySet: RECEIPT,
      operationKind: "Импорт",
      limit: 1,
    }),
  );
  expect(found.rows).toMatchObject([{ ref: latest.Ref_Key }]);
  const pages = read.mock.calls.filter(([path]) => path.startsWith(RECEIPT + "?"));
  expect(pages).toHaveLength(1);
  // Дата по убыванию; ссылка вторым ключом — устойчивый порядок для курсора.
  expect(new URLSearchParams(pages[0]![0].split("?")[1]).get("$orderby")).toMatch(/^Date desc(,|$)/);
});

const status = "write.operation.status";
async function consent(f: ReturnType<typeof fake1C>, tool: string, args: Row) {
  const preview = data(await f.call(tool, args));
  return { ...args, confirm: true, operationId: preview.operationId };
}
async function linkArgs(f: ReturnType<typeof fake1C>) {
  const p = data(await f.call(DRAFT, { basisRef, inspectExisting: true }));
  expect(p.existingSnt).toMatchObject({ ref: newSntRef });
  expect(p.sntFingerprint).toHaveLength(64);
  expect(p.basisFingerprint).toHaveLength(64);
  return { basisRef, sntRef: newSntRef, expectedSnt: p.sntFingerprint, expectedReceipt: p.basisFingerprint };
}

it("does not create a duplicate when an F9 copy retains the previous invoice comment", async () => {
  const f = importBase();
  const existing = f.store[RECEIPT]![0]!;
  Object.assign(existing, {
    Комментарий: "ТОРГ-12 № A-1 от 2026-03-01",
    НомерВходящегоДокумента: receiptArgs.invoiceNumber,
    ДатаВходящегоДокумента: on + "T00:00:00",
  });
  const args = {
    ...receiptArgs,
    total: 70,
    inspectExisting: true,
    checkSnt: true,
    lines: [
      { name: "Деталь малая (100)", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { name: "Клапан сборный (200)", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  const plan = await f.call(PURCHASE, args);
  if (!plan.isError && data(plan).payload && !data(plan).possibleDuplicates)
    data(await f.call(PURCHASE, { ...args, confirm: true, operationId: data(plan).operationId }));
  expect(f.store[RECEIPT]!.map((r) => r.НомерВходящегоДокумента)).toEqual([receiptArgs.invoiceNumber]);
});

it("keeps the agreed nonresident flag through the link step", async () => {
  const f = importBase(true);
  const args = await linkArgs(f);
  f.store[SNT]!.at(-1)!.ПоставщикНерезидент = false;
  const result = await f.call(LINK, { ...args, confirm: true });
  expect({ ok: !result.isError, written: f.patches.length }).toEqual({ ok: false, written: 0 });
});

it("checks the warehouse after PATCH and before reposting an altered receipt", async () => {
  const f = importBase(true);
  const args = await linkArgs(f);
  const receipt = f.store[RECEIPT]![0]!;
  const patch = f.conn.client.patch.bind(f.conn.client);
  vi.spyOn(f.conn.client, "patch").mockImplementationOnce(async (...call) => {
    const written = await patch(...call);
    receipt.Склад_Key = id(921);
    return written;
  });
  const result = await f.call(LINK, { ...args, confirm: true });
  expect({ ok: !result.isError, postedChanged: receipt.Posted && receipt.Склад_Key === id(921) }).toEqual({
    ok: false,
    postedChanged: false,
  });
});

it("a lost Unpost response does not repost somebody else's changed goods as a restoration", async () => {
  const f = importBase(true);
  const args = await linkArgs(f);
  const receipt = f.store[RECEIPT]![0]!;
  const perform = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementationOnce(async (path) => {
    await perform(path);
    lines(receipt, "Товары")[0]!.Номенклатура_Key = ekRef;
    throw new Error("Потеря ответа на отмену проведения");
  });
  const result = await f.call(LINK, { ...args, confirm: true });
  expect(result.isError).toBe(true);
  expect({ postedChanged: receipt.Posted, message: JSON.stringify(result.content) }).toMatchObject({
    postedChanged: false,
    message: expect.stringMatching(/измен|расход|состав/i),
  });
});

it("checks explicitly supplied masses before reporting an existing SNT as linked", async () => {
  const f = importBase(true);
  Object.assign(f.store[RECEIPT]![0]!, {
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "5",
    ДатаВходящегоДокумента: on + "T00:00:00",
  });
  const r = await f.call(DRAFT, { ...draftArgs, inspectExisting: true });
  expect(lines(f.store[SNT]!.at(-1)!, "ТоварыВС")[0]!.ВесНетто).toBe(9999);
  if (!r.isError) expect(data(r).problem, "В запросе 8,5 кг, в существующей СНТ 9999 кг").toBeTruthy();
});

it("uses the single address of the latest three SNTs even if this supplier last delivered elsewhere", async () => {
  const store = importStore();
  const old = store[SNT]![0]!;
  Object.assign(old, { Date: "2026-03-01T12:00:00", АдресДоставки: "Старый адрес" });
  for (const n of [3, 4, 5]) {
    store[SNT]!.push({
      ...old,
      Ref_Key: id(940 + n),
      Date: "2026-03-0" + n + "T12:00:00",
      Number: "-И-0000" + n,
      НомерСНТ: String(n),
      Контрагент_Key: id(960),
      Поставщик: id(960),
      Грузоотправитель: id(960),
      АдресДоставки: "Новый адрес",
      СкладПолучатель: id(961),
      СкладДоставкиИдентификатор: "NEW",
      ДокументОснование: id(970 + n),
    });
  }
  const f = fake1C({ store, honorSelect: true });
  const saved = data(await f.call(DRAFT, await consent(f, DRAFT, draftArgs)));
  const doc = store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
  expect(doc.АдресДоставки).toBe("Новый адрес");
});

it("two generic words do not establish the commodity group for a new article", async () => {
  const store = importStore();
  Object.assign(store[ITEM]![0]!, { Description: "Комплект для прокладок (100)", КодТНВЭД: "4016930005" });
  lines(store[SNT]![0]!, "ТоварыВС")[0]!.КодТНВЭД = "4016930005";
  const f = fake1C({ store, honorSelect: true });
  const args = {
    ...receiptArgs,
    checkSnt: true,
    lines: [{ ...receiptArgs.lines[0]!, name: "Комплект для полотенец (300)" }],
  };
  const plan = await f.call(PURCHASE, args);
  if (!plan.isError) {
    const goods = data(plan).pendingItems as Row[] | undefined;
    if (goods?.length) {
      const copy = "write.catalog.copy_import_item";
      data(await f.call(copy, await consent(f, copy, goods[0]!)));
    }
  }
  expect(store[ITEM]!.filter((r) => r.Артикул === "300").map((r) => r.КодТНВЭД)).toEqual([]);
});

it("rejects an operationId from the same receipt when the request has different weights", async () => {
  const f = importBase();
  const request = await consent(f, DRAFT, draftArgs);
  const saved = data(await f.call(DRAFT, request));
  const changed = await f.call(DRAFT, {
    ...request,
    weights: [
      { line: 1, grossKg: 45 },
      { line: 2, grossKg: 22 },
    ],
  });
  expect(changed.isError).toBe(true);
  expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  expect(data(await f.call(DRAFT, request))).toMatchObject({
    ref: saved.ref,
    sntNumber: "5",
    replayed: true,
  });
});

it("after a real lost create response the journal replays the approved amount and number", async () => {
  const f = importBase();
  const request = await consent(f, DRAFT, draftArgs);
  const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...args) => {
    const response = await original(...args);
    if (args[0].startsWith(SNT + "?") && args[1] === "POST") throw new Error("Потеря ответа на запись СНТ");
    return response;
  });
  expect((await f.call(DRAFT, request)).isError).toBe(true);
  const reconciled = data(await f.call(status, { operationId: request.operationId }));
  expect(reconciled.status).toBe("found_reconciled");
  const saved = f.store[SNT]!.find((r) => r.Ref_Key === reconciled.ref)!;
  Object.assign(saved, { НомерСНТ: "99", СуммаДокумента: 170 });
  const replay = data(await f.call(DRAFT, request));
  expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  expect(replay).toMatchObject({
    sntNumber: "99",
    total: 170,
    currency: "RUB",
    replayed: true,
    recorded: { sntNumber: "5", total: 70, currency: "RUB" },
    problem: expect.stringMatching(/№ 99.*№ 5/),
  });
});

it("preserves continuous sale SNT numbering when its example has two sections", async () => {
  const store = saleStore();
  const saleSet = "Document_РеализацияТоваровУслуг";
  const saleRef = id(987);
  store[saleSet] = [
    {
      ...store[RECEIPT]![0],
      Ref_Key: saleRef,
      ДоговорКонтрагента_Key: CONTRACT,
      ВидОперации: "Реализация",
      Организация_Key: ORG,
      Контрагент_Key: BUYER,
    },
  ];
  const sample = store[SNT]![0]!;
  Object.assign(sample, {
    ВидОперации: "Реализация",
    ДокументОснование_Type: "StandardODATA." + saleSet,
    ДокументОснование: id(986),
    Поставщик: ORG,
    Получатель: BUYER,
  });
  lines(sample, "ТоварыВС")[0]!.НомерСтрокиСНТ = 1;
  lines(sample, "ТоварыЭкспортныйКонтроль")[0]!.НомерСтрокиСНТ = 2;
  const f = fake1C({ store, honorSelect: true });
  const tool = "write.snt.create_draft";
  const saved = data(await f.call(tool, await consent(f, tool, { basisRef: saleRef, date: on })));
  const doc = store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
  expect(
    ["ТоварыВС", "ТоварыЭкспортныйКонтроль"].flatMap((k) => lines(doc, k).map((r) => r.НомерСтрокиСНТ)),
  ).toEqual([1, 2]);
});

it("accepts equal OData decimal strings for an approved receipt", async () => {
  const f = importBase();
  const args = { ...receiptArgs, inspectExisting: true, checkSnt: true };
  const preview = data(await f.call(PURCHASE, args));
  const saved = data(await f.call(PURCHASE, { ...args, confirm: true, operationId: preview.operationId }));
  const receipt = f.store[RECEIPT]!.find((r) => r.Ref_Key === saved.ref)!;
  receipt.СуммаДокумента = "100.00";
  lines(receipt, "Товары")[0]!.Количество = "4.000";
  const posted = await f.call("write.document.post_document", {
    entitySet: RECEIPT,
    ref: saved.ref,
    post: true,
    expectedImport: preview.basisFingerprint,
    confirm: true,
  });
  expect(data(posted).posted).toBe(true);
});

it.each([
  [PURCHASE, RECEIPT, { ...receiptArgs, inspectExisting: true, checkSnt: true }],
  [DRAFT, SNT, draftArgs],
  ["write.catalog.copy_import_item", ITEM, copyArgs],
] as const)(
  "blocks another consent for %s while the previous POST can still arrive in 1C",
  async (tool, entity, args) => {
    const f = importBase();
    const initial = f.store[entity]!.length;
    const first = await consent(f, tool, args);
    const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let releaseFirst: (() => Promise<unknown>) | undefined;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...call) => {
      if (!releaseFirst && call[0].startsWith(entity + "?") && call[1] === "POST") {
        releaseFirst = () => original(...call);
        throw new Error("Истекло ожидание ответа, 1С ещё обрабатывает POST");
      }
      return original(...call);
    });
    expect((await f.call(tool, first)).isError).toBe(true);
    const observed = data(await f.call(status, { operationId: first.operationId }));
    expect(observed.status).toBe("not_found");
    const another = await f.call(tool, args);
    if (!another.isError && data(another).payload)
      await f.call(tool, { ...args, confirm: true, operationId: data(another).operationId });
    await releaseFirst!();
    const written = f.store[entity]!.slice(initial).map((r) => ({
      ref: r.Ref_Key,
      article: r.Артикул,
      invoice: r.НомерВходящегоДокумента,
      snt: r.НомерСНТ,
      basis: r.ДокументОснование,
    }));
    expect(written).toHaveLength(1);
  },
);

it("two commodity descriptions sharing only a family word and a use do not prove the same TN VED", async () => {
  const store = importStore();
  Object.assign(store[ITEM]![0]!, {
    Description: "Набор кухонных ножей (100)",
    НаименованиеПолное: "Набор кухонных ножей (100)",
    КодТНВЭД: "8211920000",
  });
  lines(store[SNT]![0]!, "ТоварыВС")[0]!.КодТНВЭД = "8211920000";
  const f = fake1C({ store, honorSelect: true });
  const r = await f.call(PURCHASE, {
    ...receiptArgs,
    checkSnt: true,
    lines: [{ ...receiptArgs.lines[0]!, name: "Набор кухонных полотенец (300)" }],
  });
  if (!r.isError && (data(r).pendingItems as Row[])?.length) {
    const copy = "write.catalog.copy_import_item";
    const args = (data(r).pendingItems as Row[])[0]!;
    data(await f.call(copy, await consent(f, copy, args)));
  }
  expect(store[ITEM]!.filter((r) => r.Артикул === "300").map((r) => r.КодТНВЭД)).toEqual([]);
});

it("does not report a linked SNT for a waybill issued by a different named supplier without INN", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  Object.assign(receipt, {
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "5",
    ДатаВходящегоДокумента: on + "T00:00:00",
    Комментарий: "ТОРГ-12 № T-2 от " + on,
  });
  const existing = f.store[SNT]!.at(-1)!;
  lines(existing, "ТоварыВС")[0]!.ВесНетто = 8.5;
  lines(existing, "ТоварыЭкспортныйКонтроль")[0]!.ВесНетто = 0.45;
  const r = await f.call(DRAFT, {
    ...draftArgs,
    inspectExisting: true,
    invoiceNumber: "T-2",
    invoiceDate: on,
    invoiceTotal: 70,
    supplierName: "Совершенно другой поставщик",
    invoiceLines: [
      { article: "100", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { article: "200", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  });
  if (!r.isError) expect(data(r)).not.toMatchObject({ linked: true });
});

it("honours the accountant's zero VAT when previous import drafts used a positive rate", async () => {
  const f = importBase();
  const sample = f.store[SNT]![0]!;
  const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"];
  for (const section of sections) {
    Object.assign(lines(sample, section)[0]!, { СтавкаНДС_Key: VAT16, БезНДС: false });
  }
  const saved = data(await f.call(DRAFT, await consent(f, DRAFT, draftArgs)));
  const doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
  const rates = sections.flatMap((section) => lines(doc, section).map((r) => r.СтавкаНДС_Key));
  expect(rates).toEqual([zeroVat, zeroVat]);
});

const connectorRoot = resolve(import.meta.dirname, "..");
const backend =
  process.env.SNT_REVIEW_BACKEND ??
  resolve(dirname(connectorRoot), basename(connectorRoot).replace("1c-odata-mcp-kz", "rag-buh"), "backend");
const dependencyEnv = resolve(dirname(connectorRoot), "rag-buh/backend/venv");
function pythonForBackend() {
  const local = [
    resolve(backend, "venv/bin/python"),
    resolve(backend, ".venv/bin/python"),
    resolve(dependencyEnv, "bin/python"),
  ].find(existsSync);
  if (process.env.SNT_REVIEW_PYTHON || local) return process.env.SNT_REVIEW_PYTHON ?? local!;
  const uv = spawnSync("uv", ["--no-cache", "python", "find", "--offline", "3.13"], { encoding: "utf8" });
  return uv.stdout?.trim() || "python3.13";
}

it
  .skipIf(!process.env.SNT_REVIEW_BACKEND && !existsSync(resolve(backend, "tests/test_snt_import_review.py")))
  .each([
    "known",
    "new",
    "lost_reply",
    "changed_group",
    "pick_existing",
    "different_delivery",
    "changed_after_snt",
  ])(
  "backend card and real connector over stdio (%s)",
  async (mode) => {
    const f = importBase();
    if (mode === "pick_existing" || mode === "different_delivery") {
      const receipt = f.store[RECEIPT]![0]!;
      const goods = (receipt.Товары as Row[])[0]!;
      Object.assign(receipt, {
        СуммаДокумента: 100,
        НомерВходящегоДокумента: "",
        ДатаВходящегоДокумента: "0001-01-01T00:00:00",
        Товары: [{ ...goods, Количество: 4, Цена: 25, Сумма: 100 }],
      });
    }
    const child = spawn(
      pythonForBackend(),
      [
        "-m",
        "pytest",
        "-o",
        "addopts=",
        "-sq",
        "-p",
        "no:warnings",
        "-p",
        "no:cacheprovider",
        "--tb=short",
        "tests/test_snt_import_review.py::test_signed_card_with_actual_connector",
      ],
      {
        cwd: backend,
        env: {
          ...process.env,
          SNT_REVIEW_RPC_CASE: mode,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONPATH: [
            backend,
            process.env.PYTHONPATH,
            resolve(dependencyEnv, "lib/python3.13/site-packages"),
          ]
            .filter(Boolean)
            .join(":"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const result = new Promise<number | null>((done, reject) => {
      child.once("error", reject);
      child.once("close", done);
    });
    const output: string[] = [];
    child.stderr.on("data", (s) => output.push(String(s)));
    const input = createInterface({ input: child.stdout });
    const toolBySet = new Map([
      [ITEM, "write.catalog.copy_import_item"],
      [RECEIPT, "write.purchase.create_import_receipt"],
      [SNT, "write.snt.create_import_draft"],
    ]);
    try {
      for await (const line of input) {
        if (!line.startsWith("@@SNT ")) {
          output.push(line);
          continue;
        }
        const command = JSON.parse(line.slice(6));
        let answer;
        if (command.card) {
          if (mode === "changed_group") f.store[ITEM]![0]!.Parent_Key = id(998);
          answer = {};
        } else if (command.state) {
          const receipt = f.store[RECEIPT]!.at(-1)!;
          answer = {
            created: f.posts.map((p) => toolBySet.get(p.set)),
            posted: receipt.Posted,
            linked: receipt.НомерВходящегоДокумента,
          };
        } else {
          const r = await f.call(command.tool, command.args);
          answer = { data: r.structuredContent, text: JSON.stringify(r.content), failed: !!r.isError };
          if (
            mode === "changed_after_snt" &&
            command.tool === "write.snt.create_import_draft" &&
            command.args.confirm &&
            !r.isError
          )
            f.store[SNT]!.at(-1)!.АдресДоставки = "Тестовый склад после изменения";
          if (
            mode === "lost_reply" &&
            command.tool === "write.snt.create_import_draft" &&
            command.args.confirm &&
            !r.isError
          )
            answer = {
              data: undefined,
              text: "Результат подтверждения неизвестен: потерян ответ.",
              failed: true,
            };
        }
        child.stdin.write(JSON.stringify(answer) + "\n");
      }
      expect(await result, output.join("\n")).toBe(0);
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  },
  30000,
);

it("a fresh journal instance keeps only the unresolved business identity blocked until reconciliation", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "import-journal-"));
  try {
    const first = new WriteOperationJournal(dir, "test", "https://local.invalid/");
    const restarted = new WriteOperationJournal(dir, "test", "https://local.invalid/");
    const op = randomUUID(),
      retry = randomUUID();
    const identity = [DRAFT, basisRef];
    const fields = { ВидОперации: "Ввоз", НомерСНТ: "5", Date: on, СуммаДокумента: 70 };
    await first.prepare(op, SNT, fields, "args", id(971));
    await expect(
      first.withImportClaim(
        identity,
        { id: op, hash: "args" },
        async () => false,
        () =>
          first.execute(op, SNT, fields, "args", async () => {
            throw new Error("Lost response");
          }),
      ),
    ).rejects.toThrow();
    await restarted.prepare(retry, SNT, fields, "args", id(972));
    const send = vi.fn(async () => "write");
    await expect(
      restarted.withImportClaim(identity, { id: retry, hash: "args" }, async () => false, send),
    ).rejects.toThrow(op);
    expect(send).not.toHaveBeenCalled();
    await expect(
      restarted.withImportClaim(
        [DRAFT, id(973)],
        undefined,
        async () => false,
        async () => "other",
      ),
    ).resolves.toBe("other");
    await restarted.reconcile(op, { ...fields, Ref_Key: id(971) });
    expect((await restarted.lookup(op))?.result).toMatchObject({ НомерСНТ: "5", СуммаДокумента: "70" });
    await expect(
      restarted.withImportClaim(
        identity,
        undefined,
        async () => false,
        async () => "check",
      ),
    ).resolves.toBe("check");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("the saved receipt version is checked before linking even with the same totals and item refs", async () => {
  const f = importBase(true),
    receipt = f.store[RECEIPT]![0]!;
  receipt.DataVersion = "version1";
  const pre = data(await f.call(DRAFT, { basisRef, inspectExisting: true }));
  receipt.DataVersion = "version2";
  const stopped = await f.call(LINK, {
    basisRef,
    sntRef: newSntRef,
    expectedReceiptVersion: pre.basisVersion,
    confirm: true,
  });
  expect(stopped.isError).toBe(true);
  expect(receipt.Posted).toBe(true);
  expect(f.patches).toHaveLength(0);
});

it("for an F9 conflict the header is shown for explicit reconciliation and survives the link", async () => {
  const f = importBase(true),
    r = f.store[RECEIPT]![0]!;
  const source = { invoiceNumber: "T-2", invoiceDate: on };
  const waybill = {
    ...receiptArgs,
    ...source,
    total: 70,
    lines: [
      { name: "Деталь малая (100)", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { name: "Клапан сборный (200)", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  Object.assign(r, {
    НомерВходящегоДокумента: source.invoiceNumber,
    ДатаВходящегоДокумента: on,
    ВидВходящегоДокумента: "Накладная",
    Комментарий: "ТОРГ-12 № A-1 от 2026-01-01",
  });
  const candidate = data(await f.call(PURCHASE, { ...waybill, inspectExisting: true }));
  expect(candidate).toMatchObject({
    sourceConflict: true,
    possibleDuplicates: [
      {
        ref: basisRef,
        headerInvoice: { number: "T-2", date: on },
        commentInvoice: { number: "A-1", date: "2026-01-01" },
      },
    ],
  });
  const plan = data(
    await f.call(DRAFT, { basisRef, ...source, inspectExisting: true, matchedReceiptRef: basisRef }),
  );
  expect(plan.existingSnt).toMatchObject({ ref: newSntRef });
  data(await f.call(LINK, { basisRef, sntRef: newSntRef, ...source, confirm: true }));
  expect(r.Комментарий).toContain("Источник поступления: ТОРГ-12 № T-2 от " + on);
  expect(data(await f.call(PURCHASE, { ...waybill, inspectExisting: true })).existingReceipt).toMatchObject({
    ref: basisRef,
  });
});

it("keeps the historical without-VAT flag when replacing a positive rate in both sections", async () => {
  const f = importBase();
  const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"];
  for (const section of sections)
    Object.assign(lines(f.store[SNT]![0]!, section)[0]!, {
      СтавкаНДС_Key: VAT16,
      СтавкаНДСЧисло: 16,
      СуммаНДС: 11,
      БезНДС: true,
    });
  const preview = data(await f.call(DRAFT, draftArgs));
  expect(preview.notes).toEqual(expect.arrayContaining([expect.stringMatching(/НДС.*0 %/i)]));
  const saved = data(await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: preview.operationId }));
  const doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
  for (const section of sections)
    expect(lines(doc, section)[0]).toMatchObject({
      СтавкаНДС_Key: zeroVat,
      СтавкаНДСЧисло: 0,
      СуммаНДС: 0,
      БезНДС: true,
    });
});

it("compares OData decimal numbers exactly including scientific notation and signed zero", () => {
  const state = (price: string | number, rate: string | number) =>
    receiptFingerprint({ КурсВзаиморасчетов: rate, Товары: [{ Цена: price }] });
  expect(state(1e-7, "0")).toBe(state("0.0000001000", "-0.000"));
  expect(state("1000000000000000.01", "1.20")).not.toBe(state("1000000000000000.02", 1.2));
});

it.each(["opaque", "412"])("stops the receipt link after %s without a recovery Post", async (mode) => {
  const f = importBase(true);
  if (mode === "opaque") f.store[RECEIPT]![0]!.DataVersion = "opaque";
  const args = await linkArgs(f);
  const http = vi.mocked(f.conn.client.request);
  const perform = http.getMockImplementation()!;
  let patches = 0;
  http.mockImplementation(async (...params) => {
    if (params[1] === "PATCH") {
      patches++;
      throw new ODataError({ kind: "bad_request", status: 412, message: "412" });
    }
    return perform(...params);
  });
  const result = await f.call(LINK, { ...args, confirm: true });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    incomplete: true,
    savedRef: basisRef,
    ...(mode === "opaque" ? { versionCheck: "unavailable" } : { outcome: "incomplete", posted: false }),
  });
  expect(patches).toBe(mode === "opaque" ? 0 : 1);
  expect(f.actions).toEqual([RECEIPT + "/Unpost"]);
});

it("does not repost a receipt after a version jump on the link PATCH", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  receipt.DataVersion = "AAAAAAAAAAA=";
  const args = await linkArgs(f);
  const http = vi.mocked(f.conn.client.request);
  const perform = http.getMockImplementation()!;
  http.mockImplementation(async (...params) => {
    const [path, method] = params;
    if (path.startsWith(RECEIPT + "(")) {
      if (method === "PATCH") receipt.DataVersion = "AAAAAAAAAAI=";
    }
    return perform(...params);
  });
  const review = await f.call(LINK, { ...args, confirm: true });
  expect(review.isError).toBe(true);
  expect(review.structuredContent).toMatchObject({
    outcome: "applied_with_conflict",
    posted: false,
    verified: false,
  });
  expect(f.actions).toEqual([RECEIPT + "/Unpost"]);
});

it("refuses a later receipt version after the link PATCH even with the same basket", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  receipt.DataVersion = "AAAAAAAAAAA=";
  const args = await linkArgs(f);
  const patch = f.conn.client.patch.bind(f.conn.client);
  vi.spyOn(f.conn.client, "patch").mockImplementationOnce(async (...args) => {
    const patched = await patch(...args);
    receipt.DataVersion = "later";
    return { ...patched, DataVersion: "after-link" };
  });
  const result = await f.call(LINK, { ...args, confirm: true });
  expect(result.isError).toBe(true);
  expect(message(result)).toMatch(/не проведено/);
  expect(receipt.Posted).toBe(false);
});

it("requests review when an Unpost times out and the published version has advanced", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  receipt.DataVersion = "AAAAAAAAAAA=";
  const args = await linkArgs(f);
  const perform = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementationOnce(async (path, tag) => {
    expect(tag).toMatchObject({ DataVersion: "AAAAAAAAAAA=" });
    await perform(path, tag);
    receipt.DataVersion = "unknown-change";
    throw new Error("Ответ об отмене проведения потерян");
  });
  const result = await f.call(LINK, { ...args, confirm: true });
  expect(result.isError).toBe(true);
  expect(message(result)).toMatch(/требует проведения/);
  expect(receipt.Posted).toBe(false);
});

it("also checks the version of an existing unposted import before its first Post", async () => {
  const f = importBase();
  const receipt = f.store[RECEIPT]![0]!;
  Object.assign(receipt, { Posted: false, DataVersion: "at-preview" });
  const pre = data(await f.call(DRAFT, { ...draftArgs, inspectExisting: true }));
  const args = {
    entitySet: RECEIPT,
    ref: basisRef,
    post: true,
    expectedImport: pre.basisFingerprint,
    expectedImportVersion: pre.basisVersion,
  };
  data(await f.call(POST, args));
  receipt.DataVersion = "edited";
  const result = await f.call(POST, { ...args, confirm: true });
  expect(result.isError).toBe(true);
  expect(message(result)).toMatch(/не проведено/);
  expect(receipt.Posted).toBe(false);
});

it("checks the current supplier even if an existing SNT happens to name the other seller", async () => {
  const f = importBase(true);
  f.store[SNT]!.at(-1)!.ПоставщикНаименование = "Другой поставщик";
  const result = data(
    await f.call(DRAFT, { basisRef, inspectExisting: true, supplierName: "Другой поставщик" }),
  );
  expect(result.problem).toMatch(/поставщик/i);
  expect(result.linked).toBeUndefined();
});

it("returns the existing SNT without requesting masses when none were supplied", async () => {
  const f = importBase(true);
  const result = data(await f.call(DRAFT, { basisRef, inspectExisting: true, weights: [] }));
  expect(result.existingSnt).toMatchObject({ ref: newSntRef });
  expect(result.problem).toBeUndefined();
});

const sections = ["ТоварыВС", "ТоварыЭкспортныйКонтроль"];
type Base = ReturnType<typeof fake1C>;
async function prepare(f: Base, tool: string, args: Row) {
  const plan = data(await f.call(tool, args));
  expect(plan.operationId).toBeTruthy();
  return { ...args, confirm: true, operationId: plan.operationId };
}
function lag(f: Base, entity: string) {
  let pending: (() => Promise<unknown>) | undefined;
  const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...call) => {
    if (!pending && call[0].startsWith(entity + "?") && call[1] === "POST") {
      pending = () => original(...call);
      throw new Error("HTTP timeout");
    }
    return original(...call);
  });
  return async () => {
    expect(pending).toBeTypeOf("function");
    await pending!();
  };
}

it.each([
  [DRAFT, SNT, draftArgs],
  [PURCHASE, RECEIPT, receiptArgs],
  [COPY, ITEM, copyArgs],
] as const)(
  "a replacement connector without its previous journal cannot duplicate %s",
  async (tool, entity, args) => {
    const first = importBase();
    const restarted = fake1C({ store: first.store, honorSelect: true });
    const initial = first.store[entity]!.length;
    const a = await prepare(first, tool, args);
    const arrive = lag(first, entity);
    expect((await first.call(tool, a)).isError).toBe(true);
    const preview = await restarted.call(tool, args);
    if (!preview.isError)
      await restarted.call(tool, { ...args, confirm: true, operationId: data(preview).operationId });
    await arrive();
    expect(first.store[entity]!.slice(initial).map((r) => r.Ref_Key)).toHaveLength(1);
  },
);

it("a restarted worker can continue when durable status proves no POST had started", async () => {
  const first = importBase();
  const restarted = fake1C({ store: first.store, honorSelect: true });
  const a = await prepare(first, DRAFT, draftArgs);
  // Снимок стабильных файлов точно в интервале между получением блокировки и входом в execute.
  vi.spyOn(first.conn.client, "create").mockImplementationOnce(async () => {
    await cp(first.conn.behavior.writeJournalDir, restarted.conn.behavior.writeJournalDir, {
      recursive: true,
    });
    throw new Error("Завершение процесса до POST");
  });
  expect((await first.call(DRAFT, a)).isError).toBe(true);
  const observed = data(await restarted.call(status, { operationId: a.operationId }));
  expect(observed.status).toBe("prepared");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 400 * 86400000);
  try {
    const independent = await restarted.call(COPY, copyArgs);
    expect(independent.isError).toBeFalsy(); // запускает штатную чистку старого журнала
    const attempt = await restarted.call(DRAFT, draftArgs);
    expect(first.posts).toHaveLength(0);
    expect(attempt.isError, message(attempt)).toBeFalsy();
  } finally {
    clock.mockRestore();
  }
});

it("a definitive rejection releases the same invoice for a new consent", async () => {
  const f = importBase();
  const a = await prepare(f, PURCHASE, receiptArgs);
  const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  let rejected = false;
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...call) => {
    if (!rejected && call[0].startsWith(RECEIPT + "?") && call[1] === "POST") {
      rejected = true;
      throw new ODataError({ kind: "bad_request", status: 400, message: "Запись отклонена 1С" });
    }
    return original(...call);
  });
  expect((await f.call(PURCHASE, a)).isError).toBe(true);
  expect(data(await f.call(status, { operationId: a.operationId })).status).toBe("rejected");
  data(await f.call(PURCHASE, await prepare(f, PURCHASE, receiptArgs)));
  expect(f.posts.filter((p) => p.set === RECEIPT)).toHaveLength(1);
});

it("a gateway that definitively rejected the request does not block this invoice indefinitely", async () => {
  const f = importBase();
  const a = await prepare(f, PURCHASE, receiptArgs);
  const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...call) => {
    if (call[0].startsWith(RECEIPT + "?") && call[1] === "POST") {
      throw fromHttpStatus(429, "https://local.invalid", "Превышен лимит. Запрос не передан в 1С.");
    }
    return original(...call);
  });
  expect((await f.call(PURCHASE, a)).isError).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 400 * 86400000);
  try {
    const observed = data(await f.call(status, { operationId: a.operationId }));
    const attempt = await f.call(PURCHASE, receiptArgs);
    expect(f.posts).toHaveLength(0);
    const next = message(attempt) + " " + observed.note;
    expect(!attempt.isError || /ручн.*(?:свер|снят|закр)|подтверд.*отсутств/i.test(next), next).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("upgrading with a pending receipt from the previous journal format cannot double the same invoice", async () => {
  const f = importBase();
  const initial = f.store[RECEIPT]!.length;
  const preview = data(await f.call(PURCHASE, receiptArgs));
  const id = String(preview.operationId);
  const previous = new WriteOperationJournal(
    f.conn.behavior.writeJournalDir,
    f.conn.cfg.name,
    f.conn.cfg.baseUrl,
  );
  const old = (await previous.lookup(id))!;
  const payload = preview.payload as Row;
  // До cf52a2a execute вызывался без withImportClaim; такой JSON остаётся в общем каталоге при обновлении.
  await expect(
    previous.execute(id, RECEIPT, payload, old.requestHash, async () => {
      throw new Error("Ответ не получен");
    }),
  ).rejects.toThrow();
  expect(await previous.lookup(id)).toMatchObject({ state: "outcome_unknown" });
  expect((await previous.lookup(id))!.importClaim).toBeUndefined();
  const r = await f.call(PURCHASE, receiptArgs);
  if (!r.isError) await f.call(PURCHASE, { ...receiptArgs, confirm: true, operationId: data(r).operationId });
  await f.conn.client.request(RECEIPT + "?$format=json", "POST", { ...payload, Ref_Key: old.refKey });
  expect(f.store[RECEIPT]!.slice(initial).map((x) => x.НомерВходящегоДокумента)).toEqual(["T-2"]);
});

it("an F9 copy with a stale comment cannot hide the actual invoice from the accountant", async () => {
  const f = importBase();
  const right = f.store[RECEIPT]![0]!;
  Object.assign(right, { НомерВходящегоДокумента: "T-2", ДатаВходящегоДокумента: on, Комментарий: "" });
  const wrong = {
    ...right,
    Ref_Key: id(750),
    Number: "00000000079",
    НомерВходящегоДокумента: "T-3",
    Комментарий: "ТОРГ-12 № T-2 от " + on,
  };
  f.store[RECEIPT]!.push(wrong);
  const args = {
    ...receiptArgs,
    total: 70,
    inspectExisting: true,
    lines: [
      { name: "Деталь малая (100)", quantity: 3, price: 10, amount: 30, grossKg: 8.5 },
      { name: "Клапан сборный (200)", quantity: 2, price: 20, amount: 40, grossKg: 0.45 },
    ],
  };
  const preview = data(await f.call(PURCHASE, args));
  const selected = await f.call(DRAFT, {
    ...draftArgs,
    basisRef: wrong.Ref_Key,
    matchedReceiptRef: wrong.Ref_Key,
    invoiceNumber: "T-2",
    invoiceDate: on,
  });
  expect(selected.isError).toBe(true);
  const candidates = (preview.possibleDuplicates ?? []) as Row[];
  if (preview.existingReceipt) candidates.push(preview.existingReceipt as Row);
  expect(candidates.map((r) => r.number)).toContain("00000000078");
});

it("a current SNT must still match the posted receipt at return, including with a receipt ETag", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  const snt = f.store[SNT]!.at(-1)!;
  receipt.DataVersion = "r1";
  snt.DataVersion = "s1";
  const snapshot = data(await f.call(DRAFT, { basisRef, inspectExisting: true }));
  const act = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementation(async (path, tag) => {
    if (path.includes("/Post?")) {
      expect(tag).toBe('W/"r1"');
      Object.assign(snt, { НомерСНТ: "6", DataVersion: "s2" }); // меняется другой объект, ETag поступления прежний
    }
    return await act(path, tag);
  });
  const result = await f.call(LINK, {
    basisRef,
    sntRef: newSntRef,
    expectedSnt: snapshot.sntFingerprint,
    expectedReceipt: snapshot.basisFingerprint,
    expectedReceiptVersion: snapshot.basisVersion,
    expectedSntVersion: snapshot.sntVersion,
    confirm: true,
  });
  expect({
    success: !result.isError,
    posted: receipt.Posted,
    incoming: receipt.НомерВходящегоДокумента,
    currentSnt: snt.НомерСНТ,
  }).not.toMatchObject({ success: true, posted: true, incoming: "5", currentSnt: "6" });
});

it("the printed supplier must match both the counterparty and the name in the existing linked SNT", async () => {
  const f = importBase(true);
  Object.assign(f.store[RECEIPT]![0]!, {
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "5",
    ДатаВходящегоДокумента: on,
  });
  Object.assign(f.store[SNT]!.at(-1)!, {
    ПоставщикНаименование: "Другая организация",
    ГрузоотправительНаименование: "Другая организация",
  });
  const r = data(await f.call(DRAFT, { basisRef, inspectExisting: true, supplierName: "Поставщик" }));
  expect(r).not.toMatchObject({ linked: true });
});

it("a linked import showing positive VAT cannot be reported as complete without mentioning tax", async () => {
  const f = importBase(true);
  Object.assign(f.store[RECEIPT]![0]!, {
    ВидВходящегоДокумента: "СНТ",
    НомерВходящегоДокумента: "5",
    ДатаВходящегоДокумента: on,
  });
  for (const key of sections)
    Object.assign(lines(f.store[SNT]!.at(-1)!, key)[0]!, {
      СтавкаНДС_Key: VAT16,
      СтавкаНДСЧисло: 16,
      СуммаНДС: 4,
    });
  const r = data(await f.call(DRAFT, { basisRef, inspectExisting: true }));
  expect(r.problem || !r.linked).toBeTruthy();
});

it("an organization without an import history does not write or borrow a foreign virtual warehouse", async () => {
  const f = importBase();
  f.store[SNT]![0]!.Организация_Key = id(734);
  const r = await f.call(DRAFT, draftArgs);
  expect(r.isError).toBe(true);
  expect(message(r)).toMatch(/нет прошлой СНТ/i);
  expect(f.posts).toHaveLength(0);
});

it("an address from another supplier must not give the organization's consignee somebody else's identity", async () => {
  const f = importBase();
  const old = f.store[SNT]![0]!;
  for (const n of [7, 8, 9]) {
    f.store[SNT]!.push({
      ...old,
      Ref_Key: id(750 + n),
      Date: "2026-03-0" + n + "T10:00:00",
      ДокументОснование: id(780 + n),
      Контрагент_Key: id(740),
      Поставщик: id(740),
      Грузоотправитель: id(740),
      АдресДоставки: "Терминал стороннего получателя",
      Грузополучатель: id(749),
      ГрузополучательНаименование: "Терминал сторонней фирмы",
      ГрузополучательИдентификатор: "9".repeat(12),
    });
  }
  const pre = await f.call(DRAFT, draftArgs);
  if (pre.isError) return;
  const saved = data(
    await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: data(pre).operationId }),
  );
  const doc = f.store[SNT]!.find((d) => d.Ref_Key === saved.ref)!;
  expect([doc.Грузополучатель, doc.ГрузополучательИдентификатор]).not.toEqual([ORG, "9".repeat(12)]);
});

it("link after creation verifies newly added transport rows even when the data version changed", async () => {
  const f = importBase();
  const args = { ...draftArgs, inspectExisting: true };
  const pre = data(await f.call(DRAFT, args));
  const saved = data(await f.call(DRAFT, { ...args, confirm: true, operationId: pre.operationId }));
  Object.assign(
    f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!,
    {
      СведенияОГрузе: [{ LineNumber: 1, НомерТС: "Условный рейс", ВидТранспорта: "Автомобильный" }],
      DataVersion: "edited",
    },
  );
  const result = await f.call(LINK, {
    basisRef,
    sntRef: saved.ref,
    expectedReceipt: pre.basisFingerprint,
    expectedSnt: pre.sntFingerprint,
    confirm: true,
  });
  expect({ accepted: !result.isError, changed: f.patches.length }).toEqual({ accepted: false, changed: 0 });
});

it("status reconciliation reports a discrepancy if 1C assigned another SNT number during creation", async () => {
  const f = importBase();
  const arg = await prepare(f, DRAFT, draftArgs);
  const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...call) => {
    if (call[0].startsWith(SNT + "?") && call[1] === "POST") {
      await original(call[0], "POST", { ...call[2], НомерСНТ: "6" });
      throw new Error("Ответ на первоначальную запись потерян");
    }
    return original(...call);
  });
  expect((await f.call(DRAFT, arg)).isError).toBe(true);
  const found = data(await f.call(status, { operationId: arg.operationId }));
  expect(f.store[SNT]!.at(-1)!.НомерСНТ).toBe("6");
  const replay = await f.call(DRAFT, arg);
  expect(found).toMatchObject({
    status: "found_reconciled",
    sntNumber: "6",
    problem: expect.stringMatching(/№ 6.*№ 5/),
  });
  expect(data(replay)).toMatchObject({ sntNumber: "6", problem: found.problem });
  expect(f.posts).toHaveLength(1);
});

it("two different imports cannot allocate the same SNT number during a delayed POST", async () => {
  const f = importBase();
  const basis2 = id(742);
  f.store[RECEIPT]!.push({
    ...f.store[RECEIPT]![0],
    Ref_Key: basis2,
    Number: "00000000079",
    НомерВходящегоДокумента: "I-79",
  });
  const p = await prepare(f, DRAFT, draftArgs);
  const arrive = lag(f, SNT);
  expect((await f.call(DRAFT, p)).isError).toBe(true);
  const other = { ...draftArgs, basisRef: basis2 };
  const plan = await f.call(DRAFT, other);
  if (!plan.isError) await f.call(DRAFT, { ...other, confirm: true, operationId: data(plan).operationId });
  await arrive();
  const numbers = f.posts.filter((p) => p.set === SNT).map((p) => p.body.НомерСНТ);
  expect(new Set(numbers).size, JSON.stringify(numbers)).toBe(numbers.length);
});

it.each([16, 0])(
  "sale and purchase keep 16 percent even if the sale sample used %s percent",
  async (sampleRate) => {
    const store = importStore();
    const buyerAgreement = {
      ...store.Catalog_ДоговорыКонтрагентов![0],
      Ref_Key: id(745),
      ВидДоговора: "СПокупателем",
    };
    store.Catalog_ДоговорыКонтрагентов!.push(buyerAgreement);
    const sale = "Document_РеализацияТоваровУслуг",
      ref = id(741);
    const receipt = store[RECEIPT]![0]!;
    store[sale] = [
      {
        ...receipt,
        Ref_Key: ref,
        ДоговорКонтрагента_Key: buyerAgreement.Ref_Key,
        ВидОперации: "Реализация",
        Организация_Key: ORG,
        Контрагент_Key: BUYER,
        СуммаДокумента: 81.2,
        СуммаВключаетНДС: true,
        Товары: lines(receipt, "Товары").map((g, i) => ({
          ...g,
          Сумма: i ? 46.4 : 34.8,
          СтавкаНДС_Key: VAT16,
          СуммаНДС: i ? 6.4 : 4.8,
        })),
      },
    ];
    const saleSample = structuredClone(store[SNT]![0]!);
    Object.assign(saleSample, {
      Ref_Key: id(743),
      ВидОперации: "Реализация",
      ДокументОснование_Type: "StandardODATA." + sale,
      ДокументОснование: id(744),
      Поставщик: ORG,
      Получатель: BUYER,
    });
    for (const section of sections)
      Object.assign(lines(saleSample, section)[0]!, {
        СтавкаНДС_Key: sampleRate ? VAT16 : zeroVat,
        БезНДС: !sampleRate,
        СтавкаНДСЧисло: sampleRate,
        СуммаНДС: 0,
      });
    store[SNT]!.push(saleSample);
    const f = fake1C({ store, honorSelect: true });
    const tool = "write.snt.create_draft";
    const outgoing = data(await f.call(tool, await prepare(f, tool, { basisRef: ref, date: on })));
    const saved = store[SNT]!.find((r) => r.Ref_Key === outgoing.ref)!;
    expect(sections.map((s) => lines(saved, s)[0]!.СтавкаНДС_Key)).toEqual([VAT16, VAT16]);
    expect(sections.map((s) => lines(saved, s)[0]!.СуммаНДС)).toEqual([4.8, 6.4]);
    const incoming = data(await f.call(PURCHASE, await prepare(f, PURCHASE, receiptArgs)));
    expect(
      lines(
        store[RECEIPT]!.find((r) => r.Ref_Key === incoming.ref)!,
        "Товары",
      )[0]!.СтавкаНДС_Key,
    ).toBe(VAT16);
    const result = data(await f.call(DRAFT, draftArgs));
    expect(sections.map((s) => lines(result.payload as Row, s)[0]!.СтавкаНДС_Key)).toEqual([
      zeroVat,
      zeroVat,
    ]);
    expect(sections.map((s) => [lines(saved, s)[0]!.СтавкаНДСЧисло, lines(saved, s)[0]!.БезНДС])).toEqual([
      [16, false],
      [16, false],
    ]);
  },
);

it
  .skipIf(!process.env.SNT_REVIEW_BACKEND && !existsSync(resolve(backend, "tests/test_snt_import_review.py")))
  .each(["normal", "lost"])(
  "reposting an import with ETags in the accountant's chat (%s)",
  async (mode) => {
    const f = importBase(true);
    const r = f.store[RECEIPT]![0]!;
    const version = (n: number) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64BE(BigInt(n));
      return bytes.toString("base64");
    };
    r.DataVersion = version(1);
    const original = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let rev = 1;
    const requests: string[] = [];
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...args) => {
      const [path, method, , tag] = args;
      if (path.startsWith(RECEIPT + "(") && (method === "PATCH" || method === "POST")) {
        const action = method === "PATCH" ? "PATCH" : path.includes("/Unpost?") ? "Unpost" : "Post";
        expect(tag).toBe('W/"' + version(rev) + '"');
        const result = await original(...args);
        requests.push(action + ":r" + rev++);
        expect(r.DataVersion).toBe(version(rev));
        if (mode === "lost" && action === "Unpost") {
          throw new Error(
            "Потерян ответ сервера при выполнении запроса. " +
              "Не удалось прочитать ответ по причине разрыва установленного ранее соединения с информационной базой. ".repeat(
                3,
              ),
          );
        }
        return { ...(typeof result === "object" && result ? result : {}), DataVersion: r.DataVersion };
      }
      return original(...args);
    });
    const child = spawn(
      pythonForBackend(),
      [
        "-m",
        "pytest",
        "-o",
        "addopts=",
        "-sq",
        "-p",
        "no:warnings",
        "-p",
        "no:cacheprovider",
        "--tb=short",
        "tests/test_snt_import_review.py::test_result_of_reposting_in_the_chat",
      ],
      {
        cwd: backend,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          SNT_R4_LINK_MODE: mode,
          PYTHONPATH: [
            backend,
            process.env.PYTHONPATH,
            resolve(dependencyEnv, "lib/python3.13/site-packages"),
          ]
            .filter(Boolean)
            .join(":"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const end = new Promise<number | null>((done, fail) => {
      child.once("error", fail);
      child.once("close", done);
    });
    const logs: string[] = [];
    child.stderr.on("data", (chunk) => logs.push(String(chunk)));
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        if (!line.startsWith("@@R4 ")) {
          logs.push(line);
          continue;
        }
        const q = JSON.parse(line.slice(5));
        let answer;
        if (q.state) answer = { posted: r.Posted, incoming: r.НомерВходящегоДокумента, requests };
        else {
          const res = await f.call(q.tool, q.args);
          const text = res.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
          answer = {
            text: (res.isError ? "[Ошибка инструмента] " : "") + text,
            data: res.structuredContent,
            failed: !!res.isError,
          };
        }
        child.stdin.write(JSON.stringify(answer) + "\n");
      }
      expect(await end, logs.join("\n")).toBe(0);
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  },
  30000,
);

it.each([502, 503])("a gateway rejection before forwarding (%s) allows the next consent", async (code) => {
  const f = importBase();
  const first = await prepare(f, PURCHASE, receiptArgs);
  const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  const rejected = vi.spyOn(f.conn.client, "request").mockImplementation(async (...args) => {
    if (args[1] === "POST") throw fromHttpStatus(code, "https://local.invalid", "Запрос не передан в 1С");
    return send(...args);
  });
  expect((await f.call(PURCHASE, first)).isError).toBe(true);
  expect(data(await f.call(status, { operationId: first.operationId })).status).toBe("rejected");
  rejected.mockImplementation(send);
  expect(await confirm(f, PURCHASE, receiptArgs)).toMatchObject({ created: true });
  expect(f.posts).toHaveLength(1);
});

it("a late request after the short timeout has the same 1C primary key across journals", async () => {
  const f = importBase();
  const next = fake1C({ store: f.store, honorSelect: true });
  const first = await prepare(f, PURCHASE, receiptArgs);
  const arrive = lag(f, RECEIPT);
  expect((await f.call(PURCHASE, first)).isError).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180000);
  try {
    const saved = await confirm(next, PURCHASE, receiptArgs);
    await expect(arrive()).rejects.toThrow();
    expect(
      f.store[RECEIPT]!.filter((r) => r.НомерВходящегоДокумента === receiptArgs.invoiceNumber),
    ).toMatchObject([{ Ref_Key: saved.ref }]);
  } finally {
    clock.mockRestore();
  }
});

it("a different basis with the same supplier waybill reports the actual existing SNT", async () => {
  const f = importBase(true);
  const other = id(873);
  f.store[RECEIPT]!.push({ ...f.store[RECEIPT]![0], Ref_Key: other, Number: "79" });
  const found = data(await f.call(DRAFT, { ...draftArgs, basisRef: other, inspectExisting: true }));
  expect(found).toMatchObject({
    existingSnt: { basisRef, number: "5" },
    problem: expect.stringMatching(/другому поступлению/),
  });
  expect(f.posts).toHaveLength(0);
});

it("distinct waybills use distinct short numbers even while the first POST is invisible", async () => {
  const f = importBase(),
    other = id(874);
  f.store[RECEIPT]!.push({
    ...f.store[RECEIPT]![0],
    Ref_Key: other,
    Number: "79",
    НомерВходящегоДокумента: "I-79",
  });
  const first = await prepare(f, DRAFT, draftArgs);
  const arrive = lag(f, SNT);
  expect((await f.call(DRAFT, first)).isError).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180000);
  const second = await confirm(f, DRAFT, { ...draftArgs, basisRef: other }).finally(() =>
    clock.mockRestore(),
  );
  await arrive();
  expect(second.sntNumber).toBe("6");
  expect(f.posts.map((p) => p.body.НомерСНТ).sort()).toEqual(["5", "6"]);
});

it("the short number allocated directly in 1C counts even when its internal number differs", async () => {
  const f = importBase();
  f.store[SNT]!.push({
    ...f.store[SNT]![0],
    Ref_Key: id(875),
    Number: "-И-00002",
    НомерСНТ: "5",
    Статус: "Аннулирован",
  });
  expect(data(await f.call(DRAFT, draftArgs)).sntNumber).toBe("6");
});

it("a card found by its name and a conflicting customs code is returned for review", async () => {
  const f = importBase();
  f.store[ITEM]!.push({
    ...f.store[ITEM]![0],
    Ref_Key: id(872),
    Артикул: "иной",
    Description: copyArgs.name,
    КодТНВЭД: "0000000001",
  });
  const found = data(await f.call(COPY, copyArgs));
  expect(found).toMatchObject({
    created: false,
    existing: true,
    ref: id(872),
    problem: expect.stringContaining("ТН ВЭД"),
  });
  expect(f.posts).toHaveLength(0);
});

it("an expired legacy operation keeps its old 1C reference after a cold journal migration", async () => {
  const before = importBase();
  const after = fake1C({ store: before.store, honorSelect: true });
  const preview = data(await before.call(PURCHASE, receiptArgs));
  const current = new WriteOperationJournal(
    before.conn.behavior.writeJournalDir,
    before.conn.cfg.name,
    before.conn.cfg.baseUrl,
  );
  const key = (await current.lookup(String(preview.operationId)))!.requestHash;
  const oldId = randomUUID(),
    oldRef = randomUUID(),
    payload = preview.payload as Row;
  await current.prepare(oldId, RECEIPT, payload, key, oldRef);
  await expect(
    current.execute(oldId, RECEIPT, payload, key, async () => {
      throw new Error("Timeout");
    }),
  ).rejects.toThrow();
  await cp(before.conn.behavior.writeJournalDir, after.conn.behavior.writeJournalDir, { recursive: true });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180000);
  try {
    const state = data(await after.call(status, { operationId: oldId }));
    expect(state.status).toBe("not_found");
    const saved = await confirm(after, PURCHASE, receiptArgs);
    expect(saved.ref).toBe(oldRef);
    await expect(
      before.conn.client.request(RECEIPT + "?$format=json", "POST", { ...payload, Ref_Key: oldRef }),
    ).rejects.toThrow();
    expect(
      before.store[RECEIPT]!.filter((r) => r.НомерВходящегоДокумента === receiptArgs.invoiceNumber),
    ).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

it("the first successful POST reports the number assigned by 1C and the agreed number", async () => {
  const f = importBase();
  const args = await prepare(f, DRAFT, draftArgs);
  const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
    if (q[1] === "POST" && q[0].startsWith(SNT + "?")) return send(q[0], "POST", { ...q[2], НомерСНТ: "6" });
    return send(...q);
  });
  const fact = data(await f.call(DRAFT, args));
  expect(fact).toMatchObject({ sntNumber: "6", problem: expect.stringMatching(/№ 6.*№ 5/) });
  expect(data(await f.call(status, { operationId: args.operationId }))).toMatchObject({
    sntNumber: "6",
    problem: fact.problem,
  });
  expect(f.posts).toHaveLength(1);
});

it("the same prepared import card can be confirmed after a previous worker stopped before POST", async () => {
  const f = importBase(),
    args = await prepare(f, DRAFT, draftArgs);
  const [dir] = await readdir(f.conn.behavior.writeJournalDir);
  await writeFile(resolve(f.conn.behavior.writeJournalDir, dir!, String(args.operationId) + ".lock"), "");
  expect(data(await f.call(DRAFT, args))).toMatchObject({ created: true, sntNumber: "5" });
  expect(f.posts).toHaveLength(1);
});

it("a second click reconciles a visible import directly in 1C after a lost reply", async () => {
  const f = importBase(),
    args = await prepare(f, DRAFT, draftArgs);
  const arrive = lag(f, SNT);
  expect((await f.call(DRAFT, args)).isError).toBe(true);
  await arrive();
  expect(data(await f.call(DRAFT, args))).toMatchObject({ sntNumber: "5", replayed: true });
  expect(f.posts).toHaveLength(1);
});

it.each([429, 502, 503])(
  "the agreed receipt can be retried with the same card after a pre-upstream %s",
  async (code) => {
    const f = importBase(),
      args = await prepare(f, PURCHASE, receiptArgs);
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let rejected = false;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (!rejected && q[1] === "POST") {
        rejected = true;
        throw fromHttpStatus(code, "https://local.invalid", "Запрос не передан в 1С");
      }
      return send(...q);
    });
    expect((await f.call(PURCHASE, args)).isError).toBe(true);
    expect(data(await f.call(PURCHASE, args))).toMatchObject({ created: true, total: receiptArgs.total });
    expect(f.posts).toHaveLength(1);
  },
);

it.each([
  [DRAFT, SNT, draftArgs],
  [COPY, ITEM, copyArgs],
  [PURCHASE, RECEIPT, receiptArgs],
] as const)(
  "an inactive previous %s leaves room for exactly one active replacement",
  async (tool, entity, args) => {
    const f = importBase();
    const first = await confirm(f, tool, args);
    const archived = f.store[entity]!.find((r) => r.Ref_Key === first.ref)!;
    archived.DeletionMark = true;
    const second = await confirm(f, tool, args);
    expect(second.created).toBe(true);
    expect(second.ref).not.toBe(first.ref);
    const again = data(await f.call(tool, args));
    expect(again).toMatchObject({ existing: true, ref: second.ref });
    expect(f.posts).toHaveLength(2);
  },
);

const SALE_DRAFT = "write.snt.create_draft";

it.each([
  ["unlinked", "consignee"],
  ["linked", "consignee"],
  ["unlinked", "shipper"],
  ["linked", "shipper"],
])("an SNT (%s) with incorrect %s details must not be accepted", async (mode, party) => {
  const f = importBase(true),
    r = f.store[RECEIPT]![0]!,
    wrong = f.store[SNT]!.at(-1)!;
  if (party === "consignee")
    Object.assign(wrong, {
      Грузополучатель: id(5101),
      ГрузополучательНаименование: "Чужой терминал",
      ГрузополучательИдентификатор: "9".repeat(12),
    });
  else
    Object.assign(wrong, {
      ГрузоотправительНаименование: "Чужой поставщик",
      ГрузоотправительИдентификатор: "9".repeat(10),
    });
  if (mode === "linked")
    Object.assign(r, {
      ВидВходящегоДокумента: "СНТ",
      НомерВходящегоДокумента: "5",
      ДатаВходящегоДокумента: on,
    });
  const preview = await f.call(DRAFT, { basisRef, inspectExisting: true });
  if (preview.isError) return;
  const result = data(preview);
  if (mode === "linked") {
    expect({ linked: result.linked, problem: result.problem }).not.toEqual({
      linked: true,
      problem: undefined,
    });
    return;
  }
  if (result.problem) return;
  const confirmation = await f.call(LINK, {
    basisRef,
    sntRef: newSntRef,
    expectedSnt: result.sntFingerprint,
    expectedReceipt: result.basisFingerprint,
    confirm: true,
  });
  expect({
    confirmed: !confirmation.isError,
    posted: r.Posted,
    incoming: r.НомерВходящегоДокумента,
  }).not.toEqual({ confirmed: true, posted: true, incoming: "5" });
});

it("a new SNT and its link agree on the supplier name when the waybill and card agree", async () => {
  const f = importBase();
  Object.assign(f.store[SNT]![0]!, {
    ПоставщикНаименование: "Чужой поставщик",
    ГрузоотправительНаименование: "Чужой поставщик",
  });
  const args = {
    ...draftArgs,
    inspectExisting: true,
    supplierName: "Поставщик",
    supplierInn: "1".repeat(10),
  };
  const pre = await f.call(DRAFT, args);
  if (pre.isError || pre.structuredContent?.problem) return;
  const proposed = data(pre);
  const created = data(await f.call(DRAFT, { ...args, confirm: true, operationId: proposed.operationId }));
  const actual = f.store[SNT]!.find((r) => r.Ref_Key === created.ref)!;
  const applied = await f.call(LINK, {
    basisRef,
    sntRef: created.ref,
    expectedSnt: proposed.sntFingerprint,
    expectedReceipt: proposed.basisFingerprint,
    confirm: true,
  });
  expect({
    written: actual.ПоставщикНаименование,
    accepted: !applied.isError,
    posted: f.store[RECEIPT]![0]!.Posted,
  }).toEqual({ written: "Поставщик", accepted: true, posted: true });
});

it.each(["ГрузополучательИдентификатор", "ГрузополучательНаименование"])(
  "available organization fields fill missing %s",
  async (missing) => {
    const f = importBase(),
      sample = f.store[SNT]![0]!,
      bin = "8".repeat(12);
    Object.assign(f.store.Catalog_Организации![0]!, { БИН: bin });
    Object.assign(sample, { ПолучательИдентификатор: bin, ГрузополучательИдентификатор: bin });
    delete sample[missing];
    const saved = await confirm(f, DRAFT, draftArgs);
    expect(f.store[SNT]!.find((d) => d.Ref_Key === saved.ref)).toMatchObject({
      Грузополучатель: ORG,
      ГрузополучательНаименование: "Получатель",
      ГрузополучательИдентификатор: bin,
    });
  },
);

function saleFixture() {
  const store = saleStore(),
    source = store[RECEIPT]![0]!,
    ref = id(5102);
  const sale: Row = {
    ...source,
    Ref_Key: ref,
    ВидОперации: "Реализация",
    УчитыватьНДС: true,
    СуммаВключаетНДС: true,
    СуммаДокумента: 81.2,
    Товары: lines(source, "Товары").map((g, i) => ({
      ...g,
      Сумма: i ? 46.4 : 34.8,
      СтавкаНДС_Key: VAT16,
      СуммаНДС: i ? 6.4 : 4.8,
    })),
  };
  store[SALE] = [sale];
  const sample = structuredClone(store[SNT]![0]!);
  Object.assign(sample, {
    Ref_Key: id(5103),
    ДокументОснование: id(5104),
    ВидОперации: "Реализация",
    ДокументОснование_Type: "StandardODATA." + SALE,
    Поставщик: ORG,
    Получатель: BUYER,
  });
  store[SNT]!.push(sample);
  return { f: fake1C({ store, honorSelect: true }), sale, args: { basisRef: ref, date: on } };
}

it("the sale numbering sees a pending import of the same organization", async () => {
  const { f, args } = saleFixture();
  const approved = data(await f.call(DRAFT, draftArgs));
  const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  let arrive: (() => Promise<unknown>) | undefined;
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
    if (!arrive && q[0].startsWith(SNT + "?") && q[1] === "POST") {
      arrive = () => send(...q);
      throw new Error("Потеря ответа на POST");
    }
    return send(...q);
  });
  expect(
    (await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: approved.operationId })).isError,
  ).toBe(true);
  const salePre = await f.call(SALE_DRAFT, args);
  if (!salePre.isError)
    await f.call(SALE_DRAFT, { ...args, confirm: true, operationId: data(salePre).operationId });
  await arrive!();
  const actual = f.posts
    .filter((p) => p.set === SNT)
    .map((p) => [p.body.ВидОперации, p.body.Number, p.body.НомерСНТ]);
  expect(new Set(actual.map((r) => r[2])).size, JSON.stringify(actual)).toBe(actual.length);
});

it("when VAT accounting is off on the sale a stale positive item rate cannot be written as active tax", async () => {
  const { f, sale, args } = saleFixture();
  Object.assign(sale, { УчитыватьНДС: false, СуммаДокумента: 70, СуммаВключаетНДС: false });
  lines(sale, "Товары").forEach((r, i) => Object.assign(r, { СуммаНДС: 0, Сумма: i ? 40 : 30 }));
  const pre = await f.call(SALE_DRAFT, args);
  if (pre.isError) return;
  const saved = data(
    await f.call(SALE_DRAFT, { ...args, operationId: data(pre).operationId, confirm: true }),
  );
  const doc = f.store[SNT]!.find((d) => d.Ref_Key === saved.ref)!;
  expect(sections.map((k) => lines(doc, k)[0]).map((r) => [r!.СтавкаНДСЧисло, r!.БезНДС])).toEqual([
    [0, true],
    [0, true],
  ]);
});

it.each([
  [VAT16, 16, false],
  [zeroVat, 0, false],
  [id(427), 0, true],
] as const)("ordinary sale VAT fields agree for rate %s", async (rate, pct, exempt) => {
  const { f, sale, args } = saleFixture();
  if (pct === 0) Object.assign(sale, { СуммаДокумента: 70, СуммаВключаетНДС: false });
  lines(sale, "Товары").forEach((r, i) => {
    r.СтавкаНДС_Key = rate;
    if (pct === 0) Object.assign(r, { СуммаНДС: 0, Сумма: i ? 40 : 30 });
  });
  const saved = await confirm(f, SALE_DRAFT, args),
    doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
  expect(
    sections
      .map((k) => lines(doc, k)[0])
      .map((r) => [r!.СтавкаНДС_Key, r!.СтавкаНДСЧисло, r!.БезНДС, r!.СуммаНДС]),
  ).toEqual([
    [rate, pct, exempt, pct ? 4.8 : 0],
    [rate, pct, exempt, pct ? 6.4 : 0],
  ]);
});

it("a successful HTTP Post without actual posting reports the unposted receipt", async () => {
  const f = importBase(true),
    r = f.store[RECEIPT]![0]!;
  const act = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementation(async (path, tag) =>
    path.includes("/Post?") ? {} : act(path, tag),
  );
  const reply = await f.call(LINK, { basisRef, sntRef: newSntRef, confirm: true });
  expect(r.Posted).toBe(false);
  expect(reply.isError).toBe(true);
  expect(JSON.stringify(reply.content)).toMatch(/Поступление № 00000000078 не проведено/);
});

it.each(["source", "lineVat"])(
  "the final link cannot approve changed receipt data (%s) at Post",
  async (mode) => {
    const f = importBase(true),
      r = f.store[RECEIPT]![0]!,
      s = f.store[SNT]!.at(-1)!;
    Object.assign(r, {
      НомерВходящегоДокумента: "T-2",
      ДатаВходящегоДокумента: on,
      Комментарий: "ТОРГ-12 № T-2 от " + on,
      УчитыватьНДС: true,
      DataVersion: "AAAAAAAAAAA=",
    });
    lines(r, "Товары")[0]!.СуммаНДС = 4.8;
    s.DataVersion = "s1";
    const preview = data(
      await f.call(DRAFT, { basisRef, inspectExisting: true, invoiceNumber: "T-2", invoiceDate: on }),
    );
    const act = f.conn.client.action.bind(f.conn.client);
    vi.spyOn(f.conn.client, "action").mockImplementation(async (path, tag) => {
      const result = await act(path, tag);
      if (path.includes("/Post?")) {
        if (mode === "source") r.Комментарий = "ТОРГ-12 № T-3 от " + on;
        else lines(r, "Товары")[0]!.СуммаНДС = 48;
        r.DataVersion = "r2";
      }
      return result;
    });
    const result = await f.call(LINK, {
      basisRef,
      sntRef: newSntRef,
      expectedReceipt: preview.basisFingerprint,
      expectedSnt: preview.sntFingerprint,
      expectedReceiptVersion: preview.basisVersion,
      expectedSntVersion: preview.sntVersion,
      invoiceNumber: "T-2",
      invoiceDate: on,
      confirm: true,
    });
    const fact = {
      posted: r.Posted,
      invoice: r.Комментарий,
      input: r.НомерВходящегоДокумента,
      vat: lines(r, "Товары")[0]!.СуммаНДС,
      note: result.structuredContent?.note,
    };
    expect(result.isError, JSON.stringify(fact)).toBe(true);
    const report = result.content.find((c) => c.type === "text")?.text.split("\n")[0];
    expect(report).toMatch(/^Расхождение после проведения:.*Поступление № 00000000078 проведено.*СНТ № 5/);
  },
);

function deferCreate(base: Base, entity: string, error = new Error("Потерян ответ 1С")) {
  const send = vi.mocked(base.conn.client.request).getMockImplementation()!.bind(base.conn.client);
  let late: (() => Promise<unknown>) | undefined;
  let attempts = 0;
  vi.spyOn(base.conn.client, "request").mockImplementation(async (...q) => {
    if (q[0].startsWith(entity + "?") && q[1] === "POST" && ++attempts === 1) {
      late = () => send(...q);
      throw error;
    }
    return send(...q);
  });
  return {
    arrive: async () => {
      expect(late).toBeDefined();
      return late!();
    },
    attempts: () => attempts,
  };
}

async function freshWorker(first: Base, shared: boolean) {
  // Независимые экземпляры модулей теряют все process-local Map, а обе стороны видят одну 1С.
  vi.resetModules();
  const support = await import("./support/fake-1c.js");
  const second = support.fake1C({ store: first.store, honorSelect: true });
  second.conn.cfg.baseUrl = first.conn.cfg.baseUrl;
  if (shared) second.conn.behavior.writeJournalDir = first.conn.behavior.writeJournalDir;
  return second;
}

it.each([
  [DRAFT, SNT, draftArgs],
  [PURCHASE, RECEIPT, receiptArgs],
  ["write.catalog.copy_import_item", ITEM, copyArgs],
] as const)(
  "a cold retry on an unchanged current key preserves one record for %s",
  async (tool, entity, args) => {
    const first = importBase();
    const start = first.store[entity]!.length;
    const approved = await prepare(first, tool, args);
    const delayed = deferCreate(first, entity);
    expect((await first.call(tool, approved)).isError).toBe(true);
    const after = await freshWorker(first, false);
    const retry = await prepare(after, tool, args);
    const saved = data(await after.call(tool, retry));
    await expect(delayed.arrive()).rejects.toThrow(/Ref_Key уже существует/);
    expect(first.store[entity]!.slice(start).map((r) => r.Ref_Key)).toEqual([saved.ref]);
  },
);

// Известный пробел, выпуск СНТ заблокирован: без общего журнала два экземпляра коннектора могут выдать один номер
// СНТ — нужна атомарная проверка уникальности на стороне 1С. Вариант false помечен fails: исправление снимет пометку.
for (const [shared, known] of [
  [true, false],
  [false, true],
] as const)
  (known ? it.fails : it)(
    `independent workers allocate a unique series number (shared journal ${shared})`,
    async () => {
      const first = importBase();
      const second = await freshWorker(first, shared);
      const other = id(5001);
      first.store[RECEIPT]!.push({
        ...first.store[RECEIPT]![0],
        Ref_Key: other,
        Number: "00000000079",
        НомерВходящегоДокумента: "I-79",
      });
      const one = await prepare(first, DRAFT, draftArgs);
      const two = await prepare(second, DRAFT, { ...draftArgs, basisRef: other });
      const delayed = deferCreate(first, SNT);
      expect((await first.call(DRAFT, one)).isError).toBe(true);
      await second.call(DRAFT, two);
      await delayed.arrive();
      const claims = [...first.posts, ...second.posts]
        .filter((p) => p.set === SNT)
        .map((p) => [p.body.ДокументОснование, p.body.Number, p.body.НомерСНТ]);
      expect(new Set(claims.map((p) => p[2])).size, JSON.stringify(claims)).toBe(claims.length);
    },
  );

it("a corrected incoming invoice cannot create two SNTs for the very same receipt", async () => {
  const f = importBase();
  const approved = await prepare(f, DRAFT, draftArgs);
  const delayed = deferCreate(f, SNT);
  expect((await f.call(DRAFT, approved)).isError).toBe(true);
  f.store[RECEIPT]![0]!.НомерВходящегоДокумента = "I-8/испр";
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
  try {
    const pre = await f.call(DRAFT, draftArgs);
    if (!pre.isError)
      await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: data(pre).operationId });
    await delayed.arrive();
    const records = f.store[SNT]!.filter((r) => r.ДокументОснование === basisRef);
    const written = records.map((r) => [r.Ref_Key, r.НомерСНТ]);
    expect(written, JSON.stringify(written)).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

it("a retry with the same unique 1C reference does not consume two numbers of one series", async () => {
  const f = importBase(),
    approved = await prepare(f, DRAFT, draftArgs);
  const delayed = deferCreate(f, SNT);
  expect((await f.call(DRAFT, approved)).isError).toBe(true);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
  try {
    const pre = await f.call(DRAFT, draftArgs);
    if (pre.isError) return;
    const result = await f.call(DRAFT, { ...draftArgs, confirm: true, operationId: data(pre).operationId });
    if (result.isError) return;
    await expect(delayed.arrive()).rejects.toThrow(/Ref_Key уже существует/);
    const actual = f.store[SNT]!.filter((r) => r.ДокументОснование === basisRef);
    expect(actual.map((r) => r.НомерСНТ)).toEqual(["5"]);
  } finally {
    clock.mockRestore();
  }
});

async function asLegacyTimeout(f: Base, operationId: string) {
  const root = f.conn.behavior.writeJournalDir;
  const file = join(root, (await readdir(root))[0]!, operationId + ".json");
  const entry = JSON.parse(await readFile(file, "utf8"));
  expect(entry.state).toBe("outcome_unknown");
  entry.version = 1;
  delete entry.command;
  delete entry.agreedFingerprint;
  await writeFile(file, JSON.stringify(entry));
}

async function legacyReceipt(first: Base) {
  const initial = data(await first.call(PURCHASE, receiptArgs));
  const payload = initial.payload as Row;
  const journal = new WriteOperationJournal(
    first.conn.behavior.writeJournalDir,
    first.conn.cfg.name,
    first.conn.cfg.baseUrl,
  );
  const hash = (await journal.lookup(String(initial.operationId)))!.requestHash;
  const oldId = randomUUID(),
    ref = randomUUID();
  // Формат раннего коннектора: случайный Ref_Key, hash параметров, без importKey/importClaim.
  await journal.prepare(oldId, RECEIPT, payload, hash, ref);
  await expect(
    journal.execute(oldId, RECEIPT, payload, hash, async () => {
      throw new Error("Таймаут");
    }),
  ).rejects.toThrow();
  await asLegacyTimeout(first, oldId);
  return {
    oldId,
    ref,
    payload,
    arrive: () => first.conn.client.request(RECEIPT + "?$format=json", "POST", { ...payload, Ref_Key: ref }),
  };
}

// Известный пробел, выпуск СНТ заблокирован: при полной утрате старого журнала поздний запрос со случайным Ref_Key
// создаёт второе поступление — нужна атомарная уникальность в 1С. Вариант lost помечен fails.
for (const mode of ["lost", "copied-with-inspect", "copied-exact"] as const)
  (mode === "lost" ? it.fails : it)(`late legacy receipt is unique after ${mode} migration`, async () => {
    const first = importBase(),
      old = await legacyReceipt(first);
    const second = await freshWorker(first, false);
    if (mode !== "lost") {
      await cp(first.conn.behavior.writeJournalDir, second.conn.behavior.writeJournalDir, {
        recursive: true,
      });
    }
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    try {
      const args = mode === "copied-with-inspect" ? { ...receiptArgs, inspectExisting: true } : receiptArgs;
      const preview = await second.call(PURCHASE, args);
      if (!preview.isError)
        await second.call(PURCHASE, { ...args, confirm: true, operationId: data(preview).operationId });
      // 1С отклоняет одинаковый первичный ключ. Разные ключи создают две строки.
      await old.arrive().catch((e: Error) => expect(String(e)).toMatch(/Ref_Key уже существует/));
      const rows = first.store[RECEIPT]!.filter(
        (r) => r.НомерВходящегоДокумента === receiptArgs.invoiceNumber,
      );
      expect(rows.map((r) => r.Ref_Key)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

it.each(["exact", "day", "typed", "inspect"])(
  "не выдаёт новый ключ для несверенного импорта v1 (%s) после смены минуты",
  async (mode) => {
    const start = Date.parse("2026-11-30T06:01:01.950Z");
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      const first = importBase();
      const old = await legacyReceipt(first);
      const second = await freshWorker(first, false);
      const root = second.conn.behavior.writeJournalDir;
      await cp(first.conn.behavior.writeJournalDir, root, { recursive: true });
      const file = join(root, (await readdir(root))[0]!, old.oldId + ".json");
      const entry = JSON.parse(await readFile(file, "utf8"));
      if (mode === "inspect") {
        // Формирование документа и сохранение журнала могли попасть на разные секунды.
        entry.createdAt = new Date(start + 15000).toISOString();
      } else {
        // Восстановление через payloadHash даже при смене схемы входных параметров.
        entry.requestHash = "obsolete";
      }
      // Исторические форматы воспроизводим независимо от текущего алгоритма журнала.
      function canonical(value: unknown): unknown {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value === "object")
          return Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, v]) => [key, canonical(v)]),
          );
        if (mode === "day" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value))
          return value.slice(0, 10);
        return value;
      }
      const payload = { ...old.payload };
      if (mode === "typed") {
        entry.dateFields = ["Date"];
        payload.Date = String(payload.Date).slice(0, 10);
      }
      entry.payloadHash = createHash("sha256")
        .update(JSON.stringify([RECEIPT, canonical(payload)]))
        .digest("hex");
      await writeFile(file, JSON.stringify(entry));
      vi.setSystemTime(start + 180_000);
      const input = { ...receiptArgs, inspectExisting: true };
      const preview = await second.call(PURCHASE, input);
      if (!preview.isError) {
        const operationId = String(data(preview).operationId);
        expect((await second.conn.client.operationEntry(operationId))?.refKey).toBe(old.ref);
        await second.call(PURCHASE, { ...input, operationId, confirm: true });
      }
      await old.arrive().catch((error: Error) => expect(error.message).toMatch(/Ref_Key/));
      expect(
        first.store[RECEIPT]!.filter((row) => row.НомерВходящегоДокумента === receiptArgs.invoiceNumber).map(
          (row) => row.Ref_Key,
        ),
      ).toEqual([old.ref]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("legacy recovery never acknowledges an invoice with an intervening business-key edit as the agreed one", async () => {
  const f = importBase(),
    old = await legacyReceipt(f);
  const saved = (await old.arrive()) as Row;
  saved.НомерВходящегоДокумента = "T-3";
  saved.Комментарий = "";
  const outcome = data(await f.call(status, { operationId: old.oldId }));
  const replay = await f.call(PURCHASE, { ...receiptArgs, operationId: old.oldId, confirm: true });
  expect({
    acknowledged: outcome.status === "found_reconciled" && !outcome.problem,
    replayed: !replay.isError && !replay.structuredContent?.problem,
    actual: saved.НомерВходящегоДокумента,
  }).not.toEqual({ acknowledged: true, replayed: true, actual: "T-3" });
});

it("a migrated cf52a2a SNT claim still covers an F9 basis of the same waybill", async () => {
  const first = importBase();
  const old = data(await first.call(DRAFT, draftArgs));
  const payload = old.payload as Row;
  const oldRef = randomUUID();
  const root = first.conn.behavior.writeJournalDir;
  const [namespace] = await readdir(root);
  const file = join(root, namespace!, String(old.operationId) + ".json");
  const meta = JSON.parse(await readFile(file, "utf8"));
  const claim = createHash("sha256")
    .update(JSON.stringify([DRAFT, basisRef.toUpperCase()]))
    .digest("hex");
  // Поля операции при потере ответа в cf52a2a. Материал и ссылка — от другого формата журнала.
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      database: meta.database,
      entitySet: SNT,
      operationId: old.operationId,
      requestHash: meta.requestHash,
      payloadHash: meta.payloadHash,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      refKey: oldRef,
      importClaim: claim,
      state: "outcome_unknown",
      agreedSnt: meta.agreedSnt,
    }),
  );
  const other = id(5002);
  first.store[RECEIPT]!.push({ ...first.store[RECEIPT]![0], Number: "00000000079", Ref_Key: other });
  const after = await freshWorker(first, true);
  const args = { ...draftArgs, basisRef: other };
  const pre = await after.call(DRAFT, args);
  if (!pre.isError) await after.call(DRAFT, { ...args, confirm: true, operationId: data(pre).operationId });
  await first.conn.client
    .request(SNT + "?$format=json", "POST", { ...payload, Ref_Key: oldRef })
    .catch((e: Error) => expect(String(e)).toMatch(/Ref_Key уже существует/));
  const actual = first.store[SNT]!.filter(
    (r) => r.ДокументОснование === basisRef || r.ДокументОснование === other,
  );
  expect(actual.map((r) => [r.ДокументОснование, r.НомерСНТ])).toHaveLength(1);
});

it("first reconciliation of an import deleted after timeout cannot certify it as active", async () => {
  const f = importBase(),
    approved = await prepare(f, DRAFT, draftArgs);
  const delayed = deferCreate(f, SNT);
  expect((await f.call(DRAFT, approved)).isError).toBe(true);
  await delayed.arrive();
  const actual = f.store[SNT]!.find((r) => r.ДокументОснование === basisRef)!;
  actual.DeletionMark = true;
  const outcome = data(await f.call(status, { operationId: approved.operationId }));
  const replay = await f.call(DRAFT, approved);
  expect({
    active: outcome.status === "found_reconciled" && !outcome.problem,
    replayed: !replay.isError && !replay.structuredContent?.problem,
  }).not.toEqual({ active: true, replayed: true });
});

it.each([
  [429, "Исход запроса неизвестен"],
  [502, "Исход запроса неизвестен"],
  [503, "Исход запроса неизвестен"],
  [502, "Ответ на запрос не был передан клиенту: соединение закрыто"],
  [503, "Ответ на запрос не был передан клиенту: соединение закрыто"],
] as const)("ambiguous upstream %s (%s) never resends the same pending receipt", async (http, detail) => {
  const f = importBase(),
    approved = await prepare(f, PURCHASE, receiptArgs);
  const delayed = deferCreate(f, RECEIPT, fromHttpStatus(http, "https://local.invalid", detail));
  expect((await f.call(PURCHASE, approved)).isError).toBe(true);
  const outcome = data(await f.call(status, { operationId: approved.operationId }));
  await f.call(PURCHASE, approved);
  const count = delayed.attempts();
  await delayed.arrive().catch((e: Error) => expect(String(e)).toMatch(/Ref_Key уже существует/));
  expect({
    count,
    status: outcome.status,
    documents: f.store[RECEIPT]!.filter((r) => r.НомерВходящегоДокумента === "T-2").length,
  }).toMatchObject({ count: 1, documents: 1 });
});

it.each([DRAFT, PURCHASE, COPY, SALE_DRAFT])(
  "rechecks the business key just before POST for %s",
  async (tool) => {
    const sale = saleFixture();
    const f = tool === SALE_DRAFT ? sale.f : importBase();
    const args =
      tool === DRAFT ? draftArgs : tool === PURCHASE ? receiptArgs : tool === COPY ? copyArgs : sale.args;
    const plan = data(await f.call(tool, args));
    const entity = String(plan.willCreate);
    const actual: Row = { ...structuredClone(plan.payload as Row), Ref_Key: id(5310), DeletionMark: false };
    if (tool === COPY) Object.assign(actual, { Code: "N-1", IsFolder: false, КодТНВЭД: "0000000001" });
    else Object.assign(actual, { Number: "N-1", СуммаДокумента: 101 });
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      f.store[entity]!.push(actual);
      return create(...q);
    });
    const found = data(await f.call(tool, { ...args, confirm: true, operationId: plan.operationId }));
    expect(found).toMatchObject({
      existing: true,
      created: false,
      ref: actual.Ref_Key,
      problem: expect.any(String),
    });
    expect(f.posts).toHaveLength(0);
  },
);

it("rechecks both SNT numbers after a concurrent save and refuses the link", async () => {
  const f = importBase();
  const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
  vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
    const result = await send(...q);
    if (q[1] === "POST" && q[0].startsWith(SNT + "?")) {
      f.store[SNT]!.push({
        ...(result as Row),
        Ref_Key: id(5320),
        ДокументОснование: id(5321),
        Number: "N-2",
      });
    }
    return result;
  });
  const approved = await prepare(f, DRAFT, draftArgs);
  const saved = data(await f.call(DRAFT, approved));
  expect(saved.problem).toMatch(/^Номер СНТ .*Исправьте номер в 1С/);
  const statusResponse = data(await f.call(status, { operationId: approved.operationId }));
  expect(statusResponse.problem).toBe(saved.problem);
  const link = await f.call(LINK, { basisRef, sntRef: saved.ref, confirm: true });
  expect(link.isError).toBe(true);
  expect(message(link)).toMatch(/Исправьте номер в 1С/);
  expect(f.patches).toHaveLength(0);
});

it("an unmarked revoked or misclassified SNT on the basis prevents another import", async () => {
  for (const fields of [{ Статус: "Отозван" }, { ВидОперации: "Другая", Контрагент_Key: id(5333) }]) {
    const f = importBase(true);
    Object.assign(f.store[SNT]!.at(-1)!, fields);
    const fact = data(await f.call(DRAFT, { ...draftArgs, inspectExisting: true }));
    expect(fact).toMatchObject({
      created: false,
      existing: true,
      ref: newSntRef,
      problem: expect.any(String),
    });
    expect(f.posts).toHaveLength(0);
  }
});

it("a saved consignee cannot use another organization's published virtual warehouse", async () => {
  const store = importBase(true).store;
  const doc = store[SNT]!.at(-1)!;
  store.Catalog_ВиртуальныеСклады = [{ Ref_Key: doc.СкладПолучатель, Организация_Key: id(5330) }];
  const f = fake1C({ store, honorSelect: true });
  const err = await f.call(LINK, { basisRef, sntRef: newSntRef, confirm: true });
  expect(err.isError).toBe(true);
  expect(message(err)).toMatch(/склад/i);
  expect(f.patches).toHaveLength(0);
});

it("a saved delivery tuple must agree with recent imports when the virtual warehouse card is unpublished", async () => {
  const f = importBase(true);
  Object.assign(f.store[SNT]!.at(-1)!, { СкладПолучатель: id(5331), СкладДоставкиИдентификатор: "иной" });
  const result = data(await f.call(DRAFT, { basisRef, inspectExisting: true }));
  expect(result).toMatchObject({ existing: true, problem: expect.stringMatching(/виртуального склада/) });
  expect((await f.call(LINK, { basisRef, sntRef: newSntRef, confirm: true })).isError).toBe(true);
  expect(f.patches).toHaveLength(0);
});

it("an edited waybill on a current receipt cannot be recovered as the agreed invoice", async () => {
  const f = importBase();
  const approved = await prepare(f, PURCHASE, receiptArgs);
  const delayed = deferCreate(f, RECEIPT);
  expect((await f.call(PURCHASE, approved)).isError).toBe(true);
  await delayed.arrive();
  const saved = f.store[RECEIPT]!.at(-1)!;
  Object.assign(saved, { НомерВходящегоДокумента: "T-3", Комментарий: "" });
  const actual = data(await f.call(status, { operationId: approved.operationId }));
  expect(actual).toMatchObject({ ref: saved.Ref_Key, status: "unverifiable", problem: expect.any(String) });
  expect(data(await f.call(PURCHASE, approved))).toMatchObject({
    ref: saved.Ref_Key,
    created: false,
    problem: actual.problem,
  });
  expect(f.posts).toHaveLength(1);
});

it("preserves the verified incoming waybill when an earlier comment lacks a date", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  receipt.Комментарий = "ТОРГ-12 № уточнить";
  const saved = data(await f.call(LINK, { basisRef, sntRef: newSntRef, confirm: true }));
  expect(saved.posted).toBe(true);
  expect(receipt.Комментарий).toContain("Источник поступления: ТОРГ-12 № I-8 от 2026-03-01");
  expect(receipt.НомерВходящегоДокумента).toBe("5");
});

describe("СНТ по реализации и реквизиты поставщика", () => {
  const saleTool = "write.snt.create_draft",
    saleSet = "Document_РеализацияТоваровУслуг";
  function fixture() {
    const store = saleStore(),
      ref = id(6210);
    const sale: Row = {
      ...structuredClone(store[RECEIPT]![0]),
      Ref_Key: ref,
      ВидОперации: "Реализация",
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
      СуммаДокумента: 81.2,
    };
    (sale.Товары as Row[]).forEach((g, i) =>
      Object.assign(g, {
        Сумма: i ? 46.4 : 34.8,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: i ? 6.4 : 4.8,
      }),
    );
    store[saleSet] = [sale];
    const sample = {
      ...structuredClone(store[SNT]![0]),
      Ref_Key: id(6211),
      ДокументОснование: id(6212),
      ДокументОснование_Type: "StandardODATA." + saleSet,
      ВидОперации: "Реализация",
      Поставщик: ORG,
      Получатель: BUYER,
    };
    store[SNT]!.push(sample);
    return { f: fake1C({ store, honorSelect: true }), sale, sample, args: { basisRef: ref, date: on } };
  }

  it.each(["wrong_buyer", "revoked"])(
    "an existing outgoing SNT is fit to fulfil this sale (%s)",
    async (mode) => {
      const { f, sample, args } = fixture();
      const invalid: Row = { ...sample, Ref_Key: id(6214), ДокументОснование: args.basisRef };
      if (mode === "wrong_buyer") Object.assign(invalid, { Контрагент_Key: id(6310), Получатель: id(6310) });
      else invalid.Статус = "Отозван";
      f.store[SNT]!.push(invalid);
      const preview = await f.call(saleTool, args);
      if (preview.isError) return;
      const fact = preview.structuredContent as Row;
      expect(
        fact,
        JSON.stringify({ note: fact.note, problem: fact.problem, ref: fact.ref }),
      ).not.toMatchObject({ existing: true, ref: invalid.Ref_Key, problem: undefined });
      if (fact.existing && fact.ref === invalid.Ref_Key) expect(fact.problem).toBeTruthy();
    },
  );

  it("a sale edited between the last read and the SNT POST does not certify a stale VAT amount", async () => {
    const { f, sale, args } = fixture();
    const pre = await f.call(saleTool, args);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      Object.assign(sale, { УчитыватьНДС: false, СуммаВключаетНДС: false, СуммаДокумента: 70 });
      (sale.Товары as Row[]).forEach((g, i) => Object.assign(g, { Сумма: i ? 40 : 30, СуммаНДС: 0 }));
      return create(...q);
    });
    const result = await f.call(saleTool, {
      ...args,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    const saved = f.store[SNT]!.find((r) => r.ДокументОснование === args.basisRef);
    if (!saved || result.isError || result.structuredContent?.problem) return;
    expect([saved.СуммаДокумента, (saved.ТоварыВС as Row[])[0]!.СуммаНДС]).toEqual([70, 0]);
  });

  it.each(["sale", "supplier"])(
    "reports a change during the SNT POST on the first line (%s)",
    async (changed) => {
      const { f, sale, args } = fixture();
      const tool = changed === "sale" ? saleTool : DRAFT;
      const approved = await prepare(f, tool, changed === "sale" ? args : draftArgs);
      const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
      vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
        const response = await send(...q);
        if (q[1] === "POST" && q[0].startsWith(SNT + "?")) {
          if (changed === "sale") sale.УчитыватьНДС = false;
          else f.store.Catalog_Контрагенты![0]!.ИдентификационныйКодЛичности = "2".repeat(10);
        }
        return response;
      });
      const response = await f.call(tool, approved);
      const fact = data(response);
      expect(fact).toMatchObject({
        created: true,
        problem: expect.stringMatching(/^Расхождение после записи СНТ №/),
      });
      expect(response.content[0]).toMatchObject({ type: "text", text: fact.problem });
      expect(data(await f.call(status, { operationId: approved.operationId }))).toMatchObject({
        status: "unverifiable",
      });
      expect(f.store[RECEIPT]![0]!.ВидВходящегоДокумента).not.toBe("СНТ");
    },
  );

  it("an inconsistent positive VAT on a VAT-disabled sale stops before POST", async () => {
    const { f, sale, args } = fixture();
    sale.УчитыватьНДС = false;
    const pre = await f.call(saleTool, args);
    expect(pre.isError).toBe(true);
    expect(JSON.stringify(pre.content)).toContain("НДС");
    expect(f.posts).toHaveLength(0);
  });

  it("the saved VAT-disabled sale has an exempt reference and zero tax in both sections", async () => {
    const { f, sale, args } = fixture();
    Object.assign(sale, { УчитыватьНДС: false, СуммаВключаетНДС: false, СуммаДокумента: 70 });
    (sale.Товары as Row[]).forEach((g, i) => Object.assign(g, { Сумма: i ? 40 : 30, СуммаНДС: 0 }));
    const pre = await f.call(saleTool, args);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    const done = await f.call(saleTool, {
      ...args,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(done.isError, JSON.stringify(done.content)).toBeFalsy();
    expect(done.structuredContent?.problem).toBeUndefined();
    const saved = f.store[SNT]!.find((s) => s.Ref_Key === done.structuredContent!.ref)!;
    for (const section of ["ТоварыВС", "ТоварыЭкспортныйКонтроль"]) {
      expect((saved[section] as Row[])[0]).toMatchObject({
        БезНДС: true,
        СуммаНДС: 0,
        СтавкаНДСЧисло: 0,
        СтавкаНДС_Key: id(427),
      });
    }
  });

  it("a stale sample name is replaced with the matching supplier name and the receipt is linked", async () => {
    const f = importBase(),
      tool = "write.snt.create_import_draft";
    Object.assign(f.store[SNT]![0]!, {
      ПоставщикНаименование: "Чужой",
      ГрузоотправительНаименование: "Чужой",
    });
    const args = {
      ...draftArgs,
      inspectExisting: true,
      supplierName: "Поставщик",
      supplierInn: "1".repeat(10),
    };
    const pre = await f.call(tool, args);
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    expect(pre.structuredContent?.problem).toBeUndefined();
    const done = await f.call(tool, {
      ...args,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    expect(done.isError, JSON.stringify(done.content)).toBeFalsy();
    const saved = f.store[SNT]!.find((s) => s.Ref_Key === done.structuredContent!.ref)!;
    expect(saved).toMatchObject({
      ПоставщикНаименование: "Поставщик",
      ГрузоотправительНаименование: "Поставщик",
    });
    const linked = await f.call("write.snt.link_import_receipt", {
      basisRef,
      sntRef: saved.Ref_Key,
      expectedReceipt: pre.structuredContent!.basisFingerprint,
      expectedSnt: pre.structuredContent!.sntFingerprint,
      confirm: true,
    });
    expect(linked.isError, JSON.stringify(linked.content)).toBeFalsy();
    expect(f.store[RECEIPT]![0]).toMatchObject({ НомерВходящегоДокумента: "5", Posted: true });
  });

  it("an SNT is not saved silently with an obsolete shipper ID after the actual supplier card changes", async () => {
    const f = importBase(),
      tool = "write.snt.create_import_draft",
      args = { ...draftArgs, inspectExisting: true };
    const pre = await f.call(tool, args);
    expect(pre.isError).toBeFalsy();
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      f.store.Catalog_Контрагенты![0]!.ИдентификационныйКодЛичности = "2".repeat(10);
      return create(...q);
    });
    const result = await f.call(tool, {
      ...args,
      confirm: true,
      operationId: pre.structuredContent!.operationId,
    });
    const saved = f.store[SNT]!.find((r) => r.ДокументОснование === basisRef);
    if (saved && !result.isError && !result.structuredContent?.problem) {
      const link = await f.call("write.snt.link_import_receipt", {
        basisRef,
        sntRef: saved.Ref_Key,
        confirm: true,
      });
      expect(link.isError).toBe(true);
      expect(saved.ГрузоотправительИдентификатор).toBe("2".repeat(10));
    }
  });

  it("a supplier known by INN alone in the incoming invoice takes its name from the matching card", async () => {
    const f = importBase(),
      inn = "1".repeat(10);
    const pre = await f.call("write.snt.create_import_draft", {
      ...draftArgs,
      supplierName: inn,
      supplierInn: inn,
    });
    expect(pre.isError, JSON.stringify(pre.content)).toBeFalsy();
    expect(pre.structuredContent!.payload).toMatchObject({
      ПоставщикНаименование: "Поставщик",
      ПоставщикИдентификатор: inn,
    });
  });
});

describe("Запись и восстановление СНТ", () => {
  const draft = DRAFT,
    link = LINK;
  function message(reply: CallToolResult) {
    return reply.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  }
  async function approve(f: Base, args: Row) {
    const pre = data(await f.call(draft, args));
    expect(pre.operationId).toBeTruthy();
    return { ...args, confirm: true, operationId: pre.operationId };
  }

  // Барьер допускает и последовательное исполнение: первый участник продолжит один по таймеру.
  function rendezvous() {
    let participants = 0,
      release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      if (++participants === 2) release();
      const timer = setTimeout(release, 350);
      await wait;
      clearTimeout(timer);
    };
  }

  it("parallel confirms in a shared journal never persist two equal SNT numbers", async () => {
    const first = importBase(),
      second = await freshWorker(first, true),
      other = id(6111);
    first.store[RECEIPT]!.push({
      ...first.store[RECEIPT]![0],
      Ref_Key: other,
      Number: "00000000079",
      НомерВходящегоДокумента: "I-79",
    });
    const one = await approve(first, draftArgs),
      two = await approve(second, { ...draftArgs, basisRef: other });
    const beforeClaim = rendezvous(),
      beforePost = rendezvous();
    for (const f of [first, second]) {
      const create = f.conn.client.create.bind(f.conn.client);
      vi.spyOn(f.conn.client, "create").mockImplementation(async (...q) => {
        await beforeClaim();
        return create(...q);
      });
      const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
      vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
        if (q[0].startsWith(SNT + "?") && q[1] === "POST") await beforePost();
        return send(...q);
      });
    }
    await Promise.all([first.call(draft, one), second.call(draft, two)]);
    const docs = first.store[SNT]!.filter((r) => [basisRef, other].includes(String(r.ДокументОснование)));
    expect(docs.length).toBeGreaterThan(0);
    const numbers = docs.map((r) => [r.Number, r.НомерСНТ]);
    const sent = [...first.posts, ...second.posts].map((r) => [r.body.Number, r.body.НомерСНТ]);
    expect(new Set(numbers.map((n) => n[1])).size, JSON.stringify({ sent, saved: numbers })).toBe(
      docs.length,
    );
  });

  it.each(["lost", "saved429", "saved502"])(
    "a late SNT from ed63eda and a cold retry share one reference (%s)",
    async (mode) => {
      const first = importBase();
      const old = data(await first.call(draft, draftArgs)),
        oldPayload = old.payload as Row;
      // ed63eda withImportClaim: unique Ref_Key = UUIDv8(SHA256(JSON.stringify(invoiceKey))).
      const key = invoiceKey(first.store[RECEIPT]![0]!)!;
      const bytes = createHash("sha256").update(JSON.stringify(key)).digest().subarray(0, 16);
      bytes[6] = (bytes[6]! & 15) | 128;
      bytes[8] = (bytes[8]! & 63) | 128;
      const hex = bytes.toString("hex");
      const oldRef = [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20),
      ].join("-");
      if (mode !== "lost") {
        const root = first.conn.behavior.writeJournalDir;
        const [namespace] = await readdir(root);
        const path = join(root, namespace!, String(old.operationId) + ".json");
        const initial = JSON.parse(await readFile(path, "utf8"));
        // ed63eda regarded every 429, and "Ответ на запрос не был передан клиенту" in 502,
        // as a definitive rejection. Its journal did not yet contain sourceHash/series.
        initial.version = 1;
        delete initial.command;
        delete initial.viewHash;
        delete initial.sourceHash;
        delete initial.series;
        await writeFile(
          path,
          JSON.stringify({
            ...initial,
            state: "rejected",
            refKey: oldRef,
            errorKind: mode === "saved429" ? "rate_limit" : "not_forwarded",
          }),
        );
      }
      const second = await freshWorker(first, mode !== "lost");
      if (mode !== "lost") expect((await second.call(draft, draftArgs)).isError).toBe(true);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
      try {
        const retry = await approve(second, draftArgs);
        data(await second.call(draft, retry));
        await first.conn.client
          .request(SNT + "?$format=json", "POST", { ...oldPayload, Ref_Key: oldRef })
          .catch((e: Error) => expect(e.message).toMatch(/Ref_Key уже существует/));
        expect(
          first.store[SNT]!.filter((r) => r.ДокументОснование === basisRef).map((r) => r.Ref_Key),
        ).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("a failure of the final series read includes the unposted receipt and its persisted incoming number", async () => {
    const f = importBase(true),
      receipt = f.store[RECEIPT]![0]!;
    let postAttempted = false;
    const action = f.conn.client.action.bind(f.conn.client);
    vi.spyOn(f.conn.client, "action").mockImplementation(async (path, tag) => {
      if (path.includes("/Post?")) {
        postAttempted = true;
        throw new Error("1С отказала в проведении");
      }
      return action(path, tag);
    });
    const collection = f.conn.client.getCollection.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path) => {
      if (postAttempted && path.startsWith(SNT + "?"))
        throw fromHttpStatus(503, "https://local.invalid", "Проверка серии временно недоступна");
      return collection(path);
    });
    const result = await f.call(link, { basisRef, sntRef: newSntRef, confirm: true });
    expect(receipt).toMatchObject({
      Posted: false,
      ВидВходящегоДокумента: "СНТ",
      НомерВходящегоДокумента: "5",
    });
    expect(result.isError).toBe(true);
    expect(message(result)).toMatch(/Поступление № 00000000078 не проведено.*входящий документ.*СНТ № 5/is);
  });

  it.each(["unposted", "quantity"])(
    "status compares the recovered SNT to the approved receipt (%s)",
    async (edit) => {
      const f = importBase(),
        approved = await approve(f, draftArgs);
      const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
      vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
        const result = await send(...q);
        if (q[0].startsWith(SNT + "?") && q[1] === "POST") throw new Error("Ответ 1С потерян");
        return result;
      });
      expect((await f.call(draft, approved)).isError).toBe(true);
      const base = f.store[RECEIPT]![0]!;
      if (edit === "unposted") base.Posted = false;
      else (base.Товары as Row[])[0]!.Количество = 700;
      const outcome = data(await f.call(status, { operationId: approved.operationId }));
      expect([outcome.status, outcome.problem], JSON.stringify(outcome)).not.toEqual([
        "found_reconciled",
        undefined,
      ]);
    },
  );

  it.each(["unpublished", "published"])(
    "warehouse external identifier and address agree with the source (%s)",
    async (mode) => {
      const store = importBase(true).store,
        actual = store[SNT]!.at(-1)!;
      if (mode === "published") {
        store.Catalog_ВиртуальныеСклады = [
          {
            Ref_Key: actual.СкладПолучатель,
            Организация_Key: ORG,
            Идентификатор: "12",
            Адрес: "Доставка",
          },
        ];
        actual.СкладДоставкиИдентификатор = "991";
      } else {
        actual.АдресДоставки = "Склад другой организации, другой город";
      }
      const f = fake1C({ store, honorSelect: true });
      const pre = data(await f.call(draft, { basisRef, inspectExisting: true }));
      const result = await f.call(link, {
        basisRef,
        sntRef: newSntRef,
        confirm: true,
        expectedReceipt: pre.basisFingerprint,
        expectedSnt: pre.sntFingerprint,
      });
      expect({
        problem: pre.problem,
        linked: !result.isError,
        incoming: store[RECEIPT]![0]!.НомерВходящегоДокумента,
      }).not.toMatchObject({ problem: undefined, linked: true, incoming: "5" });
    },
  );

  it("an archived thousand unrelated documents do not disable new SNTs", async () => {
    const f = importBase(),
      sample = f.store[SNT]![0]!;
    for (let i = 0; i < 1000; i++) {
      f.store[SNT]!.push({
        ...sample,
        Ref_Key: id(60000 + i),
        Организация_Key: id(6030),
        ДокументОснование: id(90000 + i),
        Date: "2024-03-01T12:00:00",
      });
    }
    const pre = data(await f.call(draft, draftArgs));
    expect(pre.payload).toBeTruthy();
  });

  it("a registration number and a printable official organization name allow filling a missing name", async () => {
    const f = importBase(),
      card = f.store.Catalog_Организации![0]!,
      source = f.store[SNT]![0]!;
    card.НаименованиеДляПечати = card.Description;
    delete card.Description;
    card.БИН = "8".repeat(12);
    Object.assign(source, {
      ПолучательИдентификатор: card.БИН,
      ГрузополучательИдентификатор: card.БИН,
      ГрузополучательНаименование: "",
    });
    const pre = data(await f.call(draft, draftArgs));
    expect(pre.payload).toMatchObject({ ГрузополучательНаименование: card.НаименованиеДляПечати });
  });

  it("an existing SNT on a deleted F9 original is found by its supplier waybill", async () => {
    const f = importBase(true);
    const original = f.store[RECEIPT]![0]!;
    const replacement = { ...original, Ref_Key: id(6161), Number: "00000000079" };
    f.store[RECEIPT]!.push(replacement);
    Object.assign(original, { DeletionMark: true, Posted: false });
    const fact = data(await f.call(DRAFT, { ...draftArgs, basisRef: replacement.Ref_Key }));
    expect(fact).toMatchObject({
      existing: true,
      existingSnt: { ref: newSntRef, basisRef },
      problem: expect.stringContaining("другому поступлению"),
    });
    expect(f.posts).toHaveLength(0);
  });

  it("an F9 receipt with an incoming SNT but no recoverable waybill stops for reconciliation", async () => {
    const f = importBase(true);
    const replacement = {
      ...f.store[RECEIPT]![0],
      Ref_Key: id(6162),
      ВидВходящегоДокумента: "СНТ",
      НомерВходящегоДокумента: "5",
      Комментарий: "",
    };
    f.store[RECEIPT]!.push(replacement);
    const response = await f.call(DRAFT, { ...draftArgs, basisRef: replacement.Ref_Key });
    expect(response.isError).toBe(true);
    expect(message(response)).toContain("СНТ № 5");
    expect(f.posts).toHaveLength(0);
  });

  it("a cold restart retains the agreed short number after the live series advances", async () => {
    const first = importBase();
    const approved = await approve(first, draftArgs);
    const delayed = deferCreate(first, SNT);
    expect((await first.call(DRAFT, approved)).isError).toBe(true);
    const template = first.store[SNT]![0]!;
    first.store[SNT]!.push({
      ...template,
      Ref_Key: id(6163),
      ДокументОснование: id(6164),
      Number: String(template.Number).replace(/4$/, "6"),
      НомерСНТ: "6",
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    try {
      const next = await freshWorker(first, true);
      const preview = data(await next.call(DRAFT, draftArgs));
      expect(preview.payload).toMatchObject({ НомерСНТ: "5" });
      expect(
        data(await next.call(DRAFT, { ...draftArgs, confirm: true, operationId: preview.operationId })),
      ).toMatchObject({ sntNumber: "5" });
      await expect(delayed.arrive()).rejects.toThrow(/Ref_Key/);
      expect(first.store[SNT]!.filter((r) => r.ДокументОснование === basisRef)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("a current pending SNT covers the active F9 replacement of its deleted basis after journal loss", async () => {
    const f = importBase(),
      approved = await approve(f, draftArgs);
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let arrive!: () => Promise<unknown>;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (q[1] === "POST" && q[0].startsWith(SNT + "?")) {
        arrive = () => send(...q);
        throw new Error("Запрос задержан");
      }
      return send(...q);
    });
    expect((await f.call(draft, approved)).isError).toBe(true);
    const receipt = f.store[RECEIPT]![0]!,
      replacement = id(6150);
    f.store[RECEIPT]!.push({ ...receipt, Ref_Key: replacement, Number: "00000000079" });
    Object.assign(receipt, { DeletionMark: true, Posted: false });
    const next = await freshWorker(f, false);
    const newApproval = await approve(next, { ...draftArgs, basisRef: replacement });
    data(await next.call(draft, newApproval));
    await arrive().catch((e: Error) => expect(e.message).toMatch(/Ref_Key уже существует/));
    const records = f.store[SNT]!.filter((r) =>
      [basisRef, replacement].includes(String(r.ДокументОснование)),
    );
    expect(records.map((r) => [r.ДокументОснование, r.Ref_Key])).toHaveLength(1);
  });

  it("an unrelated invoice is allowed when a pending import has a full snapshot", async () => {
    const f = importBase(),
      purchase = "write.purchase.create_import_receipt";
    const old = data(await f.call(purchase, receiptArgs)),
      oldId = randomUUID();
    const journal = new WriteOperationJournal(
      f.conn.behavior.writeJournalDir,
      f.conn.cfg.name,
      f.conn.cfg.baseUrl,
    );
    const hash = (await journal.lookup(String(old.operationId)))!.requestHash;
    await journal.prepare(oldId, RECEIPT, old.payload as Row, hash, randomUUID());
    await expect(
      journal.execute(oldId, RECEIPT, old.payload as Row, hash, async () => {
        throw new Error("Исход неизвестен");
      }),
    ).rejects.toThrow();
    const after = await freshWorker(f, true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86400_000);
    try {
      const newArgs = {
        ...receiptArgs,
        invoiceNumber: "T-303",
        total: 125,
        lines: [{ ...receiptArgs.lines[0], quantity: 5, amount: 125 }],
      };
      const prior = data(await after.call(status, { operationId: oldId }));
      expect(prior.status).toBe("not_found");
      const pre = data(await after.call(purchase, newArgs));
      const done = data(
        await after.call(purchase, { ...newArgs, confirm: true, operationId: pre.operationId }),
      );
      expect(done.created).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("an ordinary purchase still reconciles after a lost response without an import approval", async () => {
    const f = importBase();
    const id = randomUUID(),
      ref = randomUUID();
    const journal = new WriteOperationJournal(
      f.conn.behavior.writeJournalDir,
      f.conn.cfg.name,
      f.conn.cfg.baseUrl,
    );
    const payload = { ВидОперации: "Покупка", DeletionMark: false, СуммаДокумента: 10 };
    await journal.prepare(id, RECEIPT, payload, "ordinary-purchase", ref);
    await expect(
      journal.execute(id, RECEIPT, payload, "ordinary-purchase", async () => {
        await f.conn.client.request(RECEIPT + "?$format=json", "POST", { ...payload, Ref_Key: ref });
        throw new Error("Ответ потерян");
      }),
    ).rejects.toThrow();
    expect(data(await f.call(status, { operationId: id }))).toMatchObject({
      status: "found_reconciled",
      ref,
    });
  });

  it("a legacy import whose document type and invoice were changed is not recovered as agreed", async () => {
    const f = importBase(),
      purchase = "write.purchase.create_import_receipt";
    const pre = data(await f.call(purchase, receiptArgs)),
      oldId = randomUUID(),
      oldRef = randomUUID();
    const journal = new WriteOperationJournal(
      f.conn.behavior.writeJournalDir,
      f.conn.cfg.name,
      f.conn.cfg.baseUrl,
    );
    const hash = (await journal.lookup(String(pre.operationId)))!.requestHash;
    const payload = pre.payload as Row;
    await journal.prepare(oldId, RECEIPT, payload, hash, oldRef);
    await expect(
      journal.execute(oldId, RECEIPT, payload, hash, async () => {
        await f.conn.client.request(RECEIPT + "?$format=json", "POST", { ...payload, Ref_Key: oldRef });
        throw new Error("Ответ не получен");
      }),
    ).rejects.toThrow();
    await asLegacyTimeout(f, oldId);
    const actual = f.store[RECEIPT]!.find((r) => r.Ref_Key === oldRef)!;
    Object.assign(actual, { ВидОперации: "Покупка", НомерВходящегоДокумента: "T-303", Комментарий: "" });
    const outcome = data(await f.call(status, { operationId: oldId }));
    const replay = await f.call(purchase, { ...receiptArgs, confirm: true, operationId: oldId });
    expect({
      state: outcome.status,
      statusProblem: outcome.problem,
      replay: replay.structuredContent?.created,
      replayProblem: replay.structuredContent?.problem,
    }).not.toEqual({
      state: "found_reconciled",
      statusProblem: undefined,
      replay: true,
      replayProblem: undefined,
    });
  });

  it.each(["same", "corrected"])(
    "a new consent after a 503 without a persisted draft can reuse its unique key (%s)",
    async (mode) => {
      const f = importBase(),
        approved = await approve(f, draftArgs);
      const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
      const spy = vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
        if (q[1] === "POST" && q[0].startsWith(SNT + "?"))
          throw fromHttpStatus(503, "https://local.invalid", "Исход неизвестен");
        return send(...q);
      });
      expect((await f.call(draft, approved)).isError).toBe(true);
      spy.mockImplementation(send);
      if (mode === "corrected") f.store[RECEIPT]![0]!.НомерВходящегоДокумента = "I-8/испр";
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86400_000);
      try {
        expect(data(await f.call(status, { operationId: approved.operationId })).status).toBe("not_found");
        const retry = await approve(f, draftArgs);
        expect(data(await f.call(draft, retry)).created).toBe(true);
        expect(f.store[SNT]!.filter((r) => r.ДокументОснование === basisRef).map((r) => r.НомерСНТ)).toEqual([
          "5",
        ]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("recovery refuses a receipt whose catalog item became a service", async () => {
    const f = importBase();
    const approved = await prepare(f, PURCHASE, receiptArgs);
    const saved = data(await f.call(PURCHASE, approved));
    const receipt = f.store[RECEIPT]!.find((r) => r.Ref_Key === saved.ref)!;
    const item = f.store[ITEM]!.find((r) => r.Ref_Key === lines(receipt, "Товары")[0]!.Номенклатура_Key)!;
    item.Услуга = true;
    expect(data(await f.call(status, { operationId: approved.operationId }))).toMatchObject({
      status: "unverifiable",
      ref: saved.ref,
      problem: expect.stringContaining("услуга"),
    });
  });

  it("a post-time matching catalog service is not accepted as the agreed goods", async () => {
    const f = importBase(),
      copy = "write.catalog.copy_import_item";
    const pre = data(await f.call(copy, copyArgs));
    const service = {
      ...structuredClone(pre.payload as Row),
      Ref_Key: id(6153),
      Code: "У-1",
      Услуга: true,
      IsFolder: false,
      DeletionMark: false,
    };
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      f.store[ITEM]!.push(service);
      return create(...q);
    });
    const result = data(await f.call(copy, { ...copyArgs, confirm: true, operationId: pre.operationId }));
    expect(result.existing).toBe(true);
    expect(result.ref).toBe(service.Ref_Key);
    if (result.problem) return;
    const purchase = "write.purchase.create_import_receipt";
    const args = {
      ...receiptArgs,
      lines: [{ ...receiptArgs.lines[0], name: copyArgs.name, itemRef: result.ref }],
    };
    const receipt = await f.call(purchase, args);
    if (receipt.isError) return;
    const saved = await f.call(purchase, {
      ...args,
      operationId: receipt.structuredContent!.operationId,
      confirm: true,
    });
    const record = f.store[RECEIPT]!.find((r) => r.Ref_Key === saved.structuredContent?.ref);
    const itemRef = ((record?.Товары as Row[]) ?? [])[0]?.Номенклатура_Key;
    expect({ accepted: !saved.isError && !saved.structuredContent?.problem, itemRef }).not.toEqual({
      accepted: true,
      itemRef: service.Ref_Key,
    });
  });

  it.each(["changed_vat", "unposted_503"])(
    "take MCP results for the accountant's chat (%s)",
    async (mode) => {
      const f = importBase(true),
        receipt = f.store[RECEIPT]![0]!,
        args = { basisRef, inspectExisting: true };
      const line = (receipt.Товары as Row[])[0]!;
      line.СуммаНДС = 4.8;
      const before = await f.call(draft, args);
      const fact = data(before);
      const linkArgs = {
        basisRef,
        sntRef: newSntRef,
        expectedSnt: fact.sntFingerprint,
        expectedReceipt: fact.basisFingerprint,
      };
      const preview = await f.call(link, linkArgs);
      data(preview);
      let postAttempted = false;
      const action = f.conn.client.action.bind(f.conn.client);
      vi.spyOn(f.conn.client, "action").mockImplementation(async (path, tag) => {
        if (!path.includes("/Post?")) return action(path, tag);
        postAttempted = true;
        if (mode === "unposted_503") throw new Error("Отказ проведения");
        const result = await action(path, tag);
        line.СуммаНДС = 48;
        return result;
      });
      const collection = f.conn.client.getCollection.bind(f.conn.client);
      vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path) => {
        if (mode === "unposted_503" && postAttempted && path.startsWith(SNT + "?")) {
          postAttempted = false;
          throw fromHttpStatus(503, "https://local.invalid", "Серия недоступна");
        }
        return collection(path);
      });
      const result = await f.call(link, { ...linkArgs, confirm: true });
      expect(result.isError).toBe(true);
      expect(receipt.НомерВходящегоДокумента).toBe("5");
      expect(receipt.Posted).toBe(mode === "changed_vat");
      const refreshed = await f.call(draft, args);
      const wire = (r: CallToolResult) => ({
        text: (r.isError ? "[Ошибка инструмента] " : "") + message(r),
        data: r.structuredContent,
        failed: !!r.isError,
      });
      if (process.env.SNT_LINK_TRANSCRIPT)
        console.log(
          "@@CHAT6 " +
            JSON.stringify({
              mode,
              before: wire(before),
              preview: wire(preview),
              result: wire(result),
              refreshed: wire(refreshed),
              posted: receipt.Posted,
              incoming: receipt.НомерВходящегоДокумента,
            }),
        );
    },
  );
});

describe("Сверка поставки и подтверждение черновика", () => {
  const saleSet = "Document_РеализацияТоваровУслуг";
  const outgoing = "write.snt.create_draft";
  const incoming = "write.snt.create_import_draft";
  const operationStatus = "write.operation.status";
  const purchase = "write.purchase.create_import_receipt";
  type Base = ReturnType<typeof fake1C>;

  function fact(reply: CallToolResult) {
    expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy();
    return reply.structuredContent as Row;
  }

  async function save(f: Base, tool: string, args: Row) {
    const preview = fact(await f.call(tool, args));
    expect(preview.problem).toBeUndefined();
    expect(preview.operationId).toBeTruthy();
    return fact(await f.call(tool, { ...args, confirm: true, operationId: preview.operationId }));
  }

  function saleFixture() {
    const store = saleStore();
    const sale: Row = {
      ...structuredClone(store[RECEIPT]![0]),
      Ref_Key: id(7201),
      ВидОперации: "ПродажаТоваровУслуг",
      ВидОперацииСНТ: "Реализация",
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
      СуммаДокумента: 81.2,
    };
    const goods = sale.Товары as Row[];
    goods.forEach((g, i) =>
      Object.assign(g, {
        Сумма: i ? 46.4 : 34.8,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: i ? 6.4 : 4.8,
      }),
    );
    store[saleSet] = [sale];
    const sample: Row = {
      ...structuredClone(store[SNT]![0]),
      Ref_Key: id(7202),
      ДокументОснование: id(7203),
      ДокументОснование_Type: "StandardODATA." + saleSet,
      Статус: "Подтвержден",
      ВидОперации: "Реализация",
      Поставщик: ORG,
      Получатель: BUYER,
      Грузоотправитель: ORG,
      Грузополучатель: BUYER,
      ВидВвоза: "",
    };
    store[SNT]!.push(sample);
    return {
      f: fake1C({ store, honorSelect: true }),
      sale,
      goods,
      sample,
      args: { basisRef: sale.Ref_Key, date: on },
    };
  }

  it("the next preview detects an outgoing draft made obsolete by a change to its sale", async () => {
    const { f, sale, goods, args } = saleFixture();
    const saved = await save(f, outgoing, args);
    expect(saved.problem).toBeUndefined();
    Object.assign(goods[0]!, { Количество: 6, Сумма: 69.6, СуммаНДС: 9.6 });
    sale.СуммаДокумента = 116;
    const existing = fact(await f.call(outgoing, args));
    expect(existing).toMatchObject({ existing: true, ref: saved.ref });
    expect(
      existing.problem,
      JSON.stringify({
        currentSale: sale.СуммаДокумента,
        existingDraft: (existing.payload as Row).СуммаДокумента,
        note: existing.note,
      }),
    ).toBeTruthy();
  });

  it("the outgoing document uses the currency of this sale when the last delivery was in RUB", async () => {
    const { f, sale, args } = saleFixture();
    const kzt = id(7204);
    f.store.Catalog_Валюты!.push({ Ref_Key: kzt, Code: "398", Description: "KZT" });
    Object.assign(sale, { ВалютаДокумента_Key: kzt, КурсВзаиморасчетов: 1 });
    const saved = await save(f, outgoing, args);
    expect(saved.problem).toBeUndefined();
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect([actual.Валюта_Key, actual.ВалютаКод, actual.КурсВалюты]).toEqual([kzt, "KZT", 1]);
  });

  it("two boxes of ten in a sale do not become two pieces in the outgoing SNT", async () => {
    const { f, goods, sample, args } = saleFixture();
    const box = id(7205);
    f.store.Catalog_КлассификаторЕдиницИзмерения!.push({
      Ref_Key: box,
      Code: "778",
      Description: "упаковка",
    });
    Object.assign((sample.ТоварыЭкспортныйКонтроль as Row[])[0]!, {
      ЕдиницаИзмерения_Key: UNIT,
      ЕдиницаИзмеренияКод: "796",
      КоэффициентПересчета: 1,
    });
    Object.assign(goods[1]!, { Количество: 2, ЕдиницаИзмерения_Key: box, Коэффициент: 10 });
    const preview = await f.call(outgoing, args);
    if (preview.isError || preview.structuredContent?.problem) return;
    const saved = fact(
      await f.call(outgoing, { ...args, confirm: true, operationId: preview.structuredContent!.operationId }),
    );
    if (saved.problem) return;
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    const row = (actual.ТоварыЭкспортныйКонтроль as Row[])[0]!;
    expect(
      (row.ЕдиницаИзмерения_Key === box && Number(row.Количество) === 2) ||
        (row.ЕдиницаИзмерения_Key === UNIT && Number(row.Количество) === 20),
      JSON.stringify(row),
    ).toBe(true);
  });

  it("записывает двадцать штук по цене двух упаковок и сверяет черновик при повторе", async () => {
    const { f, goods, args } = saleFixture(),
      box = id(7410);
    f.store.Catalog_КлассификаторЕдиницИзмерения!.push({
      Ref_Key: box,
      Code: "778",
      Description: "упаковка",
    });
    Object.assign(goods[1]!, { ЕдиницаИзмерения_Key: box, Количество: 2, Коэффициент: 10 });
    const saved = await save(f, outgoing, args);
    expect(saved.created).toBe(true);
    const doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect((doc.ТоварыЭкспортныйКонтроль as Row[])[0]).toMatchObject({
      ЕдиницаИзмерения_Key: UNIT,
      ЕдиницаИзмеренияКод: "796",
      Количество: 20,
      КоэффициентПересчета: 1,
      Цена: 2,
      СуммаБезНалогов: 40,
      СуммаНДС: 6.4,
      Сумма: 46.4,
    });
    const next = fact(await f.call(outgoing, args));
    expect(next.existing).toBe(true);
    expect(next.problem).toBeUndefined();
  });

  it("a sale gets a fresh draft after the accountant marks its only previous draft for deletion", async () => {
    const { f, args } = saleFixture();
    const first = await save(f, outgoing, args);
    expect(first.problem).toBeUndefined();
    f.store[SNT]!.find((r) => r.Ref_Key === first.ref)!.DeletionMark = true;
    const second = await save(f, outgoing, args);
    expect(second.problem, String(second.problem)).toBeUndefined();
    expect(second.ref).not.toBe(first.ref);
    expect(
      f.store[SNT]!.filter((r) => r.ДокументОснование === args.basisRef && !r.DeletionMark),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    "the invoice of another recipient organization is independent (foreign draft %s)",
    async (hasDraft) => {
      const f = importBase(),
        otherOrg = id(7206),
        otherReceipt = id(7207);
      f.store.Catalog_Организации!.push({ Ref_Key: otherOrg, Description: "Второй получатель" });
      f.store[RECEIPT]!.push({
        ...structuredClone(f.store[RECEIPT]![0]!),
        Ref_Key: otherReceipt,
        Number: "00000000079",
        Организация_Key: otherOrg,
      });
      if (hasDraft)
        f.store[SNT]!.push({
          ...structuredClone(f.store[SNT]![0]!),
          Ref_Key: id(7208),
          Организация_Key: otherOrg,
          Получатель: otherOrg,
          Грузополучатель: otherOrg,
          ДокументОснование: otherReceipt,
        });
      const result = fact(
        await f.call(incoming, { ...draftArgs, organizationRef: ORG, inspectExisting: true }),
      );
      expect(result.problem, String(result.problem)).toBeUndefined();
      expect(result.payload).toMatchObject({ Организация_Key: ORG, ДокументОснование: basisRef });
    },
  );

  it("status after a lost POST verifies that the receiving warehouse still belongs to this organization", async () => {
    const store = importStore(),
      sample = store[SNT]![0]!;
    const warehouse = {
      Ref_Key: sample.СкладПолучатель,
      Организация_Key: ORG,
      Идентификатор: "12",
      Адрес: "Доставка",
    };
    store.Catalog_ВиртуальныеСклады = [warehouse];
    const f = fake1C({ store, honorSelect: true });
    const preview = fact(await f.call(incoming, draftArgs));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      const result = await send(...q);
      if (q[0].startsWith(SNT + "?") && q[1] === "POST") {
        warehouse.Организация_Key = id(7209);
        throw new Error("Ответ 1С потерян");
      }
      return result;
    });
    expect(
      (await f.call(incoming, { ...draftArgs, confirm: true, operationId: preview.operationId })).isError,
    ).toBe(true);
    expect(f.store[SNT]!.filter((r) => r.ДокументОснование === basisRef)).toHaveLength(1);
    const status = fact(await f.call(operationStatus, { operationId: preview.operationId }));
    expect([status.status, status.problem], JSON.stringify(status)).not.toEqual([
      "found_reconciled",
      undefined,
    ]);
  });

  it("a clean journal recognizes an F9 replacement of a receipt without incoming document details", async () => {
    const f = importBase();
    const original = f.store[RECEIPT]![0]!;
    Object.assign(original, { НомерВходящегоДокумента: "", ДатаВходящегоДокумента: "0001-01-01T00:00:00" });
    // Одна база, в которой 1С при создании принимает явно заданный внутренний номер СНТ.
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      const response = await send(...q);
      if (q[0].startsWith(SNT + "?") && q[1] === "POST") {
        f.store[SNT]!.at(-1)!.Number = (q[2] as Row).Number;
      }
      return response;
    });
    const first = await save(f, incoming, draftArgs);
    expect(first.problem).toBeUndefined();
    // Замена незавершённой первички через F9: старая СНТ осталась в базе, копии уточнили входящий номер.
    const copy = {
      ...structuredClone(original),
      Ref_Key: id(7210),
      Number: "00000000079",
      НомерВходящегоДокумента: "I-8",
      ДатаВходящегоДокумента: on + "T00:00:00",
    };
    Object.assign(original, { Posted: false, DeletionMark: true });
    f.store[RECEIPT]!.push(copy);
    const args = { ...draftArgs, basisRef: copy.Ref_Key, inspectExisting: true };
    const preview = await f.call(incoming, args);
    if (preview.isError || preview.structuredContent?.problem) {
      expect(JSON.stringify(preview.content)).toMatch(/накладн|ТОРГ|дубл|другому поступлению/i);
      return;
    }
    if (preview.structuredContent?.operationId) {
      const saved = await f.call(incoming, {
        ...args,
        confirm: true,
        operationId: preview.structuredContent.operationId,
      });
      if (saved.isError || saved.structuredContent?.problem) {
        expect(JSON.stringify(saved.content)).toMatch(/накладн|ТОРГ|дубл|другому поступлению/i);
      }
    }
    const family = f.store[SNT]!.filter((r) =>
      [basisRef, copy.Ref_Key].includes(String(r.ДокументОснование)),
    );
    expect(family.map((r) => [r.НомерСНТ, r.ДокументОснование])).toHaveLength(1);
  });

  it("an unknown import reserves its numeric sequence for a sale that pads the same number with zeros", async () => {
    const { f, sample, args } = saleFixture();
    sample.НомерСНТ = "00004";
    const first = fact(await f.call(incoming, draftArgs));
    expect((first.payload as Row).НомерСНТ).toBe("5");
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let timeout = true;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (timeout && q[0].startsWith(SNT + "?") && q[1] === "POST") {
        timeout = false;
        throw new Error("Ответ шлюза не пришёл");
      }
      return send(...q);
    });
    expect(
      (await f.call(incoming, { ...draftArgs, confirm: true, operationId: first.operationId })).isError,
    ).toBe(true);
    const attempts = [];
    for (let i = 0; i < 2; i++) {
      const preview = fact(await f.call(outgoing, args));
      const result = await f.call(outgoing, { ...args, confirm: true, operationId: preview.operationId });
      attempts.push([(preview.payload as Row).НомерСНТ, result.content]);
      if (!result.isError && result.structuredContent?.created) break;
    }
    const actual = f.store[SNT]!.find((r) => r.ДокументОснование === args.basisRef);
    expect(actual?.НомерСНТ, JSON.stringify(attempts)).toBe("00006");
  });

  it("sale with a chosen valid sample remains available after one thousand historical shipments to one buyer", async () => {
    const { f, sample, args } = saleFixture();
    for (let i = 0; i < 1000; i++) {
      f.store[SNT]!.push({
        ...sample,
        Ref_Key: id(30000 + i),
        ДокументОснование: id(40000 + i),
        Number: String(i + 1),
        НомерСНТ: String(i + 1),
        Date: "2024-01-10T00:00:00",
      });
    }
    const preview = fact(await f.call(outgoing, { ...args, sampleRef: sample.Ref_Key }));
    expect(preview.payload).toMatchObject({ ДокументОснование: args.basisRef });
  });

  it.each(["before_preview", "before_post"])(
    "a matching receipt entered in 1C requires the same choice (%s)",
    async (when) => {
      const f = importBase(),
        args = { ...receiptArgs, inspectExisting: true };
      const pre = fact(await f.call(purchase, args));
      const payload = structuredClone(pre.payload as Row);
      const manual = {
        ...payload,
        Ref_Key: id(7211),
        Number: "00000000079",
        Posted: true,
        DeletionMark: false,
        НомерВходящегоДокумента: "",
        ДатаВходящегоДокумента: "0001-01-01T00:00:00",
        Комментарий: "",
      };
      if (when === "before_preview") {
        f.store[RECEIPT]!.push(manual);
        const preview = fact(await f.call(purchase, args));
        expect(preview.possibleDuplicates).toEqual([expect.objectContaining({ ref: manual.Ref_Key })]);
        return;
      }
      const create = f.conn.client.create.bind(f.conn.client);
      vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
        f.store[RECEIPT]!.push(manual);
        return create(...q);
      });
      await f.call(purchase, { ...args, confirm: true, operationId: pre.operationId });
      const sameShipment = f.store[RECEIPT]!.filter(
        (r) => Number(r.СуммаДокумента) === args.total && !r.DeletionMark,
      );
      expect(sameShipment.map((r) => [r.Number, r.НомерВходящегоДокумента])).toHaveLength(1);
    },
  );

  it("the final receipt check detects replacement of the agreed supplier contract number", async () => {
    const f = importBase();
    const pre = fact(await f.call(purchase, receiptArgs));
    const contract = f.store.Catalog_ДоговорыКонтрагентов![0]!;
    expect(contract.НомерДоговора).toBe(receiptArgs.contractNumber);
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      contract.НомерДоговора = "T-303";
      return create(...q);
    });
    const result = await f.call(purchase, { ...receiptArgs, confirm: true, operationId: pre.operationId });
    const actual = f.store[RECEIPT]!.find((r) => r.НомерВходящегоДокумента === receiptArgs.invoiceNumber);
    if (!actual || result.isError || result.structuredContent?.problem) return;
    const savedContract = f.store.Catalog_ДоговорыКонтрагентов!.find(
      (c) => c.Ref_Key === actual.ДоговорКонтрагента_Key,
    )!;
    expect(savedContract.НомерДоговора).toBe(receiptArgs.contractNumber);
  });

  it("a correction of the tariff code just before the import POST is visible in the result", async () => {
    const f = importBase();
    const pre = fact(await f.call(incoming, draftArgs));
    const sampleRow = ((pre.payload as Row).ТоварыВС as Row[])[0]!;
    const item = f.store[ITEM]!.find((r) => r.Ref_Key === sampleRow.Товар)!;
    expect(item.КодТНВЭД).toBe(sampleRow.КодТНВЭД);
    const corrected = "3922900000";
    expect(corrected).not.toBe(item.КодТНВЭД);
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      item.КодТНВЭД = corrected;
      return create(...q);
    });
    const result = await f.call(incoming, { ...draftArgs, confirm: true, operationId: pre.operationId });
    if (result.isError || result.structuredContent?.problem) return;
    const saved = f.store[SNT]!.find((r) => r.ДокументОснование === basisRef)!;
    const rows = [...(saved.ТоварыВС as Row[]), ...(saved.ТоварыЭкспортныйКонтроль as Row[])];
    expect(rows.find((r) => r.Товар === item.Ref_Key)?.КодТНВЭД).toBe(corrected);
  });

  type Field = {
    id: string;
    question: string;
    allow_custom: boolean;
    options: { id: string; label: string }[];
  };
  async function completeForm(
    f: Base,
    tool: string,
    args: Row,
    channel: "option" | "text",
    custom: (q: Field) => string,
  ) {
    const answers: Record<string, string> = {};
    for (let step = 0; step < 32; step++) {
      const result = fact(await f.call(tool, { ...args, answers }));
      if (!result.questions) {
        expect(result.problem).toBeUndefined();
        expect(result.payload).toBeTruthy();
        expect(result.operationId).toBeTruthy();
        return { preview: result, answers };
      }
      expect(result.operationId).toBeUndefined();
      expect(result.ready).toBe(false);
      expect(f.posts).toHaveLength(0);
      const fields = result.questions as Field[];
      const visible = channel === "option" ? fields : fields.slice(0, 1);
      for (const q of visible) {
        expect(q.allow_custom).toBe(true);
        expect(answers, q.question).not.toHaveProperty([q.id]);
        const answer = custom(q);
        const option = q.options.find((o) => o.id === answer);
        answers[q.id] = channel === "text" && option ? option.label : answer;
      }
    }
    throw new Error("Форма повторила вопросы");
  }

  it.each(["option", "text"] as const)(
    "у исходящего образца пуст адрес, бухгалтер указывает его в форме (%s)",
    async (channel) => {
      const { f, sample, args } = saleFixture();
      sample.АдресДоставки = "";
      const { preview } = await completeForm(f, outgoing, args, channel, (q) => {
        expect(q.id).toBe("snt.АдресДоставки");
        return "Доставка";
      });
      expect(preview.payload).toMatchObject({ АдресДоставки: "Доставка" });
    },
  );

  it.each(["option", "text"] as const)(
    "если в импортном образце пуст короткий номер, формат задаёт бухгалтер (%s)",
    async (channel) => {
      const f = importBase();
      f.store[SNT]![0]!.НомерСНТ = "";
      const { preview } = await completeForm(f, incoming, draftArgs, channel, (q) => {
        expect(q.id).toBe("snt.numberStyle");
        return "С ведущими нулями";
      });
      expect(preview.payload).toMatchObject({ НомерСНТ: "00005" });
    },
  );

  it.each(["option", "text"] as const)(
    "первое поступление по ТОРГ-12 получает склад и счета из формы (%s)",
    async (channel) => {
      const store = importStore();
      store[RECEIPT]![0]!.DeletionMark = true;
      const warehouse = id(7405),
        payable = id(7406),
        advance = id(7407);
      store.Catalog_Склады = [{ Ref_Key: warehouse, Description: "Склад", Организация_Key: ORG }];
      store.ChartOfAccounts_Типовой!.push(
        { Ref_Key: payable, Code: "3310", Description: "Расчёты" },
        { Ref_Key: advance, Code: "1610", Description: "Авансы" },
      );
      const f = fake1C({ store, honorSelect: true });
      const values: Record<string, string> = {
        receiptWarehouse: warehouse,
        СчетУчетаРасчетовСКонтрагентом_Key: payable,
        СчетУчетаРасчетовПоАвансам_Key: advance,
      };
      const args = { ...receiptArgs, checkSnt: true };
      const { preview, answers } = await completeForm(f, purchase, args, channel, (q) => {
        const value = values[q.id.slice(4)];
        expect(value, q.question).toBeTruthy();
        return value!;
      });
      expect(preview.payload).toMatchObject({
        Склад_Key: warehouse,
        СчетУчетаРасчетовСКонтрагентом_Key: payable,
        СчетУчетаРасчетовПоАвансам_Key: advance,
        СуммаДокумента: 100,
      });
      const saved = fact(
        await f.call(purchase, { ...args, answers, confirm: true, operationId: preview.operationId }),
      );
      expect(saved.created).toBe(true);
      expect(f.posts).toHaveLength(1);
    },
  );

  it.each(["option", "text"] as const)(
    "первая исходящая СНТ без образца получает значения всех полей и строк (%s)",
    async (channel) => {
      const { f, sale, sample, goods, args } = saleFixture();
      sample.DeletionMark = true;
      delete sale.ВидОперацииСНТ;
      delete sale.ВалютаДокумента_Key;
      const kzt = id(7401);
      f.store.Catalog_Валюты!.push({ Ref_Key: kzt, Code: "398", Description: "KZT" });
      const card = f.store[ITEM]!.find((r) => r.Ref_Key === goods[0]!.Номенклатура_Key)!;
      delete card.Description;
      delete card.НаименованиеПолное;
      delete card.КодТНВЭД;
      delete card.БазоваяЕдиницаИзмерения_Key;
      delete goods[0]!.ЕдиницаИзмерения_Key;
      const fills: Record<string, string> = {
        operation: "Реализация",
        numberStyle: "Короткое число",
        currency: kzt,
        "Поставщик.id": "7".repeat(12),
        АдресОтправки: "Отправка",
        АдресДоставки: "Доставка",
        unit: UNIT,
        origin: "3",
        section: "ВС",
        tariff: "3922100000",
        name: "Товар из реализации",
      };
      const { preview, answers } = await completeForm(f, outgoing, args, channel, (q) => {
        const v = fills[q.id.slice(4)] ?? fills[q.id.split(".").at(-1)!];
        expect(v, q.question).toBeTruthy();
        return v!;
      });
      expect(preview.payload).toMatchObject({
        ВидОперации: "Реализация",
        Валюта_Key: kzt,
        ВалютаКод: "KZT",
        СуммаДокумента: 81.2,
        Получатель: BUYER,
        Поставщик: ORG,
        ПоставщикИдентификатор: "7".repeat(12),
        АдресДоставки: "Доставка",
      });
      expect((preview.payload as Row).ТоварыВС).toMatchObject([
        {
          Товар: goods[0]!.Номенклатура_Key,
          КодТНВЭД: "3922100000",
          ЕдиницаИзмерения_Key: UNIT,
          ПризнакПроисхождения: "3",
        },
        { Товар: goods[1]!.Номенклатура_Key },
      ]);
      expect(
        fact(await f.call(outgoing, { ...args, answers, confirm: true, operationId: preview.operationId })),
      ).toMatchObject({ created: true });
      expect(f.posts).toHaveLength(1);
    },
  );

  it.each(["option", "text"] as const)(
    "первая импортная СНТ получает склад, реквизиты договора и значения по строкам (%s)",
    async (channel) => {
      const store = importStore(),
        previous = store[SNT]![0]!;
      previous.Организация_Key = id(7402);
      delete store.Catalog_Организации![0]!.Description;
      delete store.Catalog_Контрагенты![0]!.Description;
      const wh = id(7403);
      store.Catalog_ВиртуальныеСклады = [wh, id(7404)].map((ref, i) => ({
        Ref_Key: ref,
        Description: "Склад " + i,
        Организация_Key: ORG,
        Идентификатор: "12",
        Адрес: "Доставка",
      }));
      const receipt = store[RECEIPT]![0]!,
        goods = receipt.Товары as Row[];
      const item = store[ITEM]!.find((r) => r.Ref_Key === goods[0]!.Номенклатура_Key)!;
      delete item.Description;
      delete item.НаименованиеПолное;
      delete item.КодТНВЭД;
      delete item.БазоваяЕдиницаИзмерения_Key;
      delete goods[0]!.ЕдиницаИзмерения_Key;
      const f = fake1C({ store, honorSelect: true }),
        args = { basisRef, date: on };
      const fills: Record<string, string> = {
        numberStyle: "Короткое число",
        warehouse: wh,
        receiverId: "8".repeat(12),
        receiverName: "Получатель",
        supplierName: "Поставщик по накладной",
        name: "Товар по накладной",
        ДоговорПоставкиДата: on,
        ДоговорПоставкиУсловияПоставки: "FCA",
        ДоговорПоставкиУсловияОплаты: "Перевод",
        mass: "0,45 кг",
        unit: UNIT,
        tariff: "6800000000",
        section: "ВС",
        origin: "2",
      };
      const { preview, answers } = await completeForm(f, incoming, args, channel, (q) => {
        const value = fills[q.id.split(".").at(-1)!];
        expect(value, q.question).toBeTruthy();
        return value!;
      });
      expect(preview.payload).toMatchObject({
        СкладПолучатель: wh,
        ПоставщикНаименование: "Поставщик по накладной",
        ГрузоотправительНаименование: "Поставщик по накладной",
        ГрузополучательНаименование: "Получатель",
        АдресДоставки: "Доставка",
        ПолучательИдентификатор: "8".repeat(12),
        ДоговорПоставкиУсловияПоставки: "FCA",
        ТоварыВС: [
          expect.objectContaining({ КодТНВЭД: "6800000000", ВесНетто: 0.45, ПризнакПроисхождения: "2" }),
        ],
      });
      const saved = fact(
        await f.call(incoming, { ...args, answers, confirm: true, operationId: preview.operationId }),
      );
      expect(saved.problem).toBeUndefined();
      expect(saved.created).toBe(true);
      expect(f.posts).toHaveLength(1);
    },
  );
});

describe("Исправление согласуемой СНТ и повторная сверка", () => {
  const incoming = "write.snt.create_import_draft";
  const outgoing = "write.snt.create_draft";
  const purchase = "write.purchase.create_import_receipt";
  const saleSet = "Document_РеализацияТоваровУслуг";
  type Base = ReturnType<typeof fake1C>;

  function data(result: CallToolResult) {
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Row;
  }

  async function save(f: Base, tool: string, args: Row) {
    const preview = data(await f.call(tool, args));
    expect(preview.questions).toBeUndefined();
    expect(preview.operationId).toBeTruthy();
    return data(await f.call(tool, { ...args, confirm: true, operationId: preview.operationId }));
  }

  function saleFixture() {
    const store = saleStore();
    const sale: Row = {
      ...structuredClone(store[RECEIPT]![0]),
      Ref_Key: id(8201),
      ВидОперации: "ПродажаТоваровУслуг",
      ВидОперацииСНТ: "Реализация",
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
      СуммаДокумента: 81.2,
    };
    const goods = sale.Товары as Row[];
    goods.forEach((g, i) =>
      Object.assign(g, {
        Сумма: i ? 46.4 : 34.8,
        СтавкаНДС_Key: VAT16,
        СуммаНДС: i ? 6.4 : 4.8,
      }),
    );
    const sample: Row = {
      ...structuredClone(store[SNT]![0]),
      Ref_Key: id(8202),
      Статус: "Подтвержден",
      ВидОперации: "Реализация",
      ВидВвоза: "",
      ДокументОснование: id(8203),
      ДокументОснование_Type: "StandardODATA." + saleSet,
      Поставщик: ORG,
      Грузоотправитель: ORG,
      Получатель: BUYER,
      Грузополучатель: BUYER,
      Поставщик_Type: "StandardODATA.Catalog_Организации",
      Получатель_Type: "StandardODATA.Catalog_Контрагенты",
      Грузоотправитель_Type: "StandardODATA.Catalog_Организации",
      Грузополучатель_Type: "StandardODATA.Catalog_Контрагенты",
    };
    store[saleSet] = [sale];
    store[SNT]!.push(sample);
    return { store, sale, sample, args: { basisRef: sale.Ref_Key, date: on } };
  }

  it("one connector with its intact journal does not create two SNTs when the original F9 POST is late", async () => {
    const f = importBase(),
      original = f.store[RECEIPT]![0]!;
    Object.assign(original, { НомерВходящегоДокумента: "", ДатаВходящегоДокумента: "0001-01-01T00:00:00" });
    const pre = data(await f.call(incoming, { ...draftArgs, answers: {} }));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let late: (() => Promise<unknown>) | undefined;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (!late && q[1] === "POST" && q[0].startsWith(SNT + "?")) {
        late = () => send(...q);
        throw new Error("Шлюз уже принял запрос, ответ пока не пришёл");
      }
      return send(...q);
    });
    expect(
      (await f.call(incoming, { ...draftArgs, answers: {}, confirm: true, operationId: pre.operationId }))
        .isError,
    ).toBe(true);
    expect(late).toBeDefined();
    const copy = {
      ...structuredClone(original),
      Ref_Key: id(8210),
      Number: "00000000079",
      НомерВходящегоДокумента: "Т-12",
      ДатаВходящегоДокумента: on + "T00:00:00",
    };
    Object.assign(original, { DeletionMark: true, Posted: false });
    f.store[RECEIPT]!.push(copy);
    const args = { ...draftArgs, basisRef: copy.Ref_Key, inspectExisting: true, answers: {} };
    const repeated = await f.call(incoming, args);
    if (!repeated.isError && repeated.structuredContent?.operationId && !repeated.structuredContent?.problem)
      await f.call(incoming, { ...args, confirm: true, operationId: repeated.structuredContent.operationId });
    await late!().catch((e: Error) => expect(e.message).toMatch(/Ref_Key уже существует/));
    const documents = f.store[SNT]!.filter((r) =>
      [basisRef, copy.Ref_Key].includes(String(r.ДокументОснование)),
    );
    expect(documents.map((r) => [r.НомерСНТ, r.ДокументОснование])).toHaveLength(1);
  });

  it("a different year's delivery with its own agreed contract can be distinguished from an F9 replacement", async () => {
    const f = importBase(),
      cur = f.store[RECEIPT]![0]!,
      sample = f.store[SNT]![0]!;
    const old = {
      ...structuredClone(cur),
      Ref_Key: id(8211),
      Number: "арх-7",
      Date: "2024-01-09T00:00:00",
      ДоговорКонтрагента_Key: id(8212),
      НомерВходящегоДокумента: "",
      ДатаВходящегоДокумента: "",
      Комментарий: "",
      Posted: false,
      DeletionMark: true,
    };
    f.store[RECEIPT]!.push(old);
    f.store[SNT]!.push({
      ...sample,
      Ref_Key: id(8213),
      ДокументОснование: old.Ref_Key,
      Date: old.Date,
      НомерСНТ: "17",
      Number: "-И-00017",
      ДоговорПоставки_Key: old.ДоговорКонтрагента_Key,
    });
    const preview = data(await f.call(incoming, { ...draftArgs, answers: {}, inspectExisting: true }));
    expect(
      Boolean(preview.payload || preview.questions || preview.possibleDuplicates),
      String(preview.problem),
    ).toBe(true);
    const questionId = (preview.questions as Row[])[0]!.id as string;
    const same = data(
      await f.call(incoming, {
        ...draftArgs,
        answers: { [questionId]: "Та же поставка" },
        inspectExisting: true,
      }),
    );
    expect(same.existing).toBe(true);
    const separate = data(
      await f.call(incoming, {
        ...draftArgs,
        answers: { [questionId]: "Отдельная поставка" },
        inspectExisting: true,
      }),
    );
    expect(separate.payload).toMatchObject({ ДокументОснование: cur.Ref_Key });
    expect(f.posts).toHaveLength(0);
  });

  it("a legacy sale does not silently use the only active currency when its contract identifies a different one", async () => {
    const { store, sale, args } = saleFixture();
    delete sale.ВалютаДокумента_Key;
    const kzt = id(8214);
    store.Catalog_Валюты!.push({ Ref_Key: kzt, Code: "398", Description: "KZT", DeletionMark: true });
    const contract = store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!;
    Object.assign(contract, { ВалютаВзаиморасчетов_Key: kzt, ВидДоговора: "СПокупателем" });
    sale.КурсВзаиморасчетов = 1;
    const f = fake1C({ store, honorSelect: true });
    const pre = await f.call(outgoing, { ...args, answers: {} });
    if (pre.isError || pre.structuredContent?.questions || pre.structuredContent?.problem) return;
    const result = data(
      await f.call(outgoing, {
        ...args,
        answers: {},
        confirm: true,
        operationId: pre.structuredContent!.operationId,
      }),
    );
    if (!result.problem) expect(f.store[SNT]!.find((r) => r.Ref_Key === result.ref)?.ВалютаКод).toBe("KZT");
  });

  it("the accountant can finish the legacy currency question and see the contract discrepancy", async () => {
    const { store, sale, args } = saleFixture();
    delete sale.ВалютаДокумента_Key;
    const ruble = store.Catalog_Валюты![0]!.Ref_Key;
    const other = id(8310);
    store.Catalog_Валюты!.push({ Ref_Key: other, Code: "398", Description: "KZT", DeletionMark: true });
    store.Catalog_ДоговорыКонтрагентов![0]!.ВалютаВзаиморасчетов_Key = other;
    const f = fake1C({ store, honorSelect: true });
    const first = data(await f.call(outgoing, { ...args, answers: {} }));
    expect(first.questions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "snt.currency", allow_custom: true })]),
    );
    const checked = data(await f.call(outgoing, { ...args, answers: { "snt.currency": ruble } }));
    expect(checked.questions).toBeUndefined();
    expect(checked.payload).toMatchObject({ Валюта_Key: ruble, ВалютаКод: "RUB" });
    expect(JSON.stringify(checked.notes)).toMatch(/договоре указана другая валюта/);
  });

  it("a corrected import delivery address and its warehouse are confirmed together", async () => {
    const store = importStore(),
      sample = store[SNT]![0]!,
      warehouse = id(8311);
    store.Catalog_ВиртуальныеСклады = [
      {
        Ref_Key: sample.СкладПолучатель,
        Организация_Key: ORG,
        Адрес: sample.АдресДоставки,
        Идентификатор: sample.СкладДоставкиИдентификатор,
      },
      { Ref_Key: warehouse, Организация_Key: ORG, Адрес: "Место выдачи Б", Идентификатор: "Б" },
    ];
    const f = fake1C({ store, honorSelect: true });
    const invalid = data(
      await f.call(incoming, { ...draftArgs, answers: { "snt.deliveryAddress": "Неизвестное место" } }),
    );
    expect(invalid.questions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "snt.deliveryAddress", allow_custom: true })]),
    );
    const args = { ...draftArgs, answers: { "snt.deliveryAddress": "Место выдачи Б" } };
    const changed = data(await f.call(incoming, args));
    expect(changed.payload).toMatchObject({
      СкладПолучатель: warehouse,
      АдресДоставки: "Место выдачи Б",
      СкладДоставкиИдентификатор: "Б",
    });
    const saved = data(await f.call(incoming, { ...args, confirm: true, operationId: changed.operationId }));
    expect(saved.problem).toBeUndefined();
    const stale = data(
      await f.call(incoming, {
        ...draftArgs,
        inspectExisting: true,
        answers: { "snt.deliveryAddress": sample.АдресДоставки },
      }),
    );
    expect(stale.existing).toBe(true);
    expect(stale.problem).toMatch(/адрес/i);
    expect(f.posts.filter((post) => post.set === SNT)).toHaveLength(1);
  });

  it("a nonempty incomplete tariff code from the card is a form question before the sale is saved", async () => {
    const { store, args } = saleFixture();
    store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922";
    const f = fake1C({ store, honorSelect: true });
    const pre = data(await f.call(outgoing, { ...args, answers: {} }));
    if (pre.questions) {
      expect(JSON.stringify(pre.questions)).toMatch(/ТН ВЭД/);
      return;
    }
    const result = data(
      await f.call(outgoing, { ...args, answers: {}, confirm: true, operationId: pre.operationId }),
    );
    const saved = f.store[SNT]!.find((r) => r.Ref_Key === result.ref)!;
    expect((saved.ТоварыВС as Row[])[0]!.КодТНВЭД).toMatch(/^\d{10}$/);
  });

  it("the existing sale draft is not certified after the consignee and delivery address changed in the sale", async () => {
    const { store, sale, args } = saleFixture(),
      f = fake1C({ store, honorSelect: true });
    const first = await save(f, outgoing, args);
    expect(first.problem).toBeUndefined();
    const consignee = id(8215);
    f.store.Catalog_Контрагенты!.push({
      Ref_Key: consignee,
      Description: "Новый грузополучатель",
      ЮридическийАдрес: "Новый адрес",
      БИН: "8".repeat(12),
    });
    Object.assign(sale, {
      Грузополучатель_Key: consignee,
      Грузополучатель_Type: "StandardODATA.Catalog_Контрагенты",
      АдресДоставки: "Новый адрес",
    });
    const pre = data(await f.call(outgoing, args));
    expect(pre).toMatchObject({ existing: true, ref: first.ref });
    expect(
      pre.problem,
      JSON.stringify([(pre.payload as Row).Грузополучатель, sale.Грузополучатель_Key, pre.note]),
    ).toBeTruthy();
  });

  it.each(["sale", "import", "receipt"])(
    "a requested change to an already populated field is reviewed or applied (%s)",
    async (kind) => {
      const { store, args: saleArgs } = saleFixture();
      const f = fake1C({ store: kind === "sale" ? store : importStore(), honorSelect: true });
      const newWarehouse = id(8216);
      f.store.Catalog_Склады = [
        { Ref_Key: newWarehouse, Description: "Дополнительный склад", Организация_Key: ORG },
      ];
      const [tool, args, key, value, property] =
        kind === "sale"
          ? ([outgoing, saleArgs, "snt.АдресДоставки", "Доставка на новый адрес", "АдресДоставки"] as const)
          : kind === "import"
            ? ([
                incoming,
                draftArgs,
                "snt.deliveryAddress",
                "Доставка на новый адрес",
                "АдресДоставки",
              ] as const)
            : ([purchase, receiptArgs, "snt.receiptWarehouse", newWarehouse, "Склад_Key"] as const);
      const current = data(await f.call(tool, { ...args, answers: {} }));
      expect((current.payload as Row)[property]).not.toBe(value);
      const changed = await f.call(tool, { ...args, answers: { [key]: value } });
      if (changed.isError || changed.structuredContent?.questions || changed.structuredContent?.problem)
        return;
      expect((changed.structuredContent?.payload as Row)[property]).toBe(value);
      expect(f.posts).toHaveLength(0);
    },
  );

  it("the first import can be saved with the delivery address supplied in its own form", async () => {
    const store = importStore();
    store[SNT]![0]!.Организация_Key = id(8217);
    store.Catalog_Организации![0]!.БИН = "8".repeat(12);
    store.Catalog_ВиртуальныеСклады = [
      { Ref_Key: id(8218), Description: "Склад получателя", Организация_Key: ORG, Идентификатор: "12" },
    ];
    const f = fake1C({ store, honorSelect: true });
    const answers: Record<string, string> = {};
    const custom: Record<string, string> = {
      numberStyle: "Короткое число",
      deliveryAddress: "Адрес на форме Б",
      ДоговорПоставкиДата: on,
      ДоговорПоставкиУсловияОплаты: "Перевод",
      ДоговорПоставкиУсловияПоставки: "FCA",
      section: "ВС",
      origin: "2",
    };
    for (let n = 0; n < 12; n++) {
      const preview = data(await f.call(incoming, { ...draftArgs, answers }));
      if (!preview.questions) {
        expect(preview.payload).toMatchObject({ АдресДоставки: custom.deliveryAddress });
        const final = await f.call(incoming, {
          ...draftArgs,
          answers,
          confirm: true,
          operationId: preview.operationId,
        });
        expect(data(final)).toMatchObject({ created: true });
        expect(final.structuredContent?.problem).toBeUndefined();
        return;
      }
      for (const q of preview.questions as { id: string; options: { id: string }[] }[]) {
        expect(answers).not.toHaveProperty([q.id]);
        answers[q.id] = custom[q.id.split(".").at(-1)!] ?? q.options[0]?.id ?? "";
        expect(answers[q.id], q.id).toBeTruthy();
      }
    }
    throw new Error("Адрес передан в форме, но черновик не согласован");
  });

  it("records real connector replies for the accounting form tests", async () => {
    const result: Record<string, Record<string, Row>> = {};
    const f = importBase();
    f.store[SNT]![0]!.НомерСНТ = "";
    const style = "snt.numberStyle";
    for (const value of ["", "С ведущими нулями", "второй вариант", "С ведущими нулямии", "Короткое число"]) {
      const answers = value ? { [style]: value } : {};
      (result.style ??= {})[value] = data(
        await f.call(incoming, { ...draftArgs, inspectExisting: true, answers }),
      );
    }
    expect(result.style![""]!.questions).toMatchObject([{ id: style, allow_custom: true }]);
    expect(result.style!["С ведущими нулями"]!.payload).toMatchObject({ НомерСНТ: "00005" });
    expect(f.posts).toHaveLength(0);
    const s = saleFixture();
    result.complete = {
      "": data(
        await fake1C({ store: structuredClone(s.store), honorSelect: true }).call(outgoing, {
          ...s.args,
          answers: {},
        }),
      ),
    };
    expect(result.complete[""]!.payload).toBeDefined();
    s.sample.АдресДоставки = "";
    const sale = fake1C({ store: s.store, honorSelect: true });
    for (const value of [
      "",
      "Адрес на форме Б",
      "Оплати счёт № 42",
      "Убери вторую строку и добавь доставку",
    ]) {
      const answers = value ? { "snt.АдресДоставки": value } : {};
      (result.address ??= {})[value] = data(await sale.call(outgoing, { ...s.args, answers }));
    }
    expect(result.address![""]!.questions).toMatchObject([{ id: "snt.АдресДоставки" }]);
    expect(sale.posts).toHaveLength(0);
    const receiptStore = importStore(),
      warehouses = [id(8220), id(8221)];
    receiptStore[RECEIPT]![0]!.DeletionMark = true;
    receiptStore.Catalog_Склады = warehouses.map((ref, i) => ({
      Ref_Key: ref,
      Code: String(i + 1),
      Description: "Основной",
      Адрес: i ? "Площадка Б" : "Площадка А",
      Организация_Key: ORG,
    }));
    receiptStore.ChartOfAccounts_Типовой!.push(
      { Ref_Key: id(8222), Code: "3310", Description: "Расчёты" },
      { Ref_Key: id(8223), Code: "1610", Description: "Авансы" },
    );
    const firstReceipt = fake1C({ store: receiptStore, honorSelect: true });
    for (const value of ["", "Основной", ...warehouses]) {
      const answers = {
        "snt.СчетУчетаРасчетовСКонтрагентом_Key": id(8222),
        "snt.СчетУчетаРасчетовПоАвансам_Key": id(8223),
        ...(value ? { "snt.receiptWarehouse": value } : {}),
      };
      (result.warehouse ??= {})[value] = data(
        await firstReceipt.call(purchase, { ...receiptArgs, checkSnt: true, answers }),
      );
    }
    expect(result.warehouse![""]!.questions).toMatchObject([{ id: "snt.receiptWarehouse" }]);
    for (const ref of warehouses) expect(result.warehouse![ref]!.payload).toMatchObject({ Склад_Key: ref });
    expect(firstReceipt.posts).toHaveLength(0);
    if (process.env.SNT_REVIEW8_TRANSCRIPTS === "1") console.log("@@SNT8 " + JSON.stringify(result));
  });

  it("recovery of a lost receipt POST checks its contract number against the approved waybill", async () => {
    const f = importBase();
    const pre = data(await f.call(purchase, receiptArgs));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      const result = await send(...q);
      if (q[1] === "POST" && q[0].startsWith(RECEIPT + "?")) {
        const contract = f.store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!;
        expect(contract.НомерДоговора).toBe(receiptArgs.contractNumber);
        contract.НомерДоговора = "Д-88";
        throw new Error("Поступление записано, ответ потерян");
      }
      return result;
    });
    const result = await f.call(purchase, { ...receiptArgs, operationId: pre.operationId, confirm: true });
    expect(result.isError).toBe(true);
    expect(f.posts.filter((p) => p.set === RECEIPT)).toHaveLength(1);
    const status = data(await f.call("write.operation.status", { operationId: pre.operationId }));
    expect([status.status, status.problem], JSON.stringify(status)).not.toEqual([
      "found_reconciled",
      undefined,
    ]);
  });

  it("legacy sale with a matching active contract currency can use its only currency", async () => {
    const { store, sale, args } = saleFixture();
    const contract = store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!;
    contract.ВалютаВзаиморасчетов_Key = sale.ВалютаДокумента_Key;
    delete sale.ВалютаДокумента_Key;
    const f = fake1C({ store, honorSelect: true });
    const pre = data(await f.call(outgoing, { ...args, answers: {} }));
    expect(pre.payload).toMatchObject({ ВалютаКод: "RUB" });
    expect(JSON.stringify(pre.notes)).toMatch(/единственная валюта/);
  });

  it("the replacement sale draft survives an empty 1C composite-basis filter", async () => {
    const { store, args } = saleFixture(),
      f = fake1C({ store, honorSelect: true });
    const first = await save(f, outgoing, args);
    const old = f.store[SNT]!.find((r) => r.Ref_Key === first.ref)!;
    old.DeletionMark = true;
    const read = f.conn.client.getCollection.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path, ...rest) =>
      path.startsWith(SNT + "?") &&
      new URLSearchParams(path.split("?")[1]).get("$filter")?.includes("ДокументОснование eq cast")
        ? { value: [] }
        : read(path, ...rest),
    );
    const second = await save(f, outgoing, args);
    expect(second.problem).toBeUndefined();
    expect(second.ref).not.toBe(first.ref);
  });

  it("sale rechecks a corrected commodity code between approval and POST", async () => {
    const { store, args } = saleFixture(),
      f = fake1C({ store, honorSelect: true });
    const pre = data(await f.call(outgoing, args));
    const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      item.КодТНВЭД = "3922900000";
      return create(...q);
    });
    const result = await f.call(outgoing, { ...args, confirm: true, operationId: pre.operationId });
    if (result.isError || result.structuredContent?.problem) return;
    const doc = f.store[SNT]!.find((r) => r.Ref_Key === result.structuredContent?.ref)!;
    expect((doc.ТоварыВС as Row[])[0]!.КодТНВЭД).toBe(item.КодТНВЭД);
  });

  it("an existing contract with an updated number is read when the sale and the sample share its reference", async () => {
    const { store, args, sample } = saleFixture();
    const contract = store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!;
    expect(sample.ДоговорПоставки_Key).toBe(CONTRACT);
    contract.НомерДоговора = "Т-48";
    const f = fake1C({ store, honorSelect: true });
    const pre = data(await f.call(outgoing, args));
    if (pre.questions || pre.problem) return;
    const result = data(await f.call(outgoing, { ...args, confirm: true, operationId: pre.operationId }));
    if (!result.problem)
      expect(f.store[SNT]!.find((r) => r.Ref_Key === result.ref)?.ДоговорПоставкиНомер).toBe("Т-48");
  });

  it("after a late candidate the accountant can choose a separate delivery and save one new receipt", async () => {
    const f = importBase(),
      args = { ...receiptArgs, inspectExisting: true };
    const pre = data(await f.call(purchase, args));
    const manual = {
      ...(pre.payload as Row),
      Ref_Key: id(8219),
      Number: "00000000079",
      Posted: true,
      DeletionMark: false,
      НомерВходящегоДокумента: "",
      ДатаВходящегоДокумента: "0001-01-01T00:00:00",
      Комментарий: "",
    };
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
      f.store[RECEIPT]!.push(manual);
      return create(...q);
    });
    const warned = await f.call(purchase, { ...args, confirm: true, operationId: pre.operationId });
    expect(
      warned.isError || warned.structuredContent?.problem || warned.structuredContent?.possibleDuplicates,
    ).toBeTruthy();
    expect(f.posts.filter((p) => p.set === RECEIPT)).toHaveLength(0);
    const fresh = data(await f.call(purchase, args));
    expect(fresh.possibleDuplicates).toEqual([expect.objectContaining({ ref: manual.Ref_Key })]);
    const final = await save(f, purchase, { ...args, separateFrom: [manual.Ref_Key] });
    expect(final).toMatchObject({ created: true });
    expect(f.posts.filter((p) => p.set === RECEIPT)).toHaveLength(1);
  });

  it("stores only the corrected sale rows, amounts, units, parties and transport after fresh consent", async () => {
    const { store, args, sample } = saleFixture();
    const consignee = id(8301),
      agreement = id(8302),
      pack = id(8303);
    sample.НомерТС = "";
    store.Catalog_Контрагенты!.push({
      Ref_Key: consignee,
      Description: "Получатель Б",
      НомерНалоговойРегистрацииВСтранеРезидентства: "2".repeat(10),
    });
    store.Catalog_ДоговорыКонтрагентов!.push({
      ...store.Catalog_ДоговорыКонтрагентов![0],
      Ref_Key: agreement,
      ВидДоговора: "СПокупателем",
      НомерДоговора: "Д-Б",
    });
    store.Catalog_КлассификаторЕдиницИзмерения!.push({ Ref_Key: pack, Code: "778", Description: "упак" });
    const f = fake1C({ store, honorSelect: true });
    const edits = {
      lines: [{ line: 1, quantity: 2, unit: pack, factor: 10, price: 100 }],
      consignee: "Получатель Б",
      contract: "Д-Б",
      fields: { АдресДоставки: "Площадка Б", НомерТС: "Тестовый транспорт" },
    };
    const old = data(await f.call(outgoing, args));
    const amended = data(await f.call(outgoing, { ...args, edits }));
    expect(amended.payload).toMatchObject({
      Грузополучатель: consignee,
      ГрузополучательНаименование: "Получатель Б",
      ДоговорПоставки_Key: agreement,
      ДоговорПоставкиНомер: "Д-Б",
      ...edits.fields,
      СуммаДокумента: 232,
      ТоварыЭкспортныйКонтроль: [],
      ТоварыВС: [
        {
          Товар: vsRef,
          Количество: 2,
          КоэффициентПересчета: 10,
          ЕдиницаИзмерения_Key: pack,
          ЕдиницаИзмеренияКод: "778",
          СуммаБезНалогов: 200,
          СуммаНДС: 32,
          Сумма: 232,
        },
      ],
    });
    expect(amended.operationId).not.toBe(old.operationId);
    const stale = await f.call(outgoing, { ...args, edits, operationId: old.operationId, confirm: true });
    expect(stale.isError || stale.structuredContent?.problem).toBeTruthy();
    expect(f.posts).toHaveLength(0);
    const saved = data(
      await f.call(outgoing, { ...args, edits, operationId: amended.operationId, confirm: true }),
    );
    expect(saved.problem).toBeUndefined();
    expect(f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)).toMatchObject({
      ...(amended.payload as Row),
      Number: saved.number,
    });
    const repeated = data(await f.call(outgoing, { ...args, edits }));
    expect(repeated.existing).toBe(true);
    expect(repeated.problem).toBeUndefined();
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  });

  it("a new sale item uses the supplied price and quantity and asks for the missing customs fields once", async () => {
    const { store, args } = saleFixture();
    const extra = id(8304);
    store[ITEM]!.push({ ...store[ITEM]![0], Ref_Key: extra, Description: "Новая деталь", Артикул: "Б" });
    const f = fake1C({ store, honorSelect: true }),
      edits = { lines: [{ line: 1 }, { line: 2 }, { item: extra, quantity: 1, price: 50 }] };
    const first = data(await f.call(outgoing, { ...args, edits }));
    const questions = first.questions as { id: string; allow_custom: boolean }[];
    expect(questions.every((q) => q.allow_custom)).toBe(true);
    expect(questions.map((q) => q.id.split(".").at(-1)).sort()).toEqual(["origin", "section"]);
    const answers = Object.fromEntries(questions.map((q) => [q.id, q.id.endsWith("section") ? "ВС" : "2"]));
    const saved = await save(f, outgoing, { ...args, edits, answers });
    const doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect(doc.ТоварыВС).toHaveLength(2);
    expect(doc.СуммаДокумента).toBe(139.2);
    expect(f.posts).toHaveLength(1);
  });
});

describe("Реквизиты текущей отгрузки и первички", () => {
  const saleSet = "Document_РеализацияТоваровУслуг";
  const saleTool = "write.snt.create_draft",
    importTool = "write.snt.create_import_draft";
  const receiptTool = "write.purchase.create_import_receipt";
  const isProblem = (v: CallToolResult) => Boolean(v.isError || v.structuredContent?.problem);

  function read(v: CallToolResult): Row {
    expect(v.isError, JSON.stringify(v.content)).toBeFalsy();
    return v.structuredContent as Row;
  }

  function saleBase(saleRef = id(9101)) {
    const store = importStore();
    Object.assign(store.Catalog_ДоговорыКонтрагентов![0]!, {
      ВидДоговора: "СПокупателем",
      ДатаДоговора: "2026-01-01T00:00:00",
    });
    const sale: Row = {
      ...structuredClone(store[RECEIPT]![0]),
      Ref_Key: saleRef,
      СуммаДокумента: 81.2,
      ВидОперации: "ПродажаТоваровУслуг",
      ВидОперацииСНТ: "Реализация",
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
    };
    (sale.Товары as Row[]).forEach((r, i) =>
      Object.assign(r, { Сумма: i ? 46.4 : 34.8, СуммаНДС: i ? 6.4 : 4.8, СтавкаНДС_Key: VAT16 }),
    );
    const sample: Row = {
      ...structuredClone(store[SNT]![0]),
      Ref_Key: id(9102),
      Статус: "Подтвержден",
      ВидОперации: "Реализация",
      ВидВвоза: "",
      ДокументОснование: id(9103),
      ДокументОснование_Type: "StandardODATA." + saleSet,
      Поставщик: ORG,
      Грузоотправитель: ORG,
      Получатель: BUYER,
      Грузополучатель: BUYER,
      Поставщик_Type: "StandardODATA.Catalog_Организации",
      Грузоотправитель_Type: "StandardODATA.Catalog_Организации",
      Получатель_Type: "StandardODATA.Catalog_Контрагенты",
      Грузополучатель_Type: "StandardODATA.Catalog_Контрагенты",
    };
    store[saleSet] = [sale];
    store[SNT]!.push(sample);
    const f = fake1C({ store, honorSelect: true });
    return { f, sale, sample, args: { basisRef: sale.Ref_Key, date: on, answers: {} } };
  }

  it("one delayed SNT and its F9 receipt with a corrected quantity still describe one delivery", async () => {
    const f = importBase(),
      original = f.store[RECEIPT]![0]!;
    Object.assign(original, { НомерВходящегоДокумента: "", ДатаВходящегоДокумента: "" });
    const args = { ...draftArgs, answers: {}, inspectExisting: true };
    const pre = read(await f.call(importTool, args));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let deliver: (() => Promise<unknown>) | undefined;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (!deliver && q[1] === "POST" && q[0].startsWith(SNT + "?")) {
        deliver = () => send(...q);
        throw new Error("Шлюз принял запрос, ответа нет");
      }
      return send(...q);
    });
    expect(
      isProblem(await f.call(importTool, { ...args, confirm: true, operationId: pre.operationId })),
    ).toBe(true);
    expect(deliver).toBeDefined();
    const copy: Row = {
      ...structuredClone(original),
      Ref_Key: id(9104),
      Number: "00000000079",
      НомерВходящегоДокумента: "Т-12",
      ДатаВходящегоДокумента: on,
      СуммаДокумента: 80,
    };
    Object.assign((copy.Товары as Row[])[0]!, { Количество: 4, Сумма: 40 });
    Object.assign(original, { DeletionMark: true, Posted: false });
    f.store[RECEIPT]!.push(copy);
    const next = { ...args, basisRef: copy.Ref_Key };
    const seen = await f.call(importTool, next);
    if (!isProblem(seen) && seen.structuredContent?.operationId)
      await f.call(importTool, { ...next, confirm: true, operationId: seen.structuredContent.operationId });
    await deliver!().catch((e: Error) => expect(e.message).toMatch(/Ref_Key уже существует/));
    const docs = f.store[SNT]!.filter((r) => [basisRef, copy.Ref_Key].includes(String(r.ДокументОснование)));
    expect(docs.map((r) => [r.НомерСНТ, r.СуммаДокумента])).toHaveLength(1);
  });

  it("checks the live SNT of a replaced receipt after the journal has already confirmed it", async () => {
    const f = importBase();
    const original = f.store[RECEIPT]![0]!;
    Object.assign(original, { НомерВходящегоДокумента: "", ДатаВходящегоДокумента: "", Комментарий: "" });
    const args = { ...draftArgs, answers: {}, inspectExisting: true };
    const preview = read(await f.call(importTool, args));
    const saved = read(
      await f.call(importTool, { ...args, confirm: true, operationId: preview.operationId }),
    );
    const replacement: Row = {
      ...structuredClone(original),
      Ref_Key: id(9130),
      НомерВходящегоДокумента: "Т-12",
      ДатаВходящегоДокумента: on,
      СуммаДокумента: 80,
    };
    Object.assign((replacement.Товары as Row[])[0]!, { Количество: 4, Сумма: 40 });
    Object.assign(original, { DeletionMark: true, Posted: false });
    f.store[RECEIPT]!.push(replacement);
    const next = { ...args, basisRef: replacement.Ref_Key };
    const choice = read(await f.call(importTool, next));
    const key = "snt.f9." + original.Ref_Key;
    expect(choice.questions).toEqual([expect.objectContaining({ id: key, allow_custom: true })]);
    const same = read(await f.call(importTool, { ...next, answers: { [key]: "Та же поставка" } }));
    expect(same.existingSnt).toMatchObject({ ref: saved.ref });
    const different = read(await f.call(importTool, { ...next, answers: { [key]: "Отдельная поставка" } }));
    expect(different.payload).toMatchObject({ ДокументОснование: replacement.Ref_Key });
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  });

  it.each(["service", "retired", "contract owner"])(
    "last sale check catches a reference card change (%s)",
    async (which) => {
      const { f, args } = saleBase();
      const request = { ...args, edits: { lines: [{ line: 1, quantity: 2 }, { line: 2 }] } };
      const pre = read(await f.call(saleTool, request));
      expect(pre.operationId).toBeTruthy();
      const create = f.conn.client.create.bind(f.conn.client);
      vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (...q) => {
        const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
        if (which === "service") item.Услуга = true;
        if (which === "retired") item.DeletionMark = true;
        if (which === "contract owner")
          f.store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!.Owner_Key = id(9105);
        return create(...q);
      });
      const result = await f.call(saleTool, { ...request, confirm: true, operationId: pre.operationId });
      expect(
        f.posts.filter((p) => p.set === SNT).length,
        JSON.stringify([which, result.structuredContent?.ref, result.structuredContent?.problem]),
      ).toBe(0);
    },
  );

  it("after loss of the receipt POST the contract still has to belong to its agreed supplier", async () => {
    const f = importBase(),
      pre = read(await f.call(receiptTool, receiptArgs));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      const sent = await send(...q);
      if (q[1] === "POST" && q[0].startsWith(RECEIPT + "?")) {
        f.store.Catalog_ДоговорыКонтрагентов![0]!.Owner_Key = id(9106);
        throw new Error("Ответ после записи потерян");
      }
      return sent;
    });
    expect(
      isProblem(await f.call(receiptTool, { ...receiptArgs, confirm: true, operationId: pre.operationId })),
    ).toBe(true);
    expect(f.posts.filter((p) => p.set === RECEIPT)).toHaveLength(1);
    const status = read(await f.call("write.operation.status", { operationId: pre.operationId }));
    expect([status.status, status.problem]).not.toEqual(["found_reconciled", undefined]);
  });

  it("the approved delivery address override does not conflict with itself on the next preview", async () => {
    const { f, args, sale } = saleBase();
    sale.АдресДоставки = "Головной офис";
    const changed = { ...args, answers: { "snt.АдресДоставки": "Площадка Б" } };
    const pre = read(await f.call(saleTool, changed));
    expect(pre.payload).toMatchObject({ АдресДоставки: "Площадка Б" });
    const saved = read(await f.call(saleTool, { ...changed, confirm: true, operationId: pre.operationId }));
    expect(saved.problem).toBeUndefined();
    const again = read(await f.call(saleTool, changed));
    expect(again).toMatchObject({ existing: true, ref: saved.ref });
    expect(again.problem, String(again.problem)).toBeUndefined();
  });

  it("a fresh sale draft uses the new agreement date or asks when only the old sample has a date", async () => {
    const { f, args, sample } = saleBase(),
      other = id(9107);
    const original = f.store.Catalog_ДоговорыКонтрагентов![0]!;
    f.store.Catalog_ДоговорыКонтрагентов!.push({
      ...original,
      Ref_Key: other,
      ВидДоговора: "СПокупателем",
      НомерДоговора: "Новый-9",
      ДатаДоговора: "0001-01-01T00:00:00",
    });
    const request = { ...args, edits: { contract: other } };
    const pre = read(await f.call(saleTool, request));
    if (pre.questions || pre.problem) return;
    const saved = read(await f.call(saleTool, { ...request, confirm: true, operationId: pre.operationId }));
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect(actual.ДоговорПоставкиНомер).toBe("Новый-9");
    expect(actual.ДоговорПоставкиДата).not.toBe(sample.ДоговорПоставкиДата);
  });

  it.each(["sale", "import"])(
    "a short tariff can be corrected in the form and then saved (%s)",
    async (kind) => {
      const sale = saleBase();
      const f = kind === "import" ? importBase() : sale.f;
      const tool = kind === "import" ? importTool : saleTool;
      const request = kind === "import" ? { ...draftArgs, inspectExisting: true } : sale.args;
      const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
      item.КодТНВЭД = "3922";
      const first = await f.call(tool, { ...request, answers: {} });
      const key = "snt.line.1." + (kind === "import" ? item.Артикул : vsRef) + ".tariff";
      const answers = { [key]: "3922100000" };
      const next = await f.call(tool, { ...request, answers });
      expect(
        first.structuredContent?.questions,
        JSON.stringify([first.content, next.content]).slice(0, 950),
      ).toEqual(expect.arrayContaining([expect.objectContaining({ id: key, allow_custom: true })]));
      const pre = read(next);
      expect(pre.operationId).toBeTruthy();
      const final = read(
        await f.call(tool, { ...request, answers, operationId: pre.operationId, confirm: true }),
      );
      expect(final.problem).toBeUndefined();
      const doc = f.store[SNT]!.find((r) => r.Ref_Key === final.ref)!;
      expect((doc.ТоварыВС as Row[])[0]!.КодТНВЭД).toBe(answers[key]);
    },
  );

  it("a four-digit tariff is never recorded as the full import tariff", async () => {
    const f = importBase();
    f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922";
    const args = { ...draftArgs, answers: {}, inspectExisting: true };
    const pre = await f.call(importTool, args);
    if (isProblem(pre) || pre.structuredContent?.questions) return;
    const saved = read(
      await f.call(importTool, { ...args, confirm: true, operationId: pre.structuredContent!.operationId }),
    );
    if (saved.problem) return;
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect((actual.ТоварыВС as Row[])[0]!.КодТНВЭД).toMatch(/^\d{10}$/);
  });

  it.each(["tariff", "contract"])("lost sale POST still checks current %s at recovery", async (which) => {
    const { f, args } = saleBase(),
      pre = read(await f.call(saleTool, args));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      const result = await send(...q);
      if (q[1] === "POST" && q[0].startsWith(SNT + "?")) {
        if (which === "tariff") f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
        else f.store.Catalog_ДоговорыКонтрагентов![0]!.НомерДоговора = "Д-94";
        throw new Error("Ответ на запись СНТ потерян");
      }
      return result;
    });
    expect(isProblem(await f.call(saleTool, { ...args, confirm: true, operationId: pre.operationId }))).toBe(
      true,
    );
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
    const result = read(await f.call("write.operation.status", { operationId: pre.operationId }));
    expect([result.status, result.problem]).not.toEqual(["found_reconciled", undefined]);
  });

  it("an existing draft of the requested receipt is returned without a question about an unrelated retired delivery", async () => {
    const f = importBase(),
      current = f.store[RECEIPT]![0]!;
    const args = { ...draftArgs, inspectExisting: true, answers: {} };
    const before = read(await f.call(importTool, args));
    const created = read(
      await f.call(importTool, { ...args, confirm: true, operationId: before.operationId }),
    );
    expect(created.problem).toBeUndefined();
    f.store[RECEIPT]!.push({
      ...structuredClone(current),
      Ref_Key: id(9108),
      DeletionMark: true,
      Posted: false,
      Date: "2024-01-15T12:00:00",
      Number: "Старый-8",
      НомерВходящегоДокумента: "",
      ДатаВходящегоДокумента: "",
      Комментарий: "",
    });
    const existing = read(await f.call(importTool, args));
    expect(existing, JSON.stringify(existing.questions)).toMatchObject({ existingSnt: { ref: created.ref } });
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  });

  it.each(["tariff", "agreement"])(
    "a normal repeat exposes the saved outgoing draft's obsolete %s",
    async (which) => {
      const { f, sale, args } = saleBase();
      const pre = read(await f.call(saleTool, args));
      const saved = read(await f.call(saleTool, { ...args, confirm: true, operationId: pre.operationId }));
      expect(saved.problem).toBeUndefined();
      if (which === "tariff") {
        f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
      } else {
        const replacement = {
          ...f.store.Catalog_ДоговорыКонтрагентов![0],
          Ref_Key: id(9109),
          ВидДоговора: "СПокупателем",
          НомерДоговора: "Д-новый",
        };
        f.store.Catalog_ДоговорыКонтрагентов!.push(replacement);
        sale.ДоговорКонтрагента_Key = replacement.Ref_Key;
      }
      const again = read(await f.call(saleTool, args));
      expect(again.ref).toBe(saved.ref);
      expect(again.problem, String(again.note)).toBeTruthy();
      expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
    },
  );

  it("net weight of a ten-piece sample is not written for a three-piece sale with its own weight", async () => {
    const { f, sale, sample, args } = saleBase();
    const goods = (sale.Товары as Row[])[0]!;
    expect(goods.Количество).toBe(3);
    goods.ВесНетто = 6;
    Object.assign((sample.ТоварыВС as Row[])[0]!, { Количество: 10, ВесНетто: 20 });
    const pre = read(await f.call(saleTool, args));
    if (pre.questions || pre.problem) return;
    const saved = read(await f.call(saleTool, { ...args, confirm: true, operationId: pre.operationId }));
    expect(saved.problem).toBeUndefined();
    const stored = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect((stored.ТоварыВС as Row[])[0]).toMatchObject({ Количество: 3, ВесНетто: 6 });
  });

  it("applies the outgoing form's checked arguments across the backend and connector", async () => {
    const input = process.env.SNT_REVIEW9_CARD ? JSON.parse(process.env.SNT_REVIEW9_CARD) : undefined;
    const { f, args } = saleBase(input?.args.basisRef);
    if (input) f.conn.behavior.writeJournalDir = input.journal;
    const buyer = id(9110),
      pack = id(9111),
      agreement = id(9112);
    f.store.Catalog_Контрагенты!.push({
      Ref_Key: buyer,
      Description: "Получатель Б",
      НомерНалоговойРегистрацииВСтранеРезидентства: "2".repeat(10),
    });
    f.store.Catalog_КлассификаторЕдиницИзмерения!.push({ Ref_Key: pack, Code: "778", Description: "упак" });
    f.store.Catalog_ДоговорыКонтрагентов!.push({
      ...f.store.Catalog_ДоговорыКонтрагентов![0],
      Ref_Key: agreement,
      НомерДоговора: "Д-Б",
    });
    const edits = {
      lines: [{ line: 1, quantity: 2, unit: "упак", factor: 10, price: 100 }],
      contract: "Д-Б",
      consignee: "Получатель Б",
      fields: { АдресДоставки: "Площадка Б", НомерТС: "ТС Б" },
    };
    const request = input?.args ?? { ...args, edits };
    const pre = read(await f.call(saleTool, request));
    expect(f.posts).toHaveLength(0);
    let result = pre;
    if (input?.mode !== "preview") {
      result = read(
        await f.call(saleTool, {
          ...request,
          confirm: true,
          operationId: input?.operationId ?? pre.operationId,
        }),
      );
      expect(result.problem).toBeUndefined();
      const doc = f.store[SNT]!.find((r) => r.Ref_Key === result.ref);
      expect(doc).toMatchObject({
        Грузополучатель: buyer,
        ДоговорПоставки_Key: agreement,
        ...edits.fields,
        СуммаДокумента: 232,
        ТоварыЭкспортныйКонтроль: [],
        ТоварыВС: [{ Количество: 2, ЕдиницаИзмерения_Key: pack, КоэффициентПересчета: 10, СуммаНДС: 32 }],
      });
      expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
    }
    if (input) console.log("@@SNT9 " + JSON.stringify(result));
  });

  it.each(["sale", "import"])(
    "an explicit correction of a populated row tariff is applied or reported (%s)",
    async (kind) => {
      const prepared = saleBase();
      const f = kind === "sale" ? prepared.f : importBase();
      const tool = kind === "sale" ? saleTool : importTool;
      const args = kind === "sale" ? prepared.args : { ...draftArgs, inspectExisting: true };
      const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
      const row = "snt.line.1." + (kind === "sale" ? vsRef : item.Артикул) + ".tariff";
      const before = read(await f.call(tool, { ...args, answers: {} }));
      const corrected = "3922900000";
      expect(((before.payload as Row).ТоварыВС as Row[])[0]!.КодТНВЭД).not.toBe(corrected);
      const change = { ...args, answers: { [row]: corrected } };
      const next = await f.call(tool, change);
      if (isProblem(next) || next.structuredContent?.questions) return;
      const pre = read(next);
      const result = await f.call(tool, { ...change, confirm: true, operationId: pre.operationId });
      if (isProblem(result)) return;
      const saved = read(result);
      const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
      expect((actual.ТоварыВС as Row[])[0]!.КодТНВЭД).toBe(corrected);
    },
  );

  it("keeps answered tariff and contract fields through preview, save and repeat", async () => {
    const records: Record<string, unknown> = {};
    for (const kind of ["sale tariff", "import tariff", "contract date"]) {
      const sale = saleBase();
      const arrival = kind === "import tariff";
      const f = arrival ? importBase() : sale.f;
      const tool = arrival ? importTool : saleTool;
      const request = arrival ? { ...draftArgs, inspectExisting: true } : sale.args;
      const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
      const date = kind === "contract date";
      const key = date ? "snt.contractDate" : "snt.line.1." + (arrival ? item.Артикул : vsRef) + ".tariff";
      const value = date ? "13.03.2026" : "3922900000";
      if (date) {
        delete f.store.Catalog_ДоговорыКонтрагентов![0]!.ДатаДоговора;
      } else item.КодТНВЭД = "3922";
      const first = read(await f.call(tool, { ...request, answers: {} }));
      expect(first.questions).toMatchObject([{ id: key, allow_custom: true }]);
      if (date)
        expect(first.questions).toMatchObject([
          { options: [{ id: String(sale.sample.ДоговорПоставкиДата).slice(0, 10) }] },
        ]);
      expect(first.basis).toMatchObject({
        ref: request.basisRef,
        number: expect.any(String),
        date: expect.any(String),
        lines: expect.any(Array),
      });
      const answered = { ...request, answers: { [key]: value } };
      const next = read(await f.call(tool, answered));
      expect(next.questions).toBeUndefined();
      expect(next.operationId).toBeTruthy();
      expect(f.posts).toHaveLength(0);
      if (!date)
        expect((next.notes as string[]).some((n) => n.includes("в 1С 3922") && n.includes(value))).toBe(true);
      const saved = read(await f.call(tool, { ...answered, confirm: true, operationId: next.operationId }));
      expect(saved.problem).toBeUndefined();
      const doc = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
      if (date) expect(doc.ДоговорПоставкиДата).toBe("2026-03-13T00:00:00");
      else expect((doc.ТоварыВС as Row[])[0]!.КодТНВЭД).toBe(value);
      const again = read(await f.call(tool, answered));
      expect(again.existing).toBe(true);
      expect(again.problem).toBeUndefined();
      expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
      records[kind] = { first, next, key, value };
    }
    if (process.env.SNT_ANSWERED_FIELDS) console.log("@@SNT_FIELDS " + JSON.stringify(records));
  });

  it.each(["sale", "import"])(
    "shows both valid tariff codes before consent and rejects a changed card (%s)",
    async (kind) => {
      const sale = saleBase();
      const f = kind === "sale" ? sale.f : importBase();
      const args = kind === "sale" ? sale.args : draftArgs;
      const tool = kind === "sale" ? saleTool : importTool;
      const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
      const key = "snt.line.1." + (kind === "sale" ? vsRef : item.Артикул) + ".tariff";
      const req = { ...args, answers: { [key]: "3922900000" } };
      const pre = read(await f.call(tool, req));
      expect((pre.notes as string[]).some((n) => n.includes("3922900000") && n.includes("3922100000"))).toBe(
        true,
      );
      expect((pre.payload as Row).ТоварыВС).toEqual(
        expect.arrayContaining([expect.objectContaining({ КодТНВЭД: "3922900000" })]),
      );
      item.КодТНВЭД = "3922110000";
      expect(isProblem(await f.call(tool, { ...req, confirm: true, operationId: pre.operationId }))).toBe(
        true,
      );
      expect(f.posts).toHaveLength(0);
    },
  );
});

describe("СНТ по согласованной поставке", () => {
  const saleSet = "Document_РеализацияТоваровУслуг";
  const saleTool = "write.snt.create_draft";
  const importTool = "write.snt.create_import_draft";

  function data(r: CallToolResult): Row {
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return r.structuredContent as Row;
  }

  function rows(doc: Row, field: string) {
    return doc[field] as Row[];
  }

  function saleBase(saleRef = id(9101)) {
    const store = importStore();
    Object.assign(store.Catalog_ДоговорыКонтрагентов![0]!, {
      ВидДоговора: "СПокупателем",
      ДатаДоговора: "2026-01-01T00:00:00",
    });
    const sale: Row = {
      ...structuredClone(store[RECEIPT]![0]),
      Ref_Key: saleRef,
      СуммаДокумента: 81.2,
      ВидОперации: "ПродажаТоваровУслуг",
      ВидОперацииСНТ: "Реализация",
      УчитыватьНДС: true,
      СуммаВключаетНДС: true,
    };
    (sale.Товары as Row[]).forEach((r, i) =>
      Object.assign(r, { Сумма: i ? 46.4 : 34.8, СуммаНДС: i ? 6.4 : 4.8, СтавкаНДС_Key: VAT16 }),
    );
    const sample: Row = {
      ...structuredClone(store[SNT]![0]),
      Ref_Key: id(9102),
      Статус: "Подтвержден",
      ВидОперации: "Реализация",
      ВидВвоза: "",
      ДокументОснование: id(9103),
      ДокументОснование_Type: "StandardODATA." + saleSet,
      Поставщик: ORG,
      Грузоотправитель: ORG,
      Получатель: BUYER,
      Грузополучатель: BUYER,
      Поставщик_Type: "StandardODATA.Catalog_Организации",
      Грузоотправитель_Type: "StandardODATA.Catalog_Организации",
      Получатель_Type: "StandardODATA.Catalog_Контрагенты",
      Грузополучатель_Type: "StandardODATA.Catalog_Контрагенты",
    };
    store[saleSet] = [sale];
    store[SNT]!.push(sample);
    const f = fake1C({ store, honorSelect: true });
    return { f, sale, sample, args: { basisRef: sale.Ref_Key, date: on, answers: {} } };
  }

  type Fake = ReturnType<typeof fake1C>;
  async function save(f: Fake, tool: string, args: Row) {
    const pre = data(await f.call(tool, args));
    expect(pre.operationId, JSON.stringify(pre.questions || pre.problem)).toBeTruthy();
    const result = data(await f.call(tool, { ...args, confirm: true, operationId: pre.operationId }));
    expect(result.problem).toBeUndefined();
    return result;
  }

  async function delayFirst(f: Fake, args: Row) {
    const pre = data(await f.call(importTool, args));
    const send = vi.mocked(f.conn.client.request).getMockImplementation()!.bind(f.conn.client);
    let deliver: (() => Promise<unknown>) | undefined;
    vi.spyOn(f.conn.client, "request").mockImplementation(async (...q) => {
      if (!deliver && q[1] === "POST" && q[0].startsWith(SNT + "?")) {
        deliver = () => send(...q);
        throw new Error("Запрос принят, доставка в 1С задержана");
      }
      return send(...q);
    });
    const result = await f.call(importTool, { ...args, confirm: true, operationId: pre.operationId });
    expect(result.isError || result.structuredContent?.problem).toBeTruthy();
    expect(deliver).toBeDefined();
    return deliver!;
  }

  it.each(["queued", "already saved"])(
    "the replacement of the same waybill with a corrected incoming number does not create two SNTs (%s)",
    async (when) => {
      const f = importBase();
      const original = f.store[RECEIPT]![0]!;
      Object.assign(original, { НомерВходящегоДокумента: "Т-18", ДатаВходящегоДокумента: on });
      const args = { ...draftArgs, inspectExisting: true, answers: {} };
      const deliver = when === "queued" ? await delayFirst(f, args) : undefined;
      if (!deliver) await save(f, importTool, args);
      const copy = {
        ...structuredClone(original),
        Ref_Key: id(9201),
        Number: "00000000079",
        НомерВходящегоДокумента: "Т-19",
      };
      Object.assign(original, { DeletionMark: true, Posted: false });
      f.store[RECEIPT]!.push(copy);
      const next = { ...args, basisRef: copy.Ref_Key };
      const reply = await f.call(importTool, next);
      if (!reply.isError && !reply.structuredContent?.problem && reply.structuredContent?.operationId)
        await f.call(importTool, {
          ...next,
          operationId: reply.structuredContent.operationId,
          confirm: true,
        });
      if (deliver) await deliver().catch((e: Error) => expect(e.message).toMatch(/Ref_Key уже существует/));
      const docs = f.store[SNT]!.filter((r) =>
        [basisRef, copy.Ref_Key].includes(String(r.ДокументОснование)),
      );
      expect(docs.map((r) => [r.НомерСНТ, r.ДокументОснование])).toHaveLength(1);
    },
  );

  it("one unrelated pending import must allow a distinct shipment from the same supplier", async () => {
    const f = importBase();
    const old = f.store[RECEIPT]![0]!;
    Object.assign(old, {
      НомерВходящегоДокумента: "",
      ДатаВходящегоДокумента: "",
      Date: "2025-02-11T12:00:00",
    });
    const args = { ...draftArgs, inspectExisting: true, answers: {} };
    const deliver = await delayFirst(f, args);
    const doc: Row = {
      ...structuredClone(old),
      Ref_Key: id(9202),
      Number: "00000000080",
      Date: on + "T12:00:00",
      НомерВходящегоДокумента: "Н-41",
      ДатаВходящегоДокумента: on,
      СуммаДокумента: 40,
      Товары: [{ ...rows(old, "Товары")[1], LineNumber: 1 }],
    };
    const contract = { ...f.store.Catalog_ДоговорыКонтрагентов![0], Ref_Key: id(9203), НомерДоговора: "Д-2" };
    f.store.Catalog_ДоговорыКонтрагентов!.push(contract);
    doc.ДоговорКонтрагента_Key = contract.Ref_Key;
    f.store[RECEIPT]!.push(doc);
    Object.assign(old, { DeletionMark: true, Posted: false });
    const newer = {
      ...args,
      basisRef: doc.Ref_Key,
      weights: [{ line: 1, grossKg: 3.5 }],
      answers: {
        ["snt.f9." + basisRef]: "Отдельная поставка",
        "snt.ДоговорПоставкиУсловияОплаты": "Перевод",
        "snt.ДоговорПоставкиУсловияПоставки": "FCA",
        "snt.ДоговорПоставкиДата": on,
      },
    };
    const clean = fake1C({ store: structuredClone(f.store), honorSelect: true });
    const control = data(await clean.call(importTool, newer));
    expect(control.operationId, JSON.stringify([control.questions, control.problem])).toBeTruthy();
    const before = await f.call(importTool, newer);
    await deliver();
    expect(before.structuredContent?.operationId, JSON.stringify(before.content)).toBeTruthy();
  });

  it("two separate deliveries with equal lines on the same day remain distinguishable when the archive lacks a waybill number", async () => {
    const f = importBase();
    const old = f.store[RECEIPT]![0]!;
    Object.assign(old, { НомерВходящегоДокумента: "", ДатаВходящегоДокумента: "" });
    const args = { ...draftArgs, inspectExisting: true, answers: {} };
    await save(f, importTool, args);
    const next = {
      ...structuredClone(old),
      Ref_Key: id(9288),
      Number: "00000000080",
      НомерВходящегоДокумента: "Н-41",
      ДатаВходящегоДокумента: on,
    };
    Object.assign(old, { DeletionMark: true, Posted: false });
    f.store[RECEIPT]!.push(next);
    const request = { ...args, basisRef: next.Ref_Key };
    const ask = data(await f.call(importTool, request));
    const key = "snt.f9." + basisRef;
    expect(ask.questions, JSON.stringify([ask.note, ask.problem])).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: key })]),
    );
    const saved = await save(f, importTool, { ...request, answers: { [key]: "Отдельная поставка" } });
    expect(f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)?.ДокументОснование).toBe(next.Ref_Key);
  });

  it("changing only the price preserves the actual net and gross mass of a sale line", async () => {
    const { f, sale, args } = saleBase();
    Object.assign(rows(sale, "Товары")[0]!, { ВесНетто: 6, ВесБрутто: 7 });
    rows(f.store[SNT]!.at(-1)!, "ТоварыВС")[0]!.ВесБрутто = 18;
    const request = { ...args, edits: { lines: [{ line: 1, price: 12 }, { line: 2 }] } };
    const result = await save(f, saleTool, request);
    const doc = f.store[SNT]!.find((r) => r.Ref_Key === result.ref)!;
    expect(rows(doc, "ТоварыВС")[0]).toMatchObject({ Количество: 3, Цена: 12, ВесНетто: 6, ВесБрутто: 7 });
  });

  it("a normal repeat catches a corrected gross mass of the current sale", async () => {
    const { f, sale, args, sample } = saleBase();
    Object.assign(rows(sale, "Товары")[0]!, { ВесНетто: 6, ВесБрутто: 7 });
    rows(sample, "ТоварыВС")[0]!.ВесБрутто = 18;
    const result = await save(f, saleTool, args);
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === result.ref)!;
    expect(rows(actual, "ТоварыВС")[0]!.ВесБрутто).toBe(7);
    rows(sale, "Товары")[0]!.ВесБрутто = 9;
    const repeated = data(await f.call(saleTool, args));
    expect(repeated.problem, JSON.stringify([repeated.note, repeated.ref])).toBeTruthy();
  });

  it.each(["sale", "import"])(
    "reopening a saved tariff correction on an unchanged basis is truthful (%s)",
    async (kind) => {
      const sale = saleBase();
      const f = kind === "sale" ? sale.f : importBase();
      const tool = kind === "sale" ? saleTool : importTool;
      const args = kind === "sale" ? sale.args : { ...draftArgs, inspectExisting: true, answers: {} };
      const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
      const key = "snt.line.1." + (kind === "sale" ? vsRef : String(item.Артикул)) + ".tariff";
      const changed = { ...args, answers: { [key]: "3922900000" } };
      const result = await save(f, tool, changed);
      const doc = f.store[SNT]!.find((r) => r.Ref_Key === result.ref)!;
      expect(rows(doc, "ТоварыВС")[0]!.КодТНВЭД).toBe("3922900000");
      const repeat = data(await f.call(tool, args));
      expect(repeat.ref).toBe(result.ref);
      expect(repeat.problem).toBeUndefined();
    },
  );

  it.each(["catalogue", "saved row"])(
    "a regular import repeat reports an unapproved tariff change in the %s",
    async (which) => {
      const f = importBase();
      const args = { ...draftArgs, inspectExisting: true, answers: {} };
      const done = await save(f, importTool, args);
      if (which === "catalogue") f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
      else
        rows(
          f.store[SNT]!.find((r) => r.Ref_Key === done.ref)!,
          "ТоварыВС",
        )[0]!.КодТНВЭД = "3922900000";
      const checked = data(await f.call(importTool, args));
      expect(checked.problem, JSON.stringify([checked.note, checked.ref])).toBeTruthy();
    },
  );

  it.each(["catalogue", "saved row"])(
    "an unchecked tariff mismatch cannot be rubber-stamped by a new link confirmation (%s)",
    async (which) => {
      const f = importBase();
      const request = { ...draftArgs, inspectExisting: true, answers: {} };
      const made = await save(f, importTool, request);
      const doc = f.store[SNT]!.find((r) => r.Ref_Key === made.ref)!;
      if (which === "catalogue") f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
      else rows(doc, "ТоварыВС")[0]!.КодТНВЭД = "3922900000";
      const pre = data(await f.call(importTool, request));
      if (pre.problem) return;
      const link = "write.snt.link_import_receipt";
      const selected = {
        basisRef,
        sntRef: made.ref,
        expectedSnt: pre.sntFingerprint,
        expectedReceipt: pre.basisFingerprint,
      };
      const check = await f.call(link, selected);
      if (check.isError || check.structuredContent?.problem) return;
      await f.call(link, { ...selected, confirm: true, operationId: check.structuredContent?.operationId });
      const receipt = f.store[RECEIPT]![0]!;
      expect([receipt.ВидВходящегоДокумента, receipt.НомерВходящегоДокумента, receipt.Posted]).not.toEqual([
        "СНТ",
        doc.НомерСНТ,
        true,
      ]);
    },
  );

  it("a supplier-only agreement in the sale does not silently become the supply contract of an outgoing SNT", async () => {
    const { f, args } = saleBase();
    const supplierOnly = f.store.Catalog_ДоговорыКонтрагентов![0]!;
    supplierOnly.ВидДоговора = "СПоставщиком";
    const pre = await f.call(saleTool, args);
    if (pre.isError || !pre.structuredContent?.operationId || pre.structuredContent?.problem) return;
    const saved = await f.call(saleTool, {
      ...args,
      confirm: true,
      operationId: pre.structuredContent.operationId,
    });
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.structuredContent?.ref);
    expect(
      actual?.ДоговорПоставки_Key,
      JSON.stringify([actual?.НомерСНТ, actual?.ДоговорПоставкиНомер, supplierOnly.ВидДоговора]),
    ).not.toBe(supplierOnly.Ref_Key);
  });

  it("a sale without a contract offers the accountant a choice between the two buyer agreements", async () => {
    const { f, sale, sample, args } = saleBase();
    delete sale.ДоговорКонтрагента_Key;
    const contracts = f.store.Catalog_ДоговорыКонтрагентов!;
    contracts.push({ ...contracts[0], Ref_Key: id(9278), НомерДоговора: "Д-новый" });
    sample.ДоговорПоставки_Key = CONTRACT;
    const pre = data(await f.call(saleTool, args));
    if (!pre.problem && pre.operationId) {
      const saved = data(await f.call(saleTool, { ...args, confirm: true, operationId: pre.operationId }));
      const document = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref);
      expect(document, JSON.stringify(saved.problem)).toBeDefined();
      expect(document?.ДоговорПоставки_Key, JSON.stringify(document?.ДоговорПоставкиНомер)).not.toBe(
        CONTRACT,
      );
    }
    expect(pre.questions, JSON.stringify(pre.problem)).toEqual(
      expect.arrayContaining([expect.objectContaining({ allow_custom: true })]),
    );
  });

  it.each([
    ["sale", "filled"],
    ["import", "filled"],
    ["sale", "answered"],
    ["import", "answered"],
  ])("an explicit origin correction survives confirmation (%s, %s)", async (kind, mode) => {
    const sale = saleBase();
    const f = kind === "sale" ? sale.f : importBase();
    const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
    const args = kind === "sale" ? sale.args : { ...draftArgs, inspectExisting: true };
    const key = "snt.line.1." + (kind === "sale" ? vsRef : String(item.Артикул)) + ".origin";
    const tool = kind === "sale" ? saleTool : importTool;
    const historical = f.store[SNT]!.flatMap((r) => rows(r, "ТоварыВС"));
    if (mode === "answered") for (const row of historical) delete row.ПризнакПроисхождения;
    const first = data(await f.call(tool, { ...args, answers: {} }));
    const request = { ...args, answers: { [key]: "3" } };
    if (mode === "answered") {
      expect(first.questions).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: key, allow_custom: true })]),
      );
      const answered = data(await f.call(tool, request));
      expect(rows(answered.payload as Row, "ТоварыВС")[0]!.ПризнакПроисхождения).toBe("3");
      for (const row of historical) row.ПризнакПроисхождения = "2";
    } else {
      expect(rows(first.payload as Row, "ТоварыВС")[0]!.ПризнакПроисхождения).toBe("2");
    }
    const saved = await save(f, tool, request);
    const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
    expect(rows(actual, "ТоварыВС")[0]!.ПризнакПроисхождения).toBe("3");
  });

  it("an ordinary new request recognises the already agreed sale address", async () => {
    const { f, sale, args } = saleBase();
    sale.АдресДоставки = "Головной офис";
    const doc = await save(f, saleTool, { ...args, answers: { "snt.АдресДоставки": "Площадка Б" } });
    const repeat = data(await f.call(saleTool, args));
    expect(repeat.ref).toBe(doc.ref);
    expect(repeat.problem).toBeUndefined();
  });

  it("provides public connector replies for an accountant spelling out the date and commodity code", async () => {
    const records: Record<string, unknown> = {};
    for (const kind of ["date", "tariff"]) {
      const { f, args } = saleBase();
      if (kind === "date") delete f.store.Catalog_ДоговорыКонтрагентов![0]!.ДатаДоговора;
      else f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922";
      const key = kind === "date" ? "snt.contractDate" : "snt.line.1." + vsRef + ".tariff";
      const plain = kind === "date" ? "Договор от 13.03.2026" : "3922 90 000 0";
      const normalized = kind === "date" ? "13.03.2026" : "3922900000";
      const initial = data(await f.call(saleTool, args));
      const typed = data(await f.call(saleTool, { ...args, answers: { [key]: plain } }));
      const clean = data(await f.call(saleTool, { ...args, answers: { [key]: normalized } }));
      expect(initial.questions).toMatchObject([{ id: key, allow_custom: true }]);
      expect(clean.operationId).toBeTruthy();
      expect(f.posts).toHaveLength(0);
      let history, option;
      if (kind === "date") {
        option = ((initial.questions as Row[])[0]!.options as Row[])[0]!.id;
        const argsWithDate = { ...args, answers: { [key]: option } };
        history = data(await f.call(saleTool, argsWithDate));
        const saved = await save(f, saleTool, argsWithDate);
        const actual = f.store[SNT]!.find((r) => r.Ref_Key === saved.ref)!;
        expect(actual.ДоговорПоставкиДата).toBe(option + "T00:00:00");
      }
      records[kind] = { initial, typed, clean, key, plain, normalized, history, option };
    }
    if (process.env.SNT_REVIEW10_FORMS) console.log("@@SNT10 " + JSON.stringify(records));
  });

  it("binds origin, the buyer agreement and the separate shipment to their form questions", async () => {
    const cases: Record<string, Row> = {};
    for (const c of ["sale origin", "import origin", "contract choice", "separate shipment"]) {
      const inbound = c === "import origin" || c === "separate shipment";
      const sale = saleBase();
      const f = inbound ? importBase() : sale.f;
      const tool = inbound ? importTool : saleTool;
      const args: Row = inbound ? { ...draftArgs, inspectExisting: true, answers: {} } : sale.args;
      let key: string, value: string;
      if (c === "contract choice") {
        delete sale.sale.ДоговорКонтрагента_Key;
        const agreements = f.store.Catalog_ДоговорыКонтрагентов!;
        agreements.push({
          ...agreements[0],
          Ref_Key: id(9304),
          НомерДоговора: "Д-второй",
          Description: "Договор второй",
        });
        key = "snt.saleContract";
        value = String(agreements.at(-1)!.Ref_Key);
      } else if (c === "separate shipment") {
        const old = f.store[RECEIPT]![0]!;
        delete old.НомерВходящегоДокумента;
        await save(f, tool, args);
        const current = {
          ...structuredClone(old),
          Ref_Key: id(9331),
          Number: "00081",
          НомерВходящегоДокумента: "И-81",
          ДатаВходящегоДокумента: on,
        };
        Object.assign(old, { DeletionMark: true, Posted: false });
        f.store[RECEIPT]!.push(current);
        args.basisRef = current.Ref_Key;
        key = "snt.f9." + basisRef;
        value = "Отдельная поставка";
      } else {
        for (const sample of f.store[SNT]!)
          for (const row of rows(sample, "ТоварыВС")) delete row.ПризнакПроисхождения;
        const item = f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!;
        key = "snt.line.1." + (inbound ? item.Артикул : vsRef) + ".origin";
        value = "4";
      }
      const first = data(await f.call(tool, args));
      const question = (first.questions as Row[]).find((q) => q.id === key)!;
      expect(question.allow_custom).toBe(true);
      const option = (question.options as Row[]).find((o) => o.id === value)!;
      const next = data(await f.call(tool, { ...args, answers: { [key]: value } }));
      expect(next.questions).toBeUndefined();
      expect(next.operationId).toBeTruthy();
      const actual = next.payload as Row;
      if (c.endsWith("origin")) expect(rows(actual, "ТоварыВС")[0]!.ПризнакПроисхождения).toBe(value);
      if (c === "contract choice") expect(actual.ДоговорПоставки_Key).toBe(value);
      if (c === "separate shipment") expect(actual.ДокументОснование).toBe(args.basisRef);
      cases[c] = { first, next, key, value, text: option.label, inbound };
    }
    if (process.env.SNT_REVIEW10_SELECTIONS) console.log("@@SNT_SELECTIONS " + JSON.stringify(cases));
  });

  it("a delayed F9 replacement with reordered lines and a new invoice number waits for identification", async () => {
    const f = importBase();
    const old = f.store[RECEIPT]![0]!;
    Object.assign(old, { НомерВходящегоДокумента: "Б-12", ДатаВходящегоДокумента: on });
    const request = { ...draftArgs, inspectExisting: true, answers: {} };
    const deliver = await delayFirst(f, request);
    const copy = {
      ...structuredClone(old),
      Ref_Key: id(9350),
      НомерВходящегоДокумента: "Б-12/И",
      СуммаДокумента: 80,
    };
    const goods = rows(copy, "Товары").reverse();
    Object.assign(goods[1]!, { Количество: 4, Сумма: 40 });
    Object.assign(old, { DeletionMark: true, Posted: false });
    f.store[RECEIPT]!.push(copy);
    const fixed = { ...request, basisRef: copy.Ref_Key };
    expect(data(await f.call(importTool, fixed)).questions).toMatchObject([{ id: "snt.f9." + basisRef }]);
    await deliver();
    const again = await f.call(importTool, {
      ...fixed,
      answers: { ["snt.f9." + basisRef]: "Та же поставка" },
    });
    expect(again.structuredContent).toMatchObject({
      existing: true,
      ready: false,
      existingSnt: { basisRef },
      problem: expect.any(String),
    });
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(1);
  });

  it("a direct link notices a tariff changed after its own preview", async () => {
    const f = importBase();
    const saved = await save(f, importTool, { ...draftArgs, inspectExisting: true, answers: {} });
    const args = { basisRef, sntRef: saved.ref };
    const link = "write.snt.link_import_receipt";
    const preview = data(await f.call(link, args));
    f.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
    const result = await f.call(link, { ...args, confirm: true, operationId: preview.operationId });
    expect(result.isError || result.structuredContent?.problem).toBeTruthy();
    expect(f.store[RECEIPT]![0]!.ВидВходящегоДокумента).not.toBe("СНТ");
  });

  it("keeps the gross mass of each source line after reordering and repricing the sale draft", async () => {
    const { sale, f, args } = saleBase();
    Object.assign(rows(sale, "Товары")[1]!, { ВесНетто: 2.75, ВесБрутто: 3.25 });
    const result = await save(f, saleTool, {
      ...args,
      edits: { lines: [{ line: 2, price: 19 }, { line: 1 }] },
    });
    const doc = f.store[SNT]!.find((r) => r.Ref_Key === result.ref)!;
    const section = [...rows(doc, "ТоварыВС"), ...rows(doc, "ТоварыЭкспортныйКонтроль")];
    expect(section.find((r) => r.Товар === rows(sale, "Товары")[1]!.Номенклатура_Key)).toMatchObject({
      ВесНетто: 2.75,
      ВесБрутто: 3.25,
    });
  });
  it("checks an agreed tariff and address after restart and cleanup of the completed operation", async () => {
    const { f, args, sale } = saleBase();
    sale.АдресДоставки = "Основной склад";
    const tariff = "snt.line.1." + vsRef + ".tariff";
    const saved = await save(f, saleTool, {
      ...args,
      answers: { [tariff]: "3922900000", "snt.АдресДоставки": "Склад Б" },
    });
    const restarted = fake1C({ store: f.store, honorSelect: true });
    await cp(f.conn.behavior.writeJournalDir, restarted.conn.behavior.writeJournalDir, { recursive: true });
    const [folder] = await readdir(restarted.conn.behavior.writeJournalDir);
    const directory = join(restarted.conn.behavior.writeJournalDir, folder!);
    for (const name of await readdir(directory)) if (name.endsWith(".json")) await rm(join(directory, name));
    const repeat = data(await restarted.call(saleTool, args));
    expect(repeat.ref).toBe(saved.ref);
    expect(repeat.problem).toBeUndefined();
    restarted.store[ITEM]!.find((r) => r.Ref_Key === vsRef)!.КодТНВЭД = "3922900000";
    expect(data(await restarted.call(saleTool, args)).problem).toBeTruthy();
    expect(restarted.posts).toHaveLength(0);
  });

  it("a buyer contract converted to a supplier agreement between approval and confirmation cannot be posted", async () => {
    const { f, args } = saleBase();
    const pre = data(await f.call(saleTool, args));
    expect(pre.operationId).toBeTruthy();
    f.store.Catalog_ДоговорыКонтрагентов![0]!.ВидДоговора = "СПоставщиком";
    const outcome = await f.call(saleTool, { ...args, confirm: true, operationId: pre.operationId });
    expect(
      outcome.isError || outcome.structuredContent?.problem || outcome.structuredContent?.questions,
    ).toBeTruthy();
    expect(f.posts.filter((p) => p.set === SNT)).toHaveLength(0);
  });
  it("reports a different origin requested after recording the sale without creating a second SNT", async () => {
    const { f, args } = saleBase();
    const key = "snt.line.1." + vsRef + ".origin";
    const saved = await save(f, saleTool, { ...args, answers: { [key]: "4" } });
    const again = data(await f.call(saleTool, { ...args, answers: { [key]: "3" } }));
    expect(again.ref).toBe(saved.ref);
    expect(again.problem).toMatch(/признак происхождения/i);
    expect(f.store[SNT]!.filter((row) => row.Ref_Key === saved.ref)).toHaveLength(1);
  });
});

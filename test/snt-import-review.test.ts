import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { WriteOperationJournal } from "../src/odata/write-journal.js";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ITEM, RECEIPT } from "../src/tools/import-goods.js";
import { SNT } from "../src/tools/snt-create.js";
import { receiptFingerprint } from "../src/tools/import-state.js";
import { BUYER, CONTRACT, fake1C, id, ORG, VAT16, type Row } from "./support/fake-1c.js";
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

it("a sale after an import uses the earlier sale sample for the same partner", async () => {
  const store = importStore();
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
    { ...receipt, Ref_Key: olderBasis, Number: "70", Date: "2026-03-01T09:00:00" },
    {
      ...receipt,
      Ref_Key: recent.ДокументОснование,
      Number: "71",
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
  party.ИНН = "";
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
  const store = importStore(),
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

it("replays the originally recorded short number and amount after later edits in 1C", async () => {
  const f = importBase();
  const plan = data(await f.call(DRAFT, draftArgs));
  const args = { ...draftArgs, confirm: true, operationId: plan.operationId };
  const saved = data(await f.call(DRAFT, args));
  Object.assign(f.store[SNT]!.at(-1)!, { НомерСНТ: "6", СуммаДокумента: 77 });
  expect(data(await f.call(DRAFT, args))).toMatchObject({
    ref: saved.ref,
    sntNumber: "5",
    currency: "RUB",
    total: 70,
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
  expect(replay).toMatchObject({ sntNumber: "5", total: 70, currency: "RUB", replayed: true });
});

it("preserves continuous sale SNT numbering when its example has two sections", async () => {
  const store = importStore();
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
    await restarted.reconcile(op, { Ref_Key: id(971) });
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

it("refuses a later receipt version after the link PATCH even with the same basket", async () => {
  const f = importBase(true);
  const receipt = f.store[RECEIPT]![0]!;
  receipt.DataVersion = "initial";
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
  receipt.DataVersion = "agreed";
  const args = await linkArgs(f);
  const perform = f.conn.client.action.bind(f.conn.client);
  vi.spyOn(f.conn.client, "action").mockImplementationOnce(async (path, tag) => {
    expect(tag).toBe('W/"agreed"');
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

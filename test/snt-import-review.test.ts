import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ITEM, RECEIPT } from "../src/tools/import-goods.js";
import { SNT } from "../src/tools/snt-create.js";
import { BUYER, CONTRACT, fake1C, id, ORG, type Row } from "./support/fake-1c.js";
import {
  basisRef,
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
  expect(new URLSearchParams(pages[0]![0].split("?")[1]).get("$orderby")).toBe("Date desc");
});

import { describe, expect, it } from "vitest";
import { executePlan, prepareCreate, prepareUpdate, type CoreContext } from "../src/core/engine.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, SERVICE } from "./support/fake-1c.js";

/**
 * Создание документов через generic REST — всегда черновик: сервер явно несёт Posted:false в плане и в POST,
 * когда $metadata описывает системное булево Posted (живые базы КЗ: Edm.Boolean у всех видов документов).
 * Клиентский Posted — отказ read_only_field любым написанием и через attributes; справочники не трогаем.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const OUTGOING = "Document_ПлатежноеПоручениеИсходящее";
const BANKS = "Catalog_Банки";
const DOC = { posted: id(700), draft: id(701), deleted: id(702) };
const ORG2 = id(20);

function sale(ref: string, number: string, posted: boolean, deleted: boolean, amount: number) {
  return {
    Ref_Key: ref,
    Number: number,
    Date: `2026-11-${number.padStart(2, "0")}T10:00:00`,
    Posted: posted,
    DeletionMark: deleted,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    СуммаДокумента: amount,
    ВалютаДокумента_Key: KZT,
    Комментарий: "",
    Товары: [{ LineNumber: "1", Номенклатура_Key: SERVICE, Количество: 1, Цена: amount, Сумма: amount }],
  };
}

const collection = (set: string, table: string) => ({
  name: table,
  type: `Collection(StandardODATA.${set}_${table}_RowType)`,
});

function setup() {
  const store = baseStore();
  store[SALES] = [
    sale(DOC.posted, "1", true, false, 1000),
    sale(DOC.draft, "2", false, false, 2000),
    sale(DOC.deleted, "3", false, true, 3000),
  ];
  const headerOf = (row: Record<string, unknown>) =>
    Object.keys(row)
      .filter((k) => !Array.isArray(row[k]))
      .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
  // Живые базы КЗ отдают Posted как Edm.Boolean — только тогда сервер явно пишет false.
  const booleanPosted = (props: Array<{ name: string; type?: string }>) =>
    props.map((p) => (p.name === "Posted" ? { ...p, type: "Edm.Boolean" } : p));
  const f = fake1C({
    store,
    entities: {
      [SALES]: { properties: [...booleanPosted(headerOf(store[SALES]![0]!)), collection(SALES, "Товары")] },
      [OUTGOING]: {
        properties: [
          { name: "Ref_Key" },
          { name: "Number" },
          { name: "Date", type: "Edm.DateTime" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "DeletionMark" },
          { name: "Организация_Key" },
          { name: "Комментарий" },
          collection(OUTGOING, "РасшифровкаПлатежа"),
        ],
      },
      // Справочнику Posted не положен: булево в метаданных здесь — только чтобы доказать gate по виду ресурса.
      [BANKS]: {
        properties: [
          { name: "Ref_Key" },
          { name: "Description" },
          { name: "БИК" },
          { name: "Город" },
          { name: "Posted", type: "Edm.Boolean" },
          { name: "DeletionMark" },
        ],
      },
    },
  });
  const ctx: CoreContext = { conn: f.conn };
  return { f, ctx, store };
}

describe("черновик по умолчанию: Posted:false в плане и в POST", () => {
  it("исходящее платёжное поручение: план и единственный POST несут Posted:false, запись непроведена", async () => {
    const { ctx, f, store } = setup();
    const plan = await prepareCreate(ctx, "payment-orders-outgoing", { comment: "ZZ-TEST" });
    expect(plan.payload).toMatchObject({ Posted: false, Организация_Key: ORG, Комментарий: "ZZ-TEST" });
    expect(plan.steps.map((s) => s.op)).toEqual(["create"]);
    expect(plan.notes.join(" ")).toMatch(/непроведён/);
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "applied", id: result.id, posted: false });
    const posts = f.posts.filter((p) => p.set === OUTGOING);
    expect(posts).toHaveLength(1);
    // Тело единственного POST — план (клиент добавляет Ref_Key) с явным Posted:false.
    expect(posts[0]!.body).toMatchObject({ ...(plan.payload as Record<string, unknown>), Posted: false });
    // Никогда не post: bound-действий проведения нет, запись в базе непроведена.
    expect(f.actions).toEqual([]);
    expect(store[OUTGOING]!.find((r) => r.Ref_Key === result.id)).toMatchObject({ Posted: false });
  });

  it("реализация: тот же принцип на generic create", async () => {
    const { ctx, f, store } = setup();
    const plan = await prepareCreate(ctx, "sales", {
      counterparty: BUYER,
      contract: CONTRACT,
      comment: "ZZ-TEST",
    });
    expect(plan.payload).toMatchObject({
      Posted: false,
      Контрагент_Key: BUYER,
      ДоговорКонтрагента_Key: CONTRACT,
      Комментарий: "ZZ-TEST",
    });
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "applied", posted: false });
    const posts = f.posts.filter((p) => p.set === SALES);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ Posted: false });
    expect(f.actions).toEqual([]);
    expect(store[SALES]!.find((r) => r.Ref_Key === result.id)).toMatchObject({ Posted: false });
  });

  it("клиентский Posted — отказ read_only_field: true остаётся отказом, attributes не обходит", async () => {
    const { ctx } = setup();
    const bodies: Array<Record<string, unknown>> = [
      { posted: true },
      { Posted: true },
      { проведен: true },
      { isPosted: true },
      { attributes: { Posted: true } },
      { attributes: { posted: false } },
      { attributes: { deleted: true } },
    ];
    for (const extra of bodies)
      await expect(
        prepareCreate(ctx, "sales", { counterparty: BUYER, contract: CONTRACT, ...extra }),
      ).rejects.toMatchObject({ problem: { code: "read_only_field", status: 422 } });
    // Диагностика: отказ объясняет, что проведение — отдельным действием.
    await expect(
      prepareCreate(ctx, "sales", { counterparty: BUYER, contract: CONTRACT, posted: true }),
    ).rejects.toMatchObject({
      problem: { code: "read_only_field", hint: expect.stringMatching(/actions\/post/) },
    });
  });

  it("без Posted в метаданных сервер ничего не дописывает", async () => {
    const store = baseStore();
    store[SALES] = [sale(DOC.draft, "2", false, false, 2000)];
    const f = fake1C({ store });
    const ctx: CoreContext = { conn: f.conn };
    const plan = await prepareCreate(ctx, "sales", {
      counterparty: BUYER,
      contract: CONTRACT,
      comment: "ZZ-TEST",
    });
    expect(plan.payload).not.toHaveProperty("Posted");
    const result = await executePlan(ctx, plan);
    expect(result).toMatchObject({ outcome: "applied", posted: false });
    expect(f.posts.filter((p) => p.set === SALES)).toHaveLength(1);
  });

  it("иной ресурс: справочник не получает Posted даже при булевом Posted в метаданных", async () => {
    const { ctx, f, store } = setup();
    const plan = await prepareCreate(ctx, "banks", { name: "ZZ-TEST BANK" });
    expect(plan.payload).not.toHaveProperty("Posted");
    const result = await executePlan(ctx, plan);
    expect(result).not.toHaveProperty("posted");
    expect(store[BANKS]!.find((r) => r.Ref_Key === result.id)).not.toHaveProperty("Posted");
    expect(f.posts.filter((p) => p.set === BANKS)[0]!.body).not.toHaveProperty("Posted");
  });

  it("правки не трогаем: PATCH не несёт Posted", async () => {
    const { ctx } = setup();
    const plan = await prepareUpdate(ctx, "sales", DOC.draft, { comment: "ZZ-TEST" }, { mode: "patch" });
    expect(plan.payload).not.toHaveProperty("Posted");
  });

  it("несколько организаций не меняют черновик: с X-Organization всё равно Posted:false", async () => {
    const { store } = setup();
    store.Catalog_Организации!.push({
      Ref_Key: ORG2,
      Description: "ТОО Второе",
      ИдентификационныйНомер: "999999999999",
      DeletionMark: false,
    });
    const headerOf = (row: Record<string, unknown>) =>
      Object.keys(row)
        .filter((k) => !Array.isArray(row[k]))
        .map((name) => ({ name, ...(name === "Date" ? { type: "Edm.DateTime" } : {}) }));
    const f = fake1C({
      store,
      entities: {
        [SALES]: {
          properties: [
            ...headerOf(store[SALES]![0]!).map((p) =>
              p.name === "Posted" ? { ...p, type: "Edm.Boolean" } : p,
            ),
            collection(SALES, "Товары"),
          ],
        },
      },
    });
    const plan = await prepareCreate({ conn: f.conn, organizationHeader: ORG2 }, "sales", {
      counterparty: BUYER,
      contract: CONTRACT,
    });
    expect(plan.payload).toMatchObject({ Posted: false, Организация_Key: ORG2 });
  });
});

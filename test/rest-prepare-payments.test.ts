import { afterEach, expect, it, vi } from "vitest";
import * as history from "../src/core/payment-context.js";
import { dispatch } from "../src/rest/router.js";
import { fake1C, baseStore, BANK_ACC, BUYER, ORG, KZT, id } from "./support/fake-1c.js";

const sources = [
  ["payment-orders-outgoing", "Document_ПлатежноеПоручениеИсходящее"],
  ["payment-orders-incoming", "Document_ПлатежноеПоручениеВходящее"],
  ["bank-payments", "Document_ПлатежныйОрдерСписаниеДенежныхСредств"],
  ["bank-receipts", "Document_ПлатежныйОрдерПоступлениеДенежныхСредств"],
] as const;
const section = "РасшифровкаПлатежа";
const sample = {
  Ref_Key: id(80),
  Number: "16",
  Date: "2026-10-10T00:00:00",
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  СуммаДокумента: 150,
  ВидОперации: "ПеречислениеНалога",
  СчетОрганизации_Key: BANK_ACC,
  ВалютаДокумента_Key: KZT,
  НазначениеПлатежа: "Учебный налог",
  СчетУчетаРасчетовСКонтрагентомБУ_Key: id(120),
  [section]: [{ LineNumber: 1, СуммаПлатежа: 150 }],
  Posted: true,
  DeletionMark: false,
};

function fixture(entitySet = sources[0][1] as string, older = sample) {
  const store = baseStore();
  store[entitySet] = [older];
  const f = fake1C({
    store,
    entities: {
      [entitySet]: {
        navigations: [],
        properties: Object.entries(older).map(([name, value]) => ({
          name,
          type:
            name === "Date"
              ? "Edm.DateTime"
              : name.endsWith("_Key")
                ? "Edm.Guid"
                : typeof value === "boolean"
                  ? "Edm.Boolean"
                  : "Edm.String",
        })),
      },
    },
  });
  return {
    ...f,
    prepare: (body: unknown) =>
      dispatch(
        { conn: f.conn, channel: "http" },
        {
          method: "POST",
          path: "/v1/prepare",
          body,
        },
      ),
  };
}

afterEach(() => vi.restoreAllMocks());

it("excludes conflicting and unverified activity before offering an explicit sample", async () => {
  const f = fixture();
  const real = f.conn.client.getCollection.bind(f.conn.client);
  const collection = vi.spyOn(f.conn.client, "getCollection").mockImplementation(async (path, ...args) => {
    if (!path.startsWith(sources[0][1])) return real(path, ...args);
    return {
      value: [
        sample,
        { ...sample, DeletionMark: true },
        { ...sample, Ref_Key: id(809), DeletionMark: undefined },
      ],
    };
  });
  const result = await f.prepare({
    target: sources[0][0],
    organization: ORG,
    draft: { buyer: BUYER, amount: 150, ВидОперации: sample.ВидОперации, sampleRef: sample.Ref_Key },
  });
  expect(result.body).toMatchObject({
    ready: false,
    questions: expect.arrayContaining([expect.objectContaining({ field: "sample" })]),
  });
  expect((result.body as { writeWith?: unknown }).writeWith).toBeUndefined();
  expect(JSON.stringify(result.body)).not.toContain(sample.СчетУчетаРасчетовСКонтрагентомБУ_Key);
  const sampleQuery = collection.mock.calls.find(([path]) => path.startsWith(sources[0][1]))?.[0] ?? "";
  const params = new URLSearchParams(sampleQuery.split("?")[1]);
  expect(params.get("$filter")).toContain("DeletionMark eq false");
  expect(params.get("$top")).toBeTruthy();
});

it.each([true, undefined])(
  "does not prepare a copy when the full source no longer proves activity (%s)",
  async (deleted) => {
    const f = fixture();
    const real = f.conn.client.getEntity.bind(f.conn.client);
    vi.spyOn(f.conn.client, "getEntity").mockImplementation(async (path, ...args) => {
      if (path.startsWith(sources[0][1])) return { ...sample, DeletionMark: deleted };
      return real(path, ...args);
    });
    const result = await f.prepare({
      target: sources[0][0],
      action: "copy",
      organization: ORG,
      id: sample.Ref_Key,
    });
    expect(result.body).toMatchObject({
      ready: false,
      similarPayments: [],
      paymentHistory: { status: "insufficient_context" },
    });
    expect((result.body as { writeWith?: unknown }).writeWith).toBeUndefined();
    expect(JSON.stringify(result.body)).not.toContain(sample.Ref_Key);
  },
);

it.each(sources)(
  "shows payment history separately from the copy command for %s",
  async (resource, entitySet) => {
    const find = vi
      .spyOn(history, "paymentContext")
      .mockResolvedValue({ similarPayments: [], paymentHistory: { status: "none", needsChoice: false } });
    const f = fixture(entitySet);
    const result = await f.prepare({
      target: resource,
      action: "copy",
      id: sample.Ref_Key,
      organization: ORG,
      date: "2026-10-20",
      draft: { fields: { НазначениеПлатежа: "Новое учебное назначение" } },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(find).toHaveBeenCalledExactlyOnceWith(
      f.conn,
      entitySet,
      expect.objectContaining({
        Date: "2026-10-20",
        Организация_Key: ORG,
        СчетОрганизации_Key: BANK_ACC,
        ВалютаДокумента_Key: KZT,
        НазначениеПлатежа: "Новое учебное назначение",
        [section]: sample[section],
      }),
    );
    expect(result.body).toMatchObject({
      ready: true,
      similarPayments: [],
      paymentHistory: { status: "none" },
    });
    expect(JSON.stringify((result.body as { writeWith: unknown }).writeWith)).not.toMatch(
      /similarPayments|paymentHistory/,
    );
    expect(f.posts).toHaveLength(0);
  },
);

it("does not use the former account for a copy that replaces its account with an unverified reference", async () => {
  const find = vi.spyOn(history, "paymentContext");
  const f = fixture();
  const result = await f.prepare({
    target: sources[0][0],
    action: "copy",
    id: sample.Ref_Key,
    organization: ORG,
    draft: { fields: { СчетОрганизации_Key: id(123) } },
  });
  expect(result.body).toMatchObject({
    ready: true,
    similarPayments: [],
    paymentHistory: { status: "insufficient_context" },
  });
  expect(find).not.toHaveBeenCalled();
});

it("uses the checked patch fields without modifying the patch command or failing it when history is unavailable", async () => {
  const find = vi.spyOn(history, "paymentContext").mockRejectedValue(new Error("unavailable"));
  const f = fixture();
  const result = await f.prepare({
    target: sources[0][0],
    action: "patch",
    id: sample.Ref_Key,
    organization: ORG,
    draft: { НазначениеПлатежа: "Новое назначение" },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(find).toHaveBeenCalledExactlyOnceWith(
    f.conn,
    sources[0][1],
    expect.objectContaining({
      НазначениеПлатежа: "Новое назначение",
      [section]: sample[section],
    }),
  );
  expect(result.body).toMatchObject({ ready: true, paymentHistory: { status: "unavailable" } });
  expect(f.patches).toHaveLength(0);
});

it("offers no history and no original document when the selected organization is different", async () => {
  const find = vi.spyOn(history, "paymentContext");
  const f = fixture();
  const result = await f.prepare({
    target: sources[0][0],
    action: "copy",
    id: sample.Ref_Key,
    organization: id(403),
  });
  expect(result.body).toMatchObject({
    ready: false,
    similarPayments: [],
    paymentHistory: { status: "insufficient_context" },
  });
  expect(find).not.toHaveBeenCalled();
  expect(JSON.stringify(result.body)).not.toContain(sample.Ref_Key);
});

it("does not read payment history for a posting action", async () => {
  const find = vi.spyOn(history, "paymentContext");
  const f = fixture();
  const result = await f.prepare({
    target: sources[0][0],
    action: "post",
    id: sample.Ref_Key,
    organization: ORG,
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.body).not.toHaveProperty("paymentHistory");
  expect(find).not.toHaveBeenCalled();
});

it("passes resolved creation facts to history and inherits neither of two conflicting posted samples", async () => {
  const find = vi.spyOn(history, "paymentContext").mockResolvedValue(undefined);
  const f = fixture();
  const contrastingLedger = id(121);
  f.store[sources[0][1]]!.push({
    ...sample,
    Ref_Key: id(79),
    Date: "2026-10-11T00:00:00",
    Контрагент_Key: id(88),
    СчетУчетаРасчетовСКонтрагентомБУ_Key: contrastingLedger,
  });
  const collections = vi.spyOn(f.conn.client, "getCollection");
  const result = await f.prepare({
    target: sources[0][0],
    date: "2026-10-20",
    organization: ORG,
    draft: {
      Контрагент_Key: BUYER,
      СчетОрганизации_Key: BANK_ACC,
      ВалютаДокумента_Key: KZT,
      ВидОперации: "ПеречислениеНалога",
      СуммаДокумента: 150,
    },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(find).toHaveBeenCalledExactlyOnceWith(
    f.conn,
    sources[0][1],
    expect.objectContaining({
      Date: "2026-10-20",
      Организация_Key: ORG,
      СчетОрганизации_Key: BANK_ACC,
      ВалютаДокумента_Key: KZT,
    }),
  );
  expect(result.body).not.toHaveProperty("candidates.sample");
  expect(JSON.stringify(result.body)).not.toContain(sample.СчетУчетаРасчетовСКонтрагентомБУ_Key);
  expect(JSON.stringify(result.body)).not.toContain(contrastingLedger);
  expect(collections.mock.calls.some(([path]) => path.startsWith(sources[0][1]))).toBe(false);
  expect(f.posts).toHaveLength(0);
});

it("rejects an explicitly named sample with a different recipient", async () => {
  const f = fixture(sources[0][1], { ...sample, Контрагент_Key: id(88) });
  const result = await f.prepare({
    target: sources[0][0],
    organization: ORG,
    draft: {
      buyer: BUYER,
      amount: 150,
      ВидОперации: "ПеречислениеНалога",
      sampleRef: sample.Ref_Key,
    },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.body).toMatchObject({
    ready: false,
    questions: expect.arrayContaining([expect.objectContaining({ field: "sample" })]),
  });
  expect(JSON.stringify(result.body)).not.toContain(sample.СчетУчетаРасчетовСКонтрагентомБУ_Key);
});

it("finds a previous same-organization payment through the real read-only history search", async () => {
  const source = {
    ...sample,
    НазначениеПлатежа: "Налог на учебное имущество",
    КодБК: "104101",
    КодНазначенияПлатежа: "911",
  };
  const f = fixture(sources[0][1], source);
  f.store[sources[0][1]]!.push(
    { ...source, Ref_Key: id(100), Number: "До-01", Date: "2026-09-15T12:00:00" },
    {
      ...source,
      Ref_Key: id(101),
      Number: "Чужой-01",
      Date: "2026-09-15T12:00:00",
      Организация_Key: id(888),
    },
  );
  const result = await f.prepare({
    target: sources[0][0],
    action: "copy",
    id: source.Ref_Key,
    organization: ORG,
    date: "2026-10-20",
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.body).toMatchObject({
    ready: true,
    paymentHistory: { status: "found" },
    similarPayments: [expect.objectContaining({ id: id(100), number: "До-01", organizationRef: ORG })],
  });
  expect(JSON.stringify(result.body)).not.toContain("Чужой-01");
  expect(JSON.stringify((result.body as { writeWith: unknown }).writeWith)).not.toContain(id(100));
  expect(f.posts).toHaveLength(0);
});

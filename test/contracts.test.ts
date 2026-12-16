import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/mcp/server.js";
import { ProblemError } from "../src/errors.js";
import { ODataError } from "../src/odata/errors.js";
import {
  contractMatchTiers,
  matchContracts,
  resolveContractText,
  type ContractTextMatch,
} from "../src/odata/contracts.js";
import { withDefaultContract, withEnumValues } from "../src/tools/write.js";

const ACT = "Document_РеализацияТоваровУслуг";
const cp = "11111111-1111-1111-1111-111111111111";
const org = "22222222-2222-2222-2222-222222222222";
const GIVEN = "55555555-5555-4555-8555-555555555555";

const connWith = (contracts: Array<Record<string, unknown>>, main?: string) => {
  const getCollection = vi.fn(async (_path: string) => ({ value: contracts }));
  return {
    getCollection,
    conn: {
      available: async () => new Set(["Catalog_ДоговорыКонтрагентов"]),
      getMetadata: async () => ({
        entities: new Map([
          ["ChartOfAccounts_Типовой", { properties: [] }],
          [
            "Catalog_ДоговорыКонтрагентов",
            {
              properties: [
                "Ref_Key",
                "Description",
                "Owner_Key",
                "Организация_Key",
                "ВидДоговора",
                "ДатаДоговора",
                "DeletionMark",
              ].map((name) => ({ name })),
            },
          ],
        ]),
      }),
      // Указанный Ref_Key договора существует — оставляем как есть; у контрагента — основной договор main.
      client: {
        getCollection,
        getEntity: async () => ({ Ref_Key: GIVEN, ОсновнойДоговорКонтрагента_Key: main }),
      },
    } as never,
  };
};

describe("договор по умолчанию — как форма 1С при выборе контрагента", () => {
  const payload = { Контрагент_Key: cp, Организация_Key: org };

  it("ровно один договор нужного вида → подставляется, с пояснением", async () => {
    const { conn, getCollection } = connWith([
      { Ref_Key: "ctr-1", Description: "Договор 1", ВидДоговора: "СПокупателем" },
      { Ref_Key: "ctr-2", Description: "Поставка", ВидДоговора: "СПоставщиком" },
    ]);
    const r = await withDefaultContract(conn, ACT, payload);
    expect(r.payload["ДоговорКонтрагента_Key"]).toBe("ctr-1");
    expect(r.notes[0]).toContain("подставлен единственный договор с покупателем");
    expect(r.contractAutoSelected).toBeUndefined();
    const url = decodeURIComponent(getCollection.mock.calls[0]![0]);
    expect(url).toContain(`Owner_Key eq guid'${cp}'`);
    expect(url).toContain(`Организация_Key eq guid'${org}'`);
    expect(url).toContain("DeletionMark eq false");
  });

  // Решение владельца «по договорам предлагай выбор»: «последний по дате» больше не подставляется.
  it("не указан, несколько договоров, основного нет → ambiguous_reference с вариантами, без подстановки", async () => {
    const { conn } = connWith([
      { Ref_Key: "a", Description: "A", ВидДоговора: "СПокупателем", ДатаДоговора: "2026-01-10T00:00:00" },
      { Ref_Key: "b", Description: "B", ВидДоговора: "СПокупателем", ДатаДоговора: "2026-05-01T00:00:00" },
      { Ref_Key: "c", Description: "C", ВидДоговора: "СПоставщиком", ДатаДоговора: "2026-09-01T00:00:00" },
    ]);
    const e = await withDefaultContract(conn, ACT, payload).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProblemError);
    expect((e as ProblemError).message).toMatch(
      /Договор не указан, у контрагента 2 договора с покупателем, основной договор среди них не задан/,
    );
    expect((e as ProblemError).problem).toMatchObject({
      code: "ambiguous_reference",
      status: 422,
      param: "ДоговорКонтрагента_Key",
      details: {
        candidates: [
          { id: "a", name: "A", date: "2026-01-10", kind: "СПокупателем" },
          { id: "b", name: "B", date: "2026-05-01", kind: "СПокупателем" },
        ],
      },
    });
  });

  it("не указан, несколько → основной договор контрагента, если он среди подходящих; чужого вида — выбор", async () => {
    const rows = [
      { Ref_Key: "a", Description: "A", ВидДоговора: "СПокупателем", ДатаДоговора: "2026-01-10T00:00:00" },
      { Ref_Key: "b", Description: "B", ВидДоговора: "СПокупателем", ДатаДоговора: "2026-05-01T00:00:00" },
      { Ref_Key: "c", Description: "C", ВидДоговора: "СПоставщиком", ДатаДоговора: "2026-09-01T00:00:00" },
    ];
    const r = await withDefaultContract(connWith(rows, "a").conn, ACT, payload);
    expect(r.payload["ДоговорКонтрагента_Key"]).toBe("a");
    expect(r.contractAutoSelected).toEqual({
      ref: "a",
      name: "A",
      reason: "основной договор",
      alternatives: [{ ref: "b", name: "B" }],
    });
    expect(r.notes[0]).toContain("можно сменить: «B» (ref b)");
    // Основной договор чужого вида не берётся — и «последний» вместо него тоже: выбор.
    const other = await withDefaultContract(connWith(rows, "c").conn, ACT, payload).catch((x: unknown) => x);
    expect((other as ProblemError).problem).toMatchObject({ code: "ambiguous_reference" });
  });

  it("текст подходит к нескольким → ambiguous_reference со списком (основной договор не выбирает)", async () => {
    const rows = [
      {
        Ref_Key: "a",
        Description: "Договор б/н",
        ВидДоговора: "СПокупателем",
        ДатаДоговора: "2026-01-10T00:00:00",
      },
      {
        Ref_Key: "b",
        Description: "Договор б/н",
        ВидДоговора: "СПокупателем",
        ДатаДоговора: "2026-05-01T00:00:00",
      },
      { Ref_Key: "c", Description: "Договор № 5", НомерДоговора: "5", ВидДоговора: "СПокупателем" },
    ];
    const e = await withDefaultContract(connWith(rows, "a").conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "б/н",
    }).catch((x: unknown) => x);
    expect((e as ProblemError).message).toMatch(
      /Под договор «б\/н» подходит несколько договоров контрагента/,
    );
    expect((e as ProblemError).problem).toMatchObject({
      code: "ambiguous_reference",
      details: { candidates: [{ id: "a" }, { id: "b" }] },
    });
    expect((e as ProblemError).problem.details!["candidates"]).toHaveLength(2);
    // Ровно одно совпадение — подставляется, как раньше.
    const one = await withDefaultContract(connWith(rows).conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "№ 5",
    });
    expect(one.payload["ДоговорКонтрагента_Key"]).toBe("c");
    expect(one.notes[0]).toContain("сопоставлен с «Договор № 5»");
  });

  it("указанный текстом не найден, подходящие есть → ref_not_found со списком, без подстановки", async () => {
    const { conn } = connWith([
      { Ref_Key: "a", Description: "A", ВидДоговора: "СПокупателем", ДатаДоговора: "2026-01-10T00:00:00" },
      { Ref_Key: "c", Description: "C", ВидДоговора: "СПоставщиком" },
    ]);
    const e = await withDefaultContract(conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "Договор № 77",
    }).catch((x: unknown) => x);
    expect((e as ProblemError).message).toMatch(/Договор «Договор № 77» у контрагента не найден/);
    // Подходящие документу — первыми, затем прочие договоры контрагента.
    expect((e as ProblemError).problem).toMatchObject({
      code: "ref_not_found",
      details: {
        candidates: [
          { id: "a", kind: "СПокупателем" },
          { id: "c", kind: "СПоставщиком" },
        ],
      },
    });
  });

  it("указанный договор не найден и подходящих нет вовсе → ошибка", async () => {
    const { conn } = connWith([{ Ref_Key: "c", Description: "C", ВидДоговора: "СПоставщиком" }]);
    await expect(
      withDefaultContract(conn, ACT, { ...payload, ДоговорКонтрагента_Key: "Договор № 77" }),
    ).rejects.toThrow(/договоров с покупателем с этой организацией нет/);
  });

  // Вызов перенесён из другой базы: Ref_Key договора здесь нет. Раньше — «Договор «<guid>» у контрагента не найден»,
  // неотличимо от неверного названия.
  const lostGuid = (contracts: Array<Record<string, unknown>>) => {
    const { conn } = connWith(contracts);
    const c = conn as unknown as { client: { getEntity: (p: string) => Promise<unknown> } };
    c.client.getEntity = async (p: string) => {
      if (p.includes(`(guid'${GIVEN}')`))
        throw new ODataError({ kind: "not_found", status: 404, message: "нет" });
      return { Ref_Key: cp };
    };
    return conn;
  };

  it("GUID договора, которого нет в базе: подходящий есть (даже один) → ref_not_found со списком, без подстановки", async () => {
    const conn = lostGuid([
      { Ref_Key: "b", Description: "B", ВидДоговора: "СПокупателем", НомерДоговора: "3" },
    ]);
    const e = await withDefaultContract(conn, ACT, { ...payload, ДоговорКонтрагента_Key: GIVEN }).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ProblemError);
    expect((e as ProblemError).message).toContain(
      `Договор с id ${GIVEN} в этой базе не найден (id мог прийти из другой базы)`,
    );
    expect((e as ProblemError).message).not.toContain("у контрагента не найден");
    expect((e as ProblemError).problem).toMatchObject({
      code: "ref_not_found",
      param: "ДоговорКонтрагента_Key",
      details: { candidates: [{ id: "b", name: "B", number: "3", kind: "СПокупателем" }] },
    });
  });

  it("GUID договора, которого нет в базе, подходящих нет → ref_not_found с договорами контрагента или create_contract", async () => {
    const other = await withDefaultContract(
      lostGuid([{ Ref_Key: "c", Description: "C", ВидДоговора: "СПоставщиком", НомерДоговора: "7" }]),
      ACT,
      { ...payload, ДоговорКонтрагента_Key: GIVEN },
    ).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(ProblemError);
    expect((other as ProblemError).message).toMatch(
      new RegExp(
        `Договор с id ${GIVEN} в этой базе не найден.*договоров с покупателем с этой организацией нет.*Другие договоры контрагента: «C»`,
      ),
    );
    expect((other as ProblemError).problem).toMatchObject({
      code: "ref_not_found",
      status: 422,
      details: { candidates: [{ id: "c", name: "C", number: "7", kind: "СПоставщиком" }] },
    });
    const none = await withDefaultContract(lostGuid([]), ACT, {
      ...payload,
      ДоговорКонтрагента_Key: GIVEN,
    }).catch((e: unknown) => e);
    expect((none as ProblemError).message).toMatch(
      /в этой базе не найден.*Договоров у контрагента нет — создайте/,
    );
    expect((none as ProblemError).problem).toMatchObject({
      code: "ref_not_found",
      useTool: "write.catalog.create_contract",
      details: { candidates: [] },
    });
  });

  it("ни одного → предупреждаем, что 1С не проведёт", async () => {
    const { conn } = connWith([]);
    const r = await withDefaultContract(conn, ACT, payload);
    expect(r.payload["ДоговорКонтрагента_Key"]).toBeUndefined();
    expect(r.notes[0]).toContain("нет договора с покупателем");
    expect(r.missingContractKind).toBe("СПокупателем");
  });

  it("договор указан, документ закупки → вид СПоставщиком; денежные документы не трогаем", async () => {
    const { conn, getCollection } = connWith([
      { Ref_Key: "x", Description: "X", ВидДоговора: "СПокупателем" },
      { Ref_Key: "y", Description: "Y", ВидДоговора: "СПоставщиком" },
    ]);
    expect(
      (await withDefaultContract(conn, ACT, { ...payload, ДоговорКонтрагента_Key: GIVEN })).notes,
    ).toEqual([]);
    const purchase = await withDefaultContract(conn, "Document_ПоступлениеТоваровУслуг", payload);
    expect(purchase.payload["ДоговорКонтрагента_Key"]).toBe("y");
    expect(purchase.notes[0]).toContain("единственный договор с поставщиком");
    const customerReturn = await withDefaultContract(conn, "Document_ВозвратТоваровОтПокупателя", payload);
    const supplierReturn = await withDefaultContract(conn, "Document_ВозвратТоваровПоставщику", payload);
    expect(customerReturn.payload["ДоговорКонтрагента_Key"]).toBe("x");
    expect(supplierReturn.payload["ДоговорКонтрагента_Key"]).toBe("y");
    const calls = getCollection.mock.calls.length;
    expect((await withDefaultContract(conn, "Document_ПриходныйКассовыйОрдер", payload)).notes).toEqual([]);
    expect(getCollection.mock.calls.length).toBe(calls);
  });
});

// FIX5: договоры покупателя A–E (обезличенный случай сквозной проверки), основного нет.
const A = { Ref_Key: "A", Description: "Договор б/н", ВидДоговора: "СПокупателем" };
const B = {
  Ref_Key: "B",
  Description: "Договор на оказание услуг по сопровождению",
  ВидДоговора: "СПокупателем",
};
const C = {
  Ref_Key: "C",
  Description: "Договор на Разработку Программного Обеспечения",
  НомерДоговора: "15/23",
  ВидДоговора: "Прочее",
};
const D = {
  Ref_Key: "D",
  Description:
    "Договор на разработку программного обеспечения (услуга: Разработка программного обеспечения, сумма 500 000 тенге, КНП 853)",
  НомерДоговора: "12/2026",
  ВидДоговора: "СПокупателем",
};
const E = { Ref_Key: "E", Description: "Приобретение одежды", ВидДоговора: "СПокупателем" };
const AE = [A, B, C, D, E];
const refs = (r: ContractTextMatch) =>
  r.status === "many" ? r.rows.map((x) => x.Ref_Key) : r.status === "one" ? [r.row.Ref_Key] : [];

describe("договор по тексту — одна граница (resolveContractText)", () => {
  const BUY = "СПокупателем";

  it("ярусы: реквизиты, полное название, частичные — без повторов", () => {
    const t = contractMatchTiers(AE, "договор на разработку программного обеспечения");
    expect(t.fields).toEqual([]);
    expect(t.name.map((r) => r.Ref_Key)).toEqual(["C"]);
    expect(t.partial.map((r) => r.Ref_Key)).toEqual(["D"]);
    // matchContracts — как раньше: первый непустой ярус.
    expect(
      matchContracts(AE, "договор на разработку программного обеспечения").map((r) => r.Ref_Key),
    ).toEqual(["C"]);
    const both = contractMatchTiers([C, { ...D, НомерДоговора: "15/23" }], "№ 15/23");
    expect(both.fields.map((r) => r.Ref_Key)).toEqual(["C", "D"]);
    expect(both.name).toEqual([]);
    expect(both.partial).toEqual([]);
  });

  it("полное название чужого вида при частичном совпадении подходящего — выбор, подходящие первыми", () => {
    const r = resolveContractText(AE, "договор на разработку программного обеспечения", BUY);
    expect(r.status).toBe("many");
    expect(refs(r)).toEqual(["D", "C"]);
    expect(refs(resolveContractText(AE, "Договор на разработку", BUY))).toEqual(["D", "C"]);
    expect(resolveContractText(AE, "Договор на разработку", BUY).status).toBe("many");
  });

  it("номер — однозначно; единственный чужого вида — с пометкой wrongKind", () => {
    expect(resolveContractText(AE, "№ 12/2026", BUY)).toMatchObject({
      status: "one",
      row: { Ref_Key: "D" },
      exact: true,
      wrongKind: false,
    });
    expect(resolveContractText(AE, "№ 15/23", BUY)).toMatchObject({
      status: "one",
      row: { Ref_Key: "C" },
      wrongKind: true,
    });
  });

  it("полное название подходящего вида — оно, остальные лишь частичные", () => {
    const items = [A, B, { ...C, ВидДоговора: BUY }, D, E];
    expect(resolveContractText(items, "договор на разработку программного обеспечения", BUY)).toMatchObject({
      status: "one",
      row: { Ref_Key: "C" },
      exact: true,
      wrongKind: false,
    });
  });

  it("«б/н» и «Без договора» — только среди договоров подходящего вида", () => {
    const other = [
      { Ref_Key: "T", Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
      { Ref_Key: "N", Description: "Без договора", ВидДоговора: "Прочее" },
    ];
    for (const q of ["б/н", "Без договора", "Договор б/н"])
      expect(resolveContractText(other, q, BUY), q).toEqual({ status: "none" });
    // Подходящий договор без номера — находится, как раньше.
    expect(resolveContractText([...other, A], "Без договора", BUY)).toMatchObject({
      status: "one",
      row: { Ref_Key: "A" },
    });
    // Обычный текст — по всем видам.
    expect(resolveContractText(other, "24-T", BUY)).toMatchObject({ status: "one", wrongKind: true });
  });

  it("срок действия не выбирает: два совпадения, действует одно — всё равно выбор", () => {
    const old = { ...A, Ref_Key: "A0", ДатаОкончанияДействияДоговора: "2025-12-31T00:00:00" };
    expect(resolveContractText([A, old], "б/н", BUY).status).toBe("many");
  });
});

describe("withDefaultContract: договор по тексту и договоры другого вида (FIX5)", () => {
  const payload = { Контрагент_Key: cp, Организация_Key: org };

  it("текст подходит к C (Прочее) и D — ambiguous_reference с обоими, D первым, ничего не подставлено", async () => {
    const e = await withDefaultContract(connWith(AE).conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "Договор на разработку",
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProblemError);
    expect((e as ProblemError).message).toMatch(/Под договор «Договор на разработку» подходит несколько/);
    expect((e as ProblemError).problem).toMatchObject({
      code: "ambiguous_reference",
      param: "ДоговорКонтрагента_Key",
      details: {
        candidates: [
          { id: "D", number: "12/2026", kind: "СПокупателем" },
          { id: "C", number: "15/23", kind: "Прочее" },
        ],
      },
    });
  });

  it("единственное совпадение чужого вида — подставлено с пометкой о виде", async () => {
    const rows = [
      { Ref_Key: "T", Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
      { Ref_Key: "N", Description: "Без договора", ВидДоговора: "Прочее" },
    ];
    const r = await withDefaultContract(connWith(rows).conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "№ 24-T",
    });
    expect(r.payload["ДоговорКонтрагента_Key"]).toBe("T");
    expect(r.notes[0]).toMatch(
      /сопоставлен с «24-T».*Вид договора «Прочее», документу нужен «С покупателем» — проверьте/,
    );
  });

  it("договор не указан, подходящих нет, есть другие (основной — Прочее) — выбор и вариант создать «Договор б/н»", async () => {
    const rows = [
      { Ref_Key: "N", Description: "Без договора", ВидДоговора: "Прочее" },
      { Ref_Key: "T", Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
    ];
    const e = await withDefaultContract(connWith(rows, "T").conn, ACT, payload).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProblemError);
    expect((e as ProblemError).message).toMatch(
      /Договор не указан: договоров с покупателем у контрагента нет, есть другие — не подставляю/,
    );
    expect((e as ProblemError).message).toMatch(/или новый «Договор б\/н» \(С покупателем\)/);
    expect((e as ProblemError).problem).toMatchObject({
      code: "ambiguous_reference",
      status: 422,
      useTool: "write.catalog.create_contract",
      details: {
        candidates: [
          { id: "T", name: "24-T", kind: "Прочее", main: true },
          { id: "N", name: "Без договора", kind: "Прочее" },
        ],
        create: {
          counterpartyRef: cp,
          organization: org,
          kind: "СПокупателем",
          number: "б/н",
          name: "Договор б/н",
        },
      },
    });
    expect((e as ProblemError).problem.details!["candidates"]).toHaveLength(2);
    expect((e as ProblemError).problem.hint).toContain("00000000-0000-0000-0000-000000000000");
    // Документ без договора — только явной пустой ссылкой, как раньше: пометка, posting blocked.
    const empty = await withDefaultContract(connWith(rows, "T").conn, ACT, {
      ...payload,
      ДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
    });
    expect(empty.payload["ДоговорКонтрагента_Key"]).toBe("00000000-0000-0000-0000-000000000000");
    expect(empty.missingContractKind).toBe("СПокупателем");
    expect(empty.notes[0]).toMatch(/Договор пуст.*1С документ не проведёт/);
  });

  it("подходящий один, основной — другого вида: подставлен подходящий", async () => {
    const rows = [
      { Ref_Key: "T", Description: "24-T", ВидДоговора: "Прочее" },
      { Ref_Key: "a", Description: "A", ВидДоговора: "СПокупателем" },
    ];
    const r = await withDefaultContract(connWith(rows, "T").conn, ACT, payload);
    expect(r.payload["ДоговорКонтрагента_Key"]).toBe("a");
    expect(r.notes[0]).toContain("подставлен единственный договор с покупателем");
  });
});

describe("post_document: без договора — понятная ошибка до вызова 1С", () => {
  const ref = "33333333-3333-4333-8333-333333333333";
  const tool = (contract: string, sticks = true) => {
    let posted = false;
    const action = vi.fn(async () => {
      if (sticks) posted = true;
      return { status: 200, body: "" };
    });
    const connection = {
      cfg: { name: "default", writable: true },
      available: async () => new Set([ACT]),
      getMetadata: async () => ({
        entities: new Map([
          ["ChartOfAccounts_Типовой", { properties: [] }],
          [ACT, { properties: [{ name: "Контрагент_Key" }, { name: "ДоговорКонтрагента_Key" }] }],
        ]),
      }),
      client: {
        actionRaw: action,
        getEntity: async () => ({
          Контрагент_Key: cp,
          ДоговорКонтрагента_Key: contract,
          Posted: posted,
          DataVersion: action.mock.calls.length ? "AAAAAAAAAAE=" : "AAAAAAAAAAA=",
        }),
      },
    };
    const t = (
      createServer({ db: () => connection } as never) as unknown as {
        _registeredTools: Record<
          string,
          { handler: (a: Record<string, unknown>, e: unknown) => Promise<CallToolResult> }
        >;
      }
    )._registeredTools["write.document.post_document"]!;
    return {
      action,
      run: (confirm = true) =>
        t.handler({ database: "default", entitySet: ACT, ref, post: true, confirm }, {}),
    };
  };

  it("договор пуст → ошибка с подсказкой, Post не вызывается", async () => {
    const { action, run } = tool("00000000-0000-0000-0000-000000000000");
    const res = await run();
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("не заполнен договор");
    expect(res.structuredContent).toMatchObject({ writeAttempted: false });
    expect((await run(false)).structuredContent).toMatchObject({
      ready: false,
      postingBlocked: "missing_contract",
    });
    expect(action).not.toHaveBeenCalled();
  });

  it("договор заполнен → проводим", async () => {
    const { action, run } = tool("44444444-4444-4444-8444-444444444444");
    const res = await run();
    expect(res.isError).toBeFalsy();
    expect(action).toHaveBeenCalledOnce();
  });

  it("1С ответила 2xx, но Posted=false → ошибка, а не «проведён»", async () => {
    const { action, run } = tool("44444444-4444-4444-8444-444444444444", false);
    const res = await run();
    expect(action).toHaveBeenCalledOnce();
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("НЕ проведён");
  });
});

describe("ошибка значения перечисления — с допустимыми значениями", () => {
  it("дописывает члены перечисления из $metadata", async () => {
    const conn = {
      client: {
        getText: async () =>
          '<EnumType Name="ВидыОперацийПКО"><Member Name="ОплатаПокупателя"/><Member Name="ПрочийПриход"/></EnumType>',
      },
    } as never;
    const e = new ODataError({
      kind: "bad_request",
      message: "Перечисление 'ВидыОперацийПКО' не содержит элемент 'ПоступлениеОплатыОтПокупателя'.",
    });
    const r = (await withEnumValues(conn, e)) as ODataError;
    expect(r.message).toContain("Допустимые значения ВидыОперацийПКО: ОплатаПокупателя, ПрочийПриход.");
    expect(r.kind).toBe("bad_request");
    expect(await withEnumValues(conn, new Error("другое"))).toBeInstanceOf(Error);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { describe, expect, it, vi } from "vitest";
import { exchangeVerdict } from "../src/tools/esf-write.js";
import { fake1C, id, ORG, BUYER, type Row } from "./support/fake-1c.js";
import { ODataError } from "../src/odata/errors.js";

/**
 * write.esf.link_invoice и write.avr.set_basis: проверки допустимости, предпросмотр «было → станет»,
 * запись только перечисленных полей и защита обмена с ИС. 1С — fake1C (PATCH применяется к store).
 */

const OTHER_ORG = id(90);
const OTHER_CP = id(91);
const ESF = id(301);
const INV = id(302);
const INV2 = id(303);
const ESF2 = id(304);
const CTR = id(310);
const CTR_OTHER = id(311);
const AVR = id(401);
const AVR2 = id(402);
const BASIS = id(403);
const BASIS2 = id(404);

const T_INV = "StandardODATA.Document_СчетФактураПолученный";
const T_BASIS = "StandardODATA.Document_ПоступлениеТоваровУслуг";
const EMPTY = "00000000-0000-0000-0000-000000000000";

const esfRow = (o: Row = {}): Row => ({
  Ref_Key: ESF,
  Number: "00000005029",
  Date: "2026-10-13T00:00:00",
  DeletionMark: false,
  Posted: false,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  Направление: "Входящий",
  Статус: "Доставленный",
  Состояние: "ПринятОтПоставщика",
  РегистрационныйНомер: "ESF-1-20261013-1",
  СуммаДокумента: 613500,
  ДатаОборота: "2026-10-13T00:00:00",
  СчетФактура: "",
  СчетФактура_Type: "StandardODATA.Undefined",
  ДоговорПоставки_Key: EMPTY,
  ДоговорПоставкиНомер: "",
  ДоговорПоставкиДата: "0001-01-01T00:00:00",
  ...o,
});
const invRow = (o: Row = {}): Row => ({
  Ref_Key: INV,
  Number: "00000000259",
  Date: "2026-10-13T00:00:00",
  DeletionMark: false,
  Posted: true,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CTR,
  СуммаДокумента: 613500,
  ДатаСовершенияОборотаПоРеализации: "2026-10-13T00:00:00",
  ...o,
});
const contract = (ref: string, owner: string, o: Row = {}): Row => ({
  Ref_Key: ref,
  Description: "Договор № 186/2026 от 29.09.2026",
  Owner_Key: owner,
  Организация_Key: ORG,
  DeletionMark: false,
  НомерДоговора: "186/2026",
  ДатаДоговора: "2026-09-29T00:00:00",
  ...o,
});
const avrRow = (o: Row = {}): Row => ({
  Ref_Key: AVR,
  Number: "00000000898",
  Date: "2026-10-14T00:00:00",
  DeletionMark: false,
  Posted: false,
  Организация_Key: ORG,
  Контрагент: BUYER,
  Контрагент_Type: "StandardODATA.Catalog_Контрагенты",
  Направление: "Входящий",
  Статус: "Подтвержденный",
  Состояние: "ПодтвержденПолучателем",
  РегистрационныйНомер: "AVR-1",
  БезДоговора: true,
  Договор_Key: EMPTY,
  НомерДоговора: "",
  ДатаДоговора: "0001-01-01T00:00:00",
  ДокументОснование: "",
  ДокументОснование_Type: "StandardODATA.Undefined",
  ДатаВыполненияРабот: "2026-10-12T00:00:00",
  ИтогоСтоимостьСУчетомКосвенныхНалогов: 500000,
  ИтогоСтоимостьБезУчетаКосвенныхНалогов: 446428.57,
  ...o,
});
const basisRow = (o: Row = {}): Row => ({
  Ref_Key: BASIS,
  Number: "00000000012",
  Date: "2026-10-12T00:00:00",
  DeletionMark: false,
  Posted: true,
  Организация_Key: ORG,
  Контрагент_Key: BUYER,
  ДоговорКонтрагента_Key: CTR,
  СуммаДокумента: 500000,
  ...o,
});

const make = (extra: Record<string, Row[]> = {}) =>
  fake1C({
    store: {
      Document_ЭСФ: [esfRow()],
      Document_СчетФактураПолученный: [invRow()],
      Document_СчетФактураВыданный: [],
      Catalog_ДоговорыКонтрагентов: [contract(CTR, BUYER), contract(CTR_OTHER, OTHER_CP)],
      InformationRegister_АктуальныеЭСФ: [],
      InformationRegister_ИсторияЭСФ: [],
      InformationRegister_ОчередьОтправкиЭСФ: [],
      InformationRegister_АктуальныеЭСФПоПервичнымДокументам: [],
      Document_ЭлектронныйАктВыполненныхРабот: [avrRow()],
      InformationRegister_АктуальныеЭАВР: [],
      Document_ПоступлениеТоваровУслуг: [basisRow()],
      Document_РеализацияТоваровУслуг: [],
      ...extra,
    },
  });

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");
const link = async (f: ReturnType<typeof make>, args: Row = {}) => {
  const input = { esfRef: ESF, invoiceRef: INV, ...args };
  if (args.repost && args.confirm) {
    const preview = await f.call("write.esf.link_invoice", { ...input, confirm: false });
    return f.call("write.esf.link_invoice", {
      ...input,
      operationId: preview.structuredContent?.operationId,
    });
  }
  return f.call("write.esf.link_invoice", input);
};
const setBasis = (f: ReturnType<typeof make>, args: Row = {}) =>
  f.call("write.avr.set_basis", { avrRef: AVR, basisRef: BASIS, ...args });

describe("Отбор занятых ссылок при большой истории ЭСФ и ЭАВР", () => {
  const act = "Document_ЭлектронныйАктВыполненныхРабот";
  const esf = "Document_ЭСФ";
  const activeAct = "InformationRegister_АктуальныеЭАВР";
  const activeEsf = "InformationRegister_АктуальныеЭСФ";
  const primary = "InformationRegister_АктуальныеЭСФПоПервичнымДокументам";
  const linked = (set: string, ref: string, occupied: boolean): Row => {
    const basis = occupied ? BASIS : BASIS2;
    const invoice = occupied ? INV : INV2;
    const other = { Ref_Key: ref, Date: "2025-01-05T00:00:00" };
    if (set === act) return avrRow({ ...other, ДокументОснование: basis, ДокументОснование_Type: T_BASIS });
    if (set === esf) return esfRow({ ...other, СчетФактура: invoice, СчетФактура_Type: T_INV });
    if (set === activeAct)
      return { ЭАВР_Key: ref, ПервичныеДокументыЭАВР: basis, ПервичныеДокументыЭАВР_Type: T_BASIS };
    return { ЭСФ_Key: ref, СчетФактура: invoice, ...(set === primary ? {} : { СчетФактура_Type: T_INV }) };
  };
  function fill(f: ReturnType<typeof make>, set: string) {
    for (let i = 0; i < 1001; i++) f.store[set]!.push(linked(set, id(3000 + i), false));
  }

  it.each(["акт", "ЭСФ", "проведённый ЭСФ", "черновик с repost"])(
    "%s можно привязать при 1001 посторонней ссылке в каждом наборе",
    async (mode) => {
      const f = make();
      f.conn.behavior.legacyEditConfirm = false;
      const avr = mode === "акт";
      const posted = mode === "проведённый ЭСФ";
      const row = f.store[avr ? act : esf]![0]!;
      Object.assign(row, { Posted: posted, DataVersion: "AAAAAAAAAAA=" });
      for (const set of avr ? [act, activeAct] : [esf, activeEsf, primary]) fill(f, set);
      const tool = avr ? "write.avr.set_basis" : "write.esf.link_invoice";
      const args = avr
        ? { avrRef: AVR, basisRef: BASIS, contractFromBasis: true }
        : { esfRef: ESF, invoiceRef: INV, contractFromInvoice: true, repost: mode !== "ЭСФ" };
      const preview = await f.call(tool, args);
      expect(preview.isError, text(preview)).toBeFalsy();
      const operationId = preview.structuredContent?.operationId;
      const button = { ...args, confirm: true, operationId };
      const result = await f.call(tool, button);
      expect(result.structuredContent?.verified, text(result)).toBe(true);
      expect((await f.call("write.operation.status", { operationId })).structuredContent?.status).toBe(
        "succeeded",
      );
      expect((await f.call(tool, button)).structuredContent?.replayed).toBe(true);
      expect(f.patches).toHaveLength(1);
      expect(f.actions).toHaveLength(posted ? 2 : 0);
      expect(row.Posted).toBe(posted);
      expect(row[avr ? "Договор_Key" : "ДоговорПоставки_Key"]).toBe(CTR);
    },
  );

  it.each([act, esf, activeAct, activeEsf, primary])(
    "дубль в %s за первой тысячей и в другом году останавливает подтверждение",
    async (set) => {
      const f = make();
      const run = set === act || set === activeAct ? setBasis : link;
      const preview = await run(f);
      expect(preview.isError, text(preview)).toBeFalsy();
      fill(f, set);
      f.store[set]!.push(linked(set, id(5000), true));
      const result = await run(f, { confirm: true, operationId: preview.structuredContent?.operationId });
      expect(result.isError).toBe(true);
      expect(f.actions).toHaveLength(0);
      expect(f.patches).toHaveLength(0);
      expect(text(await run(f))).toContain("Дубль не создаём");
    },
  );

  it.each([act, esf])("подбор по %s учитывает ссылку за пределами периода", async (set) => {
    const f = make();
    const avr = set === act;
    const name = avr ? "read.esf.find_avr_basis" : "read.esf.find_esf_invoice";
    fill(f, set);
    const args = avr ? { avrRef: AVR } : { esfRef: ESF };
    const free = await f.call(name, args);
    expect(free.structuredContent?.summary, text(free)).toMatchObject({ unique: 1 });
    f.store[set]!.push(linked(set, id(5000), true));
    const taken = await f.call(name, args);
    expect(taken.structuredContent?.summary, text(taken)).toMatchObject({ none: 1 });
  });
});

it.each(["Document_ЭСФ", "InformationRegister_АктуальныеЭСФ"])(
  "не продолжает привязку при обрезанной проверке дублей в %s",
  async (set) => {
    const f = make();
    const preview = await link(f);
    const operationId = preview.structuredContent?.operationId;
    expect(operationId).toBeTruthy();
    f.conn.behavior.maxRows = 1;
    for (const ref of [ESF2, id(306)])
      f.store[set]!.push(esfRow({ Ref_Key: ref, ЭСФ_Key: ref, СчетФактура: INV, СчетФактура_Type: T_INV }));
    const result = await link(f, { confirm: true, operationId });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Проверка дублей неполная");
    expect(f.actions).toHaveLength(0);
    expect(f.patches).toHaveLength(0);
  },
);

describe.each(["write.avr.set_basis", "write.esf.link_invoice"])("%s без перепроведения", (name) => {
  const avr = name === "write.avr.set_basis";
  const args = avr
    ? { avrRef: AVR, basisRef: BASIS, contractFromBasis: true }
    : { esfRef: ESF, invoiceRef: INV, contractFromInvoice: true, repost: false };
  const target = avr ? "Document_ЭлектронныйАктВыполненныхРабот" : "Document_ЭСФ";
  const source = avr ? "Document_ПоступлениеТоваровУслуг" : "Document_СчетФактураПолученный";
  it("MCP SDK подтверждает сохранённый договор и возвращает квитанцию повтора", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createServer } = await import("../src/mcp/server.js");
    const f = make();
    f.conn.behavior.legacyEditConfirm = false;
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1" });
    const server = createServer({
      db: () => f.conn,
      defaultName: "default",
      databases: () => [{ name: "default", isDefault: true }],
    } as never);
    await server.connect(s);
    await client.connect(c);
    try {
      const pre = await client.callTool({ name, arguments: args });
      const operationId = (pre.structuredContent as Row).operationId;
      expect(operationId).toBeTruthy();
      const confirm = () => client.callTool({ name, arguments: { ...args, confirm: true, operationId } });
      expect((await confirm()).structuredContent).toMatchObject({ verified: true, operationId });
      expect((await confirm()).structuredContent).toMatchObject({
        updated: true,
        replayed: true,
        operationId,
      });
      expect(f.patches).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it.each(["missing ID", "source version", "source contract", "target version", "same", "final read"])(
    "проверяет показанную привязку %s",
    async (mode) => {
      const f = make();
      f.conn.behavior.legacyEditConfirm = false;
      const pre = await f.call(name, args);
      expect(pre.isError, text(pre)).toBeFalsy();
      const operationId = pre.structuredContent!.operationId;
      expect(operationId).toBeTruthy();
      expect(pre.structuredContent?.fields).toMatchObject({
        [avr ? "Договор_Key" : "ДоговорПоставки_Key"]: CTR,
      });
      const doc = f.store[target]![0]!;
      if (mode === "source version") f.store[source]![0]!.DataVersion = "AAAAAAAAAAE=";
      if (mode === "target version") doc.DataVersion = "AAAAAAAAAAE=";
      if (mode === "source contract") {
        const next = id(790);
        f.store.Catalog_ДоговорыКонтрагентов!.push(contract(next, BUYER));
        f.store[source]![0]!.ДоговорКонтрагента_Key = next;
      }
      const field = avr ? "ДокументОснование" : "СчетФактура";
      if (mode === "final read") {
        const request = vi.mocked(f.conn.client.request);
        const send = request.getMockImplementation()!;
        request.mockImplementation(async (...args) => {
          const response = await send(...args);
          if (args[1] === "PATCH") {
            const short = structuredClone(response);
            doc[field] = "";
            return short;
          }
          return response;
        });
      }
      const click = () =>
        f.call(name, { ...args, confirm: true, ...(mode === "missing ID" ? {} : { operationId }) });
      const result = await click();
      if (mode === "same") {
        expect(result.structuredContent?.verified, text(result)).toBe(true);
        expect((await click()).structuredContent).toMatchObject({
          replayed: true,
          updated: true,
          operationId,
        });
      } else {
        expect(result.isError).toBe(true);
        if (mode === "final read") {
          for (const r of [result, await f.call("write.operation.status", { operationId }), await click()]) {
            expect(r.isError).toBe(true);
            expect(r.structuredContent).toMatchObject({
              incomplete: true,
              verified: false,
              differingFields: [field],
              notVerified: [field],
            });
          }
        }
      }
      expect(f.patches).toHaveLength(mode === "same" || mode === "final read" ? 1 : 0);
      expect(f.actions).toHaveLength(0);
    },
  );
});

describe("exchangeVerdict", () => {
  const base = {
    direction: "Входящий",
    status: "Доставленный",
    state: "ПринятОтПоставщика",
    registrationNumber: "R",
    historyCount: 1,
    queued: false,
    actualState: "ПринятОтПоставщика",
  };
  it("входящий принятый от поставщика — можно, с пояснением", () => {
    const v = exchangeVerdict(base, "ЭСФ");
    expect(v.refuse).toBeUndefined();
    expect(v.warnings.join(" ")).toMatch(/входящий/);
  });
  it("исходящий с рег. номером/историей — отказ «уже отправлен»", () => {
    expect(exchangeVerdict({ ...base, direction: "Исходящий" }, "ЭСФ").refuse).toMatch(
      /уже отправлен\/принят/,
    );
    expect(
      exchangeVerdict(
        { ...base, direction: "Исходящий", registrationNumber: "", historyCount: 0, actualState: "" },
        "ЭСФ",
      ).refuse,
    ).toBeUndefined();
  });
  it("очередь отправки и отозванный — отказ", () => {
    expect(exchangeVerdict({ ...base, queued: true }, "ЭСФ").refuse).toMatch(/очереди отправки/);
    expect(exchangeVerdict({ ...base, status: "Отозванный", state: "Отозван" }, "ЭСФ").refuse).toMatch(
      /отозван/,
    );
  });
});

describe("write.esf.link_invoice", () => {
  it("предпросмотр: «было → станет», в 1С ничего не пишется", async () => {
    const f = make();
    const r = await link(f, { contractRef: CTR });
    expect(r.isError).toBeFalsy();
    const d = r.structuredContent as Record<string, any>;
    expect(d["dryRun"]).toBe(true);
    expect(d["fields"]).toEqual({ СчетФактура: INV, СчетФактура_Type: T_INV, ДоговорПоставки_Key: CTR });
    const ch = d["changes"] as Array<Record<string, any>>;
    expect(ch.find((c) => c["field"] === "СчетФактура")).toMatchObject({ was: "", will: INV });
    expect(ch.find((c) => c["field"] === "СчетФактура")!["willText"]).toMatch(/№ 259 от 2026-10-13/);
    expect(ch.find((c) => c["field"] === "ДоговорПоставки_Key")).toMatchObject({ was: EMPTY, will: CTR });
    expect(d["checks"].join(" ")).toMatch(/контрагент совпадает/);
    expect(f.patches).toHaveLength(0);
  });

  it("confirm=true: пишутся только перечисленные поля, результат проверяется перечитыванием", async () => {
    const f = make();
    const r = await link(f, { contractRef: CTR, confirm: true });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as Row)["verified"]).toBe(true);
    expect(f.patches).toHaveLength(1);
    expect(Object.keys(f.patches[0]!.body).sort()).toEqual(
      ["ДоговорПоставки_Key", "СчетФактура", "СчетФактура_Type"].sort(),
    );
    const esf = f.store["Document_ЭСФ"]![0]!;
    expect(esf["СчетФактура"]).toBe(INV);
    expect(esf["Number"]).toBe("00000005029");
    expect(esf["СуммаДокумента"]).toBe(613500);
    expect(esf["Статус"]).toBe("Доставленный");
  });

  it("не пишет без writable базы (защита клиента)", async () => {
    const f = fake1C({ writable: false, store: make().store });
    const r = await link(f, { confirm: true });
    expect(r.isError).toBe(true);
    expect(f.patches).toHaveLength(0);
  });

  it("поля, которые уже совпадают, в запись не попадают", async () => {
    const f = make();
    f.store["Document_ЭСФ"]![0]!["ДоговорПоставки_Key"] = CTR;
    const d = (await link(f, { contractRef: CTR })).structuredContent as Record<string, any>;
    expect(Object.keys(d["fields"])).toEqual(["СчетФактура", "СчетФактура_Type"]);
  });

  it("goods: пустые строки «Товары» ЭСФ сопоставляются с номенклатурой; другая номенклатура — отказ", async () => {
    const NOM = id(320);
    const NOM_OLD = id(321);
    const goodsRow = (n: number, o: Row = {}): Row => ({
      LineNumber: n,
      ТоварНаименование: `Услуга ${n}`,
      Товар: "",
      Товар_Type: "StandardODATA.Undefined",
      Сумма: 100,
      ...o,
    });
    const nomenclature = [
      { Ref_Key: NOM, Description: "Сопровождение ПО Ноябрь 2026", DeletionMark: false },
      { Ref_Key: NOM_OLD, Description: "Сопровождение ПО Октябрь 2026", DeletionMark: false },
    ];
    const f = make({ Catalog_Номенклатура: nomenclature });
    f.store["Document_ЭСФ"]![0]!["Товары"] = [goodsRow(1), goodsRow(2)];
    const preview = await link(f, { goods: [{ line: 1, nomenclatureRef: NOM }] });
    expect(preview.isError).toBeFalsy();
    const d = preview.structuredContent as Record<string, any>;
    expect(d["fields"]["Товары"][0]).toMatchObject({
      LineNumber: 1,
      Товар: NOM,
      Товар_Type: "StandardODATA.Catalog_Номенклатура",
    });
    expect(d["fields"]["Товары"][1]).toMatchObject({ LineNumber: 2, Товар: "" });
    expect(text(preview)).toMatch(/Сопровождение ПО Ноябрь 2026/);
    expect(f.patches).toHaveLength(0);

    const done = await link(f, { goods: [{ line: 1, nomenclatureRef: NOM }], confirm: true });
    expect(done.isError).toBeFalsy();
    expect(f.store["Document_ЭСФ"]![0]!["Товары"]).toMatchObject([{ Товар: NOM }, { Товар: "" }]);

    // строка уже сопоставлена бухгалтером с другой номенклатурой — не перетираем
    const g = make({ Catalog_Номенклатура: nomenclature });
    g.store["Document_ЭСФ"]![0]!["Товары"] = [
      goodsRow(1, { Товар: NOM_OLD, Товар_Type: "StandardODATA.Catalog_Номенклатура" }),
    ];
    const refused = await link(g, { goods: [{ line: 1, nomenclatureRef: NOM }] });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/уже сопоставлена с другой номенклатурой/);
    const missing = await link(g, { goods: [{ line: 5, nomenclatureRef: NOM }] });
    expect(text(missing)).toMatch(/нет строки 5/);
  });

  it("contractFromInvoice берёт договор из счёта-фактуры", async () => {
    const d = (await link(make(), { contractFromInvoice: true })).structuredContent as Record<string, any>;
    expect(d["fields"]["ДоговорПоставки_Key"]).toBe(CTR);
  });

  it("отказы: проведён, помечен, организация, контрагент", async () => {
    for (const [patch, re] of [
      [{ Posted: true }, /проведён/],
      [{ DeletionMark: true }, /помечен на удаление/],
    ] as const) {
      const f = make();
      Object.assign(f.store["Document_ЭСФ"]![0]!, patch);
      expect(text(await link(f))).toMatch(re);
    }
    const o = make();
    o.store["Document_СчетФактураПолученный"]![0]!["Организация_Key"] = OTHER_ORG;
    expect(text(await link(o))).toMatch(/Организация счёта-фактуры не совпадает/);
    const c = make();
    c.store["Document_СчетФактураПолученный"]![0]!["Контрагент_Key"] = OTHER_CP;
    expect(text(await link(c))).toMatch(/Контрагент счёта-фактуры не совпадает/);
  });

  it("проведённый ЭСФ с repost=true: предпросмотр шагов, в 1С ничего не пишется", async () => {
    const f = make();
    f.store["Document_ЭСФ"]![0]!["Posted"] = true;
    const r = await link(f, { repost: true });
    expect(r.isError, text(r)).toBeFalsy();
    const d = r.structuredContent as Record<string, any>;
    expect(d).toMatchObject({ dryRun: true, repost: true });
    expect(d["steps"]).toHaveLength(3);
    expect(d["steps"][0]).toMatch(/Unpost/);
    expect(d["steps"][2]).toMatch(/Post/);
    expect(f.patches).toHaveLength(0);
    expect(f.actions).toHaveLength(0);
  });

  it.each([true, false])(
    "старое подтверждение связи ЭСФ с перепроведением разрешено = %s",
    async (enabled) => {
      const f = make();
      f.conn.behavior.legacyEditConfirm = enabled;
      f.store["Document_ЭСФ"]![0]!.Posted = true;
      const result = await f.call("write.esf.link_invoice", {
        esfRef: ESF,
        invoiceRef: INV,
        repost: true,
        confirm: true,
      });
      if (enabled) {
        expect(result.isError, text(result)).toBeFalsy();
        expect(result.structuredContent?.outcome).toBe("applied");
        expect(result.structuredContent?.writeChecks).toHaveLength(3);
      } else expect(result.isError).toBe(true);
      expect(f.patches).toHaveLength(enabled ? 1 : 0);
      expect(f.actions).toHaveLength(enabled ? 2 : 0);
    },
  );

  it.each([
    ["Unpost", "СуммаДокумента"],
    ["Unpost", "Контрагент_Key"],
    ["PATCH", "Контрагент_Key"],
    ["PATCH", "СуммаДокумента"],
    ["Post", "СчетФактура"],
    ["lost Post", "СчетФактура"],
    ["late Post", "СчетФактура"],
  ] as const)("сохраняет расхождение на шаге %s в поле %s", async (step, field) => {
    const doc = esfRow({ Posted: true, DataVersion: "AAAAAAAAAAA=" });
    const f = make({ Document_ЭСФ: [doc] });
    f.conn.behavior.legacyEditConfirm = false;
    const params = { esfRef: ESF, invoiceRef: INV, repost: true };
    const name = "write.esf.link_invoice";
    const operationId = (await f.call(name, params)).structuredContent!.operationId;
    const confirm = () => f.call(name, { ...params, confirm: true, operationId });
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    let offline = false;
    request.mockImplementation(async (...args) => {
      if (offline) throw new ODataError({ kind: "timeout", message: "offline" });
      const response = await send(...args);
      const action = step.split(" ").at(-1);
      if (
        (args[1] === "POST" && args[0].includes("/" + action + "?")) ||
        (args[1] === "PATCH" && step === "PATCH")
      ) {
        doc[field] = field === "СуммаДокумента" ? 250 : field === "СчетФактура" ? "" : OTHER_CP;
        if (step !== action) {
          offline = step === "late Post";
          throw new ODataError({ kind: "timeout", message: "lost" });
        }
        if (action === "PATCH") return { ...doc };
      }
      return response;
    });
    const result = await confirm();
    expect(result.isError).toBe(true);
    offline = false;
    const status = await f.call("write.operation.status", { operationId });
    const replay = await confirm();
    const posted = step.endsWith("Post");
    for (const response of step === "late Post" ? [status, replay] : [result, status, replay]) {
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        posted,
        incomplete: true,
        verified: false,
        unknown: true,
        savedRef: ESF,
      });
      expect(response.structuredContent?.differingFields).toContain(field);
      expect(response.structuredContent?.notVerified).toContain(field);
    }
    expect(f.patches).toHaveLength(step === "Unpost" ? 0 : 1);
    expect(f.actions).toHaveLength(posted ? 2 : 1);
  });

  it.each([true, false])(
    "замена связи на другую СФ того же вида записывается вместе с типом ссылки (проведён: %s)",
    async (posted) => {
      const f = make({ Document_СчетФактураПолученный: [invRow(), invRow({ Ref_Key: INV2 })] });
      Object.assign(f.store["Document_ЭСФ"]![0]!, {
        Posted: posted,
        СчетФактура: INV2,
        СчетФактура_Type: T_INV,
      });
      const r = await link(f, { replaceExisting: true, confirm: true, ...(posted ? { repost: true } : {}) });
      expect(r.isError, text(r)).toBeFalsy();
      expect(f.patches[0]!.body).toMatchObject({ СчетФактура: INV, СчетФактура_Type: T_INV });
      expect(f.store["Document_ЭСФ"]![0]).toMatchObject({ Posted: posted, СчетФактура: INV });
      // В «было → станет» прежний тип не показываем: для бухгалтера изменилась только счёт-фактура.
      expect(
        (r.structuredContent?.["changes"] as Array<{ field: string }> | undefined)?.map((c) => c.field) ?? [],
      ).not.toContain("СчетФактура_Type");
    },
  );

  it("repost=true, confirm: отмена проведения → запись связи → проведение, проверено перечитыванием", async () => {
    const f = make();
    f.store["Document_ЭСФ"]![0]!["Posted"] = true;
    const r = await link(f, { repost: true, confirm: true });
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ updated: true, repost: true, verified: true });
    expect(f.actions).toEqual(["Document_ЭСФ/Unpost", "Document_ЭСФ/Post"]);
    expect(f.patches).toHaveLength(1);
    const esf = f.store["Document_ЭСФ"]![0]!;
    expect(esf["Posted"]).toBe(true);
    expect(esf["СчетФактура"]).toBe(INV);
  });

  it("repost=true: 1С не провела заново — ошибка «ЭСФ НЕ проведён»; отказ PATCH возвращает прежнее проведение", async () => {
    const f = make();
    f.store["Document_ЭСФ"]![0]!["Posted"] = true;
    f.failOn((set) =>
      set === "Document_ЭСФ/Post"
        ? new ODataError({ kind: "bad_request", status: 400, message: "Ошибка проведения" })
        : undefined,
    );
    const r = await link(f, { repost: true, confirm: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/НЕ проведён заново.*Ошибка проведения/s);
    expect(f.store["Document_ЭСФ"]![0]!["Posted"]).toBe(false);

    const g = make();
    g.store["Document_ЭСФ"]![0]!["Posted"] = true;
    g.conn.client.patch = (async () => {
      throw new ODataError({ kind: "bad_request", status: 400, message: "Поле не найдено" });
    }) as typeof g.conn.client.patch;
    const r2 = await link(g, { repost: true, confirm: true });
    expect(r2.isError).toBe(true);
    expect(text(r2)).toMatch(/Поле не найдено.*проведение документа восстановлено/s);
    expect(r2.structuredContent?.["incomplete"]).toBeUndefined();
    expect(g.store["Document_ЭСФ"]![0]!["Posted"]).toBe(true);
    expect(g.actions).toEqual(["Document_ЭСФ/Unpost", "Document_ЭСФ/Post"]);
  });

  it.each([
    ["конфликт версий", { kind: "bad_request", status: 412, message: "Объект изменён" }],
    ["таймаут", { kind: "timeout", message: "Нет ответа" }],
    ["обратное проведение отклонено", { kind: "bad_request", status: 400, message: "Поле не найдено" }],
  ] as const)(
    "repost=true, %s: проведение вслепую не возвращается, результат частичный",
    async (why, error) => {
      const g = make();
      g.store["Document_ЭСФ"]![0]!["Posted"] = true;
      g.conn.client.patch = (async () => {
        throw new ODataError({ ...error });
      }) as typeof g.conn.client.patch;
      if (why.startsWith("обратное"))
        g.failOn((set) =>
          set === "Document_ЭСФ/Post"
            ? new ODataError({ kind: "bad_request", status: 400, message: "Ошибка проведения" })
            : undefined,
        );
      const r = await link(g, { repost: true, confirm: true });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ incomplete: true, posted: false, savedRef: ESF });
      expect(g.store["Document_ЭСФ"]![0]!["Posted"]).toBe(false);
      expect(g.actions).toEqual(["Document_ЭСФ/Unpost"]);
    },
  );

  it("отказ: исходящий ЭСФ уже отправлен в ИС (рег. номер, история)", async () => {
    const f = make({ Document_СчетФактураВыданный: [invRow()] });
    Object.assign(f.store["Document_ЭСФ"]![0]!, {
      Направление: "Исходящий",
      Состояние: "ДоставленПолучателю",
    });
    f.store["InformationRegister_ИсторияЭСФ"]!.push({
      ЭСФ_Key: ESF,
      НомерЗаписи: "0",
      Состояние: "ДоставленПолучателю",
    });
    const t = text(await link(f));
    expect(t).toMatch(/уже отправлен\/принят в ИС/);
    expect(f.patches).toHaveLength(0);
  });

  it("отказ: ЭСФ в очереди отправки; отозванный", async () => {
    const q = make();
    q.store["InformationRegister_ОчередьОтправкиЭСФ"]!.push({ ЭСФ_Key: ESF });
    expect(text(await link(q))).toMatch(/очереди отправки/);
    const w = make();
    Object.assign(w.store["Document_ЭСФ"]![0]!, { Статус: "Отозванный", Состояние: "Отозван" });
    expect(text(await link(w))).toMatch(/отозван/);
  });

  it("отказ: счёт-фактура уже привязана к другому ЭСФ (документ и регистр) — дубль не создаём", async () => {
    const f = make();
    f.store["Document_ЭСФ"]!.push(
      esfRow({ Ref_Key: ESF2, Number: "7", СчетФактура: INV, СчетФактура_Type: T_INV }),
    );
    expect(text(await link(f))).toMatch(/уже привязана к другому ЭСФ: ЭСФ № 7/);
    const r = make();
    r.store["InformationRegister_АктуальныеЭСФ"]!.push({
      СчетФактура: INV,
      СчетФактура_Type: T_INV,
      ЭСФ_Key: ESF2,
      Состояние: "ПринятОтПоставщика",
    });
    expect(text(await link(r))).toMatch(/регистр АктуальныеЭСФ/);
    const p = make();
    p.store["InformationRegister_АктуальныеЭСФПоПервичнымДокументам"]!.push({
      ЭСФ_Key: ESF2,
      СчетФактура: INV,
    });
    expect(text(await link(p))).toMatch(/по первичным документам/);
  });

  it("уже привязана эта же СФ — менять нечего; другая СФ — отказ, с replaceExisting — план", async () => {
    const f = make({ Document_СчетФактураПолученный: [invRow(), invRow({ Ref_Key: INV2, Number: "260" })] });
    Object.assign(f.store["Document_ЭСФ"]![0]!, { СчетФактура: INV, СчетФактура_Type: T_INV });
    expect(text(await link(f))).toMatch(/уже привязана к ЭСФ/);
    const t = text(await link(f, { invoiceRef: INV2 }));
    expect(t).toMatch(/уже привязана другая счёт-фактура/);
    const r = await link(f, { invoiceRef: INV2, replaceExisting: true });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as Row)["dryRun"]).toBe(true);
  });

  it("договор чужого контрагента — отказ; организация договора — предупреждение", async () => {
    expect(text(await link(make(), { contractRef: CTR_OTHER }))).toMatch(/принадлежит другому контрагенту/);
    const f = make();
    f.store["Catalog_ДоговорыКонтрагентов"]![0]!["Организация_Key"] = OTHER_ORG;
    const d = (await link(f, { contractRef: CTR })).structuredContent as Record<string, any>;
    expect(d["warnings"].join(" ")).toMatch(/Организация в договоре/);
  });

  it("расхождение суммы и даты — предупреждения, не отказ", async () => {
    const f = make();
    Object.assign(f.store["Document_СчетФактураПолученный"]![0]!, {
      СуммаДокумента: 600000,
      Date: "2026-05-01T00:00:00",
      ДатаСовершенияОборотаПоРеализации: "2026-05-01T00:00:00",
    });
    const d = (await link(f)).structuredContent as Record<string, any>;
    expect(d["warnings"].join(" ")).toMatch(/Сумма счёта-фактуры .* не равна сумме ЭСФ/);
    expect(d["warnings"].join(" ")).toMatch(/Даты расходятся/);
  });

  it("регистр недоступен (401) — предупреждение, а не молчаливый пропуск", async () => {
    const f = make();
    f.failGetOn((p) =>
      p.includes("InformationRegister_АктуальныеЭСФПоПервичнымДокументам")
        ? new ODataError({ kind: "auth", status: 401, message: "нет прав" })
        : undefined,
    );
    const d = (await link(f)).structuredContent as Record<string, any>;
    expect(d["warnings"].join(" ")).toMatch(
      /Не удалось проверить регистр «АктуальныеЭСФПоПервичнымДокументам»/,
    );
  });

  it("несуществующие ЭСФ и счёт-фактура — понятная ошибка", async () => {
    expect(text(await link(make(), { esfRef: id(999) }))).toMatch(/ЭСФ .* не найден/);
    expect(text(await link(make(), { invoiceRef: id(998) }))).toMatch(/Счёт-фактура .* не найден/);
  });
});

describe("write.avr.set_basis", () => {
  it("предпросмотр: основание + договор, БезДоговора → false", async () => {
    const f = make();
    const r = await setBasis(f, { contractRef: CTR });
    expect(r.isError).toBeFalsy();
    const d = r.structuredContent as Record<string, any>;
    expect(d["fields"]).toEqual({
      ДокументОснование: BASIS,
      ДокументОснование_Type: T_BASIS,
      Договор_Key: CTR,
      БезДоговора: false,
    });
    expect(d["changes"].find((c: Row) => c["field"] === "БезДоговора")).toMatchObject({
      was: true,
      will: false,
    });
    expect(f.patches).toHaveLength(0);
  });

  it("confirm=true: только перечисленные поля; реквизиты ИС не меняются", async () => {
    const f = make();
    const r = await setBasis(f, { contractFromBasis: true, confirm: true });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as Row)["verified"]).toBe(true);
    const avr = f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!;
    expect(avr["ДокументОснование"]).toBe(BASIS);
    expect(avr["Договор_Key"]).toBe(CTR);
    expect(avr["РегистрационныйНомер"]).toBe("AVR-1");
    expect(avr["Статус"]).toBe("Подтвержденный");
    expect(Object.keys(f.patches[0]!.body).sort()).toEqual(
      ["БезДоговора", "ДокументОснование", "ДокументОснование_Type", "Договор_Key"].sort(),
    );
  });

  it("withoutContract ставит «Без договора», договор взаимоисключающий", async () => {
    const f = make();
    f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!["БезДоговора"] = false;
    f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!["Договор_Key"] = CTR;
    const d = (await setBasis(f, { withoutContract: true })).structuredContent as Record<string, any>;
    expect(d["fields"]["БезДоговора"]).toBe(true);
    expect(d["fields"]["Договор_Key"]).toBe(EMPTY);
    expect(text(await setBasis(f, { withoutContract: true, contractRef: CTR }))).toMatch(/что-то одно/);
  });

  it("отказы: организация, контрагент, нет контрагента ЭАВР, основание помечено", async () => {
    const o = make();
    o.store["Document_ПоступлениеТоваровУслуг"]![0]!["Организация_Key"] = OTHER_ORG;
    expect(text(await setBasis(o))).toMatch(/Организация основания не совпадает/);
    const c = make();
    c.store["Document_ПоступлениеТоваровУслуг"]![0]!["Контрагент_Key"] = OTHER_CP;
    expect(text(await setBasis(c))).toMatch(/Контрагент основания не совпадает/);
    const n = make();
    Object.assign(n.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!, {
      Контрагент: "",
      Контрагент_Type: "StandardODATA.Undefined",
    });
    expect(text(await setBasis(n))).toMatch(/Контрагент ЭАВР не определён/);
    const d = make();
    d.store["Document_ПоступлениеТоваровУслуг"]![0]!["DeletionMark"] = true;
    expect(text(await setBasis(d))).toMatch(/Документ-основание помечен на удаление/);
  });

  it("отказ: основание занято другим ЭАВР (документ и регистр) — дубль не создаём", async () => {
    const f = make();
    f.store["Document_ЭлектронныйАктВыполненныхРабот"]!.push(
      avrRow({ Ref_Key: AVR2, Number: "9", ДокументОснование: BASIS, ДокументОснование_Type: T_BASIS }),
    );
    expect(text(await setBasis(f))).toMatch(/уже привязано к другому ЭАВР: ЭАВР № 9/);
    const r = make();
    r.store["InformationRegister_АктуальныеЭАВР"]!.push({
      ПервичныеДокументыЭАВР: BASIS,
      ПервичныеДокументыЭАВР_Type: T_BASIS,
      ЭАВР_Key: AVR2,
      СостоянияЭАВР: "ПодтвержденПолучателем",
    });
    expect(text(await setBasis(r))).toMatch(/регистр АктуальныеЭАВР/);
  });

  it("замена основания на другое того же вида записывается вместе с типом ссылки", async () => {
    const f = make({ Document_ПоступлениеТоваровУслуг: [basisRow(), basisRow({ Ref_Key: BASIS2 })] });
    Object.assign(f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!, {
      ДокументОснование: BASIS2,
      ДокументОснование_Type: T_BASIS,
    });
    const r = await setBasis(f, { replaceExisting: true, confirm: true });
    expect(r.isError, text(r)).toBeFalsy();
    expect(f.patches[0]!.body).toMatchObject({ ДокументОснование: BASIS, ДокументОснование_Type: T_BASIS });
  });

  it("то же основание — менять нечего; другое — отказ, replaceExisting — план", async () => {
    const f = make({
      Document_ПоступлениеТоваровУслуг: [basisRow(), basisRow({ Ref_Key: BASIS2, Number: "13" })],
    });
    Object.assign(f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!, {
      ДокументОснование: BASIS,
      ДокументОснование_Type: T_BASIS,
    });
    expect(text(await setBasis(f))).toMatch(/уже привязано к ЭАВР/);
    expect(text(await setBasis(f, { basisRef: BASIS2 }))).toMatch(/уже задано другое основание/);
    const r = await setBasis(f, { basisRef: BASIS2, replaceExisting: true });
    expect(r.isError).toBeFalsy();
  });

  it("исходящий ЭАВР уже отправлен в ИС — отказ; отозванный входящий — отказ", async () => {
    const f = make({ Document_РеализацияТоваровУслуг: [basisRow()] });
    Object.assign(f.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!, { Направление: "Исходящий" });
    expect(text(await setBasis(f))).toMatch(/уже отправлен\/принят в ИС/);
    const w = make();
    Object.assign(w.store["Document_ЭлектронныйАктВыполненныхРабот"]![0]!, {
      Статус: "Отозванный",
      Состояние: "Отозван",
    });
    expect(text(await setBasis(w))).toMatch(/отозван/);
  });

  it("сумма и дата — предупреждения; договор другого контрагента — отказ", async () => {
    const f = make();
    Object.assign(f.store["Document_ПоступлениеТоваровУслуг"]![0]!, {
      СуммаДокумента: 1,
      Date: "2025-01-01T00:00:00",
    });
    const d = (await setBasis(f)).structuredContent as Record<string, any>;
    expect(d["warnings"].join(" ")).toMatch(/Сумма основания/);
    expect(d["warnings"].join(" ")).toMatch(/Даты расходятся/);
    expect(text(await setBasis(make(), { contractRef: CTR_OTHER }))).toMatch(
      /принадлежит другому контрагенту/,
    );
  });
});

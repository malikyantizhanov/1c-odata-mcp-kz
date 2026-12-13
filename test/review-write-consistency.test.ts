import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, BUYER, fake1C, id, ORG, SERVICE, type Row } from "./support/fake-1c.js";

const sale = "Document_РеализацияТоваровУслуг";
const payment = "Document_ПлатежноеПоручениеИсходящее";
const poa = "Document_Доверенность";
const update = "write.document.update_document";
const create = "write.document.create_document";
const status = "write.operation.status";
const ref = id(811);
import { EMPTY_GUID as zero } from "../src/odata/guid.js";
const group = "StandardODATA.Catalog_НоменклатурныеГруппы";
const income = "СубконтоДоходовБУ1";
const cost = "СубконтоЗатратБУ1";
const cash = "СтатьяДвиженияДенежныхСредств_Key";
const sub = "СубконтоДтБУ1";
const first = (row: Row, section = "Услуги") => (row[section] as Row[])[0]!;
const pair = (field: string, value: string | null, type: string) => ({
  [field]: value,
  [field + "_Type"]: type,
});
const prop = (name: string, type = "Edm.String") => ({ name, type });
const header = { Организация_Key: ORG, Контрагент_Key: BUYER, СуммаДокумента: 100 };
const service = { LineNumber: 1, Номенклатура_Key: SERVICE, Количество: 1, Цена: 100, Сумма: 100 };

function setup(set: string, extra: Row = {}) {
  const section = set === payment ? "РасшифровкаПлатежа" : set === poa ? "Товары" : "Услуги";
  const rowSet = set + "_" + section;
  const props = [
    prop("Организация_Key", "Edm.Guid"),
    prop("Контрагент_Key", "Edm.Guid"),
    prop(cash, "Edm.Guid"),
    prop("Склад", "Edm.Guid"),
    prop("Комментарий"),
    prop("СуммаДокумента", "Edm.Decimal"),
    prop("СуммаПлатежа", "Edm.Decimal"),
    ...[
      sub,
      "Владелец",
      "СубконтоДтБУ2",
      income,
      cost,
      "СубконтоЗатратНУ1",
      "СубконтоДоходовНУ1",
      "НаименованиеТовара",
    ].flatMap((name) => [prop(name), prop(name + "_Type")]),
  ];
  const entities = {
    [set]: {
      entitySet: set,
      class: "document",
      properties: [
        ...props,
        prop("Date", "Edm.DateTime"),
        prop(section, "Collection(StandardODATA." + rowSet + "_RowType)"),
      ],
      navigations: [],
    },
    [rowSet]: {
      entitySet: rowSet,
      properties: [
        ...props,
        prop("LineNumber", "Edm.Int64"),
        prop("Номенклатура_Key", "Edm.Guid"),
        prop("Содержание"),
        prop("Количество", "Edm.Decimal"),
        prop("Цена", "Edm.Decimal"),
        prop("Сумма", "Edm.Decimal"),
        prop("СчетЗатратБУ_Key", "Edm.Guid"),
        prop("СчетДоходовБУ_Key", "Edm.Guid"),
      ],
      navigations: [],
    },
  };
  const store = baseStore();
  const doc: Row = {
    ...header,
    Ref_Key: ref,
    Posted: false,
    DeletionMark: false,
    Number: "3",
    Date: "2026-10-08T12:00:00",
    DataVersion: "AAAAAAAAAAA=",
    ...extra,
  };
  store[set] = [doc];
  store.Catalog_НоменклатурныеГруппы = [
    { Ref_Key: id(812), Description: "Услуги" },
    { Ref_Key: id(821), Description: "Консалтинг" },
  ];
  store.Catalog_СтатьиЗатрат = [
    { Ref_Key: id(813), Description: "Аренда" },
    { Ref_Key: id(822), Description: "Связь" },
  ];
  store.ChartOfCharacteristicTypes_ВидыСубконтоТиповые = [
    { Ref_Key: id(814), Description: "Номенклатурные группы" },
    { Ref_Key: id(815), Description: "Статьи затрат" },
  ];
  store.ChartOfAccounts_Типовой = [
    { Ref_Key: id(816), Code: "6010", ExtDimensionTypes: [{ LineNumber: 1, ExtDimensionType_Key: id(814) }] },
    { Ref_Key: id(817), Code: "7210", ExtDimensionTypes: [{ LineNumber: 1, ExtDimensionType_Key: id(815) }] },
  ];
  const f = fake1C({ store, entities, printOnCreate: false });
  f.conn.behavior.legacyEditConfirm = false;
  const target = { entitySet: set, ref };
  async function plan(args: Row, tool = update) {
    const input = { ...(tool === create ? { entitySet: set, date: "2026-10-08" } : target), ...args };
    const card = await f.call(tool, input);
    expect(card.isError, JSON.stringify(card.content)).toBeFalsy();
    const operationId = String(card.structuredContent!.operationId);
    expect(card.structuredContent!.operationId).toBeTruthy();
    return {
      operationId,
      view: card.structuredContent!.view,
      command: (card.structuredContent!.fields ?? card.structuredContent!.payload) as Row,
      confirm: () => f.call(tool, { ...input, confirm: true, operationId }),
      async later() {
        const worker = fake1C({ store, entities });
        worker.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
        const result = await worker.call(status, { operationId });
        expect(worker.patches.length + worker.posts.length).toBe(0);
        return result;
      },
    };
  }
  // Изменяем именно сохранённую карточку, оставляем независимый снимок отправленного тела.
  function onSave(change: (saved: Row) => void, late = false) {
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    const timeout = new ODataError({ kind: "timeout", message: "Ответ не дошёл" });
    let offline = false;
    request.mockImplementation(async (...req) => {
      if (offline) throw timeout;
      const result = await send(...req);
      if (req[1] !== "PATCH" && req[1] !== "POST") return result;
      const rows = store[set]!;
      const saved = structuredClone(rows.at(-1)!);
      rows[rows.length - 1] = saved;
      change(saved);
      if (late) {
        offline = true;
        throw timeout;
      }
      return structuredClone(saved);
    });
  }
  return { ...f, doc, plan, onSave, target };
}

it("при смене счета не перенести субконто прежнего счета", async () => {
  const old = {
    ...service,
    Номенклатура_Key: zero,
    СчетДоходовБУ_Key: id(816),
    ...pair(income, id(812), group),
  };
  const f = setup(sale, { Услуги: [old] });
  const card = await f.plan({
    tables: { Услуги: [{ LineNumber: 1, Номенклатура_Key: null, СчетДоходовБУ_Key: id(817) }] },
  });
  const result = await card.confirm();
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  for (const data of [card.command, f.patches[0]!.body, f.doc]) {
    expect(first(data)[income]).not.toBe(old[income]);
    expect(first(data)[income + "_Type"]).not.toBe(group);
    expect(first(data).Цена).toBe(100);
  }
});
it("номер исходной строки из читаемого ответа сохраняется", async () => {
  const old = { ...service, Номенклатура_Key: zero };
  const f = setup(sale, {
    Услуги: [
      { ...old, Содержание: "first" },
      { ...old, LineNumber: 2, Содержание: "second" },
    ],
  });
  const card = await f.plan({ tables: { services: [{ line_number: 2, nomenclature: null }] } });
  const result = await card.confirm();
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  for (const data of [card.command, f.patches[0]!.body, f.doc]) {
    expect(first(data)).toMatchObject({ LineNumber: 1, Содержание: "second" });
  }
});
it.each([null, ""])("составной текст при очистке без типа и факте %j", async (value) => {
  const field = "Владелец";
  const f = setup(poa, pair(field, "text", "Edm.String"));
  const card = await f.plan({ fields: { [field]: null } });
  f.onSave((saved) => {
    saved[field] = value;
  });
  const result = await card.confirm();
  expect(!!result.isError, JSON.stringify(result.structuredContent)).toBe(value !== null);
});
it.each([false, true])("скобки значимы у текста в виде GUID, отложенная сверка %s", async (late) => {
  const field = "НаименованиеТовара";
  const f = setup(poa);
  const card = await f.plan({ tables: { Товары: [pair(field, "{" + id(819) + "}", "Edm.String")] } });
  f.onSave((saved) => {
    first(saved, "Товары")[field] = id(819);
  }, late);
  const result = await card.confirm();
  const checked = late ? await card.later() : result;
  expect(checked.structuredContent).toMatchObject({ differingFields: ["Товары[1].НаименованиеТовара"] });
});

it("запрещает два обозначения исходной строки", async () => {
  const f = setup(sale, { Услуги: [service] });
  const r = await f.call(update, {
    ...f.target,
    tables: { services: [{ LineNumber: 1, line_number: 2, quantity: 2 }] },
  });
  expect(r.isError).toBe(true);
  expect(f.patches).toHaveLength(0);
});

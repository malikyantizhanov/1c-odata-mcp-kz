/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { describe, expect, it } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { describeInvalidCreateReference, findInvalidCreateReference } from "../src/core/preview-summary.js";
import { dispatch, type RestContext } from "../src/rest/router.js";
import {
  BUYER,
  CONTRACT,
  ORG,
  SERVICE,
  VAT_NONE,
  baseStore,
  fake1C,
  id,
  type Store,
} from "./support/fake-1c.js";

/**
 * Явно недействительная ссылка в generic create (src/core/preview-summary.ts + src/core/operations.ts):
 * DeletionMark === true или IsFolder === true по точной коллекции останавливают запись до разрешения —
 * предпросмотр 202 с writeBlocked { code: "invalid_reference" } и writable: false, confirm отказывает
 * 403 без POST/PATCH. В причине — только поле и номер строки, без GUID и названий; summary.known
 * недействительных имён не содержит. Отсутствие в коллекции — не вывод, запись не блокируется.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const DOC = "Document_КадровоеПеремещениеОрганизаций";
const NOM_DEL = id(910);
const PHYS_DEL = id(920);
const PHYS_OK = id(921);
const PHYS_FOLDER = id(922);
const BOGUS = id(904);
const BACKEND = { configured: true, authorized: true };

const HEADER = ["Ref_Key", "Number", "Date", "Posted", "DeletionMark"];

function setup(opts: { readOnly?: boolean } = {}) {
  const store: Store = baseStore();
  Object.assign(store.Catalog_Организации![0]!, {
    IsFolder: false,
    DeletionMark: false,
  });
  Object.assign(store.Catalog_Контрагенты![0]!, {
    IsFolder: false,
    DeletionMark: false,
  });
  store.Catalog_Контрагенты!.push(
    {
      Ref_Key: id(902),
      Description: "Папка",
      IsFolder: true,
      DeletionMark: false,
    },
    {
      Ref_Key: id(903),
      Description: "Удалённый",
      IsFolder: false,
      DeletionMark: true,
    },
  );
  store.Catalog_Номенклатура!.push({
    Ref_Key: NOM_DEL,
    Description: "Удалённая услуга",
    IsFolder: false,
    DeletionMark: true,
  });
  Object.assign(store.Catalog_Номенклатура![0]!, {
    IsFolder: false,
    DeletionMark: false,
  });
  Object.assign(store.Catalog_Валюты![0]!, {
    IsFolder: false,
    DeletionMark: false,
  });
  Object.assign(
    store.Catalog_СтавкиНДС!.find((r) => r.Ref_Key === VAT_NONE)!,
    {
      IsFolder: false,
      DeletionMark: false,
    },
  );
  store.Catalog_ФизическиеЛица = [
    {
      Ref_Key: PHYS_DEL,
      Description: "Иванов Иван Иванович",
      IsFolder: false,
      DeletionMark: true,
    },
    {
      Ref_Key: PHYS_OK,
      Description: "Петров Пётр Петрович",
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: PHYS_FOLDER,
      Description: "Папка физлиц",
      IsFolder: true,
      DeletionMark: false,
    },
  ];
  store[SALES] = [];
  store[DOC] = [];

  const guids = (...names: string[]) => names.map((name) => ({ name, type: "Edm.Guid" }));
  const f = fake1C({
    store,
    honorSelect: true,
    readOnly: opts.readOnly,
    entities: {
      [SALES]: {
        properties: [
          ...HEADER.map((name) => ({ name })),
          ...guids("Организация_Key", "Контрагент_Key", "ДоговорКонтрагента_Key", "ВалютаДокумента_Key"),
          { name: "СуммаДокумента" },
          { name: "Комментарий" },
          {
            name: "Товары",
            type: `Collection(StandardODATA.${SALES}_Товары_RowType)`,
          },
        ],
        navigations: [
          {
            name: "Организация",
            toType: "Catalog_Организации",
            collection: false,
          },
          {
            name: "Контрагент",
            toType: "Catalog_Контрагенты",
            collection: false,
          },
          {
            name: "ДоговорКонтрагента",
            toType: "Catalog_ДоговорыКонтрагентов",
            collection: false,
          },
          {
            name: "ВалютаДокумента",
            toType: "Catalog_Валюты",
            collection: false,
          },
        ],
      },
      [`${SALES}_Товары`]: {
        properties: [
          ...guids("Номенклатура_Key", "СтавкаНДС_Key"),
          { name: "Количество" },
          { name: "Сумма" },
        ],
        navigations: [
          {
            name: "Номенклатура",
            toType: "Catalog_Номенклатура",
            collection: false,
          },
          { name: "СтавкаНДС", toType: "Catalog_СтавкиНДС", collection: false },
        ],
      },
      [DOC]: {
        properties: [
          ...HEADER.map((name) => ({ name })),
          ...guids("Организация_Key"),
          {
            name: "ОсновныеНачисления",
            type: `Collection(StandardODATA.${DOC}_ОсновныеНачисления_RowType)`,
          },
        ],
        navigations: [
          {
            name: "Организация",
            toType: "Catalog_Организации",
            collection: false,
          },
        ],
      },
      [`${DOC}_ОсновныеНачисления`]: {
        properties: [...guids("ФизЛицо_Key"), { name: "Субконто1" }, { name: "Субконто1_Type" }],
        navigations: [
          {
            name: "ФизЛицо",
            toType: "Catalog_ФизическиеЛица",
            collection: false,
          },
        ],
      },
    },
  });
  const operations = new MemoryOperationStore();
  const ctx: RestContext = {
    conn: f.conn,
    channel: "http",
    confirm: BACKEND,
    operations,
  };
  const call = (method: string, path: string, req: Record<string, unknown> = {}) =>
    dispatch(ctx, { method, path, ...req });
  return { f, store, call };
}

const bodyOf = (res: { body?: unknown }) => res.body as Record<string, any>;
const writeBlockedOf = (res: { body?: unknown }) =>
  (bodyOf(res).writeBlocked ?? {}) as { code?: string; reason?: string };

describe("generic create: недействительная ссылка останавливает запись", () => {
  it("шапка: помеченный на удаление контрагент — 202 с writeBlocked, confirm 403 без записи", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: id(903),
        contract: CONTRACT,
        amount: 100,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(false);
    expect(writeBlockedOf(res).code).toBe("invalid_reference");
    const reason = writeBlockedOf(res).reason ?? "";
    expect(reason).toContain("Контрагент");
    expect(reason).not.toContain(id(903));
    expect(reason).not.toContain("Удалённый");
    // Имени недействительного объекта в summary нет.
    expect((bodyOf(res).card?.summary?.known ?? {})[id(903)]).toBeUndefined();
    expect(JSON.stringify(bodyOf(res).card?.summary ?? {})).not.toContain("Удалённый");

    const done = await call("POST", `/v1/operations/${bodyOf(res).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(JSON.stringify(done.body)).toContain("invalid_reference");
    expect(f.posts).toEqual([]);
    expect(f.patches).toEqual([]);
    expect(f.actions).toEqual([]);
  });

  it("строка табличной части: удалённая номенклатура — поле, таблица и номер строки в причине", async () => {
    const { f, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        amount: 200,
        tables: {
          Товары: [
            {
              Номенклатура_Key: SERVICE,
              Количество: 1,
              Сумма: 100,
              СтавкаНДС_Key: VAT_NONE,
            },
            {
              Номенклатура_Key: NOM_DEL,
              Количество: 1,
              Сумма: 100,
              СтавкаНДС_Key: VAT_NONE,
            },
          ],
        },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(false);
    expect(writeBlockedOf(res).code).toBe("invalid_reference");
    const reason = writeBlockedOf(res).reason ?? "";
    expect(reason).toContain("Товары");
    expect(reason).toContain("строка 2");
    expect(reason).not.toContain(NOM_DEL);
    expect(reason).not.toContain("Удалённая услуга");

    const done = await call("POST", `/v1/operations/${bodyOf(res).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(f.posts).toEqual([]);
  });

  it("папка вместо элемента блокируется с понятной причиной", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: id(902),
        contract: CONTRACT,
        amount: 100,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(false);
    expect(writeBlockedOf(res).code).toBe("invalid_reference");
    expect(writeBlockedOf(res).reason ?? "").toContain("папка");
  });

  it("действующие ссылки по-прежнему пишутся: 202 и confirm 201", async () => {
    const { f, store, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        amount: 100,
        tables: {
          Товары: [
            {
              Номенклатура_Key: SERVICE,
              Количество: 1,
              Сумма: 100,
              СтавкаНДС_Key: VAT_NONE,
            },
          ],
        },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(true);
    expect(bodyOf(res).writeBlocked).toBeUndefined();
    const done = await call("POST", `/v1/operations/${bodyOf(res).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(f.posts).toHaveLength(1);
    expect(store[SALES]).toHaveLength(1);
  });

  it("отсутствие в коллекции — не вывод: чужой id запись не блокирует", async () => {
    const { call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BOGUS,
        contract: CONTRACT,
        amount: 100,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(true);
    expect(bodyOf(res).writeBlocked).toBeUndefined();
  });

  it("пометка после предпросмотра ловится на confirm без записи", async () => {
    const { f, store, call } = setup();
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        amount: 100,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(true);
    store.Catalog_ДоговорыКонтрагентов!.find((r) => r.Ref_Key === CONTRACT)!.DeletionMark = true;
    const done = await call("POST", `/v1/operations/${bodyOf(res).operationId}/confirm`);
    expect(done.status, JSON.stringify(done.body)).toBe(403);
    expect(JSON.stringify(done.body)).toContain("invalid_reference");
    expect(f.posts).toEqual([]);
  });

  it("большая таблица: недействительная ссылка за пределами краткого списка тоже блокирует", async () => {
    const { call } = setup();
    const rows = Array.from({ length: 60 }, (_, i) => ({
      Номенклатура_Key: i === 54 ? NOM_DEL : SERVICE,
      Количество: 1,
      Сумма: 100,
      СтавкаНДС_Key: VAT_NONE,
    }));
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: BUYER,
        contract: CONTRACT,
        amount: 6000,
        tables: { Товары: rows },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(false);
    expect(writeBlockedOf(res).code).toBe("invalid_reference");
    expect(writeBlockedOf(res).reason ?? "").toContain("строка 55");
  });

  it("рабочие блоки доступа важнее: read-only перекрывает invalid_reference", async () => {
    const { call } = setup({ readOnly: true });
    const res = await call("POST", "/v1/documents/sales", {
      body: {
        organization: ORG,
        counterparty: id(903),
        contract: CONTRACT,
        amount: 100,
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(bodyOf(res).writable).toBe(false);
    expect(writeBlockedOf(res).code).toBe("database_read_only");
  });
});

describe("findInvalidCreateReference: кадровое перемещение и составные реквизиты", () => {
  it("ФизЛицо в строке ОсновныеНачисления с пометкой — точное поле и номер строки", async () => {
    const { f } = setup();
    const invalid = await findInvalidCreateReference(f.conn, DOC, {
      Ref_Key: id(1),
      Организация_Key: ORG,
      ОсновныеНачисления: [{ ФизЛицо_Key: PHYS_OK }, { ФизЛицо_Key: PHYS_OK }, { ФизЛицо_Key: PHYS_DEL }],
    });
    expect(invalid).toMatchObject({
      field: "ФизЛицо_Key",
      table: "ОсновныеНачисления",
      rowNumber: 3,
      kind: "deleted",
      target: "Catalog_ФизическиеЛица",
    });
    const text = describeInvalidCreateReference(invalid!);
    expect(text.reason).toContain("строка 3");
    expect(text.reason).toContain("помечено на удаление");
    expect(text.reason).not.toContain(PHYS_DEL);
    expect(text.reason).not.toContain("Иванов");
    expect(text.hint).toContain("новый предпросмотр");
  });

  it("составное поле по явному _Type проверяется, без _Type выводов нет", async () => {
    const { f } = setup();
    const withType = await findInvalidCreateReference(f.conn, DOC, {
      ОсновныеНачисления: [
        {
          Субконто1: PHYS_DEL,
          Субконто1_Type: "StandardODATA.Catalog_ФизическиеЛица",
        },
      ],
    });
    expect(withType?.kind).toBe("deleted");
    expect(withType?.rowNumber).toBe(1);

    const noType = await findInvalidCreateReference(f.conn, DOC, {
      ОсновныеНачисления: [{ Субконто1: PHYS_DEL }],
    });
    expect(noType).toBeUndefined();
  });

  it("папка, живой и отсутствующий: только явный флаг блокирует", async () => {
    const { f } = setup();
    const folder = await findInvalidCreateReference(f.conn, DOC, {
      ОсновныеНачисления: [{ ФизЛицо_Key: PHYS_FOLDER }],
    });
    expect(folder?.kind).toBe("folder");

    const alive = await findInvalidCreateReference(f.conn, DOC, {
      Организация_Key: ORG,
      ОсновныеНачисления: [{ ФизЛицо_Key: PHYS_OK }],
    });
    expect(alive).toBeUndefined();

    const missing = await findInvalidCreateReference(f.conn, DOC, {
      Организация_Key: BOGUS,
      ОсновныеНачисления: [{ ФизЛицо_Key: BOGUS }],
    });
    expect(missing).toBeUndefined();
  });

  it("собственный Ref_Key и клиентские флаги проверку не затрагивают", async () => {
    const { f } = setup();
    const invalid = await findInvalidCreateReference(f.conn, DOC, {
      Ref_Key: PHYS_DEL,
      DeletionMark: true,
      Организация_Key: ORG,
      ОсновныеНачисления: [{ ФизЛицо_Key: PHYS_OK }],
    });
    expect(invalid).toBeUndefined();
  });
});

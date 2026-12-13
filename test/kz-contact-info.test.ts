/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в тестах */
import { describe, expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { BUYER, RU_BUYER, baseStore, fake1C, id, ruStore } from "./support/fake-1c.js";

/**
 * Юр. адрес / телефон / email контрагента в казахстанской БП (прод 26.11.2026, база Business Education: правка адреса
 * падала 400 «Сегмент пути IsFolder не найден!», при создании адрес молча отбрасывался).
 * В КЗ-базе справочник «Виды контактной информации» плоский (без IsFolder/Parent), а контакты лежат в регистре
 * сведений КонтактнаяИнформация (Объект, Тип, Вид → Представление) — так их хранят записи, заведённые в 1С.
 */

const REG = "InformationRegister_КонтактнаяИнформация";
const KIND_SET = "Catalog_ВидыКонтактнойИнформации";
const LEGAL = id(701);
const FACT = id(702);
const PHONE = id(703);
const ORG_ADDR = id(704);

const kind = (ref: string, Description: string, Тип: string, obj: string, PredefinedDataName: string) => ({
  Ref_Key: ref,
  Description,
  Тип,
  ВидОбъектаКонтактнойИнформации: obj,
  PredefinedDataName,
  DeletionMark: false,
});

function kzStore() {
  const store = baseStore();
  store[KIND_SET] = [
    kind(ORG_ADDR, "Юридический адрес организации", "Адрес", "Организации", "ЮрАдресОрганизации"),
    kind(FACT, "Фактический адрес контрагента", "Адрес", "Контрагенты", "ФактАдресКонтрагента"),
    kind(LEGAL, "Юридический адрес контрагента", "Адрес", "Контрагенты", "ЮрАдресКонтрагента"),
    kind(PHONE, "Телефон контрагента", "Телефон", "Контрагенты", "ТелефонКонтрагента"),
  ];
  store[REG] = [];
  return store;
}

const record = (objectRef: string, kindRef: string, Тип: string, Представление: string) => ({
  Объект: objectRef,
  Объект_Type: "StandardODATA.Catalog_Контрагенты",
  Тип,
  Вид: kindRef,
  Вид_Type: "StandardODATA.Catalog_ВидыКонтактнойИнформации",
  Представление,
});

const sc = (r: { structuredContent?: unknown; content?: unknown; isError?: boolean }) => {
  expect(r.isError, JSON.stringify(r.content).slice(0, 500)).toBeFalsy();
  return r.structuredContent as Record<string, any>;
};

const ADDR = "Казахстан, Алматы, Микрорайон Мамыр Бульвар Садовый, дом 5, кв/офис 34";

describe("юр. адрес контрагента в казахстанской базе", () => {
  it.each(["POST", "PATCH", "duplicate"])(
    "сверяет запись регистра по составному ключу после %s",
    async (mode) => {
      const store = kzStore();
      if (mode === "PATCH") store[REG] = [record(BUYER, PHONE, "Телефон", "old")];
      const f = fake1C({ store });
      const http = vi.mocked(f.conn.client.request);
      const perform = http.getMockImplementation()!;
      http.mockImplementation(async (...args) => {
        const result = await perform(...args);
        if (args[0].startsWith(REG) && (args[1] === "POST" || args[1] === "PATCH"))
          throw mode === "duplicate"
            ? new ODataError({ kind: "server", status: 500, odataCode: "-1", message: "duplicate" })
            : new ODataError({ kind: "timeout", message: "timeout" });
        return result;
      });
      const done = sc(
        await f.call("write.counterparty.update_counterparty", { ref: BUYER, phone: "test", confirm: true }),
      );
      expect(done).toMatchObject({ updated: true, reconciled: true });
      expect(store[REG]).toEqual([record(BUYER, PHONE, "Телефон", "test")]);
      expect([...f.posts, ...f.patches]).toHaveLength(1);
    },
  );

  it("правка: без запроса IsFolder, предпросмотр «было → станет», запись в регистр", async () => {
    const f = fake1C({ store: kzStore() });
    const args = { ref: BUYER, address: ADDR };
    const plan = sc(await f.call("write.counterparty.update_counterparty", args));
    expect(plan["dryRun"]).toBe(true);
    expect(plan["contactInfo"]).toEqual([{ field: "Юридический адрес", before: null, after: ADDR }]);
    expect(f.gets.some((g) => g.includes("IsFolder"))).toBe(false);
    expect(f.store[REG]).toEqual([]);

    const done = sc(
      await f.call("write.counterparty.update_counterparty", {
        ...args,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done).toMatchObject({ updated: true });
    expect(done["contactInfo"]).toEqual([{ field: "Юридический адрес", value: ADDR, action: "created" }]);
    expect(f.store[REG]).toEqual([record(BUYER, LEGAL, "Адрес", ADDR)]);
    // карточку контрагента не трогали: у казахстанского справочника нет табличной части КонтактнаяИнформация
    expect(f.patches.filter((p) => p.set === "Catalog_Контрагенты")).toEqual([]);
  });

  it("правка существующего адреса — PATCH по ключу записи; фактический адрес не трогается", async () => {
    const store = kzStore();
    store[REG] = [record(BUYER, LEGAL, "Адрес", "старый адрес"), record(BUYER, FACT, "Адрес", "фактический")];
    const f = fake1C({ store });
    const plan = sc(await f.call("write.counterparty.update_counterparty", { ref: BUYER, address: ADDR }));
    expect(plan["contactInfo"]).toEqual([
      { field: "Юридический адрес", before: "старый адрес", after: ADDR },
    ]);
    const done = sc(
      await f.call("write.counterparty.update_counterparty", {
        ref: BUYER,
        address: ADDR,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done["contactInfo"]).toEqual([{ field: "Юридический адрес", value: ADDR, action: "updated" }]);
    expect(store[REG]).toEqual([
      record(BUYER, LEGAL, "Адрес", ADDR),
      record(BUYER, FACT, "Адрес", "фактический"),
    ]);
  });

  it("тот же адрес — «изменять нечего», повторно не пишет", async () => {
    const store = kzStore();
    store[REG] = [record(BUYER, LEGAL, "Адрес", ADDR)];
    const f = fake1C({ store });
    const plan = sc(await f.call("write.counterparty.update_counterparty", { ref: BUYER, address: ADDR }));
    expect(plan["note"]).toMatch(/изменять нечего/);
    const done = sc(
      await f.call("write.counterparty.update_counterparty", {
        ref: BUYER,
        address: ADDR,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done).toMatchObject({ updated: false });
    expect(f.posts.filter((p) => p.set === REG)).toEqual([]);
    expect(f.patches.filter((p) => p.set === REG)).toEqual([]);
  });

  it("правка имени и адреса: имя — в карточку, адрес — в регистр", async () => {
    const f = fake1C({ store: kzStore() });
    const args = { ref: BUYER, name: "ТОО Новое", address: ADDR, phone: "+7 701 000 00 00" };
    const plan = sc(await f.call("write.counterparty.update_counterparty", args));
    expect(plan["fields"]).toEqual({ Description: "ТОО Новое" });
    expect(plan["contactInfo"]).toHaveLength(2);
    sc(
      await f.call("write.counterparty.update_counterparty", {
        ...args,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(f.store["Catalog_Контрагенты"]!.find((r) => r["Ref_Key"] === BUYER)!["Description"]).toBe(
      "ТОО Новое",
    );
    expect(f.store[REG]).toEqual([
      record(BUYER, LEGAL, "Адрес", ADDR),
      record(BUYER, PHONE, "Телефон", "+7 701 000 00 00"),
    ]);
  });

  it("email без вида в справочнике — заметка, остальное пишется", async () => {
    const f = fake1C({ store: kzStore() });
    const plan = sc(
      await f.call("write.counterparty.update_counterparty", { ref: BUYER, address: ADDR, email: "a@b.kz" }),
    );
    expect(plan["notes"].join(" ")).toMatch(/Email не записан/);
    expect(plan["contactInfo"]).toHaveLength(1);
  });

  it("создание: адрес пишется в регистр после создания карточки", async () => {
    const f = fake1C({ store: kzStore() });
    const args = { name: "ТОО Транспорт и Логистика", inn: "990140000001", address: ADDR };
    const plan = sc(await f.call("write.counterparty.create_counterparty", args));
    expect(plan["contactInfo"]).toEqual([{ field: "Юридический адрес", before: null, after: ADDR }]);
    expect(JSON.stringify(plan)).not.toMatch(/не записываются/);
    expect(f.store[REG]).toEqual([]);
    const done = sc(
      await f.call("write.counterparty.create_counterparty", {
        ...args,
        confirm: true,
        operationId: plan["operationId"],
      }),
    );
    expect(done).toMatchObject({ created: true });
    expect(f.store[REG]).toEqual([record(done["ref"], LEGAL, "Адрес", ADDR)]);
    // карточка — без контактов (в КЗ-справочнике их нет)
    expect(f.posts.find((p) => p.set === "Catalog_Контрагенты")!.body).not.toHaveProperty(
      "КонтактнаяИнформация",
    );
  });

  it("создание: адрес не записался — контрагент создан, причина в заметке", async () => {
    const f = fake1C({ store: kzStore() });
    f.failOn((set) => (set === `${REG}/POST` ? new Error("нет прав на регистр") : undefined));
    const args = { name: "ТОО Alioth", address: ADDR };
    const plan = sc(await f.call("write.counterparty.create_counterparty", args));
    const commit = () =>
      f.call("write.counterparty.create_counterparty", {
        ...args,
        confirm: true,
        operationId: plan.operationId,
      });
    const result = await commit();
    expect(JSON.stringify(result.content)).toContain("нет прав на регистр");
    for (const r of [
      result,
      await commit(),
      await f.call("write.operation.status", { operationId: plan.operationId }),
    ]) {
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ incomplete: true, savedRef: expect.any(String) });
      expect(r.structuredContent).not.toHaveProperty("ref");
    }
  });

  it("карточка контрагента показывает юр. адрес из регистра", async () => {
    const store = kzStore();
    store[REG] = [record(BUYER, LEGAL, "Адрес", ADDR), record(BUYER, FACT, "Адрес", "фактический")];
    const f = fake1C({ store });
    const card = sc(await f.call("read.counterparty.get_counterparty", { ref: BUYER }));
    expect(card["contacts"]).toEqual({ address: ADDR });
  });

  it("сохраняет прочие дополнительные реквизиты и проверяет версию исходной карточки", async () => {
    const store = ruStore();
    const set = "Catalog_Контрагенты";
    const card = store[set]!.find((row) => row.Ref_Key === RU_BUYER)!;
    const prop = id(714);
    store.ChartOfCharacteristicTypes_ДополнительныеРеквизитыИСведения = [
      { Ref_Key: prop, Description: "ОГРН" },
    ];
    const other = { Свойство_Key: id(712), Значение: "other", LineNumber: 1 };
    card.ДополнительныеРеквизиты = [other, { Свойство_Key: prop, Значение: "old", LineNumber: 2 }];
    card.DataVersion = "AAAAAAAAAAA=";
    const f = fake1C({ store });
    const http = vi.mocked(f.conn.client.request);
    const perform = http.getMockImplementation()!;
    http.mockImplementation(async (...args) => {
      const result = await perform(...args);
      if (args[0].includes("ChartOfCharacteristicTypes_")) card.DataVersion = "AAAAAAAAAAE=";
      return result;
    });
    const result = await f.call("write.counterparty.update_counterparty", {
      ref: RU_BUYER,
      ogrn: "new",
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.outcome).toBe("applied_with_conflict");
    expect(f.patches[0]!.body.ДополнительныеРеквизиты).toEqual([
      other,
      { Свойство_Key: prop, Значение: "new", LineNumber: 2 },
    ]);
  });

  it("российская база: контакты — по-прежнему в табличную часть карточки", async () => {
    const store = ruStore();
    store[KIND_SET] = [
      {
        Ref_Key: id(710),
        Description: "Контрагенты",
        IsFolder: true,
        Parent_Key: id(0),
        DeletionMark: false,
      },
      {
        Ref_Key: id(711),
        Description: "Юридический адрес",
        Тип: "Адрес",
        IsFolder: false,
        Parent_Key: id(710),
        DeletionMark: false,
      },
    ];
    const f = fake1C({ store });
    const plan = sc(await f.call("write.counterparty.update_counterparty", { ref: RU_BUYER, address: ADDR }));
    expect(plan["fields"]["КонтактнаяИнформация"]).toEqual([
      { Тип: "Адрес", Вид_Key: id(711), Представление: ADDR, LineNumber: 1 },
    ]);
    expect(plan).not.toHaveProperty("contactInfo");
  });
});

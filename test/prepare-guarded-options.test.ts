import { describe, expect, it } from "vitest";
import { Lookups } from "../src/core/prepare/lookups.js";
import { bankAccountPick } from "../src/core/prepare/candidates.js";
import { findCatalogEntity } from "../src/core/prepare/resolve.js";
import { baseStore, fake1C, id, ORG, BUYER, CONTRACT, BANK_ACC, KZT } from "./support/fake-1c.js";
import type { Store } from "./support/fake-1c.js";

/**
 * Ограждённый подбор prepare: только своя область (владелец, организация, тип),
 * без чужих/закрытых/помеченных/папок, без произвольных записей и дублей при
 * неопределённости. Всё на синтетике из test/support/fake-1c.ts.
 */

const ORG2 = id(901);
const PARTY2 = id(902);
const FOREIGN_CONTRACT = id(903);
const OTHER_ORG_CONTRACT = id(904);
const CLOSED_ACC = id(905);
const USD_ACC = id(906);
const USD = id(907);
const FOREIGN_ACC = id(908);
const W1 = id(911);
const W2 = id(912);
const W3 = id(913);

function store(): Store {
  const s = baseStore();
  s.Catalog_Организации!.push({
    Ref_Key: ORG2,
    Description: "Синтетика Вторая",
    ИдентификационныйНомер: "999999999999",
    DeletionMark: false,
  });
  s.Catalog_Контрагенты!.push({
    Ref_Key: PARTY2,
    Description: "Синтетика Покупатель",
    ИдентификационныйКодЛичности: "111111111111",
    DeletionMark: false,
  });
  const base = s.Catalog_ДоговорыКонтрагентов![0]!;
  s.Catalog_ДоговорыКонтрагентов!.push(
    {
      ...base,
      Ref_Key: FOREIGN_CONTRACT,
      Description: "Чужой договор",
      НомерДоговора: "99-Ч",
      Owner_Key: PARTY2,
      Организация_Key: ORG,
    },
    {
      ...base,
      Ref_Key: OTHER_ORG_CONTRACT,
      Description: "Договор другой организации",
      НомерДоговора: "88-Д",
      Owner_Key: BUYER,
      Организация_Key: ORG2,
    },
  );
  const bank = s.Catalog_БанковскиеСчета![0]!;
  bank.DeletionMark = false;
  bank.ВалютаДенежныхСредств_Key = KZT;
  s.Catalog_БанковскиеСчета!.push(
    {
      Ref_Key: CLOSED_ACC,
      Description: "Закрытый счёт",
      НомерСчета: "KZ000CLOSED",
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: KZT,
      ДатаЗакрытия: "2026-01-01T00:00:00",
      DeletionMark: false,
    },
    {
      Ref_Key: USD_ACC,
      Description: "Валютный счёт",
      НомерСчета: "KZ000USD",
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: USD,
      DeletionMark: false,
    },
    {
      Ref_Key: FOREIGN_ACC,
      Description: "Счёт чужой организации",
      НомерСчета: "KZ000FOREIGN",
      Owner: ORG2,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ВалютаДенежныхСредств_Key: KZT,
      DeletionMark: false,
    },
  );
  s.Catalog_Склады = [
    { Ref_Key: W1, Description: "Основной склад", Code: "001", IsFolder: false, DeletionMark: false },
    { Ref_Key: W2, Description: "Удалённый склад", Code: "002", IsFolder: false, DeletionMark: true },
    { Ref_Key: W3, Description: "Папка складов", Code: "003", IsFolder: true, DeletionMark: false },
  ];
  return s;
}

function lookups(f: ReturnType<typeof fake1C>, limit = 7) {
  return new Lookups(f.conn, new Set(Object.keys(f.store)), limit, "2026-12-19", false);
}

describe("ограждённый подбор", () => {
  it("договор чужого владельца или организации не предлагается", async () => {
    const f = fake1C({ store: store() });
    const lookup = lookups(f);
    lookup.org = ORG;
    lookup.party = BUYER;
    const byGuid = await lookup.pick("contract", FOREIGN_CONTRACT);
    expect(byGuid.guid).not.toBe(FOREIGN_CONTRACT);
    expect((byGuid.candidates ?? []).map((h) => h.guid)).not.toContain(FOREIGN_CONTRACT);
    const otherOrg = await lookup.pick("contract", OTHER_ORG_CONTRACT);
    expect(otherOrg.guid).not.toBe(OTHER_ORG_CONTRACT);
    expect((otherOrg.candidates ?? []).map((h) => h.guid)).not.toContain(OTHER_ORG_CONTRACT);
    // Свой договор по-прежнему находится.
    expect(await lookup.pick("contract", CONTRACT)).toMatchObject({ status: "found", guid: CONTRACT });
  });

  it("чужой и закрытый счета не предлагаются; валюта отсекает неподходящие", async () => {
    const f = fake1C({ store: store() });
    const lookup = lookups(f);
    lookup.org = ORG;
    const all = await lookup.pick("bank_account", "");
    expect(all.status).toBe("choose");
    const guids = all.candidates.map((h) => h.guid);
    expect(guids).toContain(BANK_ACC);
    expect(guids).not.toContain(CLOSED_ACC);
    expect(guids).not.toContain(FOREIGN_ACC);
    expect(await lookup.pick("bank_account", "KZ000CLOSED")).toMatchObject({
      status: "not_found",
      candidates: [],
    });
    expect(await lookup.pick("bank_account", "KZ000FOREIGN")).toMatchObject({
      status: "not_found",
      candidates: [],
    });
    // Известна валюта тенге: долларовый счёт не предлагается.
    lookup.currencyRef = KZT;
    lookup.tengeRef = KZT;
    const kzt = await lookup.pick("bank_account", "");
    const kztGuids = kzt.candidates.map((h) => h.guid);
    expect(kztGuids).toContain(BANK_ACC);
    expect(kztGuids).not.toContain(USD_ACC);
    expect(await lookup.pick("bank_account", "KZ000USD")).toMatchObject({ status: "not_found" });
  });

  it("папки и помеченные на удаление не предлагаются; неизвестное — not_found без произвольных", async () => {
    const f = fake1C({ store: store() });
    const lookup = lookups(f);
    const set = "Catalog_Склады";
    const empty = await lookup.pick("warehouse", "", set);
    expect(empty.status).toBe("choose");
    expect(empty.candidates.map((h) => h.guid)).toEqual([W1]);
    for (const q of ["Склад-призрак", "Удалённый склад", "Папка складов"]) {
      const r = await lookup.pick("warehouse", q, set);
      expect(r, q).toMatchObject({ status: "not_found", candidates: [] });
      expect(r.guid).toBeUndefined();
    }
    // Поиск по коду находит запись.
    expect(await lookup.pick("warehouse", "001", set)).toMatchObject({ status: "found", guid: W1 });
  });

  it("без области отбора произвольных записей нет", async () => {
    const f = fake1C({ store: store() });
    const lookup = lookups(f);
    expect(await lookup.pick("bank_account", "Основной")).toMatchObject({
      status: "not_found",
      candidates: [],
    });
    expect(await lookup.pick("contract", CONTRACT)).toMatchObject({
      status: "not_found",
      candidates: [],
    });
  });

  it("усечённая выдача не даёт недостоверного «не найдено»", async () => {
    const s = baseStore();
    const bank = s.Catalog_БанковскиеСчета![0]!;
    bank.DeletionMark = false;
    bank.Description = "Счёт";
    bank.НомерСчета = "KZ001";
    bank.ДатаЗакрытия = "2026-01-01T00:00:00";
    s.Catalog_БанковскиеСчета!.push({
      Ref_Key: id(921),
      Description: "Счёт",
      НомерСчета: "KZ002",
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      ДатаЗакрытия: "2026-02-01T00:00:00",
      DeletionMark: false,
    });
    s.Catalog_БанковскиеСчета!.push({
      Ref_Key: id(922),
      Description: "Счёт",
      НомерСчета: "KZ003",
      Owner: ORG,
      Owner_Type: "StandardODATA.Catalog_Организации",
      DeletionMark: false,
    });
    const f = fake1C({ store: s });
    const lookup = new Lookups(f.conn, new Set(Object.keys(f.store)), 2, "2026-12-19", false);
    lookup.org = ORG;
    // Первые две строки выборки закрыты, третья (действующая) урезана лимитом:
    // точного действующего в выдаче нет, но «не найдено» недостоверно.
    const r = await lookup.pick("bank_account", "Счёт");
    expect(r.status).toBe("choose");
    expect(r.guid).toBeUndefined();
    expect(r.note).toMatch(/неполная/);
  });

  it("повторный отбор читается из кэша подготовки, а не из 1С", async () => {
    const f = fake1C({ store: store() });
    const lookup = lookups(f);
    lookup.org = ORG;
    await lookup.rows("Catalog_БанковскиеСчета", { owner: ORG, ownerType: "Catalog_Организации" });
    const reads = f.gets.length;
    await lookup.rows("Catalog_БанковскиеСчета", { owner: ORG, ownerType: "Catalog_Организации" });
    expect(f.gets.length).toBe(reads);
  });

  it("bankAccountPick не подставляет закрытый счёт", async () => {
    const f = fake1C({ store: store() });
    const def = await bankAccountPick(f.conn, { organization: ORG, mainBank: BANK_ACC });
    expect(def.guid).toBe(BANK_ACC);
    expect(def.status).toBe("default");
    const closed = await bankAccountPick(f.conn, { organization: ORG, text: "KZ000CLOSED" });
    expect(closed.status).toBe("not_found");
    expect(closed.note).toMatch(/закрыт/);
    expect(closed.candidates.map((h) => h.guid)).not.toContain(CLOSED_ACC);
  });

  it("resolve: усечённая текстовая выдача — incomplete, а не дубль", async () => {
    const s = baseStore();
    for (const [n, bin] of [
      [931, "222222222221"],
      [932, "222222222222"],
      [933, "222222222223"],
    ] as const) {
      s.Catalog_Контрагенты!.push({
        Ref_Key: id(n),
        Description: `Синтетика Тест ${n}`,
        ИдентификационныйКодЛичности: bin,
        DeletionMark: false,
      });
    }
    const f = fake1C({ store: s });
    const r = await findCatalogEntity(f.conn, "counterparties", "Синтетика Тест", 2);
    expect(r.resolution.status).toBe("incomplete");
  });
});

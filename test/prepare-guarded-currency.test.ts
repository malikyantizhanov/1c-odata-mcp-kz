import { describe, expect, it } from "vitest";
import { Lookups } from "../src/core/prepare/lookups.js";
import { bankAccountPick, catalogPick, contractCandidates } from "../src/core/prepare/candidates.js";
import { baseStore, fake1C, id, ORG, BUYER, CONTRACT, KZT } from "./support/fake-1c.js";
import type { Store } from "./support/fake-1c.js";

/**
 * Третий раунд ограждения prepare: валюта договора — только по реально опубликованному полю
 * «ВалютаВзаиморасчетов_Key», закрытые счета и запрещённые к проводкам —
 * ни подстановкой, ни вариантами, даже по точному GUID. Редкий корректный выбор дословным вводом
 * не блокируется (только предупреждение). Всё на синтетике из test/support/fake-1c.ts.
 */

const USD = id(907);
const KZT_CONTRACT = id(921);
const USD_CONTRACT = id(922);
const CLOSED_ACC = id(923);
const ORG2 = id(924);
const ACC_OK = id(931);
const ACC_FORBIDDEN = id(932);
const ACC_DELETED = id(933);
const ART_ORG = id(941);
const ART_FOREIGN = id(942);

function store(): Store {
  const s = baseStore();
  s.Catalog_Валюты!.push({ Ref_Key: USD, Code: "840", Description: "USD" });
  const base = s.Catalog_ДоговорыКонтрагентов![0]!;
  s.Catalog_ДоговорыКонтрагентов!.push(
    {
      ...base,
      Ref_Key: KZT_CONTRACT,
      Description: "Договор поставки 10",
      НомерДоговора: "10",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: "СПокупателем",
      ВалютаВзаиморасчетов_Key: KZT,
    },
    {
      ...base,
      Ref_Key: USD_CONTRACT,
      Description: "Договор поставки 11",
      НомерДоговора: "11",
      Owner_Key: BUYER,
      Организация_Key: ORG,
      ВидДоговора: "СПокупателем",
      ВалютаВзаиморасчетов_Key: USD,
    },
  );
  const bank = s.Catalog_БанковскиеСчета![0]!;
  bank.DeletionMark = false;
  bank.ВалютаДенежныхСредств_Key = KZT;
  s.Catalog_БанковскиеСчета!.push({
    Ref_Key: CLOSED_ACC,
    Description: "Закрытый счёт",
    НомерСчета: "KZ000CLOSED2",
    Owner: ORG,
    Owner_Type: "StandardODATA.Catalog_Организации",
    ВалютаДенежныхСредств_Key: KZT,
    ДатаЗакрытия: "2026-01-01T00:00:00",
    DeletionMark: false,
  });
  s.Catalog_Организации!.push({
    Ref_Key: ORG2,
    Description: "Синтетика Вторая",
    ИдентификационныйНомер: "999999999999",
    DeletionMark: false,
  });
  s.ChartOfAccounts_Типовой = [
    {
      Ref_Key: ACC_OK,
      Code: "7210",
      Description: "Административные расходы",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: false,
    },
    {
      Ref_Key: ACC_FORBIDDEN,
      Code: "7211",
      Description: "Запрещённый счёт",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: true,
    },
    {
      Ref_Key: ACC_DELETED,
      Code: "7212",
      Description: "Удалённый счёт",
      DeletionMark: true,
      ЗапретитьИспользоватьВПроводках: false,
    },
  ];
  s.Catalog_СтатьиЗатрат = [
    {
      Ref_Key: ART_ORG,
      Code: "000000104",
      Description: "Прочие расходы",
      IsFolder: false,
      DeletionMark: false,
      Организация_Key: ORG,
    },
    {
      Ref_Key: ART_FOREIGN,
      Code: "000000105",
      Description: "Прочие расходы филиала",
      IsFolder: false,
      DeletionMark: false,
      Организация_Key: ORG2,
    },
  ];
  return s;
}

const baseArgs = {
  counterparty: BUYER,
  organization: ORG,
  kind: "СПокупателем" as const,
  date: "2026-12-19",
  currency: KZT,
  limit: 7,
};

describe("валюта договора — только по ВалютаВзаиморасчетов_Key", () => {
  it("без текста договор не в валюте документа не подставляется и не в вариантах", async () => {
    const f = fake1C({ store: store() });
    const r = await contractCandidates(f.conn, baseArgs);
    const guids = r.candidates.map((h) => h.guid);
    expect(guids).not.toContain(USD_CONTRACT);
    // The publication includes contract currency. Only the verified tenge contract qualifies.
    expect(guids).not.toContain(CONTRACT);
    expect(r.guid).toBe(KZT_CONTRACT);
    expect(r.status).toBe("found");
  });

  it("неоднозначный текст показывает только договоры в валюте документа", async () => {
    const f = fake1C({ store: store() });
    const r = await contractCandidates(f.conn, { ...baseArgs, text: "Договор поставки" });
    expect(r.status).toBe("choose");
    const guids = r.candidates.map((h) => h.guid);
    expect(guids).toContain(KZT_CONTRACT);
    expect(guids).not.toContain(USD_CONTRACT);
  });

  it("точный редкий выбор дословным вводом не блокируется, только предупреждается", async () => {
    const f = fake1C({ store: store() });
    for (const text of ["11", USD_CONTRACT]) {
      const r = await contractCandidates(f.conn, { ...baseArgs, text });
      expect(r, text).toMatchObject({ status: "probable", guid: USD_CONTRACT });
      expect(r.note ?? "").toMatch(/валют/);
    }
  });

  it("без известной валюты отбор не выдумывается: оба договора на месте", async () => {
    const f = fake1C({ store: store() });
    const r = await contractCandidates(f.conn, { ...baseArgs, currency: undefined });
    const guids = r.candidates.map((h) => h.guid);
    expect(guids).toContain(KZT_CONTRACT);
    expect(guids).toContain(USD_CONTRACT);
  });

  it("валюта читается за один дополнительный запрос, а не по запросу на договор", async () => {
    const f = fake1C({ store: store(), honorSelect: true });
    const before = f.gets.length;
    const r = await contractCandidates(f.conn, baseArgs);
    expect(r.candidates.map((h) => h.guid)).not.toContain(USD_CONTRACT);
    // Отбор владельца + выборка договоров + одна догрузка валюты пачкой.
    expect(f.gets.length - before).toBeLessThanOrEqual(4);
  });
});

describe("закрытые и запрещённые — ни вариантами, ни подстановкой", () => {
  it("bankAccountPick: закрытый счёт по GUID — not_found с пояснением, кандидаты — только действующие", async () => {
    const f = fake1C({ store: store() });
    const r = await bankAccountPick(f.conn, { organization: ORG, text: CLOSED_ACC });
    expect(r.status).toBe("not_found");
    expect(r.note ?? "").toMatch(/закрыт/);
    expect(r.guid).toBeUndefined();
    expect(r.candidates.map((h) => h.guid)).not.toContain(CLOSED_ACC);
  });

  it("Lookups: закрытый счёт не проходит и по GUID, и по номеру", async () => {
    const f = fake1C({ store: store() });
    const lookup = new Lookups(f.conn, new Set(Object.keys(f.store)), 7, "2026-12-19", false);
    lookup.org = ORG;
    expect(await lookup.pick("bank_account", CLOSED_ACC)).toMatchObject({
      status: "not_found",
      candidates: [],
    });
    expect(await lookup.pick("bank_account", "KZ000CLOSED2")).toMatchObject({ status: "not_found" });
  });

  it("план счетов: запрещённый к проводкам и удалённый — не варианты даже по точному коду/GUID", async () => {
    const f = fake1C({ store: store() });
    const lookup = new Lookups(f.conn, new Set(Object.keys(f.store)), 7, "2026-12-19", false);
    lookup.org = ORG;
    expect(await lookup.pick("account", "7210", "ChartOfAccounts_Типовой")).toMatchObject({
      status: "found",
      guid: ACC_OK,
    });
    for (const q of ["7211", ACC_FORBIDDEN, "7212", ACC_DELETED]) {
      const r = await lookup.pick("account", q, "ChartOfAccounts_Типовой");
      expect(r, q).toMatchObject({ status: "not_found", candidates: [] });
      expect(r.guid).toBeUndefined();
    }
    // Без явного ввода случайные счета не листаются.
    expect(await lookup.pick("account", "", "ChartOfAccounts_Типовой")).toMatchObject({
      status: "missing",
      candidates: [],
    });
  });

  it("статьи затрат отбираются по известной организации, чужая — не вариант", async () => {
    const f = fake1C({ store: store() });
    const lookup = new Lookups(f.conn, new Set(Object.keys(f.store)), 7, "2026-12-19", false);
    lookup.org = ORG;
    const r = await lookup.pick("cost_article", "Прочие", "Catalog_СтатьиЗатрат");
    expect(r.candidates.map((h) => h.guid)).toContain(ART_ORG);
    expect(r.candidates.map((h) => h.guid)).not.toContain(ART_FOREIGN);
    // Прямой вызов catalogPick с организацией — та же область.
    const direct = await catalogPick(f.conn, "Catalog_СтатьиЗатрат", "Прочие", 7, { org: ORG });
    expect(direct.candidates.map((h) => h.guid)).not.toContain(ART_FOREIGN);
  });
});

it("редкий вид договора сохраняется только при явной ссылке и проверенной области", async () => {
  const source = store();
  const original = source.Catalog_ДоговорыКонтрагентов!.find((v) => v.Ref_Key === KZT_CONTRACT)!;
  const chosen = id(885);
  source.Catalog_ДоговорыКонтрагентов!.push(
    { ...original, Ref_Key: chosen, ВидДоговора: "Прочее" },
    { ...original, Ref_Key: id(886), ВидДоговора: "Прочее", Организация_Key: ORG2 },
    { ...original, Ref_Key: id(887), ВидДоговора: "Прочее", Owner_Key: id(895) },
    { ...original, Ref_Key: id(888), ВидДоговора: "Прочее", DeletionMark: true },
    { ...original, Ref_Key: id(889), ВидДоговора: "Прочее", ВалютаВзаиморасчетов_Key: USD },
    {
      ...original,
      Ref_Key: id(890),
      ВидДоговора: "Прочее",
      ДатаОкончанияДействияДоговора: "2025-03-31T00:00:00",
    },
  );
  const f = fake1C({ store: source, honorSelect: true });
  const pick = (text?: string) => contractCandidates(f.conn, { ...baseArgs, strict: true, text });
  const automatic = await pick();
  expect(automatic.guid).toBe(KZT_CONTRACT);
  expect(automatic.candidates.map((h) => h.guid)).not.toContain(chosen);
  expect(await pick(chosen)).toMatchObject({
    status: "found",
    guid: chosen,
    note: expect.stringContaining("Прочее"),
  });
  for (const id0 of [886, 887, 888, 889, 890]) {
    const result = await pick(id(id0));
    expect(result.guid).toBeUndefined();
    expect(result.candidates.map((c) => c.guid)).not.toContain(id(id0));
  }
});

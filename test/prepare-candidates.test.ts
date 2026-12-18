import { describe, expect, it } from "vitest";
import {
  abbreviationAliases,
  contractCandidates,
  counterpartyCandidates,
  embeddedTaxId,
  nomenclatureCandidates,
  organizationCandidates,
} from "../src/core/prepare/candidates.js";
import { catalogCandidates, quotedPart } from "../src/tools/catalog-lookup.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  ORG,
  SERVICE,
  SERVICE_NAME,
  type Store,
} from "./support/fake-1c.js";

/** Подбор вариантов для read.document.prepare_document: ничего не бросает, на поле — статус и варианты. */

const PUPKI_A = id(101);
const PUPKI_B = id(102);
const SIDOROV = id(103);

function store(): Store {
  const s = baseStore();
  s.Catalog_Контрагенты!.push(
    {
      Ref_Key: PUPKI_A,
      Description: 'ТОО "Пупки"',
      НаименованиеПолное: 'Товарищество с ограниченной ответственностью "Пупки"',
      ИдентификационныйКодЛичности: "180840012345",
      DeletionMark: false,
    },
    {
      Ref_Key: PUPKI_B,
      Description: "ТОО «Пупки»",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "231140098765",
      DeletionMark: false,
    },
    {
      Ref_Key: SIDOROV,
      Description: "ИП Сидоров Абай",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "850101300999",
      DeletionMark: false,
    },
    {
      Ref_Key: id(104),
      Description: "ИП Сидоров Абай (старый)",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "850101300998",
      DeletionMark: true,
    },
  );
  s.Catalog_Номенклатура!.push(
    {
      Ref_Key: id(201),
      Code: "00000000201",
      Description: "Ноутбук HP",
      НаименованиеПолное: "Ноутбук HP",
      Услуга: false,
      IsFolder: false,
      DeletionMark: false,
    },
    {
      Ref_Key: id(202),
      Code: "00000000202",
      Description: "Услуги",
      НаименованиеПолное: "",
      Услуга: false,
      IsFolder: true,
      DeletionMark: false,
    },
    {
      Ref_Key: id(203),
      Code: "00000000203",
      Description: "Разработка сайта (удалено)",
      НаименованиеПолное: "",
      Услуга: true,
      IsFolder: false,
      DeletionMark: true,
    },
  );
  return s;
}

describe("предобработка запроса", () => {
  it("текст в кавычках, БИН внутри строки, сокращения", () => {
    expect(quotedPart("тоо „пупки“")).toBe("пупки");
    expect(quotedPart('ТОО "Пупки"')).toBe("Пупки");
    expect(quotedPart("ТОО Пупки")).toBeUndefined();
    expect(embeddedTaxId("ТОО Пупки, БИН 180840012345")).toBe("180840012345");
    expect(embeddedTaxId("180840012345")).toBeUndefined();
    expect(abbreviationAliases("разработка ПО")).toEqual([
      "разработка программного обеспечения",
      "разработка программное обеспечение",
    ]);
    expect(abbreviationAliases("разработка сайта")).toEqual([]);
  });
});

describe("контрагент", () => {
  it("«тоо „пупки“»: два контрагента с этим названием и разными БИН — choose, без подстановки", async () => {
    const f = fake1C({ store: store() });
    const r = await counterpartyCandidates(f.conn, "тоо „пупки“");
    expect(r.status).toBe("choose");
    expect(r.guid).toBeUndefined();
    expect(r.note).toMatch(/2 контрагента с этим названием, разные БИН/);
    expect(r.candidates.map((c) => c.bin).sort()).toEqual(["180840012345", "231140098765"]);
    expect(r.candidates.every((c) => c.score === 1)).toBe(true);
  });

  it("БИН целиком, часть БИН и БИН внутри строки — found", async () => {
    const f = fake1C({ store: store() });
    expect(await counterpartyCandidates(f.conn, "180840012345")).toMatchObject({
      status: "found",
      guid: PUPKI_A,
      note: "по БИН/ИИН 180840012345",
    });
    expect(await counterpartyCandidates(f.conn, "98765")).toMatchObject({ status: "found", guid: PUPKI_B });
    expect(await counterpartyCandidates(f.conn, "Пупки, БИН 231140098765")).toMatchObject({
      status: "found",
      guid: PUPKI_B,
    });
    expect(await counterpartyCandidates(f.conn, "999999999999")).toMatchObject({ status: "not_found" });
  });

  it("латиница и опечатка — probable (подставлено, но спросить); помеченный на удаление не предлагается", async () => {
    const f = fake1C({ store: store() });
    const latin = await counterpartyCandidates(f.conn, "Sidorov");
    expect(latin).toMatchObject({ status: "probable", guid: SIDOROV });
    expect(latin.candidates.map((c) => c.guid)).not.toContain(id(104));
    const typo = await counterpartyCandidates(f.conn, "Сидаров Абай");
    expect(typo.status === "probable" || typo.status === "found").toBe(true);
    expect(typo.guid).toBe(SIDOROV);
    expect(await counterpartyCandidates(f.conn, "tradespace")).toMatchObject({
      status: "found",
      guid: BUYER,
    });
  });

  it("ничего похожего — not_found без вариантов", async () => {
    const f = fake1C({ store: store() });
    expect(await counterpartyCandidates(f.conn, "Омега Логистикс")).toMatchObject({
      status: "not_found",
      candidates: [],
    });
  });
});

describe("номенклатура", () => {
  it("«разработка по»: вариант по расшифровке ПО, но не подстановка", async () => {
    const f = fake1C({ store: store() });
    const r = await nomenclatureCandidates(f.conn, "разработка по", { service: true });
    expect(r.status).toBe("choose");
    expect(r.guid).toBeUndefined();
    expect(r.candidates[0]).toMatchObject({ guid: SERVICE, name: SERVICE_NAME, kind: "service" });
  });

  it("точное название — found; товар вместо услуги — только вариант; папки и помеченные исключены", async () => {
    const f = fake1C({ store: store() });
    expect(await nomenclatureCandidates(f.conn, SERVICE_NAME.toUpperCase(), { service: true })).toMatchObject(
      {
        status: "found",
        guid: SERVICE,
      },
    );
    const goods = await nomenclatureCandidates(f.conn, "Ноутбук HP", { service: true });
    expect(goods).toMatchObject({ status: "choose", candidates: [{ guid: id(201), kind: "goods" }] });
    expect(goods.note).toMatch(/товар, а нужна услуга/);
    const site = await nomenclatureCandidates(f.conn, "разработка сайта", { service: true });
    expect(site).toMatchObject({ status: "found", guid: id(11) });
    const folder = await catalogCandidates(f.conn, "Catalog_Номенклатура", "Услуги");
    expect(folder.candidates.map((h) => h.ref)).not.toContain(id(202));
  });

  it("лимит вариантов; длинный запрос не ломает отбор (адрес < 8 КБ, ≤ 70 or); нет НаименованиеПолное eq", async () => {
    const s = store();
    for (let i = 0; i < 30; i++)
      s.Catalog_Номенклатура!.push({
        Ref_Key: id(300 + i),
        Code: String(300 + i),
        Description: `Консультация юриста ${i}`,
        НаименованиеПолное: "",
        Услуга: true,
        IsFolder: false,
        DeletionMark: false,
      });
    const f = fake1C({ store: s });
    const r = await nomenclatureCandidates(f.conn, "консультация", { service: true, limit: 7 });
    expect(r.status).toBe("choose");
    expect(r.candidates).toHaveLength(7);
    const long = await nomenclatureCandidates(f.conn, "услуга ".repeat(150) + "консультация", {
      service: true,
    });
    expect(["choose", "not_found", "probable"]).toContain(long.status);
    expect(f.gets.some((g) => /НаименованиеПолное eq/.test(g))).toBe(false);
  });
});

describe("договор и организация", () => {
  it("договор покупателя: единственный — found; нет — will_create «Договор б/н»; поставщику — not_found", async () => {
    const f = fake1C({ store: store() });
    const base = { organization: ORG, date: "2026-12-16" };
    expect(
      await contractCandidates(f.conn, { ...base, counterparty: BUYER, kind: "СПокупателем" }),
    ).toMatchObject({ status: "found", guid: CONTRACT, name: "Договор б/н" });
    expect(
      await contractCandidates(f.conn, { ...base, counterparty: PUPKI_A, kind: "СПокупателем" }),
    ).toMatchObject({ status: "will_create", name: "Договор б/н" });
    const supplier = await contractCandidates(f.conn, { ...base, counterparty: BUYER, kind: "СПоставщиком" });
    expect(supplier.status).toBe("not_found");
    expect(supplier.note).toMatch(/вид договора уточните/);
  });

  // Решение владельца «по договорам предлагай выбор»: «последний по дате» больше не выбирается.
  it("несколько договоров: без основного — choose с вариантами; основной — found; текст — однозначный или choose", async () => {
    const s = store();
    s.Catalog_ДоговорыКонтрагентов!.push({
      ...s.Catalog_ДоговорыКонтрагентов![0]!,
      Ref_Key: id(31),
      Description: "Договор № 7 от 01.11.2026",
      НомерДоговора: "7",
      ДатаДоговора: "2026-11-01T00:00:00",
    });
    const f = fake1C({ store: s });
    const r = await contractCandidates(f.conn, {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем",
    });
    expect(r).toMatchObject({
      status: "choose",
      note: "2 договора «С покупателем», основной договор среди них не задан",
    });
    expect(r).not.toHaveProperty("guid");
    expect(r.candidates.map((c) => c.guid).sort()).toEqual([CONTRACT, id(31)].sort());
    expect(r.candidates.find((c) => c.guid === id(31))).toMatchObject({ number: "7", date: "2026-11-01" });
    const main = await contractCandidates(f.conn, {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем",
      mainContract: CONTRACT,
    });
    expect(main).toMatchObject({ status: "found", guid: CONTRACT, note: "основной договор" });
    expect(main.candidates).toHaveLength(2);
    const missing = await contractCandidates(f.conn, {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем",
      text: "Аренда склада",
      mainContract: CONTRACT,
    });
    expect(missing).toMatchObject({
      status: "choose",
      note: "«Аренда склада» у контрагента не найден — выберите из его договоров",
    });
    expect(missing).not.toHaveProperty("guid");
    expect(missing.candidates).toHaveLength(2);
    const byNumber = await contractCandidates(f.conn, {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем",
      text: "б/н",
    });
    expect(byNumber).toMatchObject({ status: "found", guid: CONTRACT });
    // Под текст подходят оба — choose, основной договор не решает за бухгалтера.
    const both = await contractCandidates(f.conn, {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем",
      text: "договор",
      mainContract: CONTRACT,
    });
    expect(both).toMatchObject({ status: "choose", note: "под «договор» 2 договора" });
    expect(both.candidates.map((c) => c.guid).sort()).toEqual([CONTRACT, id(31)].sort());
  });

  // FIX5: текст — среди договоров любого вида; договоры другого вида — только вариантами.
  it("текст подходит к договору «Прочее» (полное название) и к договору с покупателем — choose с обоими", async () => {
    const s = store();
    const base = s.Catalog_ДоговорыКонтрагентов![0]!;
    s.Catalog_ДоговорыКонтрагентов!.push(
      {
        ...base,
        Ref_Key: id(32),
        Description: "Договор на Разработку Программного Обеспечения",
        НомерДоговора: "15/23",
        ДатаДоговора: "2023-05-01T00:00:00",
        ВидДоговора: "Прочее",
      },
      {
        ...base,
        Ref_Key: id(33),
        Description:
          "Договор на разработку программного обеспечения (услуга: Разработка программного обеспечения)",
        НомерДоговора: "12/2026",
        ДатаДоговора: "2026-02-01T00:00:00",
      },
    );
    const f = fake1C({ store: s });
    const base2 = {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем" as const,
    };
    const r = await contractCandidates(f.conn, {
      ...base2,
      text: "договор на разработку программного обеспечения",
    });
    expect(r).toMatchObject({
      status: "choose",
      note: "под «договор на разработку программного обеспечения» 2 договора",
    });
    expect(r).not.toHaveProperty("guid");
    expect(r.candidates).toEqual([
      expect.objectContaining({ guid: id(33), number: "12/2026", date: "2026-02-01", kind: "СПокупателем" }),
      expect.objectContaining({ guid: id(32), number: "15/23", date: "2023-05-01", kind: "Прочее" }),
    ]);
    expect(await contractCandidates(f.conn, { ...base2, text: id(32) })).toMatchObject({
      status: "probable",
      note: "Выбранный договор: вид «Прочее», а нужен «С покупателем»",
    });
    // Единственное совпадение чужого вида — probable (подставлено, но с вопросом).
    expect(await contractCandidates(f.conn, { ...base2, text: "№ 15/23" })).toMatchObject({
      status: "probable",
      guid: id(32),
      note: "«№ 15/23»: вид «Прочее», а нужен «С покупателем»",
    });
  });

  it("договоров нужного вида нет, есть другие: покупателю — choose и «создать», «б/н» — will_create; поставщику — not_found со списком", async () => {
    const s = store();
    const base = s.Catalog_ДоговорыКонтрагентов![0]!;
    s.Catalog_ДоговорыКонтрагентов = [
      { ...base, Ref_Key: id(34), Description: "Без договора", НомерДоговора: "", ВидДоговора: "Прочее" },
      { ...base, Ref_Key: id(35), Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
    ];
    const f = fake1C({ store: s });
    const opts = {
      organization: ORG,
      date: "2026-12-16",
      counterparty: BUYER,
      kind: "СПокупателем" as const,
      mainContract: id(35),
    };
    const ask = await contractCandidates(f.conn, opts);
    expect(ask).toMatchObject({
      status: "choose",
      createOption: true,
      note: "договоров «С покупателем» нет, есть другие — выберите или создайте новый «Договор б/н»",
    });
    expect(ask.candidates).toEqual([
      {
        guid: id(35),
        name: "24-T",
        number: "24-T",
        date: "2026-10-08",
        kind: "Прочее",
        main: true,
        score: 1,
      },
      { guid: id(34), name: "Без договора", date: "2026-10-08", kind: "Прочее", score: 1 },
    ]);
    // Текст не найден — тот же выбор.
    expect(await contractCandidates(f.conn, { ...opts, text: "Договор аренды" })).toMatchObject({
      status: "choose",
      createOption: true,
    });
    for (const text of ["б/н", "Без договора"])
      expect(await contractCandidates(f.conn, { ...opts, text }), text).toMatchObject({
        status: "will_create",
        name: "Договор б/н",
        contractArg: "б/н",
      });
    // Договоров нет вовсе — will_create без contractArg, как раньше.
    const none = await contractCandidates(f.conn, { ...opts, counterparty: PUPKI_A });
    expect(none).toMatchObject({ status: "will_create" });
    expect(none).not.toHaveProperty("contractArg");
    const supplier = await contractCandidates(f.conn, { ...opts, kind: "СПоставщиком" });
    expect(supplier).toMatchObject({ status: "not_found" });
    expect(supplier.candidates.map((c) => [c.guid, c.main])).toEqual([
      [id(35), true],
      [id(34), undefined],
    ]);
  });

  it("организация: не задана — единственная в базе; по БИН и по названию; неизвестная — not_found", async () => {
    const f = fake1C({ store: store() });
    expect(await organizationCandidates(f.conn, undefined)).toMatchObject({
      status: "found",
      guid: ORG,
      note: "единственная в базе",
    });
    expect(await organizationCandidates(f.conn, "123123123123")).toMatchObject({
      status: "found",
      guid: ORG,
    });
    expect(await organizationCandidates(f.conn, "aru market")).toMatchObject({ status: "found", guid: ORG });
    expect((await organizationCandidates(f.conn, "Рога и копыта")).status).toBe("not_found");
  });
});

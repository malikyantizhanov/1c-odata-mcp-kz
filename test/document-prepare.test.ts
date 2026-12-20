/* eslint-disable @typescript-eslint/no-explicit-any -- разбор structuredContent в проверках */
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepareDocumentDraft } from "../src/core/prepare/index.js";
import { withReadOnlyCall } from "../src/odata/read-only-scope.js";
import {
  baseStore,
  BUYER,
  CONTRACT,
  fake1C,
  id,
  KZT,
  ORG,
  SERVICE,
  SERVICE_NAME,
  type Row,
  type Store,
} from "./support/fake-1c.js";

/**
 * read.document.prepare_document на подставной 1С: три вида × сценарии (всё найдено, неоднозначный контрагент,
 * нет номенклатуры, договор будет создан / нет у поставщика, НДС, статья затрат по образцу), полный цикл
 * «prepare → create_nomenclature → prepare», читаемый вид (TOON) и гарантия «только чтение»: ни POST/PATCH,
 * ни записи в журнал операций.
 */

const TOOL = "read.document.prepare_document";
const PUPKI_A = id(101);
const PUPKI_B = id(102);
const SUPPLIER = id(103);
const RECEIPT = "Document_ПоступлениеТоваровУслуг";
const SALES = "Document_РеализацияТоваровУслуг";
const ACC_7210 = id(241);
const ART = id(211);
const DATE = "2026-12-16";

function store(opts: { vatPayer?: boolean } = {}): Store {
  const s = baseStore();
  if (opts.vatPayer) s.Catalog_Организации![0]!.НомерСвидетельстваПоНДС = "12345";
  s.Catalog_БанковскиеСчета![0]!.DeletionMark = false;
  s.Catalog_Контрагенты!.push(
    {
      Ref_Key: PUPKI_A,
      Description: 'ТОО "Пупки"',
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "180840012345",
      ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      DeletionMark: false,
    },
    {
      Ref_Key: PUPKI_B,
      Description: "ТОО «Пупки»",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "231140098765",
      ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      DeletionMark: false,
    },
    {
      Ref_Key: SUPPLIER,
      Description: "ТОО Альфа Сервис",
      НаименованиеПолное: "",
      ИдентификационныйКодЛичности: "990440001122",
      ОсновнойДоговорКонтрагента_Key: "00000000-0000-0000-0000-000000000000",
      DeletionMark: false,
    },
  );
  s.Catalog_ДоговорыКонтрагентов!.push({
    ...s.Catalog_ДоговорыКонтрагентов![0]!,
    Ref_Key: id(104),
    Description: "Договор поставки № 5",
    НомерДоговора: "5",
    Owner_Key: SUPPLIER,
    ВидДоговора: "СПоставщиком",
  });
  s.Catalog_СтатьиЗатрат = [
    { Ref_Key: ART, Code: "000000104", Description: "Прочие расходы", IsFolder: false, DeletionMark: false },
    {
      Ref_Key: id(212),
      Code: "000000105",
      Description: "Комиссия банка",
      IsFolder: false,
      DeletionMark: false,
    },
  ];
  s.ChartOfAccounts_Типовой = [
    {
      Ref_Key: ACC_7210,
      Code: "7210",
      Description: "Административные расходы",
      DeletionMark: false,
      ЗапретитьИспользоватьВПроводках: false,
    },
  ];
  s[RECEIPT] = [
    {
      Ref_Key: id(300),
      Number: "00000000012",
      Date: "2026-11-20T10:00:00",
      Posted: true,
      DeletionMark: false,
      ВидОперации: "Услуги",
      Организация_Key: ORG,
      Контрагент_Key: SUPPLIER,
      ДоговорКонтрагента_Key: id(104),
      ВалютаДокумента_Key: KZT,
      КурсВзаиморасчетов: 1,
      КратностьВзаиморасчетов: 1,
      СуммаВключаетНДС: false,
      СуммаДокумента: 125000,
      УчитыватьНДС: true,
      Услуги: [
        {
          LineNumber: "1",
          Номенклатура_Key: SERVICE,
          Содержание: "Услуги по договору",
          Количество: 1,
          Цена: 125000,
          Сумма: 125000,
          СтавкаНДС_Key: id(260),
          СуммаНДС: 0,
          СчетЗатратБУ_Key: ACC_7210,
          СубконтоЗатратБУ1: ART,
          СубконтоЗатратБУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
          СчетУчетаНДС_Key: id(261),
          НДСВидОборота: "Услуги",
          СчетЗатратНУ_Key: id(263),
          СубконтоЗатратНУ1: ART,
          СубконтоЗатратНУ1_Type: "StandardODATA.Catalog_СтатьиЗатрат",
        },
      ],
    },
  ];
  s[SALES] = [];
  return s;
}

function setup(opts: { vatPayer?: boolean; readOnly?: boolean; store?: Store } = {}) {
  const f = fake1C({ store: opts.store ?? store(opts), readOnly: opts.readOnly ?? false });
  const prepare = async (args: Row) => {
    const r = await f.call(TOOL, { date: DATE, ...args });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return {
      data: r.structuredContent as Record<string, any>,
      text: (r.content[0] as { text: string }).text,
    };
  };
  return { f, prepare };
}

/** После prepare: в 1С ничего не ушло, журнал операций пуст. */
function expectNothingWritten(f: ReturnType<typeof fake1C>) {
  expect(f.posts).toEqual([]);
  expect(f.patches).toEqual([]);
  expect(f.sets).toEqual([]);
  expect(f.actions).toEqual([]);
  expect(readdirSync(f.conn.behavior.writeJournalDir!)).toEqual([]);
}

const field = (data: Record<string, any>, name: string) =>
  (data.fields as Array<Record<string, any>>).find((x) => x.field === name);
/** Строка «Услуги» ответа (lines, с 1). */
const line = (data: Record<string, any>, n: number) =>
  (data.lines as Array<Record<string, any>>).find((x) => x.line === n);

describe("счёт на оплату (invoice)", () => {
  it("«тоо „пупки“» и «разработка по»: два контрагента, договор ждёт, услуга — вариант по сокращению", async () => {
    const { f, prepare } = setup();
    const { data, text } = await prepare({
      documentType: "invoice",
      draft: {
        counterparty: "тоо „пупки“",
        services: [{ nomenclature: "разработка по", quantity: 1, price: 5000 }],
      },
    });
    expect(data).toMatchObject({
      ready: false,
      nextStep: "ask_user",
      documentType: "invoice",
      entitySet: "Document_СчетНаОплатуПокупателю",
      organization: { guid: ORG, name: "Aru Market ИП", vatPayer: false },
    });
    expect(field(data, "organization")).toMatchObject({ status: "found", note: "единственная в базе" });
    expect(field(data, "counterparty")).toMatchObject({ status: "choose" });
    expect(field(data, "contract")).toMatchObject({ status: "blocked" });
    expect(field(data, "currency")).toMatchObject({ status: "default", guid: KZT, name: "KZT" });
    expect(field(data, "bank_account")).toMatchObject({
      status: "default",
      note: "основной счёт организации",
    });
    // строки — таблицей lines; в fields — только шапка
    expect(line(data, 1)).toMatchObject({ status: "choose", quantity: 1, price: 5000 });
    expect(line(data, 1)!.note).toMatch(/по расшифровке сокращения/);
    expect(field(data, "services[0].nomenclature")).toBeUndefined();
    expect(data.candidates.counterparty.map((c: any) => c.bin).sort()).toEqual([
      "180840012345",
      "231140098765",
    ]);
    expect(data.candidates["services[0].nomenclature"][0]).toMatchObject({ guid: SERVICE, kind: "service" });
    expect(data.questions.map((q: any) => q.field)).toEqual(["counterparty", "services[0].nomenclature"]);
    expect(data.questions[0].text).toMatch(/БИН 180840012345 или 231140098765/);
    expect(data.actions).toBeUndefined();
    expect(data.writeWith).toBeUndefined();
    expect(text.split("\n")[0]).toBe("# Подготовить документ");
    expect(text).toMatch(/fields\[\d+\]\{field,label,required,status,guid,name,note\}:/);
    expect(text).toMatch(/lines\[1\]\{line,status,quantity,price,note\}:/);
    expect(text.length).toBeLessThan(6000);
    expect(text.replace(/elapsed_ms: \d+/, "elapsed_ms: <ms>")).toMatchSnapshot();
    expectNothingWritten(f);
  });

  it("услуги нет в базе → create_missing и действие create_nomenclature (args как есть); договор будет создан", async () => {
    const { f, prepare } = setup();
    const { data, text } = await prepare({
      documentType: "счёт на оплату",
      draft: {
        counterparty: "180840012345",
        services: [{ nomenclature: "настройка 1с-битрикс", price: 5000 }],
      },
    });
    expect(data).toMatchObject({ ready: false, nextStep: "create_missing" });
    expect(field(data, "counterparty")).toMatchObject({ status: "found", guid: PUPKI_A });
    expect(field(data, "contract")).toMatchObject({ status: "will_create", name: "Договор б/н" });
    expect(line(data, 1)).toMatchObject({ status: "not_found", price: 5000 });
    expect(data.actions).toEqual([
      {
        tool: "write.catalog.create_nomenclature",
        args: { name: "Настройка 1с-битрикс", isService: true },
        line: 1,
      },
    ]);
    expect(data.consent).toMatch(/confirm=false.*«да».*read\.document\.prepare_document/s);
    // одна не найденная услуга — вопрос с названием под ключом строки
    expect(data.questions).toContainEqual({
      field: "services[0].nomenclature",
      text: "Услуги «Настройка 1с-битрикс» в базе нет. Завести новую услугу с этим названием?",
    });
    expect(data.notes).toContain("Ничего не создано.");
    // Аргументы действия — как есть (isService, не is_service).
    expect(text).toMatch(/args\{name,isService\}/);
    expect(text).not.toMatch(/is_service/);
    expect(text.replace(/elapsed_ms: \d+/, "elapsed_ms: <ms>")).toMatchSnapshot();
    expectNothingWritten(f);
  });

  it("всё найдено → ready, write_with для quick_invoice; его предпросмотр с этими args — ready", async () => {
    const { f, prepare } = setup();
    const { data, text } = await prepare({
      documentType: "СчетНаОплатуПокупателю",
      draft: {
        counterparty: "tradespace",
        services: [{ nomenclature: SERVICE_NAME.toLowerCase(), price: 5000 }],
      },
    });
    expect(data).toMatchObject({ ready: true, nextStep: "write_preview", questions: [], candidates: {} });
    expect(field(data, "contract")).toMatchObject({ status: "found", guid: CONTRACT });
    expect(data.writeWith).toEqual({
      tool: "write.sales.quick_invoice",
      args: {
        organization: ORG,
        buyer: BUYER,
        contract: CONTRACT,
        date: DATE,
        lines: [{ ref: SERVICE, kind: "service", quantity: 1, price: 5000 }],
      },
    });
    // В тексте аргументы — как есть: ref и buyer не превращаются в {guid, name}.
    expect(text).toMatch(/lines\[1\]\{ref,kind,quantity,price\}:/);
    expect(text).toContain(`buyer: ${BUYER}`);
    expect(text.replace(/elapsed_ms: \d+/, "elapsed_ms: <ms>")).toMatchSnapshot();
    expectNothingWritten(f);
    const preview = await f.call(data.writeWith.tool, { ...data.writeWith.args, confirm: false });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({ dryRun: true, ready: true });
    expect(f.posts).toEqual([]);
  });

  // Решение владельца «по договорам предлагай выбор»: неоднозначный договор — вопрос с вариантами, а не подстановка.
  it("договор неоднозначен (несколько без основного, текст не найден) — вопрос с вариантами, ready:false", async () => {
    const s = store();
    s.Catalog_ДоговорыКонтрагентов!.push({
      ...s.Catalog_ДоговорыКонтрагентов![0]!,
      Ref_Key: id(105),
      Description: "Договор № 9",
      НомерДоговора: "9",
      ДатаДоговора: "2026-11-01T00:00:00",
    });
    const { f, prepare } = setup({ store: s });
    const draft = { counterparty: BUYER, services: [{ nomenclature: SERVICE, price: 100 }] };
    for (const contract of [undefined, "Договор аренды склада"]) {
      const { data } = await prepare({ documentType: "invoice", draft: { ...draft, contract } });
      expect(data, String(contract)).toMatchObject({ ready: false, nextStep: "ask_user" });
      expect(field(data, "contract")).toMatchObject({ status: "choose" });
      expect(field(data, "contract")).not.toHaveProperty("guid");
      expect(data.candidates.contract.map((c: any) => c.guid).sort()).toEqual([CONTRACT, id(105)].sort());
      const q = data.questions.find((x: any) => x.field === "contract");
      expect(q.text).toMatch(
        /^Какой договор: «Договор б\/н» \(№ б\/н.*\), «Договор № 9» \(№ 9 от 2026-11-01\)\?/,
      );
      if (contract) expect(q.text).toContain(`«${contract}» у контрагента не найден`);
      expect(data.writeWith).toBeUndefined();
    }
    // Ответ бухгалтера — номер договора: однозначно, ready.
    const { data } = await prepare({ documentType: "invoice", draft: { ...draft, contract: "№ 9" } });
    expect(data).toMatchObject({ ready: true });
    expect(field(data, "contract")).toMatchObject({ status: "found", guid: id(105) });
    expect(data.writeWith.args.contract).toBe(id(105));
    expectNothingWritten(f);
  });

  // FIX5: у покупателя только договоры «Прочее» — prepare и инструмент записи ведут себя одинаково: выбор.
  it("договоров «С покупателем» нет, есть «Прочее» (основной) — вопрос с вариантом «б/н»; ответ «б/н» — создать", async () => {
    const s = store();
    const base = s.Catalog_ДоговорыКонтрагентов![0]!;
    s.Catalog_ДоговорыКонтрагентов = [
      { ...base, Ref_Key: id(106), Description: "24-T", НомерДоговора: "24-T", ВидДоговора: "Прочее" },
      { ...base, Ref_Key: id(107), Description: "Без договора", НомерДоговора: "", ВидДоговора: "Прочее" },
      s.Catalog_ДоговорыКонтрагентов![1]!, // договор поставщика — другого контрагента
    ];
    s.Catalog_Контрагенты![0]!.ОсновнойДоговорКонтрагента_Key = id(106);
    const { f, prepare } = setup({ store: s });
    const draft = { counterparty: BUYER, services: [{ nomenclature: SERVICE, price: 100 }] };
    const { data } = await prepare({ documentType: "invoice", draft });
    expect(data).toMatchObject({ ready: false, nextStep: "ask_user" });
    expect(field(data, "contract")).toMatchObject({ status: "choose" });
    expect(field(data, "contract")).not.toHaveProperty("guid");
    expect(data.candidates.contract).toEqual([
      expect.objectContaining({ guid: id(106), kind: "Прочее", main: true }),
      expect.objectContaining({ guid: id(107), kind: "Прочее" }),
    ]);
    expect(data.questions.find((x: any) => x.field === "contract").text).toBe(
      "Какой договор: «24-T» (№ 24-T от 2026-10-08, Прочее, основной), «Без договора» (Прочее) — или создать " +
        "«Договор б/н» (С покупателем; ответ «б/н»)? (договоров «С покупателем» нет, есть другие — выберите или " +
        "создайте новый «Договор б/н»)",
    );
    expect(data.writeWith).toBeUndefined();
    // Инструмент записи без contract — тот же выбор, а не «24-T» и не молчаливый «Договор б/н».
    const quick = await f.call("write.sales.quick_invoice", {
      buyer: BUYER,
      date: DATE,
      lines: [{ ref: SERVICE, kind: "service", quantity: 1, price: 100 }],
    });
    expect(quick.structuredContent).toMatchObject({ ready: false, choices: [{ field: "contract" }] });
    // Ответ «б/н» — will_create, contract «б/н» в write_with; предпросмотр записи создаёт «Договор б/н».
    const answer = await prepare({ documentType: "invoice", draft: { ...draft, contract: "б/н" } });
    expect(answer.data).toMatchObject({ ready: true, nextStep: "write_preview" });
    expect(field(answer.data, "contract")).toMatchObject({ status: "will_create", name: "Договор б/н" });
    expect(answer.data.writeWith.args.contract).toBe("б/н");
    const preview = await f.call(answer.data.writeWith.tool, {
      ...answer.data.writeWith.args,
      confirm: false,
    });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({
      ready: true,
      contract: { action: "создать", name: "Договор б/н" },
    });
    expect(f.posts).toEqual([]);
  });

  it("плательщик НДС: ставка строки обязательна — по умолчанию 16%, в write_with — vatRate", async () => {
    const { prepare } = setup({ vatPayer: true });
    const { data } = await prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: SERVICE, quantity: 2, price: 100 }] },
    });
    expect(data.organization.vatPayer).toBe(true);
    expect(line(data, 1)).toMatchObject({
      status: "found",
      guid: SERVICE,
      quantity: 2,
      price: 100,
      vatRate: "16%",
    });
    expect(data.notes).toContain(
      "НДС: организация — плательщик НДС (по карточке); ставка строки по умолчанию 16% — уточните, если иная.",
    );
    expect(data.writeWith.args.lines).toEqual([
      { ref: SERVICE, kind: "service", quantity: 2, price: 100, vatRate: "16%" },
    ]);
    const nonPayer = await setup().prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: SERVICE, price: 100 }] },
    });
    expect(line(nonPayer.data, 1)!.vatRate).toBeUndefined();
    expect(nonPayer.data.notes).toContain("НДС не начисляется: организация не плательщик НДС (по карточке).");
  });

  it("контрагента нет → create_counterparty с запросом БИН; probable — подставлено с вопросом", async () => {
    const { prepare } = setup();
    const none = await prepare({
      documentType: "invoice",
      draft: { counterparty: "ТОО Омега Логистикс", services: [{ nomenclature: SERVICE, price: 1 }] },
    });
    expect(field(none.data, "counterparty")).toMatchObject({ status: "not_found" });
    expect(field(none.data, "contract")).toMatchObject({ status: "blocked" });
    expect(none.data.actions).toEqual([
      expect.objectContaining({
        tool: "write.counterparty.create_counterparty",
        args: { name: "ТОО Омега Логистикс" },
      }),
    ]);
    expect(none.data.questions[0].text).toMatch(/БИН\/ИИН/);
    expect(none.data.nextStep).toBe("create_missing");
    const partial = await prepare({
      documentType: "invoice",
      draft: { counterparty: "Альфа", services: [{ nomenclature: SERVICE, price: 1 }] },
    });
    expect(field(partial.data, "counterparty")).toMatchObject({ status: "probable", guid: SUPPLIER });
    expect(partial.data.ready).toBe(false);
    expect(partial.data.questions[0]).toMatchObject({ field: "counterparty" });
    expect(partial.data.questions[0].text).toMatch(/«ТОО Альфа Сервис» \(БИН 990440001122\)\?/);
    // опечатка, оценка 0.87 — только вариант
    const typo = await prepare({
      documentType: "invoice",
      draft: { counterparty: "Альфа Сервиз", services: [{ nomenclature: SERVICE, price: 1 }] },
    });
    expect(field(typo.data, "counterparty")).toMatchObject({ status: "choose" });
    expect(typo.data.candidates.counterparty[0]).toMatchObject({ guid: SUPPLIER });
  });

  it("полный цикл: prepare → create_nomenclature (предпросмотр → confirm) → prepare → found", async () => {
    const { f, prepare } = setup();
    const first = await prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: "Настройка 1С-Битрикс", price: 5000 }] },
    });
    const action = first.data.actions[0];
    expect(action.tool).toBe("write.catalog.create_nomenclature");
    const preview = await f.call(action.tool, { ...action.args, confirm: false });
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const created = await f.call(action.tool, {
      ...action.args,
      confirm: true,
      operationId: preview.structuredContent!.operationId,
    });
    expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
    const again = await prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: "Настройка 1С-Битрикс", price: 5000 }] },
    });
    expect(line(again.data, 1)).toMatchObject({
      status: "found",
      guid: created.structuredContent!.ref,
    });
    expect(again.data.ready).toBe(true);
  });

  it("одинаковые запросы в строках делят один список вариантов; не больше 60 строк вариантов", async () => {
    const s = store();
    for (let i = 0; i < 40; i++)
      s.Catalog_Номенклатура!.push({
        Ref_Key: id(500 + i),
        Code: String(500 + i),
        Description: `Консультация юриста ${i}`,
        НаименованиеПолное: "",
        Услуга: true,
        IsFolder: false,
        DeletionMark: false,
      });
    const { prepare } = setup({ store: s });
    const texts = [
      "консультация",
      "консультация юриста",
      "юриста",
      "консультации",
      "юрист",
      "консультацию",
      "юристы",
    ];
    const { data } = await prepare({
      documentType: "invoice",
      limit: 10,
      draft: {
        counterparty: BUYER,
        services: [...texts, "консультация"].map((nomenclature) => ({ nomenclature, price: 1 })),
      },
    });
    expect(data.candidates["services[7].nomenclature"]).toBeUndefined();
    expect(line(data, 8)!.note).toBe("как строка 1");
    const rows = Object.values(data.candidates as Record<string, unknown[]>).reduce(
      (n, l) => n + l.length,
      0,
    );
    expect(rows).toBeLessThanOrEqual(60);
    expect(data.notes.join(" ")).toMatch(/не больше 60/);
  });
});

describe("скорость: число запросов к 1С", () => {
  /** Store с n услугами «Услуга по договору k» (k = 1..n). */
  function withServices(n: number) {
    const s = store();
    for (let k = 1; k <= n; k++)
      s.Catalog_Номенклатура!.push({
        Ref_Key: id(800 + k),
        Code: String(800 + k),
        Description: `Услуга по договору ${k}`,
        НаименованиеПолное: "",
        Услуга: true,
        IsFolder: false,
        DeletionMark: false,
      });
    return s;
  }
  const run = async (s: Store, services: Row[]) => {
    const { f, prepare } = setup({ store: s });
    const before = f.gets.length;
    const { data, text } = await prepare({ documentType: "акт", draft: { counterparty: BUYER, services } });
    // requests в ответе — ровно столько GET ушло в подставную 1С
    expect(data.requests).toBe(f.gets.length - before);
    return { data, text, gets: f.gets.slice(before) };
  };

  it("N одинаковых строк — запросов столько же, сколько у одной строки", async () => {
    const line = { nomenclature: "услуга по договору 1", price: 100 };
    const one = await run(withServices(1), [line]);
    const ten = await run(
      withServices(1),
      Array.from({ length: 10 }, () => line),
    );
    expect(ten.data.ready).toBe(true);
    expect(ten.data.requests).toBe(one.data.requests);
  });

  it("15 разных найденных услуг — точные названия пакетом: запросов меньше, чем строк, и почти как у одной", async () => {
    const s = withServices(15);
    const one = await run(s, [{ nomenclature: "Услуга по договору 1", price: 100 }]);
    const many = await run(
      s,
      Array.from({ length: 15 }, (_, k) => ({ nomenclature: `услуга по договору ${k + 1}`, price: 100 })),
    );
    expect(many.data.ready).toBe(true);
    expect(many.data.writeWith.args.lines.map((l: Row) => l.ref)).toEqual(
      Array.from({ length: 15 }, (_, k) => id(801 + k)),
    );
    // одна строка — один запрос номенклатуры; 15 — несколько пакетов (URL ≤ 8 КБ), а не 15 и больше
    expect(many.data.requests - one.data.requests).toBeLessThanOrEqual(4);
    expect(many.data.requests).toBeLessThan(15);
    const nomenclature = many.gets.filter((g) => g.startsWith("Catalog_Номенклатура"));
    expect(nomenclature.length).toBeLessThanOrEqual(5);
    // повторов одного и того же чтения нет
    expect(new Set(many.gets).size).toBe(many.gets.length);
  });

  it("акт на 15 строк — ответ ≤ 5000 символов: строки одной таблицей, повторы — «как строка N», всё нужное есть", async () => {
    const s = withServices(12);
    const services = [
      ...Array.from({ length: 12 }, (_, k) => ({
        nomenclature: `Услуга по договору ${k + 1}`,
        quantity: k + 1,
        price: 1000 * (k + 1),
      })),
      { nomenclature: "Настройка квантового телепорта", price: 500 },
      { nomenclature: "настройка квантового телепорта", price: 700 },
      { nomenclature: "разработка по", price: 900 },
    ];
    const { data, text } = await run(s, services);
    expect(text.length).toBeLessThanOrEqual(5000);
    expect(data.lines).toHaveLength(15);
    expect(data.fields.map((f: Row) => f.field)).toEqual([
      "organization",
      "counterparty",
      "contract",
      "currency",
    ]);
    // найденные — guid и название, без примечаний
    expect(line(data, 3)).toEqual({
      line: 3,
      status: "found",
      guid: id(803),
      name: "Услуга по договору 3",
      quantity: 3,
      price: 3000,
    });
    // одинаковое не найденное — один вопрос, одно действие, вторая строка ссылается на первую
    expect(line(data, 13)).toMatchObject({ status: "not_found", price: 500 });
    expect(line(data, 14)).toMatchObject({ status: "not_found", price: 700, note: "как строка 13" });
    expect(data.actions.map((a: Row) => (a.args as Row).name)).toEqual(["Настройка квантового телепорта"]);
    expect(
      data.questions
        .map((q: Row) => q.field)
        .filter((f: string) => ["services[12].nomenclature", "services[13].nomenclature"].includes(f)),
    ).toEqual(["services[12].nomenclature"]);
    // вариант по сокращению — с кандидатом и вопросом
    expect(line(data, 15)).toMatchObject({ status: "choose" });
    expect(data.candidates["services[14].nomenclature"][0]).toMatchObject({ guid: SERVICE });
    expect(text).toMatch(/lines\[15\]\{line,status,guid,name,quantity,price,note\}:/);
    // заметки не повторяются
    expect(new Set(data.notes).size).toBe(data.notes.length);
  });

  it("акт на 15 строк, нет ни покупателя, ни услуг — ≤ 5000 символов: порядок согласия один раз, один вопрос об услугах", async () => {
    const names = [
      "Монтаж вентиляции в складском блоке",
      "Пусконаладка холодильных камер цеха",
      "Ремонт кровли административного здания",
      "Обслуживание лифтового оборудования",
      "Уборка прилегающей территории зимой",
      "Поверка весового оборудования склада",
      "Замена светильников в офисных залах",
      "Аудит пожарной сигнализации объекта",
      "Вывоз строительного мусора с участка",
      "Настройка видеонаблюдения парковки",
      "Профилактика котельной перед сезоном",
      "Покраска металлоконструкций навеса",
      "Дезинфекция помещений столовой цеха",
      "Монтаж ограждения вдоль подъездных путей",
      "Промывка системы отопления корпуса Б",
    ];
    const { f, prepare } = setup();
    const { data, text } = await prepare({
      documentType: "акт",
      draft: {
        counterparty: "ТОО Северный Ветер Инжиниринг Групп",
        services: names.map((nomenclature, k) => ({ nomenclature, quantity: k + 1, price: 75920 + k })),
      },
    });
    expect(text.length).toBeLessThanOrEqual(5000);
    expect(data.nextStep).toBe("create_missing");
    // что создать, каким инструментом и с какими аргументами — в actions; строка — line
    expect(data.actions).toEqual([
      {
        tool: "write.counterparty.create_counterparty",
        args: { name: "ТОО Северный Ветер Инжиниринг Групп" },
      },
      ...names.map((name, k) => ({
        tool: "write.catalog.create_nomenclature",
        args: { name, isService: true },
        line: k + 1,
      })),
    ]);
    // порядок согласия — один раз на ответ
    expect(data.consent).toMatch(/confirm=false.*«да».*read\.document\.prepare_document/s);
    expect(text.split("confirm=false").length - 1).toBe(1);
    expect(text.split(data.consent).length - 1).toBe(1);
    // вопросы: покупатель (без склейки «Покупательа») и один общий об услугах
    expect(data.questions).toEqual([
      {
        field: "counterparty",
        text: "Покупателя «ТОО Северный Ветер Инжиниринг Групп» в базе нет. Завести нового контрагента? Нужен БИН/ИИН (12 цифр).",
      },
      {
        field: "services",
        text: expect.stringMatching(/^В базе нет 15 услуг \(строки 1–15\): названия — в actions/),
      },
    ]);
    expect(text).not.toMatch(/Покупательа|Поставщика «/);
    // название услуги — один раз (в actions), в lines — без примечания
    for (const name of names) expect(text.split(name).length - 1).toBe(1);
    expect(line(data, 1)).toEqual({ line: 1, status: "not_found", quantity: 1, price: 75920 });
    expect(text).toMatch(/lines\[15\]\{line,status,quantity,price\}:/);
    expectNothingWritten(f);
  });

  it("образцы документов — только нужные поля ($select), не документы целиком", async () => {
    const { gets } = await run(withServices(1), [{ nomenclature: "Услуга по договору 1", price: 1 }]);
    const sample = gets.find((g) => g.startsWith(SALES));
    // Точный безопасный набор полей образца реализации (шапка для сверки + Услуги), без тела документа.
    expect(sample).toContain(
      "$select=Ref_Key,Date,ВидОперации,Контрагент_Key,ДоговорКонтрагента_Key,ВалютаДокумента_Key,Услуги,DeletionMark,Posted,Организация_Key",
    );
    // Запрет полных документов: каждый запрос к документам — с $select, без тяжёлых полей тела.
    for (const g of gets.filter((x) => x.startsWith("Document_"))) expect(g).toContain("$select=");
    expect(gets.join("\n")).not.toMatch(/СуммаДокумента|Комментарий|Содержание/);
  });
});

describe("акт (services_sale) и поступление услуг (services_receipt)", () => {
  it("реализация услуг: write_with — quick_sale; образца нет — заметка", async () => {
    const { prepare } = setup();
    const { data } = await prepare({
      documentType: "акт",
      draft: { counterparty: BUYER, services: [{ nomenclature: SERVICE_NAME, price: 700 }] },
    });
    expect(data).toMatchObject({ ready: true, documentType: "services_sale", entitySet: SALES });
    expect(data.writeWith).toEqual({
      tool: "write.sales.quick_sale",
      args: {
        organization: ORG,
        buyer: BUYER,
        contract: CONTRACT,
        date: DATE,
        lines: [{ ref: SERVICE, kind: "service", quantity: 1, price: 700 }],
      },
    });
    expect(data.notes.join(" ")).toMatch(/Образца проведённой реализации услуг/);
  });

  it("поступление: договор поставщика, статья и счёт затрат по образцу → create_services_receipt", async () => {
    const { prepare } = setup();
    const { data } = await prepare({
      documentType: "services_receipt",
      draft: {
        counterparty: "Альфа Сервис",
        incoming_number: "А-17",
        services: [{ nomenclature: SERVICE_NAME, price: 125000 }],
      },
    });
    expect(field(data, "counterparty")).toMatchObject({
      status: "found",
      guid: SUPPLIER,
      label: "Поставщик",
    });
    expect(field(data, "contract")).toMatchObject({ status: "found", guid: id(104) });
    expect(line(data, 1)).toMatchObject({ status: "found", costArticle: "Прочие расходы" });
    expect(data.notes.join(" ")).toMatch(/Счёт затрат 7210, статья затрат «Прочие расходы» .* по образцу/);
    expect(data.writeWith).toEqual({
      tool: "write.purchase.create_services_receipt",
      args: {
        organization: ORG,
        counterpartyRef: SUPPLIER,
        contractRef: id(104),
        date: DATE,
        incomingNumber: "А-17",
        sampleRef: id(300),
        expenseAccount: "7210",
        costArticle: ART,
        lines: [{ nomenclatureRef: SERVICE, quantity: 1, price: 125000 }],
      },
    });
  });

  it.each([
    ["invoice", "Покупателя"],
    ["services_sale", "Покупателя"],
    ["services_receipt", "Поставщика"],
  ])(
    "%s: контрагента нет — вопрос в родительном падеже («%s …»), без склейки подписи с «а»",
    async (kind, who) => {
      const { prepare } = setup();
      const { data, text } = await prepare({
        documentType: kind,
        draft: { counterparty: "ТОО Омега Логистикс", services: [{ nomenclature: SERVICE_NAME, price: 1 }] },
      });
      expect(data.questions[0]).toEqual({
        field: "counterparty",
        text: `${who} «ТОО Омега Логистикс» в базе нет. Завести нового контрагента? Нужен БИН/ИИН (12 цифр).`,
      });
      expect(text).not.toMatch(/Покупательа/);
    },
  );

  it("поставщик без договора — not_found, вопрос о виде и действие create_contract без kind", async () => {
    const { prepare } = setup();
    const { data } = await prepare({
      documentType: "поступление услуг",
      draft: {
        counterparty: BUYER,
        services: [{ nomenclature: SERVICE_NAME, price: 1, cost_article: "комиссия банка" }],
      },
    });
    expect(field(data, "contract")).toMatchObject({ status: "not_found" });
    expect(line(data, 1)).toMatchObject({ costArticle: "Комиссия банка" });
    expect(data.actions).toEqual([
      expect.objectContaining({
        tool: "write.catalog.create_contract",
        args: { counterpartyRef: BUYER, organization: ORG },
        note: expect.stringMatching(/Вид договора \(kind\) спросите/),
      }),
    ]);
    expect(data.consent).toMatch(/confirm=false/);
    expect(data.questions.find((q: any) => q.field === "contract").text).toMatch(
      /^Договора «С поставщиком» с .* вид договора/,
    );
    expect(data.nextStep).toBe("create_missing");
    // Договоры другого вида — в вариантах и в вопросе (FIX5).
    expect(data.candidates.contract).toEqual([
      expect.objectContaining({ guid: CONTRACT, kind: "СПокупателем" }),
    ]);
    expect(data.questions.find((q: any) => q.field === "contract").text).toMatch(
      /Другие договоры: «Договор б\/н» \(№ б\/н от 2026-10-08, С покупателем\) — если нужен один из них, назовите его\.$/,
    );
  });
});

describe("только чтение", () => {
  it("внутри вызова запись запрещена клиентом и журналом; prepare работает при READ_ONLY=true", async () => {
    const { f, prepare } = setup({ readOnly: true });
    const { data } = await prepare({
      documentType: "invoice",
      draft: { counterparty: BUYER, services: [{ nomenclature: SERVICE, price: 1 }] },
    });
    expect(data.ready).toBe(true);
    await expect(
      withReadOnlyCall(TOOL, () => f.conn.client.create("Catalog_Номенклатура", { Description: "x" })),
    ).rejects.toThrow(/только для чтения/);
    await expect(
      withReadOnlyCall(TOOL, () => f.conn.client.prepareCreate("Catalog_Номенклатура", { Description: "x" })),
    ).rejects.toThrow(/только для чтения/);
    await expect(
      withReadOnlyCall(TOOL, () => f.conn.client.writeStep("Post", undefined, async () => 1)),
    ).rejects.toThrow(/только для чтения/);
    expectNothingWritten(f);
  });

  it("неизвестный вид — invalid_value со списком; аннотация readOnlyHint", async () => {
    const { f } = setup();
    const r = await f.call(TOOL, { documentType: "платёжка", draft: {} });
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.error).toMatchObject({
      code: "invalid_value",
      allowedValues: ["invoice", "services_sale", "services_receipt"],
    });
    await expect(prepareDocumentDraft(f.conn, { documentType: "x", draft: {} })).rejects.toThrow(/не знает/);
  });
});

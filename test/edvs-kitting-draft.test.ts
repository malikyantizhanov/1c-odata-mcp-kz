import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { ODataError } from "../src/odata/errors.js";
import { EDVS, ITEMS, KIT, SOURCES, VS, ZERO, rows, typeOf, type Plan } from "../src/tools/edvs-plan.js";
import { args, automaticSource, fixture, READ, second, WRITE } from "./support/edvs.js";
import { fake1C, id, type Row } from "./support/fake-1c.js";

type Fake = ReturnType<typeof fixture>;
const documents = (f: Fake) =>
  f.store[EDVS]!.filter((d) => d.ДокументОснование === args.basisRef && !d.DeletionMark);
const output = (f: Fake) => rows(documents(f)[0]!.Товары)[0]!;

function data(reply: CallToolResult) {
  expect(reply.isError, JSON.stringify(reply.content)).toBeFalsy();
  return reply.structuredContent as Row;
}

async function button(f: Fake) {
  const { plan } = data(await f.call(READ, args)) as { plan: Plan };
  const { operationId } = data(await f.call(WRITE, { ...args, plan }));
  return { ...args, plan, operationId: String(operationId), confirm: true };
}

async function refuseSource(f: Fake) {
  const request = await button(f);
  f.failOn((set) =>
    set === SOURCES
      ? new ODataError({ kind: "bad_request", status: 400, message: "Источник не сохранён" })
      : undefined,
  );
  expect((await f.call(WRITE, request)).isError).toBe(true);
  expect(documents(f)).toHaveLength(1);
  expect(output(f).ИсточникПроисхождения_Key).toBe(ZERO);
  f.failOn(undefined);
  return request;
}

it("не завершает операцию создания заполненного черновика, пока источник пуст", async () => {
  const f = fixture();
  const { operationId } = await refuseSource(f);
  const afterRestart = fake1C({ store: f.store, honorSelect: true });
  afterRestart.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  const check = await afterRestart.call("write.operation.status", { operationId });
  expect(check.isError).toBe(true);
  const result = check.structuredContent;
  expect(result).toMatchObject({
    status: "unverifiable",
    incomplete: true,
    savedRef: documents(f)[0]!.Ref_Key,
    problem: expect.stringMatching(/источник/i),
  });
});

it("при восстановлении незаконченного черновика учитывает изменение стоимости основания", async () => {
  const f = fixture();
  const req = await refuseSource(f);
  const posting = f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!;
  posting.Сумма = Number(posting.Сумма) * 2;
  const retry = await f.call(WRITE, req);
  expect(documents(f)).toHaveLength(1);
  expect(f.actions).toEqual([]);
  expect(output(f).Сумма).toBe(rows(req.plan.document.Товары)[0]!.Сумма);
  expect(retry.isError).toBe(true);
  expect(retry.structuredContent?.created).not.toBe(true);
  expect(retry.structuredContent).toMatchObject({
    needsNewCard: true,
    savedRef: documents(f)[0]!.Ref_Key,
    currentPlan: { document: { ОбщаяСуммаТоваров: Number(posting.Сумма) } },
  });
  expect(output(f).ИсточникПроисхождения_Key).toBe(ZERO);
  expect(f.patches).toEqual([]);
});

it("повтор сохраняет предупреждение о неверном источнике, автоматически подставленном 1С", async () => {
  const f = fixture();
  automaticSource(f);
  const req = await button(f);
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const reply = await remote(...params);
    if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      const linked = f.store[SOURCES]!.find((s) => s.Ref_Key === output(f).ИсточникПроисхождения_Key)!;
      linked.КодТНВЭД = "9999900000";
    }
    return reply;
  });
  const first = await f.call(WRITE, req);
  expect(first.isError).toBe(true);
  expect(JSON.stringify(first.content)).toMatch(/источник изделия.*расходится/i);
  const retry = await f.call(WRITE, req);
  expect(documents(f)).toHaveLength(1);
  expect(f.actions).toEqual([]);
  expect(retry.isError).toBe(true);
  expect(JSON.stringify(retry.content)).toMatch(/источник изделия.*расходится/i);
  expect(
    (await f.call("write.operation.status", { operationId: req.operationId })).structuredContent,
  ).toMatchObject({
    status: "unverifiable",
    incomplete: true,
    savedRef: documents(f)[0]!.Ref_Key,
    problem: expect.stringMatching(/источник изделия.*расходится/i),
  });
  const corrected = f.store[SOURCES]!.find((s) => s.Ref_Key === output(f).ИсточникПроисхождения_Key)!;
  corrected.КодТНВЭД = output(f).КодТНВЭД;
  expect(data(await f.call("write.operation.status", { operationId: req.operationId }))).toMatchObject({
    status: "succeeded",
    ref: documents(f)[0]!.Ref_Key,
  });
  expect(f.posts.map((p) => p.set)).toEqual([EDVS]);
});

it("общая команда создания не оставляет второй черновик по уже занятому основанию", async () => {
  const f = fixture();
  const req = await button(f);
  const first = data(await f.call(WRITE, req));
  const generic = "write.document.create_document";
  const genericArgs = {
    date: args.date,
    entitySet: EDVS,
    fields: {
      ТипФормы: "Детализация",
      ВидДетализации: "Комплектация",
      Организация_Key: args.organizationRef,
      ДокументОснование: args.basisRef,
      ДокументОснование_Type: typeOf(KIT),
    },
  };
  const preview = await f.call(generic, genericArgs);
  expect(preview.isError).toBe(true);
  expect(JSON.stringify(preview.content)).toContain(WRITE);
  expect(
    (await f.call(generic, { ...genericArgs, operationId: req.operationId, confirm: true })).isError,
  ).toBe(true);
  expect(documents(f).map((d) => d.Ref_Key)).toEqual([first.ref]);
});

it("копирование заполненного черновика сохраняет единственный ЭДВС по основанию", async () => {
  const f = fixture();
  const first = data(await f.call(WRITE, await button(f)));
  const copy = "write.document.copy_document";
  const input = { entitySet: EDVS, ref: first.ref, date: args.date };
  const pre = await f.call(copy, input);
  expect(pre.isError).toBe(true);
  expect(JSON.stringify(pre.content)).toContain(WRITE);
  expect((await f.call(copy, { ...input, confirm: true, operationId: first.operationId })).isError).toBe(
    true,
  );
  expect(documents(f)).toHaveLength(1);
  const linked = output(f).ИсточникПроисхождения_Key;
  expect(f.store[SOURCES]!.find((s) => s.Ref_Key === linked)?.ДокументПартии).toBe(first.ref);
});

it("копия ЭДВС с реквизитами проведённого образца отправляется в 1С только черновиком", async () => {
  const f = fixture();
  const input = {
    entitySet: EDVS,
    ref: f.history.Ref_Key,
    date: args.date,
    fields: { ДокументОснование: args.basisRef, Posted: f.history.Posted },
  };
  const copy = "write.document.copy_document";
  const pre = await f.call(copy, input);
  expect(pre.isError).toBe(true);
  expect(JSON.stringify(pre.content)).toContain(WRITE);
  expect(f.actions).toEqual([]);
  const reread = data(await f.call(READ, args));
  expect({
    sentPosted: f.posts.some((p) => p.set === EDVS && p.body.Posted === true),
    reportedPosted: rows(reread.documents).some((d) => d.Posted === true),
  }).toEqual({ sentPosted: false, reportedPosted: false });
});

it("при ручной записи внутри HTTP POST называет оба документа и точно указывает, какой черновик удалить", async () => {
  const f = fixture();
  const req = await button(f);
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    if (params[0].startsWith(EDVS + "?") && params[1] === "POST") {
      const lastRead = decodeURIComponent(f.gets.at(-1)!);
      expect(lastRead).toContain(EDVS + "?");
      expect(lastRead).toContain("ДокументОснование");
      expect(lastRead).toContain(args.basisRef);
      f.store[EDVS]!.push({
        ...structuredClone(req.plan.document),
        Ref_Key: id(9101),
        Number: "MANUAL-X",
        Posted: false,
      });
    }
    return remote(...params);
  });
  const response = await f.call(WRITE, req);
  expect(f.actions).toEqual([]);
  expect(response.isError).toBe(true);
  const [manual, created] = documents(f);
  expect(documents(f)).toHaveLength(2);
  expect(manual!.Number).toBe("MANUAL-X");
  expect(created!.Posted).toBe(false);
  const firstLine = response.content[0]?.type === "text" && response.content[0].text.split("\n")[0];
  expect(firstLine).toContain(manual!.Number);
  expect(firstLine).toContain("Пометьте на удаление созданный агентом черновик № " + created!.Number);
  expect(firstLine).toContain(created!.Ref_Key);
  expect(f.patches).toEqual([]);
  expect(f.posts.map((p) => p.set)).toEqual([EDVS]);
  // После указанной бухгалтеру пометки по основанию остаётся ровно ручной документ.
  created!.DeletionMark = true;
  expect(documents(f)).toEqual([manual]);
  expect(documents(f)).toHaveLength(1);
  expect(data(await f.call(WRITE, req))).toMatchObject({ existing: true, ref: manual!.Ref_Key });
});

it("два сеанса 1С: чужой POST завершился, когда запрос агента уже отправлен", async () => {
  const f = fixture(),
    manual = fake1C({ store: f.store, honorSelect: true }),
    req = await button(f);
  let received!: () => void, commit!: () => void;
  const inServer = new Promise<void>((resolve) => {
    received = resolve;
  });
  const release = new Promise<void>((resolve) => {
    commit = resolve;
  });
  const transport = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...args) => {
    if (args[0].startsWith(EDVS + "?") && args[1] === "POST") {
      expect(decodeURIComponent(f.gets.at(-1)!)).toContain("ДокументОснование");
      received();
      await release;
    }
    return transport(...args);
  });
  const pending = f.call(WRITE, req);
  await inServer;
  const reads = f.gets.length,
    manualRef = id(9103);
  try {
    await manual.conn.client.create(EDVS, {
      ...req.plan.document,
      Ref_Key: manualRef,
      Number: "MANUAL-PARALLEL",
      Posted: false,
    });
    expect(documents(f).map((r) => r.Ref_Key)).toEqual([manualRef]);
    expect(f.gets).toHaveLength(reads);
  } finally {
    commit();
  }
  const answer = await pending;
  const [other, own] = documents(f);
  expect(documents(f)).toHaveLength(2);
  expect(other!.Ref_Key).toBe(manualRef);
  expect(own!.Ref_Key).not.toBe(manualRef);
  expect(f.posts).toHaveLength(1);
  expect(manual.posts).toHaveLength(1);
  expect(answer.isError).toBe(true);
  expect(answer.structuredContent).toMatchObject({ manualReview: true });
  const message = answer.content[0]!.type === "text" ? answer.content[0].text : "";
  expect(message).toContain(other!.Number);
  expect(message).toContain("Пометьте на удаление созданный агентом черновик № " + own!.Number);
  expect(message).toContain(own!.Ref_Key);
  expect(f.actions).toEqual([]);
  expect(f.patches).toEqual([]);
});

it.each([
  ["КодТНВЭД", ""],
  ["ГСВС_Key", ZERO],
])("изменение %s в карточке изделия до кнопки отменяет старый план", async (field, cleared) => {
  const f = fixture();
  const req = await button(f);
  const master = f.store[ITEMS]![0]!;
  expect(master[field]).toBeTruthy();
  master[field] = cleared;
  const reply = await f.call(WRITE, req);
  expect(documents(f)).toHaveLength(0);
  expect(reply.isError).toBe(true);
});

it("при одном пустом ТН ВЭД сообщает название изделия и только отсутствующий реквизит", async () => {
  const f = fixture();
  f.history.Товары = [];
  const master = f.store[ITEMS]![0]!;
  master.Description = "Учебный корпус";
  master.КодТНВЭД = "";
  const result = data(await f.call(READ, args));
  expect(result.status).toBe("review");
  expect(result.message).toMatch(/ТН\s*ВЭД/);
  expect(result.message).toContain(master.Description);
  expect(result.message).not.toMatch(/единиц|ГСВС|страну/i);
});

it("отказ после изменения стоимости до первой записи оставляет основание свободным", async () => {
  const f = fixture();
  const req = await button(f);
  f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 222;
  const reply = await f.call(WRITE, req);
  expect(reply.isError).toBe(true);
  expect(JSON.stringify(reply.content)).toContain("новую карточку");
  expect(documents(f)).toEqual([]);
});

it("черновик на текущее время учитывает расход партии между карточкой и нажатием", async () => {
  const f = fixture();
  const key = VS + "/Balance";
  const atPreview = structuredClone(f.store[key]!);
  const afterExpense = atPreview.filter((r) => r.ИсточникПроисхождения_Key !== second);
  const spentAt = "2026-06-03T12:01:00";
  let consumed = false;
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const path = decodeURIComponent(params[0]);
    if (path.startsWith(key)) {
      const asOf = path.match(/Period=datetime'([^']+)'/)?.[1];
      f.store[key] = !consumed || (asOf && asOf < spentAt) ? atPreview : afterExpense;
      try {
        return await remote(...params);
      } finally {
        f.store[key] = consumed ? afterExpense : atPreview;
      }
    }
    return remote(...params);
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(args.date + "+05:00"));
    const req = await button(f);
    expect(rows(req.plan.document.ИсходныеТовары).some((r) => r.ИсточникПроисхождения_Key === second)).toBe(
      true,
    );
    consumed = true;
    f.store[key] = afterExpense;
    vi.setSystemTime(new Date("2026-06-03T12:02:00+05:00"));
    const reply = await f.call(WRITE, req);
    expect(f.store[key]!.some((r) => r.ИсточникПроисхождения_Key === second)).toBe(false);
    expect(documents(f)).toHaveLength(0);
    expect(reply.isError).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("повтор, восстановление и обе общие команды сохраняют фактическую отметку проведения", async () => {
  const f = fixture();
  const req = await button(f);
  const created = data(await f.call(WRITE, req));
  expect(created).toMatchObject({
    created: true,
    posted: false,
    productSourceRef: output(f).ИсточникПроисхождения_Key,
  });
  const next = fake1C({ store: f.store, honorSelect: true });
  next.conn.behavior.writeJournalDir = f.conn.behavior.writeJournalDir;
  for (const posted of [false, true, false]) {
    documents(f)[0]!.Posted = posted;
    expect(data(await next.call(WRITE, req))).toMatchObject({ existing: true, ref: created.ref, posted });
    for (const entitySet of [EDVS, "Документ.ЭлектронныйДокументВС"]) {
      const refused = await next.call("write.document.post_document", {
        entitySet,
        ref: created.ref,
        post: !posted,
        confirm: true,
      });
      expect(refused.isError).toBe(true);
    }
    expect(documents(f)[0]!.Posted).toBe(posted);
  }
  expect(documents(f)).toHaveLength(1);
  expect([...f.actions, ...next.actions]).toEqual([]);
});

it.each([false, true])(
  "сохранённые строки и источник совпадают с планом, автозаполнение 1С = %s",
  async (auto) => {
    const f = fixture();
    const [master, part] = f.store[ITEMS]!;
    master!.GTIN = "0000000000086";
    part!.GTIN = "0000000000093";
    if (auto) automaticSource(f);
    const req = await button(f);
    const reply = data(await f.call(WRITE, req));
    const doc = documents(f)[0]!;
    expect(doc.ИсходныеТовары).toEqual(req.plan.document.ИсходныеТовары);
    expect(output(f)).toEqual({
      ...rows(req.plan.document.Товары)[0],
      ИсточникПроисхождения_Key: reply.productSourceRef,
    });
    expect(rows(doc.ИсходныеТовары).map((r) => r.GTIN)).toEqual([part!.GTIN, part!.GTIN]);
    const source = f.store[SOURCES]!.find((s) => s.Ref_Key === reply.productSourceRef);
    expect(source).toMatchObject({
      ДокументПартии: doc.Ref_Key,
      Номенклатура: master!.Ref_Key,
      КодТНВЭД: master!.КодТНВЭД,
      ГСВС_Key: master!.ГСВС_Key,
      GTIN: master!.GTIN,
    });
    expect(f.actions).toEqual([]);
  },
);

it.each(["Document_РеализацияТоваровУслуг", "Document_СчетНаОплатуПокупателю"])(
  "копия %s отбрасывает служебные поля образца и явных правок на обеих стадиях",
  async (set) => {
    const service = {
      Ref_Key: id(9200),
      Number: "SAMPLE-A",
      Posted: true,
      DeletionMark: true,
      IsFolder: true,
      Predefined: true,
      PredefinedDataName: "Sample",
      DataVersion: "sample-version",
      СсылочныйИдентификатор: "sample-link",
      "odata.etag": "sample-tag",
    };
    const row = {
      LineNumber: 1,
      Содержание: "Тестовая строка",
      Количество: 1,
      Сумма: 12,
      ИдентификаторСтроки: "sample-line",
      "odata.etag": "sample-row",
    };
    // The source is active. The untrusted service overrides still include DeletionMark=true.
    const store = { [set]: [{ ...service, DeletionMark: false, Date: args.date, Товары: [row] }] };
    const f = fake1C({ store, honorSelect: true });
    const request = {
      entitySet: set,
      ref: service.Ref_Key,
      date: args.date,
      fields: { ...service, Комментарий: "Тест копии" },
      changes: { ...service },
      lines: [
        {
          lineNumber: 1,
          fields: {
            Количество: 2,
            Ref_Key: service.Ref_Key,
            ИдентификаторРодительскойСтроки: "sample-parent",
            "odata.etag": "sample-row",
          },
        },
      ],
    };
    const tool = "write.document.copy_document";
    const pre = data(await f.call(tool, request));
    const result = data(await f.call(tool, { ...request, operationId: pre.operationId, confirm: true }));
    for (const output of [pre.payload as Row, f.posts[0]!.body]) {
      expect(output.Posted).toBe(false);
      for (const key of Object.keys(service).filter((k) => k !== "Posted" && k !== "Ref_Key"))
        expect(output).not.toHaveProperty(key);
      expect(output.Ref_Key).not.toBe(service.Ref_Key);
      expect(output.Комментарий).toBe("Тест копии");
      expect(rows(output.Товары)).toEqual([
        { LineNumber: 1, Содержание: row.Содержание, Количество: 2, Сумма: 12 },
      ]);
    }
    expect(result.ref).not.toBe(service.Ref_Key);
    expect(f.actions).toEqual([]);
  },
);

it("последняя проверка обнаруживает изменение проводок и уменьшение достаточного остатка", async () => {
  for (const change of ["стоимость", "остаток"]) {
    const f = fixture();
    const stock = f.store[VS + "/Balance"]![1]!;
    stock.КоличествоBalance = 6;
    const req = await button(f);
    const create = f.conn.client.create.bind(f.conn.client);
    vi.spyOn(f.conn.client, "create").mockImplementationOnce(async (set, body) => {
      if (change === "стоимость")
        f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 301;
      else stock.КоличествоBalance = 5;
      return create(set, body);
    });
    const result = await f.call(WRITE, req);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ needsNewCard: true });
    expect(f.posts).toHaveLength(0);
    const next = await button(f);
    expect(next.plan).not.toEqual(req.plan);
    expect(data(await f.call(WRITE, next))).toMatchObject({ created: true, posted: false });
  }
});

it("между заполнением справочника и привязкой источника изменившаяся стоимость требует сверки черновика", async () => {
  const f = fixture();
  const request = await button(f);
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const result = await remote(...params);
    if (params[1] === "POST" && params[0].startsWith(SOURCES + "?")) {
      f.store["AccountingRegister_Типовой/RecordsWithExtDimensions"]![0]!.Сумма = 302;
    }
    return result;
  });
  const result = await f.call(WRITE, request);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    savedRef: documents(f)[0]!.Ref_Key,
    currentPlan: { document: { ОбщаяСуммаТоваров: 302 } },
  });
  expect(f.patches).toEqual([]);
  expect(
    (await f.call("write.operation.status", { operationId: request.operationId })).structuredContent,
  ).toMatchObject({ status: "unverifiable", incomplete: true, savedRef: expect.any(String) });
});

it.each(["карточка", "регистр"])(
  "очищенные коды комплектующего не берутся из партии или истории: %s",
  async (where) => {
    const f = fixture();
    const item = f.store[ITEMS]![1]!;
    const clearing = { КодТНВЭД: "", ГСВС_Key: ZERO };
    if (where === "карточка") Object.assign(item, clearing);
    else {
      const register = "InformationRegister_СведенияОНоменклатуреГСВС";
      const meta = await f.conn.getMetadata();
      vi.spyOn(f.conn, "getMetadata").mockResolvedValue({
        ...meta,
        entities: new Map(meta.entities).set(register, {
          ...meta.entities.get(ITEMS)!,
          class: "informationRegister",
          entitySet: register,
          properties: ["Period", "Номенклатура_Key", ...Object.keys(clearing)].map((name) => ({
            name,
            type: "Edm.String",
            nullable: true,
          })),
        }),
      });
      Object.assign(item, { КодТНВЭД: "9999900000", ГСВС_Key: id(707) });
      f.store[register] = [{ Номенклатура_Key: item.Ref_Key, Period: args.date, ...clearing }];
    }
    const { plan } = data(await f.call(READ, args)) as { plan: Plan };
    expect(rows(plan.document.ИсходныеТовары)).toHaveLength(2);
    for (const row of rows(plan.document.ИсходныеТовары))
      expect(row).toMatchObject({ ...clearing, СоставнойКодГСВС: "" });
  },
);

it("новая карточка показывает изменение текущего остатка, даже если для расхода хватает прежнего", async () => {
  const f = fixture();
  const key = VS + "/Balance";
  const dated = structuredClone(f.store[key]!);
  const remote = vi.mocked(f.conn.client.request).getMockImplementation()!;
  let extra = 0;
  vi.mocked(f.conn.client.request).mockImplementation(async (...params) => {
    const path = decodeURIComponent(params[0]);
    if (!path.startsWith(key)) return remote(...params);
    const isDated = path.includes("Period=datetime'" + args.date + "'");
    f.store[key] = dated.map((r) => ({
      ...r,
      КоличествоBalance:
        Number(r.КоличествоBalance) + (!isDated && r.ИсточникПроисхождения_Key === second ? extra : 0),
    }));
    return remote(...params);
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-06-04T12:00:00+05:00"));
    const request = await button(f);
    const [lot] = request.plan.batches;
    expect(lot!.available).toEqual({ onDate: 1, now: 1 });
    extra = 2;
    expect((await f.call(WRITE, request)).structuredContent).toMatchObject({ needsNewCard: true });
    expect(f.posts).toEqual([]);
    const updated = await button(f);
    expect(updated.plan.batches[0]!.available).toEqual({ onDate: 1, now: 3 });
    expect(updated.plan.document).toEqual(request.plan.document);
    expect(data(await f.call(WRITE, updated))).toMatchObject({ created: true, posted: false });
  } finally {
    vi.useRealTimers();
  }
});

it("нечитаемый остаток другой партии не мешает расходу из подтверждённой партии", async () => {
  const f = fixture();
  const balances = f.store[VS + "/Balance"]!;
  balances[0]!.КоличествоBalance = "";
  balances[1]!.КоличествоBalance = 3;
  const request = await button(f);
  expect(rows(request.plan.document.ИсходныеТовары)).toMatchObject([
    { ИсточникПроисхождения_Key: second, Количество: 3 },
  ]);
  balances[1]!.КоличествоBalance = 2;
  const stopped = await f.call(WRITE, request);
  expect(stopped.isError).toBe(true);
  expect(JSON.stringify(stopped.content)).toMatch(/подтвердить количество/);
  expect(f.posts).toEqual([]);
});

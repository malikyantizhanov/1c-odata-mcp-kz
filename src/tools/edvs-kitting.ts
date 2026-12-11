import { randomUUID } from "node:crypto";
import type { JournalEntry } from "../odata/write-journal.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { recorderFilter } from "../odata/accounting.js";
import { and, cmp, odataGuid, odataString } from "../odata/query.js";
import {
  currentWriteOperationId,
  currentWriteRequestHash,
  fingerprintWriteInput,
  withWriteOperation,
} from "../odata/write-operation-context.js";
import { createResultSchema } from "../schemas/output.js";
import type { ODataEntity as Row } from "../types/odata.js";
import { databaseField, guard, ok } from "./_shared.js";
import { checkCurrent, collection, existingEdvs, getRow, prepareKitting, type Request } from "./edvs-data.js";
import {
  EDVS,
  ESF,
  KIT,
  SOURCES,
  VS,
  ZERO,
  ref,
  str,
  rows,
  typeOf,
  validateKit,
  type Plan,
} from "./edvs-plan.js";
import { subOperationId } from "./quick-invoice.js";
import { confirmField } from "./write.js";

const READ = "read.warehouse.prepare_kitting_edvs";
const WRITE = "write.warehouse.create_kitting_edvs";
const requestFields = {
  basisRef: z.string().uuid().toLowerCase(),
  organizationRef: z.string().uuid().toLowerCase(),
  date: z.string().datetime({ local: true }),
  warehouseRef: z.string().uuid().toLowerCase().optional(),
  lotChoices: z.record(z.string(), z.string().uuid().toLowerCase()).optional(),
};
const planSchema = z.object({
  document: z.record(z.string(), z.unknown()),
  batches: z.array(
    z.object({ ref: z.string(), number: z.string(), lines: z.array(z.number().int().positive()) }),
  ),
});

export function productSource(doc: Row, row: Row): Row {
  return {
    Description: "ЭДВС/" + str(row.ТоварНаименование) + "/" + str(row.КодТНВЭД),
    Номенклатура: row.Товар,
    Номенклатура_Type: row.Товар_Type,
    ДокументПартии: doc.Ref_Key,
    ДокументПартии_Type: typeOf(EDVS),
    ТипПроисхождения: "Производство",
    ГСВСТоварПартии: row.СоставнойКодГСВС,
    ГСВС_Key: row.ГСВС_Key,
    КодТНВЭД: row.КодТНВЭД,
    СтранаПроисхожденияТовара_Key: row.СтранаПроисхожденияТовара_Key,
    ТипПошлины: row.ТипПошлины,
    GTIN: row.GTIN,
  };
}

function requireSource(source: Row, wanted: Row) {
  if (
    source.DeletionMark ||
    Object.keys(wanted).some((k) => k !== "Description" && str(source[k]) !== str(wanted[k]))
  )
    throw new InputError("Источник изделия в 1С расходится с реквизитами ЭДВС. Проверьте партию изделия.");
}

async function ensureSource(conn: Connection, doc: Row, row: Row) {
  const wanted = productSource(doc, row);
  const filter = and(
    cmp("ДокументПартии", "eq", "cast(" + odataGuid(str(doc.Ref_Key)) + ", " + odataString(EDVS) + ")"),
    cmp(
      "Номенклатура",
      "eq",
      "cast(" + odataGuid(str(row.Товар)) + ", " + odataString("Catalog_Номенклатура") + ")",
    ),
  );
  const find = async () => {
    const present = (await collection(conn, SOURCES, { filter })).filter((s) => !s.DeletionMark);
    if (present.length > 1)
      throw new InputError("У изделия несколько источников с этим ЭДВС. Сверьте справочник.");
    if (present[0]) requireSource(present[0], wanted);
    return present[0];
  };
  const present = await find();
  if (present) return str(present.Ref_Key);
  const key = subOperationId(str(doc.Ref_Key), "источник/" + str(row.Товар));
  const payload = { Ref_Key: key, ...wanted };
  // После отказа 1С можно повторить запрос. Источник всегда ищем по изделию и ЭДВС.
  const created = await withWriteOperation(
    randomUUID(),
    currentWriteRequestHash()!,
    async () => {
      await conn.client.prepareCreate(SOURCES, payload, { refKey: key });
      return conn.client.create(SOURCES, payload);
    },
    find,
  );
  const saved = await find();
  if (!saved?.Ref_Key || saved.Ref_Key !== created.Ref_Key)
    throw new InputError("1С не подтвердила ссылку источника изделия.");
  return saved.Ref_Key;
}

// Сверяем мультимножество: даже одинаковые строки регистра нельзя потерять при группировке.
export function verifyMoves(plan: Plan, doc: Row, moves: Row[]) {
  const rowKey = (r: Row) =>
    JSON.stringify([
      r.RecordType,
      r.Склад_Key,
      r.Номенклатура,
      r.ЕдиницаИзмерения_Key,
      ref(r.ИсточникПроисхождения_Key),
      ref(r.ДокументПартии),
      r.ДокументПартии_Type,
      Number(r.Количество),
      Number(r.Цена),
    ]);
  const move = (r: Row, kind: string, batch: string, batchType: string, source: unknown) =>
    rowKey({
      ...r,
      RecordType: kind,
      Склад_Key: doc.СкладОтправитель_Key,
      Номенклатура: r.Товар,
      ИсточникПроисхождения_Key: source,
      ДокументПартии: batch,
      ДокументПартии_Type: batchType,
    });
  const expected = rows(plan.document.ИсходныеТовары).map((r, i) => {
    const batch = plan.batches[i]!;
    return move(
      r,
      "Expense",
      batch.ref,
      batch.ref ? typeOf(ESF) : typeOf("Undefined"),
      r.ИсточникПроисхождения_Key,
    );
  });
  const product = rows(plan.document.Товары)[0]!;
  expected.push(
    move(product, "Receipt", str(doc.Ref_Key), typeOf(EDVS), rows(doc.Товары)[0]!.ИсточникПроисхождения_Key),
  );
  const actual = moves.filter((r) => r.Active !== false);
  if (
    actual.some(
      (r) =>
        (r.Recorder != null && r.Recorder !== doc.Ref_Key) ||
        (r.Recorder_Type != null && r.Recorder_Type !== typeOf(EDVS)) ||
        (r.Организация_Key != null && r.Организация_Key !== doc.Организация_Key) ||
        (r.Period != null && r.Period !== doc.Date),
    ) ||
    JSON.stringify(expected.sort()) !== JSON.stringify(actual.map(rowKey).sort())
  )
    throw new InputError("Движения регистра ВС расходятся с согласованными строками расхода и прихода.");
}

function checkSaved(doc: Row, plan: Plan) {
  const matches = (saved: Row, expected: Row, skip: string[]) =>
    Object.entries(expected).every(
      ([k, v]) => skip.includes(k) || (typeof v === "boolean" ? saved[k] === v : str(saved[k]) === str(v)),
    );
  if (
    doc.DeletionMark ||
    !matches(doc, plan.document, ["Товары", "ИсходныеТовары"]) ||
    ["Товары", "ИсходныеТовары"].some((table) => {
      const actual = rows(doc[table]),
        expected = rows(plan.document[table]);
      return (
        actual.length !== expected.length ||
        expected.some(
          (r, i) => !matches(actual[i]!, r, table === "Товары" ? ["ИсточникПроисхождения_Key"] : []),
        )
      );
    })
  )
    throw new InputError("Записанный ЭДВС расходится с согласованной карточкой. Сверьте документ.");
}

class DuplicateEdvs extends InputError {}

function describe(doc: Row) {
  return "№ " + (str(doc.Number) || str(doc.Ref_Key)) + " от " + str(doc.Date);
}

function unique(docs: Row[]) {
  if (docs.length > 1)
    throw new DuplicateEdvs(
      "По одной комплектации найдено несколько ЭДВС (" +
        docs.length +
        "): " +
        docs.map(describe).join(", ") +
        ". Проведение остановлено. Сверьте документы в 1С.",
    );
  return docs[0];
}

function existingResult(doc: Row) {
  return ok({
    existing: true,
    created: false,
    saved: true,
    posted: doc.Posted === true,
    verified: false,
    entitySet: EDVS,
    ref: doc.Ref_Key,
    number: doc.Number,
    date: doc.Date,
    total: doc.ОбщаяСуммаТоваров,
    note:
      "По комплектации уже есть ЭДВС " +
      describe(doc) +
      (doc.Posted
        ? ". В 1С установлена отметка проведения. Движения не сверялись."
        : ". Документ не проведён."),
  });
}

function verifiedStamp(doc: Row, source: Row, moves: Row[]) {
  return fingerprintWriteInput(WRITE, {
    doc,
    source,
    moves: moves
      .filter((m) => m.Active !== false)
      .map((m) => fingerprintWriteInput(VS, m))
      .sort(),
  });
}

export async function edvsStatus(conn: Connection, entry: JournalEntry) {
  const docs = await existingEdvs(conn, entry.edvs!.org, entry.edvs!.basis);
  const doc = docs.find((d) => d.Ref_Key === entry.refKey);
  if (docs.length > 1)
    return {
      status: "unverifiable",
      saved: !!doc,
      posted: doc?.Posted === true,
      verified: false,
      note: "По одной комплектации найдено несколько ЭДВС: " + docs.map(describe).join(", ") + ".",
    };
  if (!doc) {
    if (docs[0])
      return {
        status: "existing",
        saved: true,
        posted: docs[0].Posted === true,
        verified: false,
        ref: docs[0].Ref_Key,
        number: docs[0].Number,
        date: docs[0].Date,
        note: "По комплектации уже есть ЭДВС " + describe(docs[0]) + ".",
      };
    return {
      status: entry.state === "prepared" || entry.state === "rejected" ? entry.state : "not_found",
      saved: false,
      posted: false,
      verified: false,
      note: "В 1С ЭДВС по основанию не найден.",
    };
  }
  const full = await getRow(conn, EDVS, str(doc.Ref_Key));
  const product = rows(full.Товары)[0];
  let verified = false;
  if (full.Posted && entry.edvsVerified && ref(product?.ИсточникПроисхождения_Key)) {
    const [source, moves] = await Promise.all([
      getRow(conn, SOURCES, ref(product!.ИсточникПроисхождения_Key)),
      collection(conn, VS + "_RecordType", { filter: recorderFilter(EDVS, str(doc.Ref_Key)) }),
    ]);
    verified = entry.edvsVerified === verifiedStamp(full, source, moves);
  }
  return {
    status: verified ? "succeeded" : full.Posted ? "posted_unverified" : "saved",
    ref: full.Ref_Key,
    number: full.Number,
    date: full.Date,
    saved: true,
    posted: full.Posted === true,
    verified,
    note: verified
      ? "Проведение и движения ВС проверены."
      : "ЭДВС записан. Продолжите сверку с исходным operationId.",
  };
}

async function finish(conn: Connection, key: string, req: Request, plan: Plan) {
  const path = EDVS + "(" + odataGuid(key) + ")";
  const post = async () => {
    const [doc, live] = await Promise.all([
      getRow(conn, EDVS, key),
      existingEdvs(conn, req.organizationRef, req.basisRef),
    ]);
    if (unique(live)?.Ref_Key !== key) throw new InputError("Записанный ЭДВС больше не найден по основанию.");
    checkSaved(doc, plan);
    if (doc.Posted) return;
    await checkCurrent(conn, req, plan);
    await conn.client.action(path + "/Post?$format=json");
  };
  let doc = await getRow(conn, EDVS, key);
  checkSaved(doc, plan);
  if (!doc.Posted) {
    // Некоторые конфигурации могут требовать источник уже при первом проведении.
    let failure: unknown;
    try {
      await post();
    } catch (e) {
      if (e instanceof InputError) throw e;
      failure = e;
    }
    doc = await getRow(conn, EDVS, key);
    checkSaved(doc, plan);
    if (
      !doc.Posted &&
      failure &&
      !(
        failure instanceof Error &&
        /документ[а-яё]* партии|источник[а-яё]* происхождения/iu.test(failure.message)
      )
    )
      throw failure;
    if (!doc.Posted && ref(rows(doc.Товары)[0]!.ИсточникПроисхождения_Key))
      throw failure ?? new InputError("1С не провела ЭДВС.");
  }
  let product = rows(doc.Товары)[0]!;
  if (!ref(product.ИсточникПроисхождения_Key)) {
    validateKit(await getRow(conn, KIT, req.basisRef), req.organizationRef);
    const source = await ensureSource(conn, doc, product);
    if (doc.Posted) {
      await conn.client.action(path + "/Unpost?$format=json");
      doc = await getRow(conn, EDVS, key);
      checkSaved(doc, plan);
      if (doc.Posted) throw new InputError("1С не отменила проведение для заполнения источника изделия.");
    }
    await conn.client.patch(path, {
      Товары: [{ ...rows(plan.document.Товары)[0], ИсточникПроисхождения_Key: source }],
    });
    await post();
    doc = await getRow(conn, EDVS, key);
    checkSaved(doc, plan);
    product = rows(doc.Товары)[0]!;
  }
  if (doc.Posted !== true || !ref(product.ИсточникПроисхождения_Key))
    throw new InputError("1С не подтвердила проведение и источник изделия.");
  const [source, moves] = await Promise.all([
    getRow(conn, SOURCES, ref(product.ИсточникПроисхождения_Key)),
    collection(conn, VS + "_RecordType", { filter: recorderFilter(EDVS, key) }),
  ]);
  requireSource(source, productSource(doc, product));
  verifyMoves(plan, doc, moves);
  const live = unique(await existingEdvs(conn, req.organizationRef, req.basisRef));
  if (live?.Ref_Key !== key || live.Posted !== true || live.DataVersion !== doc.DataVersion)
    throw new InputError("ЭДВС изменился во время сверки движений. Повторите проверку.");
  await conn.client.reconcileOperation(currentWriteOperationId()!, {
    Ref_Key: key,
    Number: doc.Number,
    edvsVerified: verifiedStamp(doc, source, moves),
  });
  return ok({
    saved: true,
    created: true,
    posted: true,
    entitySet: EDVS,
    ref: key,
    number: doc.Number,
    date: doc.Date,
    total: doc.ОбщаяСуммаТоваров,
    verified: true,
    note: "Проведение, источник изделия и движения виртуального склада проверены.",
  });
}

const executing = new Set<string>();

async function writeEdvs(conn: Connection, req: Request, plan: Plan, confirm: boolean) {
  const payload = plan.document;
  const initialKey = subOperationId(req.basisRef.toLowerCase(), EDVS);
  const op = currentWriteOperationId()!,
    hash = currentWriteRequestHash()!;

  if (
    payload.ДокументОснование !== req.basisRef ||
    payload.Организация_Key !== req.organizationRef ||
    payload.Date !== req.date ||
    payload.ДокументОснование_Type !== typeOf(KIT) ||
    payload.Ref_Key !== undefined ||
    rows(payload.Товары).length !== 1 ||
    !rows(payload.ИсходныеТовары).length ||
    rows(payload.ИсходныеТовары).length !== plan.batches.length ||
    rows(payload.Товары)[0]!.ИсточникПроисхождения_Key !== ZERO
  )
    throw new InputError("Требуется подготовленная карточка ЭДВС по указанной комплектации.");
  const preview = confirm ? await conn.client.operationEntry(op) : undefined;
  if (confirm && (!preview || preview.requestHash !== hash))
    throw new InputError("Подтвердите исходный предпросмотр ЭДВС.");
  let key = preview?.refKey ?? initialKey;
  if (!confirm) {
    const retired = (await existingEdvs(conn, req.organizationRef, req.basisRef, true)).filter(
      (d) => d.DeletionMark,
    );
    const keys = new Set(retired.map((d) => d.Ref_Key));
    while (keys.has(key)) key = subOperationId(key, EDVS);
  }
  const body = { Ref_Key: key, ...payload };
  if (!preview?.edvs) {
    await conn.client.prepareCreate(EDVS, body, {
      refKey: key,
      edvs: { basis: req.basisRef, org: req.organizationRef },
    });
  }
  if (!confirm) {
    return ok({
      dryRun: true,
      willCreate: EDVS,
      payload,
      notes: ["Запись, проведение и проверка движений ВС."],
    });
  }
  // Одновременные подтверждения одного ВС в этом процессе проверяют остатки последовательно.
  const lock = [conn.cfg.baseUrl, req.organizationRef, payload.СкладОтправитель_Key].join("/");
  if (executing.has(lock))
    throw new InputError("На этом ВС выполняется другое проведение. Повторите проверку остатков.");
  executing.add(lock);
  const lookup = async () => unique(await existingEdvs(conn, req.organizationRef, req.basisRef));
  try {
    let existing = await lookup();
    if (existing && (existing.Ref_Key !== key || preview!.state === "prepared"))
      return existingResult(await getRow(conn, EDVS, str(existing.Ref_Key)));
    if (!existing?.Posted) {
      const fresh = await prepareKitting(conn, req, existing?.Ref_Key);
      if (fresh.status === "existing") {
        const doc = unique(fresh.documents)!;
        return existingResult(await getRow(conn, EDVS, str(doc.Ref_Key)));
      }
      if (fresh.status !== "ready") {
        const reason =
          fresh.status === "review" ? fresh.message : "Требуется новый выбор склада или происхождения.";
        if (fresh.status === "review") {
          try {
            await checkCurrent(conn, req, plan);
          } catch (e) {
            if (e instanceof InputError && e.message !== reason)
              throw new InputError(e.message + " " + reason);
            throw e;
          }
        }
        throw new InputError(reason);
      }
      if (
        fingerprintWriteInput(WRITE, fresh.plan as unknown as Row) !==
        fingerprintWriteInput(WRITE, plan as unknown as Row)
      )
        throw new InputError("Изменились партии, реквизиты или стоимость. Подготовьте новую карточку ЭДВС.");
    }
    if (!existing) {
      const guard = async () => {
        let failure: unknown;
        try {
          await checkCurrent(conn, req, plan);
        } catch (e) {
          failure = e;
        }
        const found = await lookup();
        if (found) return { ...found, edvsExisting: true };
        if (failure) throw failure;
        return undefined;
      };
      const original = preview!.state === "prepared";
      const created = await withWriteOperation(
        original ? op : randomUUID(),
        hash,
        async () => {
          if (!original) await conn.client.prepareCreate(EDVS, body, { refKey: key });
          return conn.client.create(EDVS, body);
        },
        guard,
      );
      existing = await lookup();
      if (existing && (created.edvsExisting || existing.Ref_Key !== key))
        return existingResult(await getRow(conn, EDVS, str(existing.Ref_Key)));
      if (created.Ref_Key !== key || existing?.Ref_Key !== key)
        throw new InputError("1С не подтвердила ожидаемую ссылку ЭДВС по основанию.");
    }
    return await finish(conn, key, req, plan);
  } catch (error) {
    if (error instanceof DuplicateEdvs) throw error;
    let doc: Row | undefined;
    try {
      doc = await lookup();
    } catch (readError) {
      if (readError instanceof DuplicateEdvs) throw readError;
      throw error;
    }
    if (!doc) throw error;
    if (doc.Ref_Key !== key) return existingResult(await getRow(conn, EDVS, str(doc.Ref_Key)));
    const state = doc.Posted ? "В 1С установлена отметка проведения." : "Документ не проведён.";
    const reason =
      error instanceof ODataError && error.kind === "unknown"
        ? "Ответ на запрос записи не получен. ЭДВС найден по основанию в 1С."
        : error instanceof Error
          ? error.message
          : "Проверьте проведение в 1С.";
    throw new InputError(
      "ЭДВС " +
        describe(doc) +
        " записан. " +
        state +
        " " +
        reason +
        " Завершение не подтверждено. Продолжите ту же операцию.",
    );
  } finally {
    executing.delete(lock);
  }
}

export function registerEdvsKitting(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    READ,
    {
      title: "Подготовить ЭДВС по комплектации",
      description: "Подбирает партии ВС и стоимость по проведённой комплектации на дату ЭДВС.",
      inputSchema: { database: databaseField, ...requestFields, warehouse: z.string().optional() },
      outputSchema: z.object({
        status: z.enum(["ready", "existing", "warehouse", "origin", "review"]),
        plan: planSchema.optional(),
        warehouses: z.array(z.object({ ref: z.string(), name: z.string() })).optional(),
        choices: z
          .array(
            z.object({
              field: z.string(),
              question: z.string(),
              options: z.array(
                z.object({
                  value: z.string(),
                  label: z.string(),
                  hint: z.string(),
                  recommended: z.boolean(),
                }),
              ),
            }),
          )
          .optional(),
        documents: z.array(z.record(z.string(), z.unknown())).optional(),
        message: z.string().optional(),
      }),
    },
    ({ database, ...req }) => guard(READ, async () => ok(await prepareKitting(ctx.db(database), req))),
  );
  server.registerTool(
    WRITE,
    {
      title: "Создать и провести ЭДВС по комплектации",
      description:
        "Записывает согласованный план prepare_kitting_edvs, проверяет источник изделия и движения ВС.",
      inputSchema: { database: databaseField, ...requestFields, plan: planSchema, confirm: confirmField },
      outputSchema: createResultSchema,
    },
    ({ database, plan, confirm, ...req }) =>
      guard(WRITE, () => writeEdvs(ctx.db(database), req, plan, confirm)),
  );
}

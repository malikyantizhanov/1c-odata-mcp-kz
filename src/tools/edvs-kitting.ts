import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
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
import { collection, existingEdvs, getRow, prepareKitting, type Request } from "./edvs-data.js";
import { EDVS, KIT, SOURCES, ZERO, ref, str, rows, typeOf, validateKit, type Plan } from "./edvs-plan.js";
import { entityTag } from "./import-state.js";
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
  reviewItems: z.array(z.string().uuid()).optional(),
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

function checkSaved(doc: Row, plan: Plan) {
  const matches = (saved: Row, expected: Row, skip: string[]) =>
    Object.entries(expected).every(
      ([k, v]) => skip.includes(k) || (typeof v === "boolean" ? saved[k] === v : str(saved[k]) === str(v)),
    );
  if (
    doc.Posted !== false ||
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
        ". Сверьте документы в 1С.",
    );
  return docs[0];
}

function existingResult(doc: Row) {
  return ok({
    existing: true,
    created: false,
    posted: doc.Posted === true,
    entitySet: EDVS,
    ref: doc.Ref_Key,
    number: doc.Number,
    date: doc.Date,
    total: doc.ОбщаяСуммаТоваров,
    note:
      "По комплектации уже есть ЭДВС " +
      describe(doc) +
      (doc.Posted ? ". В 1С установлена отметка проведения." : ". Черновик доступен в 1С."),
  });
}

// При повторе перечитываем документ: бухгалтер мог открыть, изменить или провести его вручную.
async function completeDraft(conn: Connection, doc: Row, plan: Plan) {
  checkSaved(doc, plan);
  let product = rows(doc.Товары)[0]!;
  if (!ref(product.ИсточникПроисхождения_Key)) {
    const source = await ensureSource(conn, doc, product);
    doc = await getRow(conn, EDVS, str(doc.Ref_Key));
    if (doc.Posted) return existingResult(doc);
    checkSaved(doc, plan);
    product = rows(doc.Товары)[0]!;
    if (!ref(product.ИсточникПроисхождения_Key)) {
      await conn.client.patch(
        EDVS + "(" + odataGuid(str(doc.Ref_Key)) + ")",
        { Товары: [{ ...product, ИсточникПроисхождения_Key: source }] },
        entityTag(doc),
      );
      doc = await getRow(conn, EDVS, str(doc.Ref_Key));
      if (doc.Posted) return existingResult(doc);
      checkSaved(doc, plan);
      product = rows(doc.Товары)[0]!;
    }
  }
  const source = ref(product.ИсточникПроисхождения_Key);
  if (!source) throw new InputError("1С не подтвердила источник изделия в строке черновика.");
  requireSource(await getRow(conn, SOURCES, source), productSource(doc, product));
  return ok({
    created: true,
    posted: false,
    entitySet: EDVS,
    ref: doc.Ref_Key,
    number: doc.Number,
    date: doc.Date,
    total: doc.ОбщаяСуммаТоваров,
    productSourceRef: source,
    note: "Черновик ЭДВС создан. Проверьте партии и проведите его в 1С.",
  });
}

async function writeEdvs(conn: Connection, req: Request, plan: Plan, confirm: boolean) {
  const payload = plan.document;
  const op = currentWriteOperationId()!,
    hash = currentWriteRequestHash()!;
  if (
    payload.ДокументОснование !== req.basisRef ||
    payload.Организация_Key !== req.organizationRef ||
    payload.Date !== req.date ||
    payload.ДокументОснование_Type !== typeOf(KIT) ||
    payload.Ref_Key !== undefined ||
    payload.Posted !== undefined ||
    rows(payload.Товары).length !== 1 ||
    !rows(payload.ИсходныеТовары).length ||
    rows(payload.ИсходныеТовары).length !== plan.batches.length ||
    rows(payload.Товары)[0]!.ИсточникПроисхождения_Key !== ZERO
  )
    throw new InputError("Требуется подготовленная карточка ЭДВС по указанной комплектации.");
  const draft = { ...payload, Posted: false };
  if (!confirm) {
    const retired = (await existingEdvs(conn, req.organizationRef, req.basisRef, true))
      .filter((d) => d.DeletionMark)
      .map((d) => d.Ref_Key);
    let key = subOperationId(req.basisRef, EDVS);
    while (retired.includes(key)) key = subOperationId(key, EDVS);
    await conn.client.prepareCreate(EDVS, { ...draft, Ref_Key: key }, { refKey: key });
    return ok({
      dryRun: true,
      willCreate: EDVS,
      payload,
      notes: ["Черновик с источником изделия. Проведение вручную в 1С."],
    });
  }
  const entry = await conn.client.operationEntry(op);
  if (!entry?.refKey || entry.entitySet !== EDVS || entry.requestHash !== hash)
    throw new InputError("Подтвердите исходный предпросмотр ЭДВС.");
  const key = entry.refKey;
  const lookup = async () => unique(await existingEdvs(conn, req.organizationRef, req.basisRef));
  let found = await lookup();
  if (found) {
    const doc = await getRow(conn, EDVS, str(found.Ref_Key));
    if (
      doc.Ref_Key !== key ||
      entry.state === "prepared" ||
      doc.Posted ||
      ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key)
    ) {
      await conn.client.reconcileOperation(op, doc);
      return existingResult(doc);
    }
  } else {
    if (entry.state === "succeeded")
      throw new InputError("Ранее записанный ЭДВС больше не найден по основанию. Проверьте его в 1С.");
    const fresh = await prepareKitting(conn, req);
    if (fresh.status === "existing") {
      const doc = await getRow(conn, EDVS, str(unique(fresh.documents)!.Ref_Key));
      await conn.client.reconcileOperation(op, doc);
      return existingResult(doc);
    }
    if (fresh.status !== "ready")
      throw new InputError(
        fresh.status === "review"
          ? fresh.message
          : "Подготовьте новую карточку с актуальным складом и партиями.",
      );
    if (
      fingerprintWriteInput(WRITE, fresh.plan as unknown as Row) !==
      fingerprintWriteInput(WRITE, plan as unknown as Row)
    )
      throw new InputError("Изменились партии, реквизиты или стоимость. Подготовьте новую карточку ЭДВС.");
    const body = { ...draft, Ref_Key: key };
    const beforeCreate = async () => {
      const basis = await getRow(conn, KIT, req.basisRef);
      const existing = await lookup();
      if (existing) return { ...existing, edvsExisting: true };
      validateKit(basis, req.organizationRef);
      return undefined;
    };
    // При потерянном ответе повтор отправляет тот же Ref_Key; уникальность ссылки обеспечивает 1С.
    const attempt = entry.state === "prepared" ? op : randomUUID();
    let created: Row;
    try {
      created = await withWriteOperation(
        attempt,
        hash,
        async () => {
          if (attempt !== op) await conn.client.prepareCreate(EDVS, body, { refKey: key });
          return conn.client.create(EDVS, body);
        },
        beforeCreate,
      );
    } catch (error) {
      const visible = await lookup();
      if (!visible) throw error;
      if (visible.Ref_Key !== key) {
        await conn.client.reconcileOperation(op, visible);
        return existingResult(await getRow(conn, EDVS, str(visible.Ref_Key)));
      }
      throw new InputError(
        "Черновик ЭДВС " +
          describe(visible) +
          " найден в 1С после сбоя записи. Продолжите исходную операцию.",
      );
    }
    found = await lookup();
    if (!found || found.Ref_Key !== created.Ref_Key)
      throw new InputError("1С не подтвердила записанный ЭДВС по основанию.");
    await conn.client.reconcileOperation(op, found);
    if (created.edvsExisting || found.Ref_Key !== key)
      return existingResult(await getRow(conn, EDVS, str(found.Ref_Key)));
  }
  const doc = await getRow(conn, EDVS, key);
  if (doc.Posted) return existingResult(doc);
  try {
    const result = await completeDraft(conn, doc, plan);
    const live = await lookup();
    if (live?.Ref_Key !== key) throw new InputError("Черновик больше не найден по основанию.");
    await conn.client.reconcileOperation(op, doc);
    return live.Posted ? existingResult(await getRow(conn, EDVS, key)) : result;
  } catch (error) {
    if (error instanceof DuplicateEdvs) throw error;
    // Параллельная ручная запись возможна и пока 1С заполняет источник изделия.
    try {
      await lookup();
    } catch (readError) {
      if (readError instanceof DuplicateEdvs) throw readError;
    }
    throw new InputError(
      "Черновик ЭДВС " +
        describe(doc) +
        " записан. " +
        (error instanceof Error ? error.message : "Не удалось подтвердить заполнение источника изделия.") +
        " Продолжите исходную операцию.",
    );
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
      title: "Создать черновик ЭДВС по комплектации",
      description:
        "Заполняет черновик по prepare_kitting_edvs и источник изделия. Бухгалтер проводит ЭДВС в 1С.",
      inputSchema: { database: databaseField, ...requestFields, plan: planSchema, confirm: confirmField },
      outputSchema: createResultSchema,
    },
    ({ database, plan, confirm, ...req }) =>
      guard(WRITE, () => writeEdvs(ctx.db(database), req, plan, confirm)),
  );
}

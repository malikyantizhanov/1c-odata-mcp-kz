import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { ODataError } from "../odata/errors.js";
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
import { databaseField, fail, guard, ok } from "./_shared.js";
import { collection, existingEdvs, getRow, prepareKitting, type Request } from "./edvs-data.js";
import { EDVS, KIT, ITEMS, SOURCES, ZERO, ref, str, rows, typeOf, type Plan } from "./edvs-plan.js";
import {
  describe,
  DuplicateEdvs,
  InvalidEdvsSource,
  linkedSource,
  productSource,
  requireSource,
  unique,
} from "./edvs-source.js";
export { productSource } from "./edvs-source.js";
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
  lotChoices: z.record(z.string(), z.string().trim().min(1)).optional(),
  answers: z.record(z.string(), z.string()).optional(),
};
const planSchema = z.object({
  basisVersion: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  catalogChanges: z
    .array(
      z.object({
        item: z.string().uuid(),
        name: z.string(),
        field: z.string(),
        value: z.union([z.string(), z.boolean()]),
      }),
    )
    .optional(),
  reviewItems: z.array(z.string().uuid()).optional(),
  document: z.record(z.string(), z.unknown()),
  batches: z.array(
    z.object({
      ref: z.string(),
      number: z.string(),
      available: z.object({ onDate: z.number().nonnegative(), now: z.number().nonnegative() }).optional(),
      lines: z.array(z.number().int().positive()),
    }),
  ),
});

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

async function existingResult(conn: Connection, doc: Row, requireFilled = false) {
  const source = ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key);
  if (source || requireFilled) await linkedSource(conn, doc);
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
      (doc.Posted ? ". В 1С установлена отметка проведения." : ". Черновик доступен в 1С.") +
      (source ? "" : " Источник изделия не заполнен."),
  });
}

// При повторе перечитываем документ: бухгалтер мог открыть, изменить или провести его вручную.
async function completeDraft(conn: Connection, doc: Row, req: Request, plan: Plan) {
  checkSaved(doc, plan);
  let product = rows(doc.Товары)[0]!;
  if (!ref(product.ИсточникПроисхождения_Key)) {
    const source = await ensureSource(conn, doc, product);
    const existing = await agreedPlan(conn, req, plan, str(doc.Ref_Key));
    if (existing)
      return existingResult(
        conn,
        await getRow(conn, EDVS, str(existing.Ref_Key)),
        existing.Ref_Key === doc.Ref_Key,
      );
    doc = await getRow(conn, EDVS, str(doc.Ref_Key));
    if (doc.Posted) return existingResult(conn, doc, true);
    checkSaved(doc, plan);
    product = rows(doc.Товары)[0]!;
    if (!ref(product.ИсточникПроисхождения_Key)) {
      await conn.client.patch(
        EDVS + "(" + odataGuid(str(doc.Ref_Key)) + ")",
        { Товары: [{ ...product, ИсточникПроисхождения_Key: source }] },
        entityTag(doc),
      );
      doc = await getRow(conn, EDVS, str(doc.Ref_Key));
      if (doc.Posted) return existingResult(conn, doc, true);
      checkSaved(doc, plan);
    }
  }
  const source = await linkedSource(conn, doc);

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

class ChangedEdvs extends InputError {
  constructor(
    message: string,
    readonly freshPlan?: Plan,
  ) {
    super(message + " Подготовьте новую карточку ЭДВС.");
  }
}

function changedDraft(doc: Row, error: ChangedEdvs) {
  return {
    ...fail(
      "Черновик ЭДВС " +
        describe(doc) +
        " уже записан. " +
        error.message +
        " Сверьте и исправьте сохранённый черновик в 1С.",
    ),
    structuredContent: {
      needsNewCard: true,
      savedRef: doc.Ref_Key,
      ...(error.freshPlan ? { currentPlan: error.freshPlan } : {}),
    },
  };
}

async function agreedPlan(conn: Connection, req: Request, plan: Plan, ownDraft?: string) {
  let fresh;
  try {
    fresh = await prepareKitting(
      conn,
      { ...req, warehouseRef: str(plan.document.СкладОтправитель_Key) },
      { ownDraft, approved: plan },
    );
  } catch (error) {
    if (error instanceof InputError) throw new ChangedEdvs(error.message);
    throw error;
  }
  if (fresh.status === "existing") return unique(fresh.documents, ownDraft);
  if (fresh.status !== "ready")
    throw new ChangedEdvs(
      fresh.status === "review" ? fresh.message : "Изменился выбор склада или партий.",
      fresh.status === "review" ? fresh.currentPlan : undefined,
    );
  if (
    fingerprintWriteInput(WRITE, fresh.plan as unknown as Row) !==
    fingerprintWriteInput(WRITE, plan as unknown as Row)
  )
    throw new ChangedEdvs(
      "Изменились состав комплектующих, стоимость, реквизиты или остатки партий.",
      fresh.plan,
    );
}

async function fillCatalog(conn: Connection, changes: NonNullable<Plan["catalogChanges"]>) {
  for (const item of new Set(changes.map((c) => c.item))) {
    const master = await getRow(conn, ITEMS, item),
      update: Row = {};
    for (const change of changes.filter((c) => c.item === item)) {
      if (master[change.field] === change.value) continue;
      if (
        master.DeletionMark ||
        !["КодТНВЭД", "ГСВС_Key", "ПризнакУчетаНаВиртуальномСкладе"].includes(change.field) ||
        !Object.hasOwn(master, change.field) ||
        ref(master[change.field])
      )
        throw new ChangedEdvs(
          "В справочнике изменился реквизит «" + change.field + "» позиции «" + change.name + "».",
        );
      update[change.field] = change.value;
    }
    if (!Object.keys(update).length) continue;
    const tag = entityTag(master);
    if (!tag) throw new ChangedEdvs("1С не вернула версию карточки номенклатуры для согласованной записи.");
    try {
      await conn.client.patch(ITEMS + "(" + odataGuid(item) + ")", update, tag);
    } catch (error) {
      if (error instanceof ODataError && error.status === 412)
        throw new ChangedEdvs("Карточка номенклатуры изменилась во время записи реквизита.");
      throw error;
    }
    const saved = await getRow(conn, ITEMS, item);
    if (Object.entries(update).some(([field, value]) => saved[field] !== value))
      throw new ChangedEdvs("1С не подтвердила запись реквизитов в карточку номенклатуры.");
  }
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
    const verified = await prepareKitting(
      conn,
      { ...req, warehouseRef: str(payload.СкладОтправитель_Key) },
      { approved: plan },
    );
    if (verified.status === "review" || verified.status === "origin" || verified.status === "warehouse")
      return {
        ...fail(
          verified.status === "review" ? verified.message : "Уточните склад или партии до подтверждения.",
        ),
        structuredContent: {
          needsNewCard: true,
          ...(verified.status === "review"
            ? { currentPlan: verified.currentPlan, choices: verified.choices }
            : {}),
        },
      };
    const notes = ["Черновик с источником изделия. Проведение вручную в 1С."];
    if (verified.status === "ready" && verified.plan.basisVersion !== plan.basisVersion)
      notes.push("Изменились комплектующие или их стоимость. Перед записью потребуется новая карточка.");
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
      batches: plan.batches,
      ...(plan.catalogChanges?.length ? { catalogChanges: plan.catalogChanges } : {}),
      notes: [...notes, ...(verified.status === "ready" ? (verified.changes ?? []) : [])],
    });
  }
  const entry = await conn.client.operationEntry(op);
  if (!entry?.refKey || entry.entitySet !== EDVS || entry.requestHash !== hash)
    throw new InputError("Подтвердите исходный предпросмотр ЭДВС.");
  const key = entry.refKey;
  const lookup = async (ownRef?: string) =>
    unique(await existingEdvs(conn, req.organizationRef, req.basisRef), ownRef);
  let found = await lookup(entry.state === "prepared" ? undefined : key);
  if (found) {
    const doc = await getRow(conn, EDVS, str(found.Ref_Key));
    if (
      doc.Ref_Key !== key ||
      entry.state === "prepared" ||
      doc.Posted ||
      ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key)
    ) {
      const result = await existingResult(conn, doc, doc.Ref_Key === key && entry.state !== "prepared");
      await conn.client.reconcileOperation(op, doc);
      return result;
    }
    // Восстановление дозаполняет только источник. Чужие правки и несогласованную стоимость не перезаписываем.
    try {
      const duplicate = await agreedPlan(conn, req, plan, key);
      if (duplicate) return existingResult(conn, await getRow(conn, EDVS, str(duplicate.Ref_Key)));
    } catch (error) {
      if (!(error instanceof ChangedEdvs)) throw error;
      return changedDraft(doc, error);
    }
  } else {
    if (entry.state === "succeeded")
      throw new InputError("Ранее записанный ЭДВС больше не найден по основанию. Проверьте его в 1С.");
    const body = { ...draft, Ref_Key: key };
    const beforeCreate = async () => {
      let already = await agreedPlan(conn, req, plan);
      if (!already && plan.catalogChanges?.length) {
        await fillCatalog(conn, plan.catalogChanges);
        already = await agreedPlan(conn, req, plan);
      }
      // Последнее чтение перед HTTP POST — живые документы именно этого основания.
      const existing = already || (await lookup());
      return existing ? { ...existing, edvsExisting: true } : undefined;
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
      const visible = await lookup(key);
      if (!visible) {
        if (error instanceof ODataError && error.cause instanceof ChangedEdvs)
          return { ...fail(error.cause.message), structuredContent: { needsNewCard: true } };
        throw error;
      }
      if (visible.Ref_Key !== key) {
        await conn.client.reconcileOperation(op, visible);
        return existingResult(conn, await getRow(conn, EDVS, str(visible.Ref_Key)));
      }
      throw new InputError(
        "Черновик ЭДВС " +
          describe(visible) +
          " найден в 1С после сбоя записи. Продолжите исходную операцию.",
      );
    }
    found = await lookup(created.edvsExisting ? undefined : key);
    if (!found || found.Ref_Key !== created.Ref_Key)
      throw new InputError("1С не подтвердила записанный ЭДВС по основанию.");
    await conn.client.reconcileOperation(op, found);
    if (created.edvsExisting || found.Ref_Key !== key)
      return existingResult(conn, await getRow(conn, EDVS, str(found.Ref_Key)));
  }
  const doc = await getRow(conn, EDVS, key);
  if (doc.Posted) return existingResult(conn, doc, true);
  try {
    const result = await completeDraft(conn, doc, req, plan);
    const live = await lookup(key);
    if (live?.Ref_Key !== key) throw new InputError("Черновик больше не найден по основанию.");
    await conn.client.reconcileOperation(op, doc);
    return live.Posted ? existingResult(conn, await getRow(conn, EDVS, key), true) : result;
  } catch (error) {
    if (error instanceof DuplicateEdvs) throw error;
    // Параллельная ручная запись возможна и пока 1С заполняет источник изделия.
    try {
      await lookup(key);
    } catch (readError) {
      if (readError instanceof DuplicateEdvs) throw readError;
    }
    if (error instanceof ChangedEdvs) return changedDraft(doc, error);
    if (error instanceof InvalidEdvsSource) throw error;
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
      description:
        "Подбирает партии ЭДВС. answers — ответы формы, proposedPlan — исправленная карточка с исходной basisVersion для проверки до подтверждения.",
      inputSchema: {
        database: databaseField,
        ...requestFields,
        warehouse: z.string().optional(),
        proposedPlan: planSchema.optional(),
      },
      outputSchema: z.object({
        status: z.enum(["ready", "existing", "warehouse", "origin", "review"]),
        plan: planSchema.optional(),
        currentPlan: planSchema.optional(),
        changes: z.array(z.string()).optional(),
        warehouses: z.array(z.object({ ref: z.string(), name: z.string() })).optional(),
        choices: z
          .array(
            z.object({
              field: z.string(),
              allow_custom: z.boolean().optional(),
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
      guard(WRITE, async () => {
        try {
          return await writeEdvs(ctx.db(database), req, plan, confirm);
        } catch (error) {
          if (error instanceof DuplicateEdvs || error instanceof InvalidEdvsSource)
            return { ...fail(error.message), structuredContent: { manualReview: true } };
          throw error;
        }
      }),
  );
}

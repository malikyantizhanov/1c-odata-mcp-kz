import { sameRef } from "../odata/guid.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { ODataError, UncertainWrite } from "../odata/errors.js";
import { InputError } from "../errors.js";
import { and, cmp, odataGuid, odataString } from "../odata/query.js";
import {
  checkingPreview,
  stageExecution,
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
  catalogValueHash,
  describe,
  DuplicateEdvs,
  existingCatalogWarning,
  inspectCatalog,
  InvalidEdvsSource,
  linkedSource,
  productSource,
  requireSource,
  unique,
} from "./edvs-source.js";
export { productSource } from "./edvs-source.js";
import { catalogForDocument } from "./edvs-edit.js";
import { commandDifferences, WriteReview } from "../odata/write-verification.js";
import { subOperationId } from "./quick-invoice.js";
import { confirmField } from "./write.js";

const READ = "read.warehouse.prepare_kitting_edvs";
const WRITE = "write.warehouse.create_kitting_edvs";
export { READ as PREPARE_KITTING_TOOL, WRITE as KITTING_EDVS_TOOL };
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
  if (!saved?.Ref_Key || !sameRef(saved.Ref_Key, created.Ref_Key))
    throw new InputError("1С не подтвердила ссылку источника изделия.");
  return saved.Ref_Key;
}

// При сохранении 1С может сама назначить источник изделия. Его реквизиты
// проверяет linkedSource, а остальную команду сравниваем на общих основаниях.
function draftFields(command: Row) {
  return {
    ...command,
    Товары: rows(command.Товары).map((row) => {
      const fields = { ...row };
      delete fields.ИсточникПроисхождения_Key;
      return fields;
    }),
  };
}

async function checkSaved(conn: Connection, doc: Row, plan: Plan) {
  const expected = draftFields({ ...plan.document, Posted: false });
  if (doc.DeletionMark || commandDifferences(EDVS, expected, doc, await conn.getMetadata()).length)
    throw new InputError("Записанный ЭДВС расходится с согласованной карточкой. Сверьте документ.");
}

async function existingResult(conn: Connection, doc: Row, requireFilled = false) {
  const source = ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key);
  if (source || requireFilled) await linkedSource(conn, doc);
  const warning = await existingCatalogWarning(conn, doc);
  return ok({
    existing: true,
    created: false,
    ...(warning ? { incomplete: true, savedRef: doc.Ref_Key } : {}),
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
      (source ? "" : " Источник изделия не заполнен.") +
      (warning ? " " + warning : ""),
  });
}

// При повторе перечитываем документ: бухгалтер мог открыть, изменить или провести его вручную.
async function completeDraft(conn: Connection, doc: Row, req: Request, plan: Plan) {
  await checkSaved(conn, doc, plan);
  let product = rows(doc.Товары)[0]!;
  if (!ref(product.ИсточникПроисхождения_Key)) {
    const source = await ensureSource(conn, doc, product);
    const existing = await agreedPlan(conn, req, plan, str(doc.Ref_Key));
    if (existing)
      return existingResult(
        conn,
        await getRow(conn, EDVS, str(existing.Ref_Key)),
        sameRef(existing.Ref_Key, doc.Ref_Key),
      );
    doc = await getRow(conn, EDVS, str(doc.Ref_Key));
    if (doc.Posted) return existingResult(conn, doc, true);
    await checkSaved(conn, doc, plan);
    product = rows(doc.Товары)[0]!;
    if (!ref(product.ИсточникПроисхождения_Key)) {
      await conn.client.patch(
        EDVS + "(" + odataGuid(str(doc.Ref_Key)) + ")",
        { Товары: [{ ...product, ИсточникПроисхождения_Key: source }] },
        doc,
        "step",
      );
      doc = await getRow(conn, EDVS, str(doc.Ref_Key));
      if (doc.Posted) return existingResult(conn, doc, true);
      await checkSaved(conn, doc, plan);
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

function changedDraft(doc: Row, error: ChangedEdvs, catalogUpdates: string[]) {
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
      outcome: "incomplete",
      incomplete: true,
      savedRef: doc.Ref_Key,
      ...(catalogUpdates.length ? { catalogUpdates } : {}),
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

class CatalogWriteError extends InputError {}

async function fillCatalog(
  conn: Connection,
  changes: NonNullable<Plan["catalogChanges"]>,
  written: string[],
  op: string,
) {
  const show = (v: unknown) => (v === ZERO || !str(v) ? "пусто" : str(v));
  try {
    for (const item of new Set(changes.map((c) => c.item))) {
      const master = { ...(await getRow(conn, ITEMS, item)) },
        update: Row = {};
      for (const change of changes.filter((c) => sameRef(c.item, item))) {
        if (!master.DeletionMark && master[change.field] === change.value) {
          const label = change.name + " · " + change.field + " ";
          if (!written.some((line) => line.startsWith(label))) {
            written.push(label + "уже в 1С: " + show(change.value));
            await conn.client.saveCatalogUpdates(op, written);
          }
          continue;
        }
        if (
          master.DeletionMark ||
          !["КодТНВЭД", "ГСВС_Key", "ПризнакУчетаНаВиртуальномСкладе"].includes(change.field) ||
          !Object.hasOwn(master, change.field) ||
          ref(master[change.field])
        )
          throw new ChangedEdvs(
            "В номенклатуре «" +
              change.name +
              "» у поля «" +
              change.field +
              "» текущее значение " +
              show(master[change.field]) +
              ", согласовано " +
              show(change.value) +
              ".",
          );
        update[change.field] = change.value;
      }
      if (!Object.keys(update).length) continue;
      if (!master.DataVersion)
        throw new ChangedEdvs("1С не вернула версию карточки номенклатуры для согласованной записи.");
      let failure: unknown;
      let saved: Row | undefined;
      try {
        saved = await conn.client.patch(ITEMS + "(" + odataGuid(item) + ")", update, master, "final");
      } catch (error) {
        if (error instanceof WriteReview && error.report.outcome !== "applied") throw error;
        failure = error;
      }
      const attempted = Object.entries(update).map(([field, value]) => ({
        field,
        value,
        description:
          str(master.Description || item) + " · " + field + " " + show(master[field]) + " → " + show(value),
      }));
      try {
        saved ??= await getRow(conn, ITEMS, item);
      } catch {
        if (failure instanceof WriteReview) throw failure;
        throw new InputError(
          "1С не подтвердила результат записи: " +
            attempted.map((x) => x.description).join(", ") +
            ". Проверьте эти поля в 1С.",
        );
      }
      const confirmed = attempted.filter((a) => !saved.DeletionMark && saved[a.field] === a.value);
      written.push(...confirmed.map((a) => a.description));
      if (confirmed.length) await conn.client.saveCatalogUpdates(op, written);
      // Даже если согласованное поле записано, расхождение в остальных реквизитах
      // карточки запрещает переход к следующей позиции. Квитанцию уже сохранили.
      if (failure instanceof WriteReview) throw failure;
      if (confirmed.length !== attempted.length)
        throw failure ?? new InputError("1С не подтвердила согласованное изменение.");
    }
  } catch (error) {
    if (error instanceof WriteReview) throw error;
    // Отказ одного элемента прерывает очередь. Перечитываем и позиции, до которых PATCH не дошёл.
    const observed = await inspectCatalog(
      conn,
      changes.map((c) => ({ ...c, hash: catalogValueHash(c.value) })),
    );
    const labels = { missing: [] as string[], unknown: [] as string[] };
    const details: string[] = [];
    for (const { check, current, state } of observed) {
      if (state === "confirmed") continue;
      const label = check.name + " · " + check.field;
      labels[state].push(label);
      details.push(
        label +
          " " +
          (state === "unknown" ? "значение не прочитано" : show(current)) +
          " → " +
          show(check.value),
      );
    }
    throw new CatalogWriteError(
      (labels.missing.length ? "Не записаны поля номенклатуры: " + labels.missing.join(", ") + ". " : "") +
        (labels.unknown.length ? "Не удалось проверить поля: " + labels.unknown.join(", ") + ". " : "") +
        "Продолжите исходную операцию. " +
        (details.length ? "Текущие и согласованные значения: " + details.join(", ") + ". " : "") +
        (written.length ? "Подтверждены записи в справочнике: " + written.join(", ") + ". " : "") +
        (error instanceof Error ? error.message : "Ошибка записи справочника."),
    );
  }
}

async function writeEdvs(
  conn: Connection,
  req: Request,
  plan: Plan,
  confirm: boolean,
): Promise<CallToolResult> {
  const payload = plan.document;
  if (
    !sameRef(payload.ДокументОснование, req.basisRef) ||
    !sameRef(payload.Организация_Key, req.organizationRef) ||
    payload.Date !== req.date ||
    payload.ДокументОснование_Type !== typeOf(KIT) ||
    payload.Ref_Key !== undefined ||
    payload.Posted !== undefined ||
    rows(payload.Товары).length !== 1 ||
    !rows(payload.ИсходныеТовары).length ||
    rows(payload.ИсходныеТовары).length !== plan.batches.length ||
    !sameRef(rows(payload.Товары)[0]!.ИсточникПроисхождения_Key, ZERO)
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
    if (
      checkingPreview() &&
      verified.status === "ready" &&
      fingerprintWriteInput(WRITE, verified.plan as unknown as Row) !==
        fingerprintWriteInput(WRITE, plan as unknown as Row)
    )
      return {
        ...fail("Стоимость, состав комплектующих или остатки изменились. Подготовьте новую карточку ЭДВС."),
        structuredContent: { needsNewCard: true, currentPlan: verified.plan },
      };
    const hasCatalogStep = Boolean(plan.catalogChanges?.length);
    if (verified.status === "ready" && verified.plan.basisVersion === plan.basisVersion) plan = verified.plan;
    const notes = ["Черновик с источником изделия. Проведение вручную в 1С."];
    if (verified.status === "ready" && verified.plan.basisVersion !== plan.basisVersion)
      notes.push("Изменились комплектующие или их стоимость. Перед записью потребуется новая карточка.");
    const retired = (await existingEdvs(conn, req.organizationRef, req.basisRef, true))
      .filter((d) => d.DeletionMark)
      .map((d) => d.Ref_Key);
    let key = subOperationId(req.basisRef, EDVS);
    while (retired.includes(key)) key = subOperationId(key, EDVS);
    await conn.client.prepareCreate(
      EDVS,
      { ...draft, Ref_Key: key },
      {
        refKey: key,
        edvsCatalog: plan.catalogChanges?.map((c) => ({
          item: c.item,
          field: c.field,
          hash: catalogValueHash(c.value),
        })),
      },
    );
    stageExecution(() => handleEdvs(() => executeEdvs(conn, req, plan, draft)));
    return ok({
      dryRun: true,
      willCreate: EDVS,
      payload,
      ...(hasCatalogStep ? { plan } : {}),
      batches: plan.batches,
      ...(plan.catalogChanges?.length ? { catalogChanges: plan.catalogChanges } : {}),
      notes: [...notes, ...(verified.status === "ready" ? (verified.changes ?? []) : [])],
    });
  }
  return executeEdvs(conn, req, plan, draft);
}

async function executeEdvs(conn: Connection, req: Request, plan: Plan, draft: Row) {
  const op = currentWriteOperationId()!,
    hash = currentWriteRequestHash()!;
  const entry = await conn.client.operationEntry(op);
  if (!entry?.refKey || entry.entitySet !== EDVS || entry.requestHash !== hash)
    throw new InputError("Подтвердите исходный предпросмотр ЭДВС.");
  if (entry.review)
    throw new WriteReview(entry.review, { savedRef: entry.refKey, incomplete: true, replayed: true });
  plan = catalogForDocument(plan, plan);
  const key = entry.refKey;
  const body = await conn.client.checkPrepared(op, EDVS, { ...draft, Ref_Key: key }, hash).catch((error) => {
    if (entry.state !== "prepared")
      throw new UncertainWrite(
        op,
        "Не удалось проверить исходный снимок ЭДВС. Восстановите журнал и сверьте запись в 1С.",
        error,
      );
    throw error;
  });
  const written: string[] = entry.catalogUpdates ?? [];
  const withReceipt = (result: Awaited<ReturnType<typeof existingResult>>) =>
    written.length ? ok({ ...result.structuredContent, catalogUpdates: written }) : result;
  const lookup = async (ownRef?: string) =>
    unique(await existingEdvs(conn, req.organizationRef, req.basisRef), ownRef);
  const manuallyPosted = async (saved: Row) => {
    const outcome = await existingResult(conn, saved, true);
    if (outcome.structuredContent?.incomplete) throw new InputError(str(outcome.structuredContent.note));
    await conn.client.reconcileOperation(op, saved, true);
    return withReceipt(outcome);
  };
  let found = await lookup(entry.state === "prepared" ? undefined : key);
  if (found) {
    const doc = await getRow(conn, EDVS, str(found.Ref_Key));
    if (
      !sameRef(doc.Ref_Key, key) ||
      entry.state === "prepared" ||
      (doc.Posted && !entry.edvsCatalog?.length) ||
      (ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key) && !entry.edvsCatalog?.length)
    ) {
      const result = await existingResult(conn, doc, sameRef(doc.Ref_Key, key) && entry.state !== "prepared");
      await conn.client.reconcileOperation(op, doc, true);
      return withReceipt(result);
    }
    if (doc.Posted) return manuallyPosted(doc);
    // Повтор дозаполняет источник по ранее согласованной стоимости.
    if (!ref(rows(doc.Товары)[0]?.ИсточникПроисхождения_Key))
      try {
        const duplicate = await agreedPlan(conn, req, plan, key);
        if (duplicate) return existingResult(conn, await getRow(conn, EDVS, str(duplicate.Ref_Key)));
      } catch (error) {
        if (!(error instanceof ChangedEdvs)) throw error;
        return changedDraft(doc, error, written);
      }
  } else {
    if (entry.state === "succeeded")
      throw new InputError("Ранее записанный ЭДВС больше не найден по основанию. Проверьте его в 1С.");
    const beforeCreate = async () => {
      const already = await agreedPlan(conn, req, plan);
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
          return conn.client.create(EDVS, body, undefined, draftFields);
        },
        beforeCreate,
      );
    } catch (error) {
      if (error instanceof WriteReview) throw error;
      const visible = await lookup(key);
      if (!visible) {
        if (error instanceof ODataError && error.cause instanceof ChangedEdvs)
          return { ...fail(error.cause.message), structuredContent: { needsNewCard: true } };
        if (entry.edvsCatalog?.length && error instanceof ODataError && error.status === 400)
          throw new InputError(
            error.message + " Создание ЭДВС отклонено. Запись в справочник номенклатуры ещё не начиналась.",
          );
        throw error;
      }
      if (!sameRef(visible.Ref_Key, key)) {
        await conn.client.reconcileOperation(op, visible, true);
        return existingResult(conn, await getRow(conn, EDVS, str(visible.Ref_Key)));
      }
      throw new InputError(
        "Черновик ЭДВС " +
          describe(visible) +
          " найден в 1С после сбоя записи. Продолжите исходную операцию.",
      );
    }
    found = await lookup(created.edvsExisting ? undefined : key);
    if (!found || !sameRef(found.Ref_Key, created.Ref_Key))
      throw new InputError("1С не подтвердила записанный ЭДВС по основанию.");
    await conn.client.reconcileOperation(
      op,
      found,
      Boolean(created.edvsExisting || !sameRef(found.Ref_Key, key)),
    );
    if (created.edvsExisting || !sameRef(found.Ref_Key, key))
      return existingResult(conn, await getRow(conn, EDVS, str(found.Ref_Key)));
  }
  const doc = await getRow(conn, EDVS, key);
  if (doc.Posted) return manuallyPosted(doc);
  const receipt = () =>
    written.length ? " Подтверждены записи в справочнике: " + written.join(", ") + "." : "";
  try {
    const result = await completeDraft(conn, doc, req, plan);
    const live = await lookup(key);
    if (!live || !sameRef(live.Ref_Key, key)) throw new InputError("Черновик больше не найден по основанию.");
    if (live.Posted) return manuallyPosted(await getRow(conn, EDVS, key));
    if (entry.edvsCatalog?.length && plan.catalogChanges?.length) {
      const saved = await getRow(conn, EDVS, key);
      await checkSaved(conn, saved, plan);
      await linkedSource(conn, saved);
      await fillCatalog(conn, plan.catalogChanges, written, op);
      const final = await lookup(key);
      if (!final || !sameRef(final.Ref_Key, key)) throw new InputError("ЭДВС больше не найден по основанию.");
      await conn.client.reconcileOperation(op, final, true);
      const outcome = final.Posted ? await existingResult(conn, await getRow(conn, EDVS, key), true) : result;
      return ok({
        ...outcome.structuredContent,
        note: outcome.structuredContent?.note + receipt(),
        catalogUpdates: written,
      });
    }
    await conn.client.reconcileOperation(op, doc);
    return result;
  } catch (error) {
    if (error instanceof WriteReview) {
      // У источника собственный журнал и стабильный ключ. При повторе сначала ищем его
      // по изделию и ЭДВС. Не блокируем этим исходом сверку родительского черновика.
      if (error.report.entitySet !== SOURCES)
        await conn.client.recordReview(op, {
          ...error.report,
          ...(written.length ? { catalogUpdates: written } : {}),
        });
      throw new WriteReview(error.report, {
        savedRef: doc.Ref_Key,
        incomplete: true,
        catalogUpdates: written,
      });
    }
    if (error instanceof DuplicateEdvs) throw new DuplicateEdvs(error.message + receipt());
    // Параллельная ручная запись возможна и пока 1С заполняет источник изделия.
    try {
      await lookup(key);
    } catch (readError) {
      if (readError instanceof DuplicateEdvs) throw new DuplicateEdvs(readError.message + receipt());
    }
    if (error instanceof ChangedEdvs) return changedDraft(doc, error, written);
    if (error instanceof InvalidEdvsSource) throw error;
    const problem =
      error instanceof CatalogWriteError
        ? error.message + " Черновик ЭДВС " + describe(doc) + " записан."
        : "Черновик ЭДВС " +
          describe(doc) +
          " записан. " +
          (error instanceof Error ? error.message : "Не удалось подтвердить заполнение источника изделия.") +
          receipt() +
          " Продолжите исходную операцию.";
    throw new WriteReview(
      { outcome: "incomplete", incomplete: true, savedRef: doc.Ref_Key, problem },
      { catalogUpdates: written },
    );
  }
}

async function handleEdvs(work: () => Promise<CallToolResult>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DuplicateEdvs || error instanceof InvalidEdvsSource)
      return { ...fail(error.message), structuredContent: { manualReview: true } };
    throw error;
  }
}

/** Входная схема prepare_kitting_edvs; она же — тело REST-сценария kitting-edvs (src/core/workflows.ts). */
export const prepareKittingInput = {
  database: databaseField,
  ...requestFields,
  warehouse: z.string().optional(),
  proposedPlan: planSchema.optional(),
};

export function registerEdvsKitting(server: McpServer, ctx: ServerContext) {
  server.registerTool(
    READ,
    {
      title: "Подготовить ЭДВС по комплектации",
      description:
        "Подбирает партии ЭДВС. answers — ответы формы, proposedPlan — исправленная карточка с исходной basisVersion для проверки до подтверждения.",
      inputSchema: prepareKittingInput,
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
              input_type: z.literal("number").optional(),
              min: z.number().nonnegative().optional(),
              max: z.number().nonnegative().optional(),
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
      guard(WRITE, () => handleEdvs(() => writeEdvs(ctx.db(database), req, plan, confirm))),
  );
}

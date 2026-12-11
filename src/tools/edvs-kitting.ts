import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { InputError } from "../errors.js";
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
import { collection, existingEdvs, getRow, prepareKitting, type Request } from "./edvs-data.js";
import { EDVS, ESF, KIT, SOURCES, VS, ZERO, ref, str, rows, typeOf, type Plan } from "./edvs-plan.js";
import { subOperationId } from "./quick-invoice.js";
import { confirmField } from "./write.js";

const READ = "read.warehouse.prepare_kitting_edvs";
const WRITE = "write.warehouse.create_kitting_edvs";
const requestFields = {
  basisRef: z.string().uuid().toLowerCase(),
  organizationRef: z.string().uuid().toLowerCase(),
  date: z.string().datetime({ local: true }),
  warehouseRef: z.string().uuid().toLowerCase().optional(),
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
  const present = await collection(conn, SOURCES, { filter });
  if (present.length > 1)
    throw new InputError("У изделия несколько источников с этим ЭДВС. Сверьте справочник.");
  if (present[0]) {
    requireSource(present[0], wanted);
    return str(present[0].Ref_Key);
  }
  const key = subOperationId(str(doc.Ref_Key), "источник/" + str(row.Товар));
  const payload = { Ref_Key: key, ...wanted };
  const id = subOperationId(currentWriteOperationId()!, "source");
  const created = await withWriteOperation(id, currentWriteRequestHash()!, async () => {
    await conn.client.prepareCreate(SOURCES, payload, { refKey: key });
    return conn.client.create(SOURCES, payload);
  });
  if (created.Ref_Key !== key) throw new InputError("1С не подтвердила ссылку созданного источника изделия.");
  requireSource(await getRow(conn, SOURCES, key), wanted);
  return key;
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

async function finish(conn: Connection, key: string, plan: Plan) {
  const path = EDVS + "(" + odataGuid(key) + ")";
  let doc = await getRow(conn, EDVS, key);
  checkSaved(doc, plan);
  if (!doc.Posted) {
    // Некоторые конфигурации могут требовать источник уже при первом проведении.
    let failure: unknown;
    try {
      await conn.client.action(path + "/Post?$format=json");
    } catch (e) {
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
    await conn.client.action(path + "/Post?$format=json");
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
  return ok({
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
  const key = subOperationId(req.basisRef.toLowerCase(), EDVS);
  const op = currentWriteOperationId()!,
    hash = currentWriteRequestHash()!;
  const body = { Ref_Key: key, ...payload };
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
  if (!confirm) {
    await conn.client.prepareCreate(EDVS, body, { refKey: key });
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
  try {
    const preview = await conn.client.operationEntry(op);
    if (!preview || preview.requestHash !== hash)
      throw new InputError("Подтвердите исходный предпросмотр ЭДВС.");
    const existing = await existingEdvs(conn, req.organizationRef, req.basisRef);
    if (existing.length) {
      const doc = existing[0]!;
      if (
        existing.length !== 1 ||
        doc.Ref_Key !== key ||
        !["succeeded", "executing", "outcome_unknown"].includes(preview.state)
      )
        throw new InputError(
          "По комплектации уже есть ЭДВС № " + str(doc.Number) + " от " + str(doc.Date) + ".",
        );
    }
    if (!existing[0]?.Posted) {
      const fresh = await prepareKitting(conn, req, existing[0]?.Ref_Key);
      if (fresh.status !== "ready")
        throw new InputError(
          fresh.status === "review"
            ? fresh.message
            : fresh.status === "existing"
              ? "По комплектации уже есть ЭДВС № " + str(fresh.documents[0]?.Number) + "."
              : "Уточните виртуальный склад.",
        );
      if (
        fingerprintWriteInput(WRITE, fresh.plan as unknown as Row) !==
        fingerprintWriteInput(WRITE, plan as unknown as Row)
      )
        throw new InputError("Изменились партии, реквизиты или стоимость. Подготовьте новую карточку ЭДВС.");
    }
    if (!existing.length) {
      const created = await conn.client.create(EDVS, body);
      if (created.Ref_Key !== key)
        throw new InputError("1С не подтвердила ожидаемую ссылку созданного ЭДВС.");
    } else if (preview.state === "outcome_unknown") {
      checkSaved(await getRow(conn, EDVS, key), plan);
      await conn.client.reconcileOperation(op, { Ref_Key: key });
    }
    try {
      return await finish(conn, key, plan);
    } catch (e) {
      throw new InputError(
        "ЭДВС по комплектации № " +
          str(payload.НомерУчетногоДокумента) +
          " записан. " +
          (e instanceof Error ? e.message : "Проверьте его проведение в 1С."),
      );
    }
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
        status: z.enum(["ready", "existing", "warehouse", "review"]),
        plan: planSchema.optional(),
        warehouses: z.array(z.object({ ref: z.string(), name: z.string() })).optional(),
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

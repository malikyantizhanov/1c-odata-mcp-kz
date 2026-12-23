import { activeDocument, inactiveRefs } from "../odata/active-documents.js";
import { readableDocument } from "./readable.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Connection, ServerContext } from "../context.js";
import { ok, guard, withTruncationNote, databaseField, organizationField } from "./_shared.js";
import { KEY_FILTER_BATCH } from "../odata/pagination.js";
import { and, or, cmp, contains, odataGuid, orTree, buildQuery } from "../odata/query.js";
import { sameDocNumber } from "./print.js";
import { CATALOGS, DOC_FIELDS, resolveEntity } from "../config/mapping.js";
import { resolveNames } from "../odata/accounting.js";
import { resolveOrganization } from "../odata/orgs.js";
import { ensurePublished } from "../odata/publication.js";
import type { DocumentSummary } from "../types/domain.js";
import type { ODataEntity } from "../types/odata.js";
import { searchDocumentsResultSchema, odataEntitySchema } from "../schemas/output.js";
import { activeReferences, type ActiveReference } from "../odata/active-reference.js";
import { EMPTY_GUID, guidValue } from "../odata/guid.js";
import { InputError, ProblemError } from "../errors.js";
import { ODataError } from "../odata/errors.js";
import { locateRef } from "../odata/locate-ref.js";
import { parseSort } from "../odata/arg-grammar.js";
import { noteCallWarning } from "./call-log.js";
import { DOCUMENT_SORTS } from "../core/registry/common.js";
import { refsByRows, ROW_FILTER_SCAN_ROWS, rowFilterTargets } from "../core/row-filter.js";

/** Сколько ссылок отбора itemRef помещается в адрес вместе с остальными условиями и полями. */
const ITEM_KEYS = 50;

async function documentCounterparty(conn: Connection, value: string): Promise<ActiveReference> {
  const set = resolveEntity(CATALOGS.counterparties, await conn.available());
  const guid = guidValue(value);
  if (!set && guid && guid !== EMPTY_GUID) return { id: guid, name: guid };
  const hits = set ? await activeReferences(conn, set, value) : [];
  if (!hits.length) throw new InputError(`Контрагент «${value}» не найден среди активных контрагентов.`);
  if (hits.length > 1) {
    const list = hits.map(({ name, bin, id }) => `${name} — ${bin ? `БИН ${bin}, ` : ""}Ref_Key ${id}`);
    throw new InputError(
      `Найдено несколько контрагентов по «${value}». Укажите Ref_Key:\n${list.join("\n")}`,
    );
  }
  return hits[0]!;
}

function toSummary(r: ODataEntity, set: string): DocumentSummary {
  return {
    ref: String(r[DOC_FIELDS.ref] ?? ""),
    type: set,
    entitySet: set,
    number: r[DOC_FIELDS.number] ? String(r[DOC_FIELDS.number]) : undefined,
    date: r[DOC_FIELDS.date] ? String(r[DOC_FIELDS.date]) : undefined,
    posted: typeof r[DOC_FIELDS.posted] === "boolean" ? (r[DOC_FIELDS.posted] as boolean) : undefined,
    deletionMark:
      typeof r[DOC_FIELDS.deletionMark] === "boolean" ? (r[DOC_FIELDS.deletionMark] as boolean) : undefined,
    amount: typeof r[DOC_FIELDS.amount] === "number" ? (r[DOC_FIELDS.amount] as number) : undefined,
  };
}

export function registerDocumentTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "read.document.search_documents",
    {
      title: "Поиск документов",
      description:
        "Ищет документы заданного типа по периоду, номеру, контрагенту, организации, статусу проведения и сумме. " +
        "Тип документа — техническое имя из list_entities, напр. 'Document_РеализацияТоваровУслуг'. " +
        "Сначала уточните имя через list_entities (class=document), а поля — через describe_entity. " +
        "number — точное совпадение номера с учётом префиксов и ведущих нулей («3», «00000000003» или номер с префиксом — " +
        "как в 1С); query — подстрока номера (естественный для OData 1С substringof по полю Number).",
      inputSchema: {
        database: databaseField,
        organization: organizationField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)",
          ),
        from: z.string().optional().describe("Дата начала (YYYY-MM-DD)"),
        to: z.string().optional().describe("Дата конца (YYYY-MM-DD)"),
        number: z
          .string()
          .max(50)
          .optional()
          .describe("Точный номер документа как в 1С: «3», «00000000003» или с префиксом"),
        numbers: z
          .array(z.string().trim().min(1).max(50))
          .min(1)
          .max(KEY_FILTER_BATCH)
          .optional()
          .describe("Список номеров с теми же правилами совпадения, до 20 за запрос"),
        query: z.string().max(50).optional().describe("Подстрока номера документа"),
        counterparty: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Контрагент: Ref_Key (GUID), БИН/ИИН (12 цифр) или наименование"),
        counterpartyRef: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Синоним counterparty: Ref_Key (GUID), БИН/ИИН или наименование"),
        itemRef: z
          .string()
          .trim()
          .refine((v) => !!guidValue(v), "ожидается Ref_Key (GUID) номенклатуры")
          .optional()
          .describe("Номенклатура (Ref_Key): документы, в строках товаров или услуг которых она есть"),
        postedOnly: z.boolean().default(false).describe("Только проведённые документы"),
        posted: z
          .union([z.boolean(), z.enum(["true", "false", "any"])])
          .optional()
          .describe(
            "Проведён: true — только проведённые, false — только непроведённые, any — все (по умолчанию)",
          ),
        sort: z
          .string()
          .max(100)
          .optional()
          .describe(
            "Сортировка: -date (по умолчанию), date, -number, number, -amount, amount; несколько — через запятую",
          ),
        minAmount: z.number().optional().describe("Минимальная сумма документа"),
        maxAmount: z.number().optional().describe("Максимальная сумма документа"),
        purposeContains: z
          .string()
          .max(200)
          .optional()
          .describe("Подстрока назначения платежа (НазначениеПлатежа) — у платёжных документов"),
        commentContains: z.string().max(200).optional().describe("Подстрока комментария документа"),
        operationKind: z
          .string()
          .max(100)
          .optional()
          .describe(
            "Вид операции (ВидОперации) точно, напр. «ОплатаПокупателя», «ПрочиеРасчетыСКонтрагентами»",
          ),
        fields: z
          .array(z.string().max(100))
          .max(20)
          .optional()
          .describe(
            'Доп. поля шапки в каждой строке (rows[].fields), напр. ["Контрагент_Key","НазначениеПлатежа",' +
              '"ВидОперации","Комментарий","ДоговорКонтрагента_Key"]; у Контрагент_Key — ещё counterparty (название)',
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Сколько строк пропустить (постранично: nextOffset)"),
        limit: z.number().int().positive().max(500).default(50).describe("Сколько документов вернуть"),
      },
      outputSchema: searchDocumentsResultSchema,
    },
    ({
      database,
      organization,
      entitySet,
      from,
      to,
      number,
      numbers,
      query,
      counterparty,
      counterpartyRef,
      itemRef,
      postedOnly,
      posted,
      sort,
      minAmount,
      maxAmount,
      purposeContains,
      commentContains,
      operationKind,
      fields,
      offset = 0,
      limit = 50,
    }) =>
      guard("read.document.search_documents", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        if (counterparty !== undefined && counterpartyRef !== undefined && counterparty !== counterpartyRef)
          throw new ProblemError({
            code: "conflicting_params",
            param: "counterparty",
            what: "counterparty и counterpartyRef заданы по-разному. Оставьте один параметр.",
          });
        const org = organization ? await resolveOrganization(conn, organization) : undefined;
        const appliedFilters: Record<string, unknown> = {
          ...(org
            ? { organization: { id: org.ref, name: org.name, ...(org.inn ? { bin: org.inn } : {}) } }
            : {}),
          ...(from || to ? { period: { ...(from ? { from } : {}), ...(to ? { to } : {}) } } : {}),
          ...(minAmount !== undefined ? { minAmount } : {}),
          ...(maxAmount !== undefined ? { maxAmount } : {}),
        };
        // поля шапки этого вида: отборы, доп. поля и $select — только по существующим (иначе 1С ответит 400/500)
        const props = new Set(
          ((await conn.getMetadata()).entities.get(entitySet)?.properties ?? []).map((p) => p.name),
        );
        const notes: string[] = [];
        const unsupportedFilters: string[] = [];
        // Документы с номенклатурой в строках: ссылки — из табличных частей, дальше обычный отбор и сортировка.
        let withItem: Set<string> | undefined;
        if (itemRef) {
          const { entities } = await conn.getMetadata();
          const targets = rowFilterTargets(entities, entitySet, entities.get(entitySet), {
            rows: ["Товары", "Услуги"],
            onec: ["Номенклатура_Key"],
          });
          if (!targets.length)
            throw new ProblemError({
              code: "unknown_filter",
              param: "itemRef",
              what: `В ${entitySet} нет строк с номенклатурой — отбор itemRef неприменим.`,
            });
          const found = await refsByRows(conn.client, targets, (t) =>
            cmp(t.column, "eq", odataGuid(guidValue(itemRef)!)),
          );
          if (found.tooMany)
            throw new ProblemError({
              code: "invalid_value",
              param: "itemRef",
              what: `Номенклатура есть больше чем в ${ROW_FILTER_SCAN_ROWS} строках «${found.tooMany}» — отбор не выполнен.`,
            });
          withItem = found.refs;
          appliedFilters.itemRef = guidValue(itemRef);
          if (!withItem.size) return ok({ ...withTruncationNote([], false, limit), appliedFilters });
        }
        // Неприменимый отбор не применяется — но это не тихий пропуск: warnings[] и unsupportedFilters (этап 1 REST).
        const notApplied = (param: string, field: string) => {
          unsupportedFilters.push(field);
          noteCallWarning({
            code: "filter_not_applied",
            param,
            detail: `Отбор ${param} не применён: в ${entitySet} нет поля ${field} — в выборке документы без этого отбора.`,
          });
        };
        const fieldFilter = (
          field: string,
          value: string | undefined,
          how: "contains" | "eq",
          param: string,
        ) => {
          if (!value?.trim()) return undefined;
          if (!props.has(field)) {
            notApplied(param, field);
            notes.push(`В этом виде документа нет поля ${field} — отбор по нему не применён.`);
            return undefined;
          }
          appliedFilters[param] = value.trim();
          return how === "contains"
            ? contains(field, value.trim())
            : cmp(field, "eq", `'${value.trim().replace(/'/g, "''")}'`);
        };
        const extraFields = (fields ?? []).filter((f) => {
          if (props.has(f)) return true;
          notes.push(`Поля ${f} нет в ${entitySet} — пропущено.`);
          return false;
        });

        // Контрагент бывает типизированным (Контрагент_Key — фильтруем на сервере)
        // или полиморфным (Контрагент: Edm.String — в 1С серверный eq/substringof по
        // нему не работает, поэтому фильтруем на стороне коннектора).
        let cpServer: string | undefined;
        let cpClientRef: string | undefined;
        let cpNote: string | undefined;
        const cpQuery = counterparty ?? counterpartyRef;
        if (cpQuery !== undefined) {
          if (props.has(DOC_FIELDS.counterparty) || props.has("Контрагент")) {
            const cp = await documentCounterparty(conn, cpQuery);
            appliedFilters.counterparty = cp;
            if (props.has(DOC_FIELDS.counterparty)) {
              cpServer = cmp(DOC_FIELDS.counterparty, "eq", odataGuid(cp.id));
            } else {
              cpClientRef = cp.id;
              cpNote =
                "Контрагент в этом документе хранится полиморфно — фильтр применён на стороне коннектора.";
            }
          } else {
            notApplied(counterparty !== undefined ? "counterparty" : "counterpartyRef", "Контрагент");
            cpNote = "В этом типе документа нет поля контрагента — фильтр по контрагенту проигнорирован.";
          }
        }

        // Номер: query — подстрока (естественный для OData substringof по Number); number — точное совпадение
        // с учётом префиксов и ведущих нулей (как sameDocNumber): сервер даёт кандидатов, точный отбор — на коннекторе.
        const requested = [...new Set(numbers ?? [])];
        const numberWanted = number?.trim();
        if (numberWanted) appliedFilters.number = numberWanted;
        if (requested.length) appliedFilters.numbers = requested;
        if (query?.trim()) appliedFilters.query = query.trim();
        const numberNeedle = (value: string) => contains(DOC_FIELDS.number, value.replace(/^0+(?=\d+$)/, ""));
        const numberServer = and(
          numberWanted ? numberNeedle(numberWanted) : undefined,
          or(...requested.map(numberNeedle)),
          query?.trim() ? contains(DOC_FIELDS.number, query.trim()) : undefined,
        );
        const importReceipts = entitySet === "Document_ПоступлениеТоваровУслуг" && operationKind === "Импорт";
        // posted (true/false/any) точнее postedOnly; оба заданы и спорят — ошибка, а не выбор за агента.
        const postedFlag =
          posted === "any" ? undefined : posted === undefined ? undefined : String(posted) === "true";
        if (postedOnly && postedFlag === false)
          throw new ProblemError({
            code: "conflicting_params",
            what: "postedOnly=true и posted=false противоречат друг другу.",
            hint: "Оставьте один: posted=true|false|any.",
            param: "posted",
            allowedValues: ["true", "false", "any"],
          });
        const postedWanted = postedOnly ? true : postedFlag;
        appliedFilters.posted = postedWanted ?? "any";
        // Сортировка — whitelist реестра ядра (§4 плана, DOCUMENT_SORTS); тай-брейк по ссылке, страницы стабильны.
        const sortFields = Object.fromEntries(
          DOCUMENT_SORTS.filter(
            (s) => s.name !== "amount" || props.size === 0 || props.has(DOC_FIELDS.amount),
          ).map((s) => [s.name, { field: s.onec[0]!, aliases: s.aliases }]),
        );
        const order = parseSort(sort, sortFields, "-date", DOC_FIELDS.ref);
        // $select — только шапка, которая нужна ответу и отбору на коннекторе: без него 1С отдаёт документ целиком с
        // табличными частями (таймауты > 30 с на проде). Метаданных нет — как раньше, без $select.
        const select = props.has(DOC_FIELDS.ref)
          ? [
              ...new Set(
                [
                  DOC_FIELDS.ref,
                  DOC_FIELDS.number,
                  DOC_FIELDS.date,
                  DOC_FIELDS.posted,
                  DOC_FIELDS.deletionMark,
                  DOC_FIELDS.amount,
                  ...(cpClientRef ? ["Контрагент"] : []),
                  ...(operationKind?.trim() ? ["ВидОперации"] : []),
                  ...extraFields,
                ].filter((f) => props.has(f)),
              ),
            ]
          : undefined;
        const excludeDeleted = props.has(DOC_FIELDS.deletionMark);
        if (excludeDeleted) appliedFilters.deleted = false;
        // Немного документов — отбор по ссылкам в 1С; много — страницы новых первыми с проверкой на коннекторе.
        const itemServer =
          withItem && withItem.size <= ITEM_KEYS
            ? orTree([...withItem].map((ref) => cmp(DOC_FIELDS.ref, "eq", odataGuid(ref))))
            : undefined;
        const filter = and(
          itemServer,
          excludeDeleted ? "DeletionMark eq false" : undefined,
          from ? cmp(DOC_FIELDS.date, "ge", `datetime'${from}T00:00:00'`) : undefined,
          to ? cmp(DOC_FIELDS.date, "le", `datetime'${to}T23:59:59'`) : undefined,
          org ? cmp(DOC_FIELDS.organization, "eq", odataGuid(org.ref)) : undefined,
          cpServer,
          numberServer,
          postedWanted !== undefined ? cmp(DOC_FIELDS.posted, "eq", String(postedWanted)) : undefined,
          typeof minAmount === "number" ? cmp(DOC_FIELDS.amount, "ge", String(minAmount)) : undefined,
          typeof maxAmount === "number" ? cmp(DOC_FIELDS.amount, "le", String(maxAmount)) : undefined,
          fieldFilter("НазначениеПлатежа", purposeContains, "contains", "purposeContains"),
          fieldFilter("Комментарий", commentContains, "contains", "commentContains"),
        );
        // Вид операции — на коннекторе, как в get_payments_breakdown: серверный eq по перечислению в 1С ненадёжен
        let opWanted: string | undefined;
        if (operationKind?.trim()) {
          if (props.has("ВидОперации")) opWanted = operationKind.trim();
          else {
            notApplied("operationKind", "ВидОперации");
            notes.push("В этом виде документа нет поля ВидОперации — отбор по нему не применён.");
          }
        }

        if (opWanted) appliedFilters.operationKind = opWanted;
        const clientFiltered =
          cpClientRef || numberWanted || requested.length || opWanted || (withItem && !itemServer);
        const scanLimit = clientFiltered ? conn.behavior.maxRows : limit;
        const blocked = new Set<string>();
        const matches = (row: ODataEntity) => {
          const number = String(row[DOC_FIELDS.number] ?? "");
          return (
            (excludeDeleted ? activeDocument(row) : row[DOC_FIELDS.deletionMark] !== true) &&
            !blocked.has(guidValue(row.Ref_Key) ?? "") &&
            (!withItem || withItem.has(guidValue(row.Ref_Key) ?? "")) &&
            (!cpClientRef || guidValue(row["Контрагент"]) === cpClientRef) &&
            (!opWanted || row["ВидОперации"] === opWanted) &&
            (!numberWanted || sameDocNumber(number, numberWanted)) &&
            (!requested.length || requested.some((n) => sameDocNumber(number, n)))
          );
        };
        // Последний импорт как образец (limit 1): первая найденная строка по убыванию даты — ответ, старые страницы
        // не читаем (импортных поступлений среди тысяч обычных бывает несколько).
        const latestImport =
          importReceipts &&
          opWanted &&
          !numberWanted &&
          !requested.length &&
          !cpClientRef &&
          limit === 1 &&
          !offset;
        const page: ODataEntity[] = [];
        let consumed = 0;
        let hasMore = false;
        while (!hasMore) {
          if (!Number.isSafeInteger(offset + consumed)) {
            hasMore = true;
            break;
          }
          const top = Math.min(conn.behavior.pageSize, scanLimit - consumed + 1);
          const query = buildQuery({
            filter: filter || undefined,
            ...(select ? { select } : {}),
            orderby: order.orderby,
            skip: offset + consumed,
            top,
          });
          const batch = (await conn.client.getCollection<ODataEntity>(entitySet + query)).value ?? [];
          if (excludeDeleted) {
            for (const id of inactiveRefs(batch)) if (id) blocked.add(id);
            if (blocked.size) {
              for (let i = page.length - 1; i >= 0; i--)
                if (blocked.has(guidValue(page[i]?.Ref_Key) ?? "")) page.splice(i, 1);
            }
          }
          for (const row of batch) {
            const match = matches(row);
            if (consumed === scanLimit || (match && page.length === limit)) {
              hasMore = true;
              break;
            }
            if (match) page.push(row);
            consumed++;
          }
          if (batch.length < top) break;
          if (latestImport && page.length === limit) {
            hasMore = true;
            break;
          }
        }
        const items: Array<DocumentSummary & { fields?: Record<string, unknown>; counterparty?: string }> =
          page.map((r) => {
            const base = toSummary(r, entitySet);
            return extraFields.length
              ? { ...base, fields: Object.fromEntries(extraFields.map((f) => [f, r[f] ?? null])) }
              : base;
          });
        if (extraFields.includes(DOC_FIELDS.counterparty)) {
          // название контрагента рядом со ссылкой — сценариям и модели не нужно открывать каждый документ
          const cpSet = resolveEntity(CATALOGS.counterparties, await conn.available());
          const names = cpSet
            ? await resolveNames(
                conn,
                cpSet,
                items.map((i) => String(i.fields?.[DOC_FIELDS.counterparty] ?? "")),
              )
            : new Map<string, string>();
          for (const i of items) {
            const key = String(i.fields?.[DOC_FIELDS.counterparty] ?? "");
            const name = names.get(key) ?? names.get(key.toLowerCase());
            if (name) i.counterparty = name;
          }
        }
        const result = withTruncationNote(items, hasMore, limit);
        return ok({
          ...result,
          appliedFilters,
          ...(hasMore && Number.isSafeInteger(offset + consumed) ? { nextOffset: offset + consumed } : {}),
          ...(hasMore && !Number.isSafeInteger(offset + consumed)
            ? { note: "Достигнут предел смещения поиска. Сузьте период или отбор, чтобы продолжить." }
            : {}),
          ...(sort ? { sort: order.applied } : {}),
          ...(cpNote ? { counterpartyFilter: cpNote } : {}),
          ...(unsupportedFilters.length ? { unsupportedFilters } : {}),
          ...(notes.length ? { filterNotes: notes } : {}),
        });
      }),
  );

  server.registerTool(
    "read.document.get_document",
    {
      title: "Документ целиком",
      description:
        "Возвращает документ по типу и Ref_Key со всеми полями, включая табличные части. " +
        "Ref_Key берётся из search_documents или истории взаиморасчётов. Текст ответа — читаемый вид в TOON: понятные " +
        "имена полей (counterparty, contract, services[].nomenclature …), у ссылок — {guid, name}, без служебных полей; " +
        "structuredContent — документ 1С как есть. raw=true — и текст как есть (реквизиты 1С).",
      inputSchema: {
        database: databaseField,
        entitySet: z
          .string()
          .describe(
            "Имя документа, напр. Document_РеализацияТоваровУслуг (префикс Document_ можно опустить)",
          ),
        ref: z.string().describe("Ref_Key документа (GUID)"),
        fields: z
          .array(z.string().min(1).max(100))
          .max(50)
          .optional()
          .describe(
            'Только эти поля шапки или табличные части ($select), напр. ["Number","Date","Posted","Контрагент_Key"] — ' +
              "быстрее и короче; без fields — документ целиком",
          ),
        raw: z
          .boolean()
          .optional()
          .describe("true — текст как в 1С (реквизиты, guid без названий), без читаемого вида"),
      },
      outputSchema: odataEntitySchema,
    },
    ({ database, entitySet, ref, fields, raw }) =>
      guard("read.document.get_document", async () => {
        const conn = ctx.db(database);
        ensurePublished(await conn.available(), entitySet);
        let select: string[] | undefined;
        if (fields?.length) {
          const props = ((await conn.getMetadata()).entities.get(entitySet)?.properties ?? []).map(
            (p) => p.name,
          );
          const unknown = fields.filter((f) => props.length && !props.includes(f));
          if (unknown.length)
            throw new ProblemError({
              code: "unknown_field",
              what: `В ${entitySet} нет полей: ${unknown.join(", ")}.`,
              hint: "Имена полей — read.schema.describe_entity.",
              param: "fields",
              allowedValues: props.filter((p) => !p.endsWith("_Type")),
              useTool: "read.schema.describe_entity",
            });
          select = [...new Set([DOC_FIELDS.ref, ...fields])];
        }
        const guid = ref.replace(/[{}']/g, "");
        const path = `${entitySet}(guid'${guid}')${buildQuery(select ? { select } : {})}`;
        const found = await conn.client.getEntity(path).catch(async (e: unknown) => {
          if (!(e instanceof ODataError) || e.kind !== "not_found") throw e;
          // 404 по GUID: дешёвая проверка, не лежит ли ссылка в другом объекте (агент угадал вид документа).
          const other = await locateRef(conn, guid, entitySet);
          if (!other) throw e;
          const doc = other.startsWith("Document_");
          throw new ProblemError({
            code: "object_not_found",
            what: `В ${entitySet} нет объекта ${guid}.`,
            hint:
              `Этот Ref_Key найден в ${other}` +
              (doc
                ? ` — повторите read.document.get_document с entitySet=${other}.`
                : ` (справочник) — читайте его через read.catalog.list_catalog или профильный инструмент.`),
            param: "entitySet",
            suggestion: other,
            useTool: doc ? "read.document.get_document" : "read.catalog.list_catalog",
            status: 404,
          });
        });
        const entity = omitLargeBinary(found, entitySet);
        if (raw) return ok(entity);
        // читаемый вид для модели и интеграций; structuredContent — как в 1С (его читают сценарии и формы)
        const readable = await readableDocument(conn, entitySet, entity);
        return { content: [{ type: "text", text: readable.text }], structuredContent: entity };
      }),
  );
}

/** Порог, после которого двоичное поле (…_Base64Data) не отдаётся в get_document: клиент MCP всё равно обрежет ответ. */
export const BINARY_INLINE_LIMIT = 64 * 1024;

/**
 * Двоичные поля больше BINARY_INLINE_LIMIT заменяются пометкой с размером и подсказкой, чем их читать
 * (ФНО — read.reports.regulated_report, файлы — read.files.get_attachment). Остальные поля — как есть.
 */
export function omitLargeBinary<T extends Record<string, unknown>>(entity: T, entitySet: string): T {
  const out: Record<string, unknown> = { ...entity };
  for (const [k, v] of Object.entries(entity)) {
    if (!k.endsWith("_Base64Data") || typeof v !== "string" || v.length <= BINARY_INLINE_LIMIT) continue;
    const bytes = Math.floor((v.replace(/\s/g, "").length * 3) / 4);
    const hint = /РегламентированныйОтчет$/.test(entitySet)
      ? "показатели отчёта — read.reports.regulated_report"
      : /ПрисоединенныеФайлы$/.test(entitySet)
        ? "содержимое файла — read.files.get_attachment"
        : "поле слишком большое для ответа инструмента";
    out[k] = `<двоичные данные ~${bytes} байт не показаны: ${hint}>`;
  }
  return out as T;
}

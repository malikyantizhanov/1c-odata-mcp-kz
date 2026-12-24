import { BANK_LOOKUP_PATH, BANK_LOOKUP_FILTERS, BANK_LOOKUP_HINT } from "./bank-lookup.js";
import type { Connection } from "../context.js";
import { ProblemError } from "../errors.js";
import type { EntityMeta } from "../types/odata.js";
import { nameKey } from "../odata/name-match.js";
import { onecFieldOf, SERVICE_WRITE } from "./mapping.js";
import { firstPresent } from "./query.js";
import {
  availability,
  GROUPS,
  objectResource,
  publishedEntitySet,
  resolveCandidates,
  resolveResource,
  resourcePath,
  resourcesOf,
  similarObjects,
  subresourcesOf,
  type Availability,
  type GroupName,
  type ResourceDef,
} from "./registry/index.js";
import { KZ_FLOW_BY_SET, type KzFlowDoc } from "../tools/kz-flow.js";
import { recordsEntitySet, requireResource } from "./engine.js";
import { rowFilterTargets } from "./row-filter.js";
import { workflowBodyWithValues, workflowBodySchema, workflowOf, workflowPath } from "./workflows.js";
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES } from "./attachments.js";
import { enumsOf, fieldValuesOf, tableColumns } from "./field-values.js";
import { COST_BY_MEANING } from "../tools/line-analytics.js";

/**
 * Самоописание API из реестра (план §10): индекс групп `GET /v1`, ресурсы группы `GET /v1/{group}` (с published для
 * этой базы, wave; вторая волна — planned / published:false, DECISIONS #9), `GET /v1/schema/{resource}` (поля для
 * этой базы из $metadata) и `GET /v1/resolve?name=…`.
 */

/** Вложения ресурса с правкой (PLAN2 PR 9): как прикрепить файл — путь, тело, типы, потолок. */
function attachmentsSchema(r: ResourceDef) {
  if (!subresourcesOf(r).includes("attachments") || !r.methods.includes("patch")) return {};
  return {
    attachments: {
      list: `${resourcePath(r)}/{id}/attachments`,
      upload: {
        method: "POST",
        path: `${resourcePath(r)}/{id}/attachments`,
        body: {
          name: "имя файла с расширением",
          contentBase64: "содержимое в base64",
          description: "необязательно",
        },
        types: [...ATTACHMENT_EXTENSIONS],
        maxBytes: MAX_ATTACHMENT_BYTES,
        note: "Предпросмотр (202) → confirm токеном бэкенда (201, Location …/attachments/{fileId}). Тип проверяется по содержимому. Удаления файла через REST нет.",
      },
    },
  };
}

const HTTP = {
  list: "GET",
  get: "GET",
  create: "POST",
  replace: "PUT",
  patch: "PATCH",
  delete: "DELETE",
} as const;

export function apiIndex() {
  return {
    version: "v1",
    groups: GROUPS.map((g) => ({
      name: g.name,
      title: g.title,
      path: `/v1/${g.name}`,
      resources: resourcesOf(g.name).filter((r) => r.wave === 1).length,
      planned: resourcesOf(g.name).filter((r) => r.wave === 2).length,
      hint: g.hint,
    })),
    start:
      "Не знаете ресурс — GET /v1/resolve?name=<как в 1С или по-русски>; поля и фильтры — GET /v1/schema/<ресурс>.",
  };
}

export interface ResourceSummary {
  name: string;
  path: string;
  title: string;
  onecName?: string;
  methods: string[];
  actions: string[];
  wave: 1 | 2;
  status: Availability;
  published: boolean;
  prodUsage?: { read: number; write: number };
  description?: string;
}

export function summarize(r: ResourceDef, available?: ReadonlySet<string>): ResourceSummary {
  const status = availability(r, available);
  const onecName = (available && publishedEntitySet(r, available)) ?? r.onecNames[0];
  return {
    name: r.name,
    path: resourcePath(r),
    title: r.title,
    ...(onecName ? { onecName } : {}),
    methods: [...new Set(r.methods.map((m) => HTTP[m]))],
    actions: r.actions.map((a) => a.name),
    wave: r.wave,
    status,
    published: status === "published" || status === "service",
    ...(r.prod ? { prodUsage: r.prod } : {}),
    ...(r.description ? { description: r.description } : {}),
  };
}

/** `GET /v1/{group}`: ресурсы группы; available — «Состав OData» базы (без него published по реестру). */
export async function groupIndex(group: string, conn?: Connection) {
  const g = GROUPS.find((x) => x.name === group);
  if (!g)
    throw new ProblemError({
      code: "resource_unknown",
      what: `Группы «${group}» нет.`,
      allowedValues: GROUPS.map((x) => x.name),
      details: { useEndpoint: "/v1" },
      status: 404,
    });
  const available = conn ? await conn.available() : undefined;
  return {
    group: g.name,
    title: g.title,
    path: `/v1/${g.name}`,
    resources: resourcesOf(g.name as GroupName).map((r) => summarize(r, available)),
  };
}

/** `GET /v1/resolve?name=…`: имя 1С, русское, алиас или ошибка агента → канонический путь. */
export function resolveName(name: string, available?: ReadonlySet<string>) {
  const hit = resolveResource(name);
  if (hit)
    return {
      resource: hit.resource.name,
      path: resourcePath(hit.resource),
      onecName: hit.resource.onecNames[0],
      match: hit.match,
      ...(hit.score !== undefined ? { score: hit.score } : {}),
      wave: hit.resource.wave,
    };
  // Объекты базы вне реестра: по имени 1С или части названия.
  const objects = (available ? similarObjects(name, available) : []).map((set) => objectResource(set)!);
  const exact = objects.find((r) => nameKey(r.name) === nameKey(name) || nameKey(r.title) === nameKey(name));
  if (exact)
    return { resource: exact.name, path: resourcePath(exact), onecName: exact.name, match: "onec", wave: 1 };
  const candidates = [...new Set([...resolveCandidates(name), ...objects])];
  throw new ProblemError({
    code: "resource_unknown",
    what: `Не удалось однозначно сопоставить «${name}» с ресурсом API.`,
    ...(candidates.length ? { hint: `Похожие: ${candidates.map(resourcePath).join(", ")}.` } : {}),
    param: "name",
    allowedValues: candidates.map((c) => c.name),
    details: {
      candidates: candidates.map((c) => ({ resource: c.name, path: resourcePath(c), title: c.title })),
    },
    status: 404,
  });
}

/** Сценарий (PLAN2 PR 3): тело — аргументы MCP-инструмента (JSON Schema из его входной схемы), запрещённые поля. */
async function workflowSchema(r: ResourceDef, conn?: Connection): Promise<Record<string, unknown>> {
  const def = r.kind === "workflow" ? workflowOf(r.name) : undefined;
  if (!def) return {};
  return {
    tool: def.tool,
    ...(def.prepare ? { prepareTool: def.prepare.tool } : {}),
    body: await workflowBodyWithValues(def, conn),
    forbiddenFields: Object.fromEntries(Object.entries(def.forbidden)),
    result: {
      resource: def.target,
      printForms: def.printForms,
      note: "Предпросмотр — 202 и operationId (в 1С ничего не записано); не хватает данных — 200 needs_input без операции. Записывает только POST /v1/operations/{id}/confirm с токеном бэкенда.",
    },
  };
}

/**
 * Типовая схема проводок документа из справочника KZ (`KZ_FLOW`, PLAN2 PR 6) — подсказка, а не расчёт: проводки
 * делает 1С при проведении.
 */
export function kzFlowOf(r: ResourceDef, entitySet: string | undefined): KzFlowDoc | undefined {
  if (r.kind !== "document") return undefined;
  return [entitySet, ...r.onecNames].map((n) => (n ? KZ_FLOW_BY_SET.get(n) : undefined)).find((d) => !!d);
}

const POSTING_NOTE =
  "Типовая схема (справочник KZ): проводки делает 1С при проведении, API их не считает. Фактические — GET /{id}/entries.";

/** Ожидаемые проводки в карточке предпросмотра записи документа (PLAN2 PR 7) — подсказка, а не расчёт. */
export function cardPostingHints(
  r: ResourceDef,
  entitySet: string | undefined,
): Record<string, unknown> | undefined {
  const flow = kzFlowOf(r, entitySet);
  if (!flow) return undefined;
  return {
    postings: flow.postings,
    ...(flow.noPostings ? { noPostings: true } : {}),
    ...(flow.expect ? { expectAccounts: flow.expect } : {}),
    note: POSTING_NOTE,
  };
}

function postingHints(r: ResourceDef, entitySet: string | undefined): Record<string, unknown> {
  const flow = kzFlowOf(r, entitySet);
  if (!flow) return {};
  return {
    postingHints: {
      title: flow.title,
      block: flow.block,
      postings: flow.postings,
      ...(flow.noPostings ? { noPostings: true } : {}),
      ...(flow.expect ? { expectAccounts: flow.expect } : {}),
      ...(flow.hints?.length ? { hints: flow.hints } : {}),
      ...(flow.enums ? { enums: flow.enums } : {}),
      legal: flow.legal,
      note: POSTING_NOTE,
    },
  };
}

interface SchemaField {
  name: string;
  onecName: string;
  aliases?: readonly string[];
  type: string;
  ref?: string;
  common: boolean;
  writable: boolean;
  filterable: boolean;
  sortable: boolean;
}

/**
 * `GET /v1/schema/{resource}`: общие поля, фильтры, сортировки, действия, печатные формы и — если передано
 * подключение и объект опубликован — все реквизиты и табличные части объекта этой базы.
 */
export async function describeResource(name: string | ResourceDef, conn?: Connection) {
  const { r, warnings } =
    typeof name === "string" ? requireResource(name, { write: false }) : { r: name, warnings: [] };
  const available = conn ? await conn.available() : undefined;
  const published = available ? publishedEntitySet(r, available) : undefined;
  const metadata = published && conn ? await conn.getMetadata() : undefined;
  const meta = metadata?.entities;
  // Регистр, подчинённый регистратору (PLAN2 PR 8): поля — записи `<Регистр>_RecordType`, как их читает список.
  const entitySet =
    published && meta && available ? recordsEntitySet(r, published, available, meta) : published;
  const em: EntityMeta | undefined = entitySet ? meta?.get(entitySet) : undefined;
  const props = new Set((em?.properties ?? []).map((p) => p.name));
  const entities = em ? meta : undefined;
  const writableResource = r.methods.some((m) => m === "create" || m === "patch" || m === "replace");
  const filterFields = new Set<string>(
    r.filters
      .flatMap((f) => (props.size ? [firstPresent(f.onec, props) ?? ""] : [...(f.onec ?? [])]))
      .filter(Boolean),
  );
  const sortFields = new Set(r.sorts.flatMap((s) => s.onec));
  const common: SchemaField[] = r.fields
    .map((spec) => ({ spec, onec: props.size ? onecFieldOf(spec, props) : spec.onec[0] }))
    .filter((x): x is { spec: (typeof r.fields)[number]; onec: string } => !!x.onec)
    .map(({ spec, onec }) => ({
      name: spec.name,
      onecName: onec,
      aliases: spec.aliases,
      type: spec.type,
      ...(spec.ref ? { ref: spec.ref } : {}),
      common: true,
      writable: writableResource && !spec.readOnly,
      filterable: filterFields.has(onec) || r.filters.some((f) => f.name === spec.name),
      sortable: sortFields.has(onec),
    }));
  const used = new Set(common.map((f) => f.onecName));
  const collections = (em?.properties ?? []).filter((p) => (p.type ?? "").startsWith("Collection("));
  // Допустимые значения реквизитов и колонок (ссылка → ресурс и поиск вариантов, перечисление → значения).
  const enums = em ? (metadata?.enumTypes ?? (await enumsOf(conn))) : undefined;
  const attributes: SchemaField[] = (em?.properties ?? [])
    .filter((p) => !used.has(p.name) && !p.name.endsWith("_Type") && !collections.includes(p))
    .map((p) => ({
      name: p.name,
      onecName: p.name,
      type: p.type ?? "",
      common: false,
      writable: writableResource && !SERVICE_WRITE.has(p.name),
      filterable: filterFields.has(p.name) || (r.kind.endsWith("register") && !SERVICE_WRITE.has(p.name)),
      sortable: sortFields.has(p.name),
      ...(em ? fieldValuesOf(p, em, enums) : {}),
    }));
  return {
    ...summarize(r, available),
    ...(r.name === "bank-accounts"
      ? {
          bankLookup: {
            method: "GET",
            path: BANK_LOOKUP_PATH,
            filters: BANK_LOOKUP_FILTERS,
            codePublished: props.has("Code"),
            hint: BANK_LOOKUP_HINT,
          },
        }
      : {}),
    ...(entitySet ? { entitySet } : {}),
    fields: common,
    attributes,
    tables: em
      ? collections.map((c) => {
          const columns =
            entities && entitySet
              ? tableColumns(entities, entitySet, c.name, enums, metadata?.rowTypes)
              : undefined;
          return {
            name: c.name,
            onecType: c.type,
            calculatedBy1c: !!r.calculatedTables?.includes(c.name),
            ...(columns ? { columns } : {}),
            ...(columns?.some((x) => x.name === "СубконтоЗатратБУ1") ? { byMeaning: COST_BY_MEANING } : {}),
          };
        })
      : (r.tables ?? []).map((t) => ({ name: t, calculatedBy1c: !!r.calculatedTables?.includes(t) })),
    filters: r.filters.map((f) => {
      const header = props.size ? firstPresent(f.onec, props) : undefined;
      // Фильтр по строкам табличной части (PLAN2 PR 6): часть и колонка — по $metadata этой базы.
      const row =
        f.rows && !header && entities && entitySet
          ? rowFilterTargets(entities, entitySet, em, f)[0]
          : undefined;
      return {
        name: f.name,
        type: f.type,
        aliases: f.aliases,
        ...(f.values ? { allowedValues: f.values } : {}),
        ...(f.default ? { default: f.default } : {}),
        ...(f.onec ? { onecName: header ?? row?.column ?? f.onec[0] } : {}),
        ...(f.rows && !header ? { table: row?.table ?? f.rows[0] } : {}),
        applicable: !f.onec?.length || !props.size || !!header || !!row,
        description: f.description,
      };
    }),
    sorts: r.sorts.map((s) => s.name),
    ...(r.defaultSort ? { defaultSort: r.defaultSort } : {}),
    actions: r.actions.map((a) => {
      // Действие через MCP-инструмент (PLAN2 PR 5): тело — аргументы инструмента, как у сценария.
      const def = workflowOf(r.name, a.name);
      return {
        name: a.name,
        title: a.title,
        via: a.via,
        ...(a.collection ? { collection: true } : {}),
        ...(a.description ? { description: a.description } : {}),
        ...(def
          ? {
              path: workflowPath(def),
              body: workflowBodySchema(def),
              forbiddenFields: { ...def.forbidden },
            }
          : {}),
      };
    }),
    ...(r.printForms ? { printForms: r.printForms } : {}),
    ...postingHints(r, entitySet),
    ...(r.writeNotes?.length ? { writeNotes: r.writeNotes } : {}),
    ...(r.readOnlyNote ? { readOnlyNote: r.readOnlyNote } : {}),
    ...attachmentsSchema(r),
    ...(r.uniqueName
      ? { createNote: "Создание с проверкой дубля по наименованию и коду: найден — 422 invalid_input." }
      : {}),
    ...(r.tools ? { mcpTools: r.tools } : {}),
    ...(r.oftenUnpublished
      ? {
          publicationNote:
            "На проде объект часто не опубликован: без него — 424 not_published (DECISIONS #10).",
        }
      : {}),
    ...(r.createPreviewOnly
      ? { createNote: `Создание — только предпросмотр (DECISIONS #11); вместо — ${r.useInstead}.` }
      : {}),
    ...(await workflowSchema(r, conn)),
    ...(warnings.length ? { warnings } : {}),
  };
}

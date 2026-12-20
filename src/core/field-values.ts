import type { Connection } from "../context.js";
import type { EntityMeta, MetaProperty } from "../types/odata.js";
import { enumTypes } from "../odata/enums.js";
import { resourceForEntitySet, resourcePath, resourceType } from "./registry/index.js";

/**
 * Допустимые значения реквизита для схемы REST (`GET /v1/schema/{resource}`): агент видит не только тип 1С, а то,
 * что можно передать, — ссылка на справочник (ресурс API и путь поиска вариантов), значения перечисления, составное
 * поле. Источник — $metadata этой базы (навигационные свойства и EnumType), без запросов к данным.
 */
export interface FieldValues {
  /** Ссылка: ресурс API цели (`catalogs/counterparties`). */
  ref?: string;
  /** Ссылка на объект 1С без ресурса API: EntitySet цели. */
  refOnec?: string;
  /** Где взять варианты значения: GET-путь списка цели с поиском. */
  valuesFrom?: string;
  /** Что передавать в поле-ссылку. */
  accepts?: string;
  /** Значения перечисления 1С (передаются именем, как есть). */
  allowedValues?: string[];
  /** Перечисление 1С: имя типа. */
  enum?: string;
  /** Составной тип: значение и тип — в поле `<имя>_Type`. */
  composite?: { typeField: string; note: string };
}

const EMPTY_REF = "00000000-0000-0000-0000-000000000000";

/** Перечисления базы; не прочитались — без значений (схема всё равно отдаётся). */
export async function enumsOf(conn: Connection | undefined): Promise<Map<string, string[]> | undefined> {
  if (!conn) return undefined;
  try {
    return await enumTypes(conn);
  } catch {
    return undefined;
  }
}

/** Значения одного свойства сущности или строки табличной части. */
export function fieldValuesOf(
  p: MetaProperty,
  em: EntityMeta,
  enums: Map<string, string[]> | undefined,
): FieldValues {
  const props = new Set(em.properties.map((x) => x.name));
  const type = p.type ?? "";
  if (p.name.endsWith("_Key") && type === "Edm.Guid") {
    const base = p.name.slice(0, -"_Key".length);
    const target = em.navigations.find((n) => n.name === base)?.toType;
    if (!target) return {};
    const r = resourceForEntitySet(target);
    if (r)
      return {
        ref: resourceType(r),
        valuesFrom: `GET ${resourcePath(r)}?q=<${/counterparties|organizations/.test(r.name) ? "название, код или БИН/ИИН" : "название или код"}>`,
        accepts: `id (guid) из ${resourcePath(r)}; пусто — ${EMPTY_REF}`,
      };
    return { refOnec: target, accepts: `guid объекта ${target}; пусто — ${EMPTY_REF}` };
  }
  const enumName = /^StandardODATA\.(.+)$/.exec(type)?.[1];
  if (enumName && enums?.has(enumName)) return { enum: enumName, allowedValues: [...enums.get(enumName)!] };
  if (props.has(`${p.name}_Type`))
    return {
      composite: {
        typeField: `${p.name}_Type`,
        note: `Составное поле: значение (guid документа или справочника, имя значения перечисления) и тип в ${p.name}_Type (StandardODATA.<Объект>).`,
      },
    };
  return {};
}

/** Колонки табличной части по $metadata (`<EntitySet>_<Часть>`): тип и допустимые значения каждой. */
export function tableColumns(
  meta: Map<string, EntityMeta>,
  entitySet: string,
  table: string,
  enums: Map<string, string[]> | undefined,
  rowTypes?: Map<string, MetaProperty[]>,
): Array<Record<string, unknown>> | undefined {
  const parent = meta.get(entitySet);
  const collection = parent?.properties.find((p) => p.name === table)?.type;
  const name = /^Collection\(([^()]+)\)$/
    .exec(collection ?? "")?.[1]
    ?.split(".")
    .at(-1);
  const published = meta.get(`${entitySet}_${table}`);
  const typed = name ? rowTypes?.get(name) : undefined;
  const rm =
    parent && typed?.length
      ? {
          ...parent,
          properties: typed,
          navigations: published?.navigations ?? [],
        }
      : published;
  if (!rm) return undefined;
  return rm.properties
    .filter((p) => p.name !== "Ref_Key" && !p.name.endsWith("_Type"))
    .map((p) => ({
      name: p.name,
      type: p.type ?? "",
      ...(p.precision !== undefined ? { precision: p.precision } : {}),
      ...(p.scale !== undefined ? { scale: p.scale } : {}),
      ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}),
      ...(p.name === "LineNumber" ? { writable: false } : {}),
      ...fieldValuesOf(p, rm, enums),
    }));
}

import { XMLParser } from "fast-xml-parser";
import type { ODataClient } from "./client.js";
import { logger } from "../logger.js";
import { ownStrings } from "../own-text.js";
import type { EntityClass, EntityMeta, MetadataMap, MetaNavigation, MetaProperty } from "../types/odata.js";

/** Сопоставление префикса EntitySet → класс объекта 1С. */
const PREFIX_TO_CLASS: Array<[string, EntityClass]> = [
  ["Catalog_", "catalog"],
  ["Document_", "document"],
  ["DocumentJournal_", "documentJournal"],
  ["AccumulationRegister_", "accumulationRegister"],
  ["AccountingRegister_", "accountingRegister"],
  ["InformationRegister_", "informationRegister"],
  ["CalculationRegister_", "calculationRegister"],
  ["Enum_", "enum"],
  ["ChartOfAccounts_", "chartOfAccounts"],
  ["ChartOfCharacteristicTypes_", "chartOfCharacteristicTypes"],
  ["Constant_", "constant"],
  ["BusinessProcess_", "businessProcess"],
  ["Task_", "task"],
  ["ExchangePlan_", "exchangePlan"],
];

export function classify(entitySet: string): { class: EntityClass; shortName: string } {
  for (const [prefix, cls] of PREFIX_TO_CLASS) {
    if (entitySet.startsWith(prefix)) {
      return { class: cls, shortName: entitySet.slice(prefix.length) };
    }
  }
  return { class: "other", shortName: entitySet };
}

interface RawProp {
  "@_Name": string;
  "@_Type": string;
  "@_Nullable"?: string;
  "@_Precision"?: string;
  "@_Scale"?: string;
  "@_MaxLength"?: string;
}
interface RawNav {
  "@_Name": string;
  "@_Relationship"?: string;
  "@_ToRole"?: string;
}
interface RawEntityType {
  "@_Name": string;
  Key?: { PropertyRef: { "@_Name": string } | Array<{ "@_Name": string }> };
  Property?: RawProp | RawProp[];
  NavigationProperty?: RawNav | RawNav[];
}
interface RawEnumType {
  "@_Name": string;
  Member?: { "@_Name": string } | Array<{ "@_Name": string }>;
}
interface RawAssociation {
  "@_Name": string;
  End?: { "@_Role": string; "@_Type": string } | Array<{ "@_Role": string; "@_Type": string }>;
}
interface RawEntitySet {
  "@_Name": string;
  "@_EntityType": string;
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/**
 * Загружает $metadata (EDMX/XML) и строит карту сущностей.
 * Результат кешируется вызывающей стороной — здесь только разбор.
 */
export async function loadMetadata(client: ODataClient): Promise<MetadataMap> {
  const xml = await client.getText("$metadata");
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
  });
  const doc = ownStrings(parser.parse(xml) as Record<string, unknown>); // карта живёт долго, текст — нет

  const schema = findSchema(doc);
  const odataVersion = detectVersion(doc);

  // EntityType по полному имени (Namespace.TypeName и просто TypeName).
  const typeByName = new Map<string, RawEntityType>();
  for (const t of asArray<RawEntityType>(schema?.EntityType as RawEntityType | RawEntityType[])) {
    typeByName.set(t["@_Name"], t);
  }

  // Association: имя → тип по роли (End Role="End" Type="StandardODATA.ChartOfAccounts_Типовой").
  const associations = new Map<string, Map<string, string>>();
  for (const a of asArray<RawAssociation>(
    (schema as { Association?: RawAssociation | RawAssociation[] } | undefined)?.Association,
  )) {
    associations.set(
      a["@_Name"],
      new Map(asArray(a.End).map((e) => [e["@_Role"], stripNamespace(e["@_Type"])])),
    );
  }
  const associationEnd = (relationship?: string, role?: string): string | undefined =>
    relationship && role ? associations.get(stripNamespace(relationship))?.get(role) : undefined;

  const sets = asArray<RawEntitySet>(
    (schema?.EntityContainer as { EntitySet?: RawEntitySet | RawEntitySet[] })?.EntitySet,
  );

  // Перечисления базы: <EnumType Name="…"><Member Name="…"/> — значения для строгой проверки.
  const enumTypes = new Map<string, string[]>();
  for (const e of asArray<RawEnumType>(
    (schema as { EnumType?: RawEnumType | RawEnumType[] } | undefined)?.EnumType,
  )) {
    enumTypes.set(
      e["@_Name"],
      asArray(e?.Member).map((m) => m["@_Name"]),
    );
  }
  const toProperty = (p: RawProp): MetaProperty => {
    const enumType = stripNamespace(p["@_Type"]);
    return {
      name: p["@_Name"],
      type: p["@_Type"],
      nullable: p["@_Nullable"] !== "false",
      ...(/^\d+$/.test(p["@_Precision"] ?? "") ? { precision: Number(p["@_Precision"]) } : {}),
      ...(/^\d+$/.test(p["@_Scale"] ?? "") ? { scale: Number(p["@_Scale"]) } : {}),
      ...(/^\d+$/.test(p["@_MaxLength"] ?? "") ? { maxLength: Number(p["@_MaxLength"]) } : {}),
      ...(enumTypes.has(enumType) ? { enumType } : {}),
    };
  };

  // Строки табличных частей: типы `…_RowType` доступны и без EntitySet вложенной сущности.
  const rowTypes = new Map<string, MetaProperty[]>();
  // 1C publishes many table rows as ComplexType, without their own EntitySet.
  // Only a Collection on a published type makes the corresponding row type usable.
  const complex = new Map(asArray<RawEntityType>(schema?.ComplexType).map((t) => [t["@_Name"], t]));
  for (const set of sets) {
    const parent = typeByName.get(stripNamespace(set["@_EntityType"]));
    for (const column of asArray<RawProp>(parent?.Property)) {
      const row = /^Collection\(([^()]+)\)$/.exec(column["@_Type"])?.[1];
      if (!row) continue;
      const name = stripNamespace(row);
      const raw = complex.get(name) ?? typeByName.get(name);
      if (raw) rowTypes.set(name, asArray<RawProp>(raw.Property).map(toProperty));
    }
  }

  const entities = new Map<string, EntityMeta>();
  for (const set of sets) {
    const entitySet = set["@_Name"];
    const typeName = stripNamespace(set["@_EntityType"]);
    const raw = typeByName.get(typeName);
    const { class: cls, shortName } = classify(entitySet);

    const properties: MetaProperty[] = asArray<RawProp>(raw?.Property).map(toProperty);

    const navigations: MetaNavigation[] = asArray<RawNav>(raw?.NavigationProperty).map((n) => ({
      name: n["@_Name"],
      // 1С пишет ToRole="End", а тип конца связи — в Association; без него берём роль как есть.
      toType: associationEnd(n["@_Relationship"], n["@_ToRole"]) ?? stripNamespace(n["@_ToRole"] ?? ""),
      collection: false, // уточняется по Association; для карты достаточно имени
    }));

    const keyRefs = asArray(raw?.Key?.PropertyRef).map((k) => k["@_Name"]);

    entities.set(entitySet, {
      entitySet,
      entityType: typeName,
      class: cls,
      shortName,
      keys: keyRefs,
      properties,
      navigations,
    });
  }

  logger.info({ count: entities.size, odataVersion }, "metadata loaded");
  return { odataVersion, entities, rowTypes, enumTypes };
}

function stripNamespace(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function findSchema(doc: Record<string, unknown>):
  | {
      EntityType?: RawEntityType | RawEntityType[];
      ComplexType?: RawEntityType | RawEntityType[];
      EntityContainer?: { EntitySet?: RawEntitySet | RawEntitySet[] };
    }
  | undefined {
  const edmx = (doc.Edmx ?? doc["edmx:Edmx"]) as Record<string, unknown> | undefined;
  const services = edmx?.DataServices ?? edmx?.["edmx:DataServices"];
  const schema = (services as Record<string, unknown> | undefined)?.Schema;
  return Array.isArray(schema) ? schema[0] : (schema as never);
}

function detectVersion(doc: Record<string, unknown>): string {
  // Реальная версия OData — в DataServices/@m:DataServiceVersion (напр. "3.0").
  // Атрибут Version у Edmx — это версия EDMX-обёртки ("1.0"), не путать.
  const edmx = (doc.Edmx ?? doc["edmx:Edmx"]) as Record<string, unknown> | undefined;
  const services = (edmx?.DataServices ?? edmx?.["edmx:DataServices"]) as Record<string, string> | undefined;
  return services?.["@_DataServiceVersion"] ?? services?.["@_m:DataServiceVersion"] ?? "3.0";
}

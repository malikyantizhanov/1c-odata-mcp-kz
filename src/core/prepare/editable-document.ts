import { describeResource } from "../describe.js";
import type { Connection } from "../../context.js";
import { activeDocument } from "../../odata/active-documents.js";
import { SERVICE_WRITE } from "../mapping.js";
import { publishedEntitySet, resourceForEntitySet } from "../registry/index.js";
import { documentFields, type DocumentFields } from "./document-fields.js";

/** Один редактируемый реквизит полной карточки: где менять и что ждать. */
export interface EditableField {
  path: string;
  label: string;
  kind: string;
  edm: string | null;
}

/** Компактный указатель редактируемых реквизитов полной карточки GET. */
export interface EditableDocument {
  editableFields: EditableField[];
  editRules: string[];
}

type Binding = DocumentFields["header"][number];

const ALLOWED_KINDS = new Set(["enum", "reference", "decimal", "integer", "string", "boolean", "date"]);

const isContractBinding = (b: Binding): boolean =>
  b.key === "contract" || b.param.onec === "ДоговорКонтрагента_Key" || b.param.onec === "Договор_Key";

const isExcluded = (b: Binding): boolean => {
  // Организацию не предлагаем заменять, вид операции не подменяет выбранный тип документа.
  if (b.key === "organization" || b.key === "operation") return true;
  const onec = b.param.onec;
  if (
    !onec ||
    (b.param.kind === "reference" && !b.param.target) ||
    (b.param.kind === "enum" && !b.param.allowedValues?.length)
  )
    return true;
  if (onec === "Организация_Key" || onec === "ВидОперации") return true;
  if (onec === "Автор_Key" || onec === "РучнаяКорректировка") return true;
  if (onec === "Ref_Key" || onec === "LineNumber" || onec.endsWith("_Type")) return true;
  if (/^Удалить/.test(onec)) return true;
  if (SERVICE_WRITE.has(onec)) return true;
  if (!ALLOWED_KINDS.has(b.param.kind)) return true;
  if (!b.param.path || !b.param.label) return true;
  return false;
};

const toField = (b: Binding): EditableField => ({
  path: b.param.path,
  label: b.param.label,
  kind: b.param.kind,
  edm: b.param.edm ?? null,
});

/** Show editable paths in a full document card using only cached publication metadata. */
export async function editableDocument(
  conn: Connection,
  entitySet: string,
  row: Record<string, unknown>,
): Promise<EditableDocument | undefined> {
  const r = resourceForEntitySet(entitySet);
  if (!r || r.kind !== "document") return undefined;
  if (!r.methods.includes("patch")) return undefined;
  if (!activeDocument(row)) return undefined;

  const available = await conn.available();
  if (!available.has(entitySet)) return undefined;
  if (!publishedEntitySet(r, available)) return undefined;

  const meta = await conn.getMetadata();
  if (!meta.entities.has(entitySet)) return undefined;

  let schema: DocumentFields;
  try {
    const info = await describeResource(r, conn);
    if (info.entitySet !== entitySet) return undefined;
    schema = documentFields(meta, info, entitySet, "patch", row);
  } catch {
    return undefined;
  }
  if (schema.unknown) return undefined;

  const header = schema.header.filter((b) => !isExcluded(b));
  const populated = (name: string) => Array.isArray(row[name]) && row[name].length > 0;
  const tables = [...schema.tables]
    .filter(([name]) => !schema.blockedTables.has(name))
    .sort(([a], [b]) => Number(populated(b)) - Number(populated(a)))
    .map(([name, cols]) => ({ name, columns: cols.filter((b) => !isExcluded(b)) }))
    .filter((t) => t.columns.length);
  const bindings = [...header, ...tables.flatMap((t) => t.columns)];
  if (!bindings.length) return;
  const editableFields = bindings.map(toField);
  const editRules: string[] = [];
  const contracts = bindings.filter(isContractBinding);
  if (contracts.length) {
    const paths = contracts.map((b) => b.param.path).join(", ");
    if (contracts.every((b) => b.table))
      editRules.push("Договор хранится только в строках (" + paths + "). В шапке такого поля нет.");
    else
      editRules.push("Доступные места для договора (" + paths + "). Уточните, какой договор нужно изменить.");
  }
  if (tables.length)
    editRules.push(
      "При замене таблицы передайте все строки, включая неизменённые. Доступны разделы " +
        tables.map((t) => t.name).join(", ") +
        ".",
    );
  if (!editRules.length) editRules.push("Проверьте доступные пути перед изменением.");
  return { editableFields, editRules: editRules.slice(0, 3) };
}

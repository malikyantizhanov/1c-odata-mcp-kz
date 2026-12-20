/**
 * Offline publication check. Start with npm run build, then pass local EDMX files.
 * Usage: node scripts/check-prepare.mjs [--resources=file.txt] base1.xml [base2.xml ...]
 * The optional UTF-8 list contains one canonical REST document resource per line.
 * No connection headers, real users, sample payloads, remote URLs or document values are required.
 */
import { readFile } from "node:fs/promises";
import process from "node:process";
import { KZ_FLOW_BY_SET } from "../dist/tools/kz-flow.js";
import { loadMetadata } from "../dist/odata/metadata.js";
import { getResource, resourceForEntitySet } from "../dist/core/registry/index.js";
import { prepareRest } from "../dist/core/prepare/rest.js";
import { typedFields, validateTypedValue } from "../dist/core/prepare/typed-fields.js";

function assert(value, message) {
  if (!value) throw new Error(message);
}

async function inspect(meta, target) {
  const resource = getResource(target);
  const available = new Set(meta.entities.keys());
  const set = resource?.onecNames.find((key) => available.has(key));
  assert(resource?.kind === "document" && set, "Документ отсутствует в этой публикации.");
  // A protected technical property deliberately stops the request before value lookups or preview.
  let reads = 0;
  const block = () => {
    reads++;
    throw new Error("Доступ к данным из проверки схемы закрыт.");
  };
  const conn = {
    client: { getCollection: block, getEntity: block },
    getMetadata: async () => meta,
    available: async () => available,
  };
  async function inspectDraft(draft) {
    const reply = await prepareRest(conn, { target, action: "create", draft: { Posted: true, ...draft } });
    assert(
      !reads && !reply.ready && !reply.writeWith && !reply.actions?.length,
      "Проверка схемы не должна выполнять запросы к данным или готовить запись.",
    );
    assert(
      reply.validationIssues?.length === 1 && reply.validationIssues[0].code === "read_only",
      "Нарушен запрет на ручное заполнение системных полей или отклонён допустимый вариант.",
    );
    assert(
      reply.fieldGuide?.entitySet === set && reply.fieldGuide.source === "metadata",
      "Неверная публикация.",
    );
    return reply.fieldGuide;
  }
  const guide = await inspectDraft({});
  const model = typedFields(meta, set);
  const parameters = [...guide.header, ...guide.tables.flatMap((t) => t.columns)];
  for (const field of parameters) {
    assert(
      !["Ref_Key", "DataVersion", "Posted", "DeletionMark", "LineNumber"].includes(field.onec) &&
        !field.onec.endsWith("_Type"),
      "Служебный параметр в схеме.",
    );
    if (["Edm.Double", "Edm.Decimal", "Edm.Single"].includes(field.edm))
      assert(field.kind === "decimal", "Тип дробного реквизита не сохранён.");
    if (/^Edm\.Int(16|32|64)$/.test(field.edm))
      assert(field.kind === "integer", "Тип целочисленного реквизита не сохранён.");
  }
  let typeChecks = 0;
  for (const f of [...model.header, ...model.tables.flatMap((t) => t.fields)]) {
    if (!f.editable) continue;
    if (["double", "decimal"].includes(f.kind)) {
      assert(!validateTypedValue(f, "текст").ok, "Текст принят как дробное значение.");
      typeChecks++;
      if (!f.precision && f.scale === undefined) {
        assert(validateTypedValue(f, 3.75).ok, "Утерян дробный тип.");
        typeChecks++;
      }
    } else if (f.kind === "integer") {
      assert(validateTypedValue(f, "1").ok && !validateTypedValue(f, 1.5).ok, "Неверный диапазон целых.");
      typeChecks += 2;
    } else if (f.kind === "string") {
      assert(!validateTypedValue(f, 15).ok, "Число принято за текст.");
      typeChecks++;
    }
  }
  let operations = guide.header.find((f) => f.onec === "ВидОперации")?.allowedValues ?? [];
  if (
    guide.workflow &&
    guide.workflow !== "fund-transfer" &&
    !operations.length &&
    resource.methods.includes("create")
  ) {
    const known = KZ_FLOW_BY_SET.get(set)?.enums?.ВидОперации;
    if (known?.length && model.header.some((p) => p.name === "ВидОперации")) {
      const variant = await inspectDraft({ fields: { ВидОперации: known[0] } });
      operations = variant.header.find((p) => p.onec === "ВидОперации")?.allowedValues ?? [];
    }
  }
  for (const kind of operations) await inspectDraft({ fields: { ВидОперации: kind } });
  const kinds =
    guide.workflow === "fund-transfer"
      ? (guide.header.find((f) => f.input === "kind")?.allowedValues ?? [])
      : [];
  for (const kind of kinds) await inspectDraft({ kind });
  return {
    target,
    entitySet: set,
    workflow: guide.workflow ?? null,
    header: model.header.length,
    tables: model.tables.length,
    columns: model.tables.reduce((sum, t) => sum + t.fields.length, 0),
    parameters: parameters.length,
    operations,
    kinds,
    typeChecks,
    missingReferenceTypes: parameters
      .filter((f) => f.kind === "reference" && f.edm === "Edm.Guid" && !f.target)
      .map((f) => f.path),
  };
}

const files = process.argv.slice(2).filter((s) => !s.startsWith("--"));
const resources = process.argv
  .slice(2)
  .find((s) => s.startsWith("--resources="))
  ?.split("=")
  .slice(1)
  .join("=");
const wanted = resources
  ? (await readFile(resources, "utf8"))
      .split(/\r?\n/)
      .map((v) => v.trim())
      .filter((v) => v && !v.startsWith("#"))
  : null;
assert(files.length, "Передайте локальные файлы метаданных 1С в формате XML.");
const report = [];
for (const file of files) {
  const xml = await readFile(file, "utf8");
  const meta = await loadMetadata({ getText: async () => xml });
  const targets = wanted ?? [
    ...new Set(
      [...meta.entities.keys()]
        .map(resourceForEntitySet)
        .filter((r) => r?.kind === "document" && r.wave === 1)
        .map((r) => r.name),
    ),
  ];
  assert(targets.length, "Не найдены опубликованные документы 1С.");
  const records = [];
  for (const target of targets) {
    try {
      records.push(await inspect(meta, target));
    } catch (error) {
      records.push({ target, error: error.message });
      process.exitCode = 1;
    }
  }
  report.push({ publication: report.length + 1, records });
}
process.stdout.write(JSON.stringify(report, null, 2) + "\n");

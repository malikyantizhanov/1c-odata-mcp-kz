import { createHash } from "node:crypto";
import { ProblemError } from "../errors.js";
import { guidValue } from "../odata/guid.js";
import { kzNow } from "../odata/kz-time.js";
import { buildQuery } from "../odata/query.js";
import { attachmentBytes } from "../tools/kz-records.js";
import type { ODataEntity } from "../types/odata.js";
import { currentState, resolveTarget, type CoreContext, type WritePlan } from "./engine.js";

/**
 * Вложения `POST /v1/{group}/{resource}/{id}/attachments` (PLAN2 PR 9, DECISIONS2 #3): файл — элемент справочника
 * присоединённых файлов владельца `Catalog_<Объект>ПрисоединенныеФайлы` (БСП), содержимое — в `ФайлХранилище`
 * (ВИнформационнойБазе). Тело — JSON `{name, contentBase64, description?}`; типы — pdf, jpg, png, xls/xlsx, doc/docx,
 * xml, zip, txt — и по расширению, и по сигнатуре содержимого; потолок — 10 МБ (ODATA_REST_MAX_UPLOAD_BYTES может
 * только уменьшить). Как всякая запись REST — предпросмотр (имя, размер, sha256, тип, владелец, plannedId файла) и
 * confirm токеном бэкенда; байты файла в журнале операций — отдельным зашифрованным файлом, не в операции.
 */

/** Потолок файла (DECISIONS2 #3) — тот же, что у чтения read.files.get_attachment в общем режиме. */
export const MAX_ATTACHMENT_BYTES = 10_000_000;

/** Семейство содержимого по сигнатуре. */
type Sniffed = "pdf" | "png" | "jpg" | "zip" | "ole" | "xml" | "text";

interface FileType {
  /** Что должно быть в содержимом. */
  sniffed: Sniffed;
  contentType: string;
  title: string;
  /** Дополнительная проверка контейнера (xlsx/docx — части в zip). */
  check?: (bytes: Buffer) => boolean;
}

const ZIP_PART = (part: string) => (bytes: Buffer) => bytes.includes(Buffer.from(part, "latin1"));

/** Разрешённые расширения (DECISIONS2 #3) → ожидаемое содержимое. */
export const ATTACHMENT_TYPES: Readonly<Record<string, FileType>> = {
  pdf: { sniffed: "pdf", contentType: "application/pdf", title: "PDF" },
  jpg: { sniffed: "jpg", contentType: "image/jpeg", title: "JPEG" },
  jpeg: { sniffed: "jpg", contentType: "image/jpeg", title: "JPEG" },
  png: { sniffed: "png", contentType: "image/png", title: "PNG" },
  xls: { sniffed: "ole", contentType: "application/vnd.ms-excel", title: "Excel 97–2003" },
  xlsx: {
    sniffed: "zip",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    title: "Excel",
    check: ZIP_PART("xl/"),
  },
  doc: { sniffed: "ole", contentType: "application/msword", title: "Word 97–2003" },
  docx: {
    sniffed: "zip",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    title: "Word",
    check: ZIP_PART("word/"),
  },
  xml: { sniffed: "xml", contentType: "application/xml", title: "XML" },
  zip: { sniffed: "zip", contentType: "application/zip", title: "ZIP" },
  txt: { sniffed: "text", contentType: "text/plain", title: "текст" },
};

export const ATTACHMENT_EXTENSIONS: readonly string[] = Object.keys(ATTACHMENT_TYPES);

const MAGIC: Array<[Sniffed, Buffer]> = [
  ["pdf", Buffer.from("%PDF-", "latin1")],
  ["png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["jpg", Buffer.from([0xff, 0xd8, 0xff])],
  ["zip", Buffer.from("PK\x03\x04", "latin1")],
  ["zip", Buffer.from("PK\x05\x06", "latin1")],
  ["ole", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
];

/** Управляющие байты, которых нет в тексте (кроме табуляции, перевода строки, возврата каретки, ESC). */
const BINARY_BYTE = (b: number) => b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b);

/** Что лежит в файле — по сигнатуре; текст (UTF-8, UTF-16 с BOM не принимаем) — без двоичных байтов. */
export function sniff(bytes: Buffer): Sniffed | undefined {
  const hit = MAGIC.find(([, m]) => bytes.subarray(0, m.length).equals(m));
  if (hit) return hit[0];
  const head = bytes.subarray(0, 64 * 1024);
  if (head.some(BINARY_BYTE)) return undefined;
  const start = (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? head.subarray(3) : head)
    .toString("latin1")
    .trimStart();
  return start.startsWith("<") ? "xml" : "text";
}

const SNIFFED_TITLE: Record<Sniffed, string> = {
  pdf: "PDF",
  png: "PNG",
  jpg: "JPEG",
  zip: "ZIP-контейнер (zip, xlsx, docx)",
  ole: "документ Office 97–2003 (xls, doc)",
  xml: "XML",
  text: "текст",
};

export interface AttachmentInput {
  /** Имя как прислано (с расширением). */
  name: string;
  /** Имя без расширения — Description элемента. */
  baseName: string;
  extension: string;
  bytes: Buffer;
  sha256: string;
  contentType: string;
  typeTitle: string;
  description?: string | undefined;
}

const BODY_FIELDS = ["name", "contentBase64", "description"];
/** Путь, запрещённые Windows символы и управляющие (коды до 0x20) в имени файла. */
const badName = (name: string) => /[\\/:*?"<>|]/.test(name) || [...name].some((c) => c.charCodeAt(0) < 0x20);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const unsupported = (what: string, hint: string) =>
  new ProblemError({
    code: "unsupported_media_type",
    what,
    hint,
    param: "name",
    allowedValues: [...ATTACHMENT_EXTENSIONS],
    status: 415,
  });

const invalid = (param: string, what: string, hint?: string) =>
  new ProblemError({ code: "invalid_value", what, ...(hint ? { hint } : {}), param, status: 422 });

export const sha256Hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * Тело `{name, contentBase64, description?}` → файл. Всё проверяется до обращения к 1С: лишнее поле — 422
 * unknown_field, имя/base64/пустой файл — 422 invalid_value, больше потолка — 413 payload_too_large, расширение не из
 * списка или содержимое не того типа — 415 unsupported_media_type.
 */
export function parseAttachmentBody(body: unknown, maxBytes: number): AttachmentInput {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ProblemError({
      code: "malformed_request",
      what: 'Тело — JSON-объект {"name": "Счёт.pdf", "contentBase64": "…", "description": "…"}.',
      status: 400,
    });
  const input = body as Record<string, unknown>;
  const extra = Object.keys(input).filter((k) => !BODY_FIELDS.includes(k));
  if (extra.length)
    throw new ProblemError({
      code: "unknown_field",
      what: `Поля ${extra.join(", ")} у вложения не поддерживаются.`,
      hint: "Тело вложения — name (имя файла с расширением), contentBase64 (содержимое в base64), description.",
      param: extra[0]!,
      allowedValues: BODY_FIELDS,
      status: 422,
    });
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 150 || badName(name))
    throw invalid(
      "name",
      'name — имя файла с расширением, до 150 символов, без пути и символов \\ / : * ? " < > |.',
    );
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const baseName = dot > 0 ? name.slice(0, dot).trim() : "";
  const type = ATTACHMENT_TYPES[extension];
  if (!type || !baseName)
    throw unsupported(
      `Тип файла «${name}» не разрешён: ${extension ? `.${extension}` : "без расширения"}.`,
      `Разрешены ${ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(", ")} (DECISIONS2 #3).`,
    );
  let description: string | undefined;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== "string" || input.description.length > 1000)
      throw invalid("description", "description — строка до 1000 символов.");
    description = input.description.trim() || undefined;
  }
  if (typeof input.contentBase64 !== "string")
    throw new ProblemError({
      code: "missing_fields",
      what: "Нет содержимого файла: contentBase64 — содержимое в base64.",
      param: "contentBase64",
      details: { missing: ["contentBase64"] },
      status: 422,
    });
  const text = input.contentBase64.replace(/\s+/g, "");
  if (!BASE64.test(text) || text.length % 4 === 1)
    throw invalid("contentBase64", "contentBase64 — не base64 (A–Z, a–z, 0–9, +, /, =).");
  // Размер — до декодирования: больше потолка — 413, байты в память не собираем.
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const size = Math.floor((text.length * 3) / 4) - padding;
  if (size > maxBytes) throw tooLarge(size, maxBytes);
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length) throw invalid("contentBase64", "Файл пустой — прикреплять нечего.");
  const got = sniff(bytes);
  if (got !== type.sniffed || (type.check && !type.check(bytes)))
    throw unsupported(
      `Содержимое «${name}» — ${got ? SNIFFED_TITLE[got] : "двоичные данные неизвестного формата"}, а расширение .${extension} (${type.title}).`,
      "Тип проверяется по содержимому: пришлите файл того типа, что в имени, или исправьте расширение.",
    );
  return {
    name,
    baseName,
    extension,
    bytes,
    sha256: sha256Hex(bytes),
    contentType: type.contentType,
    typeTitle: type.title,
    description,
  };
}

export function tooLarge(size: number, maxBytes: number): ProblemError {
  return new ProblemError({
    code: "payload_too_large",
    what: `Файл ${size} байт — больше потолка вложения ${maxBytes} байт (${Math.round((maxBytes / 1_000_000) * 10) / 10} МБ).`,
    hint: "Уменьшите файл (сожмите PDF/изображение, разбейте архив).",
    param: "contentBase64",
    details: { maxBytes },
    status: 413,
  });
}

/**
 * Потолок файла из ODATA_REST_MAX_UPLOAD_BYTES: целое 1…10 000 000 (DECISIONS2 #3 — 10 МБ, можно только уменьшить).
 * strict — ошибка старта HTTP-режима; иначе (stdio, шлюз) неверное значение — потолок по умолчанию.
 */
export function maxUploadBytesFrom(env: Record<string, string | undefined>, strict = false): number {
  const raw = env.ODATA_REST_MAX_UPLOAD_BYTES?.trim();
  if (!raw) return MAX_ATTACHMENT_BYTES;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= MAX_ATTACHMENT_BYTES) return n;
  if (strict)
    throw new Error(`ODATA_REST_MAX_UPLOAD_BYTES: целое число байт от 1 до ${MAX_ATTACHMENT_BYTES}`);
  return MAX_ATTACHMENT_BYTES;
}

/** Потолок тела POST …/attachments: base64 файла (4/3) и JSON вокруг него. */
export const uploadBodyLimit = (maxBytes: number) => Math.ceil(maxBytes / 3) * 4 + 64 * 1024;

/** Справочник присоединённых файлов объекта (БСП): Document_Счёт → Catalog_СчётПрисоединенныеФайлы. */
export const filesCatalogOf = (entitySet: string) =>
  `Catalog_${entitySet.replace(/^(Document|Catalog)_/, "")}ПрисоединенныеФайлы`;

/** Поле содержимого файла (ХранилищеЗначения «ФайлХранилище» в OData). */
export const FILE_CONTENT = "ФайлХранилище_Base64Data";

/**
 * Поле типа содержимого: без него 1С отвечает 400 «Для свойства 'ФайлХранилище_Base64Data' составного или бинарного
 * типа не найдено поле с указанием типа!» (живой прогон на Aru, 16.12.2026). С application/octet-stream 1С хранит
 * байты как есть и отдаёт их тем же base64 (sha256 совпал).
 */
export const FILE_CONTENT_TYPE = "ФайлХранилище_Type";
export const FILE_CONTENT_TYPE_VALUE = "application/octet-stream";

/** Подготовленное вложение в плане операции: всё, кроме байтов (они — отдельным зашифрованным файлом журнала). */
export interface AttachmentPlan {
  name: string;
  extension: string;
  size: number;
  sha256: string;
  contentType: string;
  filesCatalog: string;
  ownerEntitySet: string;
  /** Путь владельца: /v1/documents/sales/{id}. */
  ownerPath: string;
}

/**
 * Предпросмотр вложения: владелец существует и не помечен на удаление, справочник его файлов опубликован и
 * принимает содержимое (`ФайлХранилище_Base64Data`) — иначе 424. План — создание элемента справочника файлов
 * с назначенным Ref_Key (его ставит вызывающий), без байтов.
 */
export async function prepareAttachment(
  ctx: CoreContext,
  resource: string,
  id: string,
  file: AttachmentInput,
): Promise<WritePlan> {
  const t = await resolveTarget(ctx, resource, "get");
  const guid = guidValue(id);
  if (!guid)
    throw new ProblemError({
      code: "invalid_value",
      what: `id — GUID объекта, получено «${id}».`,
      param: "id",
      status: 422,
    });
  const owner = await currentState(ctx, t, guid, ["Number", "Date", "Description"]);
  const ownerId = String(guidValue(owner.Ref_Key) ?? guid);
  const ownerPath = `${t.path}/${ownerId}`;
  if (owner.DeletionMark === true)
    throw new ProblemError({
      code: "deletion_marked",
      what: "Объект помечен на удаление — файлы к нему не прикрепляем.",
      hint: `Снимите пометку (POST ${ownerPath}/actions/restore) или прикрепите к другому объекту.`,
      param: "id",
      status: 409,
    });
  const filesCatalog = filesCatalogOf(t.entitySet);
  if (!(await ctx.conn.available()).has(filesCatalog))
    throw new ProblemError({
      code: "not_published",
      what: `У «${t.r.title}» в этой базе не опубликован справочник присоединённых файлов ${filesCatalog}.`,
      hint: "Справочник нужно добавить в «Состав OData» (это делает администратор 1С по просьбе владельца).",
      param: "resource",
      details: { onecNames: [filesCatalog], publication: "/v1/system/publication" },
      status: 424,
    });
  const em = (await ctx.conn.getMetadata()).entities.get(filesCatalog);
  const props = new Set((em?.properties ?? []).map((p) => p.name));
  const missing = ["ВладелецФайла_Key", FILE_CONTENT].filter((p) => props.size && !props.has(p));
  if (missing.length)
    throw new ProblemError({
      code: "not_published",
      what: `${filesCatalog} в этой базе не принимает файл через OData: нет ${missing.join(", ")} (содержимое хранится не в справочнике).`,
      hint: "Прикрепите файл в 1С; через API такую базу не дописываем.",
      param: "resource",
      details: { onecNames: [filesCatalog], missing },
      status: 424,
    });
  // Реквизиты элемента БСП «…ПрисоединенныеФайлы»; неизвестные этой базе ($metadata) не отправляем.
  const has = (p: string) => !props.size || props.has(p);
  const now = new Date();
  const fields: Array<[string, unknown]> = [
    ["Description", file.baseName],
    ["ВладелецФайла_Key", ownerId],
    ["ВладелецФайла_Type", props.has("ВладелецФайла_Type") ? `StandardODATA.${t.entitySet}` : undefined],
    ["Расширение", file.extension],
    ["Размер", file.bytes.length],
    ["ДатаСоздания", kzNow(now).dateTime],
    ["ДатаМодификацииУниверсальная", now.toISOString().slice(0, 19)],
    ["ТипХраненияФайла", "ВИнформационнойБазе"],
    ["Описание", file.description],
  ];
  const payload = Object.fromEntries(fields.filter(([k, v]) => v !== undefined && has(k)));
  const ownerTitle =
    typeof owner.Number === "string" && owner.Number
      ? `№ ${owner.Number.trim()}${typeof owner.Date === "string" ? ` от ${owner.Date.slice(0, 10)}` : ""}`
      : typeof owner.Description === "string"
        ? owner.Description
        : ownerId;
  return {
    kind: "attachment",
    resource: t.r.name,
    path: t.path,
    entitySet: filesCatalog,
    id: ownerId,
    payload,
    steps: [
      {
        op: "create",
        method: "POST",
        path: `${ownerPath}/attachments`,
        title: `Прикрепить файл «${file.name}» к «${t.r.title}» ${ownerTitle}`,
      },
    ],
    writable: !ctx.conn.behavior.readOnly && ctx.conn.cfg.writable === true,
    warnings: t.warnings,
    notes: [
      `Файл ${file.typeTitle} (тип проверен по содержимому), ${file.bytes.length} байт, sha256 ${file.sha256}.`,
      `Файл — новый элемент справочника ${filesCatalog} (владелец — этот объект), содержимое хранится в информационной базе. Сам ${t.r.kind === "document" ? "документ" : "объект"} не меняется${owner.Posted === true ? " и не перепроводится" : ""}.`,
      "Удаление вложений через REST не делается: убрать файл — пометка на удаление в 1С.",
    ],
    attachment: {
      name: file.name,
      extension: file.extension,
      size: file.bytes.length,
      sha256: file.sha256,
      contentType: file.contentType,
      filesCatalog,
      ownerEntitySet: t.entitySet,
      ownerPath,
    },
  };
}

/** Содержимое файла, прочитанное из 1С после записи, совпадает с отправленным (sha256)? */
export async function readBackCheck(
  ctx: CoreContext,
  plan: AttachmentPlan,
  fileId: string,
): Promise<Record<string, unknown>> {
  try {
    const row: ODataEntity = await ctx.conn.client.getEntity(
      `${plan.filesCatalog}(guid'${fileId}')${buildQuery({ select: [FILE_CONTENT, "Размер"] })}`,
    );
    const data = String(row[FILE_CONTENT] ?? "");
    if (!data) return { verified: false, reason: "содержимое файла в 1С не читается через OData" };
    const { bytes, decoded } = attachmentBytes(data);
    const same = sha256Hex(bytes) === plan.sha256;
    return {
      verified: same,
      sha256Match: same,
      size: bytes.length,
      ...(decoded !== "raw" ? { decoded } : {}),
    };
  } catch (e) {
    return { verified: false, reason: `файл не перечитан: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export const attachmentLocation = (plan: AttachmentPlan, fileId: string) =>
  `${plan.ownerPath}/attachments/${fileId}`;

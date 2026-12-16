/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import {
  ATTACHMENT_EXTENSIONS,
  maxUploadBytesFrom,
  parseAttachmentBody,
  sniff,
  uploadBodyLimit,
} from "../src/core/attachments.js";
import {
  FileOperationStore,
  MemoryOperationStore,
  type OperationStore,
} from "../src/core/operation-store.js";
import { describeResource } from "../src/core/describe.js";
import { buildOpenApi } from "../src/rest/openapi.js";
import { isAttachmentUpload } from "../src/rest/http.js";
import { dispatch, type RestContext, type RestRequest, type RestResponse } from "../src/rest/router.js";
import { ODataError } from "../src/odata/errors.js";
import { baseStore, BUYER, CONTRACT, fake1C, id, KZT, ORG, type Store } from "./support/fake-1c.js";

/**
 * Вложения POST …/{id}/attachments (PLAN2 PR 9, DECISIONS2 #3): предпросмотр (имя, размер, sha256, тип, владелец,
 * plannedId файла) → confirm только токеном бэкенда → элемент «…ПрисоединенныеФайлы» с назначенным Ref_Key, GET
 * вложения отдаёт те же байты; повтор без дубля; 413/415/422/424/405; шлюз — 403 на confirm; байты в журнале — отдельным
 * зашифрованным файлом, после результата удаляются; перезапуск между предпросмотром и confirm.
 */

const SALES = "Document_РеализацияТоваровУслуг";
const FILES = "Catalog_РеализацияТоваровУслугПрисоединенныеФайлы";
const DOC = id(801);
const POSTED_DOC = id(802);
const MARKED_DOC = id(803);
const BACKEND = { configured: true, authorized: true };
const T0 = Date.parse("2026-12-16T10:00:00Z");

const PDF = Buffer.from(
  "%PDF-1.4\n% ZZ-TEST-SECRET-CONTENT\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
]);
const b64 = (b: Buffer) => b.toString("base64");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const dirs: string[] = [];
const opened: FileOperationStore[] = [];
afterAll(() => {
  opened.forEach((s) => s.close());
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rest-attachments-"));
  dirs.push(d);
  return d;
};

const FILE_PROPS = [
  "Ref_Key",
  "DataVersion",
  "Code",
  "Description",
  "DeletionMark",
  "ВладелецФайла_Key",
  "Расширение",
  "Размер",
  "ДатаСоздания",
  "ДатаМодификацииУниверсальная",
  "ТипХраненияФайла",
  "Описание",
  "ПодписанЭП",
  "ФайлХранилище_Base64Data",
];

function makeStore(): Store {
  const store = baseStore();
  const doc = (ref: string, number: string, extra: Record<string, unknown> = {}) => ({
    Ref_Key: ref,
    Number: number,
    Date: "2026-12-01T10:00:00",
    Posted: false,
    DeletionMark: false,
    Организация_Key: ORG,
    Контрагент_Key: BUYER,
    ДоговорКонтрагента_Key: CONTRACT,
    ВалютаДокумента_Key: KZT,
    СуммаДокумента: 1000,
    Комментарий: "ZZ-TEST",
    ...extra,
  });
  store[SALES] = [
    doc(DOC, "0000-000021"),
    doc(POSTED_DOC, "0000-000022", { Posted: true }),
    doc(MARKED_DOC, "0000-000023", { DeletionMark: true }),
  ];
  store[FILES] = [];
  return store;
}

type Opts = {
  kind?: "memory" | "file";
  dir?: string;
  store?: Store;
  writeTools?: string[];
  readOnly?: boolean;
  filesMeta?: string[] | false;
  maxUploadBytes?: number;
};

function setup(opts: Opts = {}) {
  const store = opts.store ?? makeStore();
  if (opts.filesMeta === false) delete store[FILES];
  const header = Object.keys(store[SALES]![0]!).map((name) => ({
    name,
    ...(name === "Date" ? { type: "Edm.DateTime" } : {}),
  }));
  const f = fake1C({
    store,
    honorSelect: true,
    ...(opts.readOnly ? { writable: false } : {}),
    entities: {
      [SALES]: { properties: header },
      ...(opts.filesMeta === false
        ? {}
        : { [FILES]: { properties: (opts.filesMeta ?? FILE_PROPS).map((name) => ({ name })) } }),
    },
  });
  const clock = { now: T0 };
  const dir = opts.dir ?? tempDir();
  const open = (): OperationStore => {
    if (opts.kind !== "file") return new MemoryOperationStore({ now: () => clock.now });
    const s = new FileOperationStore(dir, { now: () => clock.now });
    opened.push(s);
    return s;
  };
  let operations = open();
  const ctx = (extra: Partial<RestContext> = {}): RestContext => ({
    conn: f.conn,
    channel: "http",
    confirm: BACKEND,
    operations,
    callTool: (name, args) => f.call(name, args),
    ...(opts.writeTools ? { writeTools: new Set(opts.writeTools) } : {}),
    ...(opts.maxUploadBytes ? { maxUploadBytes: opts.maxUploadBytes } : {}),
    ...extra,
  });
  const call = (
    method: string,
    path: string,
    req: Partial<RestRequest> = {},
    extra: Partial<RestContext> = {},
  ): Promise<RestResponse> => dispatch(ctx(extra), { method, path, ...req });
  const attach = (
    body: unknown,
    doc = DOC,
    extra: Partial<RestContext> = {},
    req: Partial<RestRequest> = {},
  ) => call("POST", `/v1/documents/sales/${doc}/attachments`, { body, ...req }, extra);
  const confirm = (op: string, extra: Partial<RestContext> = {}) =>
    call("POST", `/v1/operations/${op}/confirm`, {}, extra);
  return {
    f,
    store,
    dir,
    clock,
    call,
    attach,
    confirm,
    get operations() {
      return operations;
    },
    restart: async () => {
      operations = open();
      if (operations instanceof FileOperationStore) await operations.init();
    },
  };
}

const body = (res: RestResponse) => res.body as Record<string, any>;
const pdfBody = (extra: Record<string, unknown> = {}) => ({
  name: "ZZ-TEST счёт.pdf",
  contentBase64: b64(PDF),
  description: "ZZ-TEST вложение",
  ...extra,
});
const filePosts = (f: ReturnType<typeof fake1C>) => f.posts.filter((p) => p.set === FILES);

describe("PLAN2 PR 9: тело вложения — тип по расширению и сигнатуре, потолок", () => {
  it("разрешённые типы — DECISIONS2 #3", () => {
    expect([...ATTACHMENT_EXTENSIONS].sort()).toEqual(
      ["doc", "docx", "jpeg", "jpg", "pdf", "png", "txt", "xls", "xlsx", "xml", "zip"].sort(),
    );
  });

  it("сигнатуры: pdf, png, jpg, zip/xlsx/docx, xls/doc (OLE), xml, txt; двоичное — не текст", () => {
    expect(sniff(PDF)).toBe("pdf");
    expect(sniff(PNG)).toBe("png");
    expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]))).toBe("jpg");
    expect(sniff(Buffer.from("PK\x03\x04xl/workbook.xml", "latin1"))).toBe("zip");
    expect(sniff(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]))).toBe("ole");
    expect(sniff(Buffer.from('﻿<?xml version="1.0"?><a/>', "utf8"))).toBe("xml");
    expect(sniff(Buffer.from("Акт сверки\r\nстрока 2\t3", "utf8"))).toBe("text");
    expect(sniff(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]))).toBeUndefined();
    const xlsx = parseAttachmentBody(
      { name: "Реестр.XLSX", contentBase64: b64(Buffer.from("PK\x03\x04....xl/workbook.xml", "latin1")) },
      100,
    );
    expect(xlsx).toMatchObject({ extension: "xlsx", baseName: "Реестр", typeTitle: "Excel" });
    expect(
      parseAttachmentBody({ name: "фото.jpeg", contentBase64: b64(Buffer.from([0xff, 0xd8, 0xff, 1])) }, 100),
    ).toMatchObject({ extension: "jpeg", contentType: "image/jpeg" });
  });

  it("415: расширение не из списка, нет расширения, содержимое не того типа (PDF как .png, docx без word/, exe как .txt)", () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as { problem?: { code: string; status: number } }).problem;
      }
      return undefined;
    };
    for (const [name, content] of [
      ["вирус.exe", PDF],
      ["без расширения", PDF],
      [".pdf", PDF],
      ["счёт.png", PDF],
      ["договор.docx", Buffer.from("PK\x03\x04xl/workbook.xml", "latin1")],
      ["notes.txt", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])],
      ["скан.pdf", PNG],
    ] as const)
      expect(
        code(() => parseAttachmentBody({ name, contentBase64: b64(content) }, 10_000)),
        name,
      ).toMatchObject({
        code: "unsupported_media_type",
        status: 415,
      });
  });

  it("413 до декодирования; 422 — не base64, пустой файл, путь в имени, лишнее поле, нет содержимого; 400 — не объект", () => {
    const problem = (b: unknown, max = 50) => {
      try {
        parseAttachmentBody(b, max);
      } catch (e) {
        return (e as { problem?: Record<string, unknown> }).problem;
      }
      return undefined;
    };
    expect(problem(pdfBody())).toMatchObject({ code: "payload_too_large", status: 413 });
    expect(problem({ name: "a.pdf", contentBase64: "не base64!" })).toMatchObject({ code: "invalid_value" });
    expect(problem({ name: "a.pdf", contentBase64: "" })).toMatchObject({ code: "invalid_value" });
    expect(problem({ name: "../etc/a.pdf", contentBase64: b64(Buffer.from("%PDF-")) })).toMatchObject({
      code: "invalid_value",
      param: "name",
    });
    expect(problem({ ...pdfBody(), mimeType: "application/pdf" }, 10_000)).toMatchObject({
      code: "unknown_field",
      param: "mimeType",
    });
    expect(problem({ name: "a.pdf" })).toMatchObject({ code: "missing_fields" });
    expect(problem("строка")).toMatchObject({ code: "malformed_request", status: 400 });
    // base64 с переносами строк (как из почты) принимается.
    const wrapped = b64(PDF).replace(/(.{20})/g, "$1\n");
    expect(parseAttachmentBody({ name: "a.pdf", contentBase64: wrapped }, 10_000).sha256).toBe(sha(PDF));
  });

  it("ODATA_REST_MAX_UPLOAD_BYTES: по умолчанию 10 МБ, больше — нельзя; лимит тела только у POST …/attachments", () => {
    expect(maxUploadBytesFrom({})).toBe(10_000_000);
    expect(maxUploadBytesFrom({ ODATA_REST_MAX_UPLOAD_BYTES: "2000000" }, true)).toBe(2_000_000);
    expect(() => maxUploadBytesFrom({ ODATA_REST_MAX_UPLOAD_BYTES: "20000000" }, true)).toThrow(/10000000/);
    expect(maxUploadBytesFrom({ ODATA_REST_MAX_UPLOAD_BYTES: "abc" })).toBe(10_000_000);
    expect(uploadBodyLimit(10_000_000)).toBeGreaterThan((10_000_000 * 4) / 3);
    expect(isAttachmentUpload("POST", `/v1/documents/sales/${DOC}/attachments`)).toBe(true);
    expect(isAttachmentUpload("POST", "/v1/documents/sales")).toBe(false);
    expect(isAttachmentUpload("GET", `/v1/documents/sales/${DOC}/attachments`)).toBe(false);
  });
});

describe.each(["memory", "file"] as const)("PLAN2 PR 9: POST …/attachments (хранилище %s)", (kind) => {
  it("предпросмотр → confirm 201 → GET вложения — те же байты → повтор без дубля", async () => {
    const s = setup({ kind });
    const preview = await s.attach(pdfBody());
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    const p = body(preview);
    expect(p).toMatchObject({
      status: "preview",
      kind: "attachment",
      resource: "sales",
      id: DOC,
      writable: true,
      equivalentTools: ["write.entity.update_entity"],
      location: `/v1/documents/sales/${DOC}/attachments/${p.plannedId}`,
      card: {
        title: "Реализация товаров и услуг: прикрепить файл «ZZ-TEST счёт.pdf»",
        attachment: {
          name: "ZZ-TEST счёт.pdf",
          size: PDF.length,
          sha256: sha(PDF),
          contentType: "application/pdf",
          owner: { id: DOC, path: `/v1/documents/sales/${DOC}` },
          filesCatalog: FILES,
        },
      },
    });
    expect(p.card.notes.join(" ")).toMatch(/тип проверен по содержимому/);
    expect(p.card.notes.join(" ")).toMatch(/не меняется/);
    expect(p.changes[0]).toMatchObject({ added: "ZZ-TEST счёт.pdf", size: PDF.length });
    // Содержимое — не в предпросмотре и не в payload; в 1С ничего не ушло.
    expect(p.payload).toMatchObject({
      Ref_Key: p.plannedId,
      Description: "ZZ-TEST счёт",
      ВладелецФайла_Key: DOC,
      Расширение: "pdf",
      Размер: PDF.length,
      ТипХраненияФайла: "ВИнформационнойБазе",
      Описание: "ZZ-TEST вложение",
    });
    expect(JSON.stringify(p)).not.toContain(b64(PDF));
    expect(filePosts(s.f)).toHaveLength(0);
    expect(await s.operations.getBlob(p.operationId)).toEqual(PDF);

    const done = await s.confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const location = `/v1/documents/sales/${DOC}/attachments/${p.plannedId}`;
    expect(done.headers.Location).toBe(location);
    expect(body(done)).toMatchObject({
      outcome: "applied",
      id: p.plannedId,
      location,
      data: {
        attachment: { id: p.plannedId, name: "ZZ-TEST счёт.pdf", sha256: sha(PDF), path: location },
        contentCheck: { verified: true, sha256Match: true, size: PDF.length },
      },
    });
    const posts = filePosts(s.f);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({
      Ref_Key: p.plannedId,
      ВладелецФайла_Key: DOC,
      ФайлХранилище_Type: "application/octet-stream",
      ФайлХранилище_Base64Data: b64(PDF),
    });
    // Документ-владелец не менялся.
    expect(s.f.patches.filter((x) => x.set === SALES)).toHaveLength(0);
    // Байты после результата удалены — результат остаётся.
    expect(await s.operations.getBlob(p.operationId)).toBeUndefined();

    const file = await s.call("GET", location);
    expect(file.status).toBe(200);
    expect(file.binary?.data.equals(PDF)).toBe(true);
    expect(file.binary?.contentType).toBe("application/pdf");
    const list = await s.call("GET", `/v1/documents/sales/${DOC}/attachments`);
    expect(body(list).data.files).toEqual([
      expect.objectContaining({ ref: p.plannedId, name: "ZZ-TEST счёт", extension: "pdf", size: PDF.length }),
    ]);

    const again = await s.confirm(p.operationId);
    expect(again.status).toBe(201);
    expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
    expect(filePosts(s.f)).toHaveLength(1);
    const op = await s.call("GET", `/v1/operations/${p.operationId}`);
    expect(body(op)).toMatchObject({ status: "applied", result: { id: p.plannedId, location } });
  });

  it("живой прогон Aru: без ФайлХранилище_Type 1С — 400; коннектор шлёт тип, читает тот же base64 — verified", async () => {
    const s = setup({ kind });
    // Подставная 1С отвечает как Aru: двоичное поле без «…_Type» не принимает.
    await expect(
      s.f.conn.client.create(FILES, { Description: "ZZ-TEST", ФайлХранилище_Base64Data: b64(PDF) }),
    ).rejects.toThrow(/ФайлХранилище_Base64Data.*не найдено поле с указанием типа/);
    const p = body(await s.attach(pdfBody()));
    // Тип — не в плане и не в предпросмотре: его ставит запись (годится и для предпросмотров до исправления).
    expect(p.payload).not.toHaveProperty("ФайлХранилище_Type");
    const done = await s.confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const posted = filePosts(s.f).at(-1)!.body;
    expect(posted.ФайлХранилище_Type).toBe("application/octet-stream");
    expect(posted.ФайлХранилище_Base64Data).toBe(b64(PDF));
    // 1С хранит тип рядом и отдаёт base64 тех же байт — перечитывание подтверждает содержимое.
    expect(s.store[FILES]!.find((r) => r.Ref_Key === p.plannedId)).toMatchObject({
      ФайлХранилище_Type: "application/octet-stream",
    });
    expect(body(done).data.contentCheck).toEqual({ verified: true, sha256Match: true, size: PDF.length });
    expect(body(done).instruction).toBeUndefined();
  });

  it("тот же файл повторно (без ключа, 10 мин) — та же операция; Idempotency-Key с другим файлом — 422", async () => {
    const s = setup({ kind });
    const a = body(await s.attach(pdfBody()));
    const b = await s.attach(pdfBody());
    expect(b.status).toBe(202);
    expect(body(b)).toMatchObject({ operationId: a.operationId, replayed: true });
    const k1 = await s.attach(pdfBody(), DOC, {}, { headers: { idempotencyKey: "file-1" } });
    expect(k1.status).toBe(202);
    const k2 = await s.attach(
      { name: "скан.png", contentBase64: b64(PNG) },
      DOC,
      {},
      { headers: { idempotencyKey: "file-1" } },
    );
    expect(k2.status).toBe(422);
    expect(body(k2).code).toBe("idempotency_key_reused");
  });

  it("отмена предпросмотра удаляет байты; confirm после отмены — 409, в 1С ничего", async () => {
    const s = setup({ kind });
    const p = body(await s.attach(pdfBody()));
    const cancelled = await s.call("POST", `/v1/operations/${p.operationId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(await s.operations.getBlob(p.operationId)).toBeUndefined();
    const res = await s.confirm(p.operationId);
    expect(res.status).toBe(409);
    expect(filePosts(s.f)).toHaveLength(0);
  });

  it("ответ 1С потерян: файл не записан — outcome_unknown → повтор пишет один раз; записан — досверка без второго POST", async () => {
    const lost = () => new ODataError({ kind: "timeout", message: "1С не ответила вовремя" });
    const s = setup({ kind });
    const p = body(await s.attach(pdfBody()));
    s.f.failOn((set) => (set === FILES ? lost() : undefined));
    const unknown = await s.confirm(p.operationId);
    expect(unknown.status).toBe(200);
    expect(body(unknown)).toMatchObject({ status: "outcome_unknown", retryable: true });
    // Байты нужны для повтора — не удалены.
    expect(await s.operations.getBlob(p.operationId)).toEqual(PDF);
    s.f.failOn(undefined);
    const retried = await s.confirm(p.operationId);
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(s.store[FILES]!.filter((r) => r.Ref_Key === p.plannedId)).toHaveLength(1);

    const q = body(await s.attach({ name: "ZZ-TEST акт.pdf", contentBase64: b64(PDF) }));
    s.f.failOn((set) => {
      if (set !== FILES) return undefined;
      s.store[FILES]!.push({ ...q.payload, ФайлХранилище_Base64Data: b64(PDF), DeletionMark: false });
      s.f.failOn(undefined);
      return lost();
    });
    const reconciled = await s.confirm(q.operationId);
    expect(reconciled.status, JSON.stringify(reconciled.body)).toBe(201);
    expect(body(reconciled)).toMatchObject({ id: q.plannedId, data: { contentCheck: { verified: true } } });
    expect(s.store[FILES]!.filter((r) => r.Ref_Key === q.plannedId)).toHaveLength(1);
    expect(filePosts(s.f).filter((x) => x.body.Ref_Key === q.plannedId)).toHaveLength(0);
  });

  it("1С хранит файл в другом виде (сжат) — 201 с contentCheck; не читается — 201 с инструкцией, без повторной отправки", async () => {
    const s = setup({ kind });
    const p = body(await s.attach(pdfBody()));
    s.f.failOn((set) => {
      if (set !== FILES) return undefined;
      s.f.failOn(undefined);
      s.store[FILES]!.push({
        ...p.payload,
        ФайлХранилище_Base64Data: b64(deflateRawSync(PDF)),
        DeletionMark: false,
      });
      return lost();
    });
    const done = await s.confirm(p.operationId);
    expect(body(done).data.contentCheck).toMatchObject({ verified: true, decoded: "inflated" });

    const q = body(await s.attach({ name: "ZZ-TEST 2.pdf", contentBase64: b64(PDF) }));
    s.f.failOn((set) => {
      if (set !== FILES) return undefined;
      s.f.failOn(undefined);
      s.store[FILES]!.push({ ...q.payload, ФайлХранилище_Base64Data: "", DeletionMark: false });
      return lost();
    });
    const odd = await s.confirm(q.operationId);
    expect(odd.status).toBe(201);
    expect(body(odd)).toMatchObject({ data: { contentCheck: { verified: false } } });
    expect(body(odd).instruction).toMatch(/повторно не отправляем/);
  });

  it("байты пропали из журнала — confirm 409 (failed), в 1С ничего; новый предпросмотр работает", async () => {
    const s = setup({ kind });
    const p = body(await s.attach(pdfBody()));
    await s.operations.dropBlob(p.operationId);
    const res = await s.confirm(p.operationId);
    expect(res.status).toBe(409);
    expect(body(res)).toMatchObject({ code: "operation_conflict", operationStatus: "failed" });
    expect(filePosts(s.f)).toHaveLength(0);
  });
});

function lost() {
  return new ODataError({ kind: "timeout", message: "1С не ответила вовремя" });
}

describe("PLAN2 PR 9: владелец, публикация, права", () => {
  it("проведённый документ — можно (документ не перепроводится); помеченный — 409; нет объекта — 404; не GUID — 422", async () => {
    const s = setup();
    const posted = await s.attach(pdfBody(), POSTED_DOC);
    expect(posted.status).toBe(202);
    expect(body(posted).card.notes.join(" ")).toMatch(/не перепроводится/);
    const marked = await s.attach(pdfBody(), MARKED_DOC);
    expect(marked.status).toBe(409);
    expect(body(marked).code).toBe("deletion_marked");
    const missing = await s.attach(pdfBody(), id(899));
    expect(missing.status).toBe(404);
    expect(body(missing).code).toBe("object_not_found");
    const bad = await s.attach(pdfBody(), "не-guid");
    expect(bad.status).toBe(422);
  });

  it("справочник файлов не опубликован или без ФайлХранилище — 424 not_published, в 1С ничего", async () => {
    const off = setup({ filesMeta: false });
    const res = await off.attach(pdfBody());
    expect(res.status).toBe(424);
    expect(body(res)).toMatchObject({ code: "not_published" });
    expect(body(res).detail).toContain(FILES);
    const noContent = setup({ filesMeta: FILE_PROPS.filter((p) => p !== "ФайлХранилище_Base64Data") });
    const res2 = await noContent.attach(pdfBody());
    expect(res2.status).toBe(424);
    expect(body(res2).detail).toMatch(/ФайлХранилище_Base64Data/);
    expect(filePosts(off.f)).toHaveLength(0);
  });

  it("реквизиты, которых нет в $metadata справочника файлов этой базы, не отправляются", async () => {
    const s = setup({
      filesMeta: ["Ref_Key", "Description", "ВладелецФайла_Key", "Расширение", "ФайлХранилище_Base64Data"],
    });
    const p = body(await s.attach(pdfBody()));
    expect(Object.keys(p.payload).sort()).toEqual(
      ["Description", "Ref_Key", "Расширение", "ВладелецФайла_Key"].sort(),
    );
  });

  it("ошибки тела — до 1С: 415, 413 (ODATA_REST_MAX_UPLOAD_BYTES), 422, параметры — 422", async () => {
    const s = setup({ maxUploadBytes: 50 });
    const exe = await s.attach({ name: "a.exe", contentBase64: b64(PDF) });
    expect(exe.status).toBe(415);
    expect(body(exe)).toMatchObject({ code: "unsupported_media_type", field: "name" });
    expect(body(exe).allowedValues).toContain("pdf");
    const big = await s.attach(pdfBody());
    expect(big.status).toBe(413);
    expect(body(big)).toMatchObject({ code: "payload_too_large", maxBytes: 50 });
    const extra = await s.attach({ name: "a.pdf", contentBase64: b64(Buffer.from("%PDF-1")), x: 1 });
    expect(extra.status).toBe(422);
    const params = await s.call("POST", `/v1/documents/sales/${DOC}/attachments`, {
      body: pdfBody(),
      query: { postedPolicy: "repost" },
    });
    expect(params.status).toBe(422);
    expect(body(params).code).toBe("unknown_filter");
    expect(s.f.gets).toHaveLength(0);
  });

  it("405: ресурс без правки (корректировка долга), PUT/DELETE файла, PATCH списка вложений", async () => {
    const s = setup();
    const debt = await s.call("POST", `/v1/documents/debt-adjustments/${DOC}/attachments`, {
      body: pdfBody(),
    });
    expect(debt.status).toBe(405);
    expect(body(debt).allow).toEqual(["GET"]);
    const del = await s.call("DELETE", `/v1/documents/sales/${DOC}/attachments/${id(1)}`);
    expect(del.status).toBe(405);
    expect(body(del).detail).toMatch(/пометка на удаление в 1С/);
    const put = await s.call("PUT", `/v1/documents/sales/${DOC}/attachments/${id(1)}`, { body: pdfBody() });
    expect(put.status).toBe(405);
    const patch = await s.call("PATCH", `/v1/documents/sales/${DOC}/attachments`, { body: pdfBody() });
    expect(patch.status).toBe(405);
    expect(body(patch).allow).toEqual(["GET", "POST"]);
  });

  it("шлюз onec.request: предпросмотр — да, confirm — 403; файл не записан", async () => {
    const s = setup();
    const p = await s.attach(pdfBody(), DOC, { channel: "gateway", confirm: undefined });
    expect(p.status).toBe(202);
    const res = await s.confirm(body(p).operationId, { channel: "gateway" });
    expect(res.status).toBe(403);
    expect(body(res).code).toBe("forbidden_scope");
    expect(filePosts(s.f)).toHaveLength(0);
  });

  it("белый список ODATA_HTTP_WRITE_TOOLS: без write.entity.update_entity — writeBlocked и 403; с ним — запись", async () => {
    const s = setup({ writeTools: ["write.document.create_document"] });
    const p = body(await s.attach(pdfBody()));
    expect(p).toMatchObject({ writable: false, writeBlocked: { code: "write_not_allowed" } });
    const res = await s.confirm(p.operationId);
    expect(res.status).toBe(403);
    expect(body(res).code).toBe("write_not_allowed");
    expect(filePosts(s.f)).toHaveLength(0);
    const ok = setup({ writeTools: ["write.entity.update_entity"] });
    const q = body(await ok.attach(pdfBody()));
    expect((await ok.confirm(q.operationId)).status).toBe(201);
  });

  it("база только для чтения — предпросмотр с writeBlocked database_read_only, confirm 403", async () => {
    const s = setup({ readOnly: true });
    const p = body(await s.attach(pdfBody()));
    expect(p.writeBlocked).toMatchObject({ code: "database_read_only" });
    expect((await s.confirm(p.operationId)).status).toBe(403);
    expect(filePosts(s.f)).toHaveLength(0);
  });

  it("схема и OpenAPI: как прикрепить файл, вид операции attachment, 413/415", async () => {
    const schema = (await describeResource("sales")) as Record<string, any>;
    expect(schema.attachments.upload).toMatchObject({
      method: "POST",
      path: "/v1/documents/sales/{id}/attachments",
      maxBytes: 10_000_000,
    });
    expect(((await describeResource("debt-adjustments")) as Record<string, any>).attachments).toBeUndefined();
    const doc = buildOpenApi() as Record<string, any>;
    const post = doc.paths["/v1/documents/{resource}/{id}/attachments"].post;
    expect(post.requestBody.content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/AttachmentBody",
    });
    expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(["202", "413", "415", "403"]));
    expect(post.parameters.find((x: any) => x.name === "resource").schema.enum).toContain("sales");
    expect(post.parameters.find((x: any) => x.name === "resource").schema.enum).not.toContain(
      "debt-adjustments",
    );
    expect(doc.components.schemas.Operation.properties.kind.enum).toContain("attachment");
    expect(doc.paths["/v1/catalogs/{resource}/{id}/attachments"].post).toBeDefined();
  });
});

describe("PLAN2 PR 9: журнал на диске — байты отдельно, зашифрованы, живут до результата", () => {
  it("перезапуск между предпросмотром и confirm: confirm пишет тот же файл; на диске нет открытых байтов", async () => {
    const s = setup({ kind: "file" });
    const p = body(await s.attach(pdfBody()));
    const files = readdirSync(s.dir);
    expect(files).toContain(`${p.operationId}.blob`);
    for (const name of files.filter((n) => n.startsWith("op_"))) {
      const text = readFileSync(join(s.dir, name), "utf8");
      expect(text).not.toContain("ZZ-TEST-SECRET-CONTENT");
      expect(text).not.toContain(b64(PDF));
      expect(text).not.toContain("ZZ-TEST вложение");
    }
    await s.restart();
    const done = await s.confirm(p.operationId);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(filePosts(s.f)[0]!.body.ФайлХранилище_Base64Data).toBe(b64(PDF));
    expect(existsSync(join(s.dir, `${p.operationId}.blob`))).toBe(false);
    await s.restart();
    const again = await s.confirm(p.operationId);
    expect(body(again)).toMatchObject({ replayed: true, id: p.plannedId });
    expect(filePosts(s.f)).toHaveLength(1);
  });

  it("истёкший предпросмотр: confirm 410, байты убираются уборкой при старте", async () => {
    const s = setup({ kind: "file" });
    const p = body(await s.attach(pdfBody()));
    s.clock.now += 31 * 60_000;
    await s.restart();
    expect(existsSync(join(s.dir, `${p.operationId}.blob`))).toBe(false);
    expect((await s.confirm(p.operationId)).status).toBe(410);
    expect(filePosts(s.f)).toHaveLength(0);
  });

  it("байты зашифрованы ключом журнала: в чужом каталоге (другой ключ) не читаются", async () => {
    const s = setup({ kind: "file" });
    const p = body(await s.attach(pdfBody()));
    const sealed = readFileSync(join(s.dir, `${p.operationId}.blob`), "utf8");
    expect(sealed).not.toContain(b64(PDF).slice(0, 40));
    const otherDir = tempDir();
    const other = new FileOperationStore(otherDir);
    opened.push(other);
    await other.init();
    await other.putBlob(p.operationId, Buffer.from("ключ создан"));
    writeFileSync(join(otherDir, `${p.operationId}.blob`), sealed);
    expect(await other.getBlob(p.operationId)).toBeUndefined();
    expect(await s.operations.getBlob(p.operationId)).toEqual(PDF);
  });
});

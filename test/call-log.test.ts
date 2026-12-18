import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/logger.js";
import { canonicalJson, REDACTED, sanitize } from "../src/redact.js";
import { argsHash, withToolCall } from "../src/tools/call-log.js";
import { fail, guard, ok } from "../src/tools/_shared.js";
import { InputError } from "../src/errors.js";
import { baseStore, fake1C, id } from "./support/fake-1c.js";

/** Этап 0 плана REST: журнал КАЖДОГО вызова инструмента без секретов. */

type Line = Record<string, unknown>;

function capture() {
  const lines: Line[] = [];
  const grab = (obj: unknown, msg?: unknown) => {
    if (msg === "tool call") lines.push(obj as Line);
  };
  vi.spyOn(logger, "info").mockImplementation(grab as never);
  vi.spyOn(logger, "warn").mockImplementation(grab as never);
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.ODATA_TOOL_LOG;
  delete process.env.ODATA_TOOL_LOG_ARGS;
  delete process.env.ODATA_WRITE_LOG_FILE;
});

describe("санитизация аргументов", () => {
  it("секреты скрыты, ссылки 1С (_Key) — нет", () => {
    const out = sanitize({
      password: "p@ss",
      token: "t",
      apiKey: "k",
      key: "k2",
      client_secret: "s",
      Authorization: "Basic dXNlcjpwYXNz",
      headers: { "x-onec-connection": "eyJ…", cookie: "sid=1" },
      Контрагент_Key: "00000000-0000-4000-8000-000000000002",
      Ref_Key: "x",
      note: "Bearer abcdefghijkl",
      baseUrl: "https://odata:secret@1c.example/base/",
    }) as Record<string, unknown>;
    expect(out.password).toBe(REDACTED);
    expect(out.token).toBe(REDACTED);
    expect(out.apiKey).toBe(REDACTED);
    expect(out.key).toBe(REDACTED);
    expect(out.client_secret).toBe(REDACTED);
    expect(out.Authorization).toBe(REDACTED);
    expect(out.headers).toEqual({ "x-onec-connection": REDACTED, cookie: REDACTED });
    expect(out.Контрагент_Key).toBe("00000000-0000-4000-8000-000000000002");
    expect(out.Ref_Key).toBe("x");
    expect(out.note).toBe(REDACTED);
    expect(out.baseUrl).toBe(`https://${REDACTED}@1c.example/base/`);
    expect(JSON.stringify(out)).not.toMatch(/p@ss|secret@|dXNlcjpwYXNz|abcdefghijkl/);
  });

  it("длинные строки и массивы обрезаются, глубина ограничена", () => {
    const out = sanitize({ text: "x".repeat(500), list: Array.from({ length: 30 }, (_, i) => i) }) as Line;
    expect(String(out.text)).toMatch(/^x{200}…\(\+300\)$/);
    expect((out.list as unknown[]).length).toBe(11);
    expect((out.list as unknown[])[10]).toBe("…(+20)");
    expect(sanitize({ a: { b: { c: { d: { e: { f: 1 } } } } } })).toEqual({
      a: { b: { c: { d: { e: "[…]" } } } },
    });
  });

  it("хеш аргументов не зависит от порядка ключей и не содержит секретов", () => {
    expect(argsHash({ a: 1, b: 2 })).toBe(argsHash({ b: 2, a: 1 }));
    expect(argsHash({ a: 1, password: "x" })).toBe(argsHash({ a: 1, password: "y" }));
    expect(canonicalJson({ password: "x" })).not.toContain('"x"');
  });
});

describe("журнал вызовов", () => {
  const store = () => {
    const s = baseStore();
    s["Document_РеализацияТоваровУслуг"] = [
      { Ref_Key: id(700), Number: "1", Date: "2026-11-01T10:00:00", Posted: true, СуммаДокумента: 10 },
    ];
    return s;
  };

  it("успешный вызов — одна строка: инструмент, база, длительность, исход, строки, аргументы", async () => {
    const lines = capture();
    const f = fake1C({ store: store() });
    const r = await f.call("read.document.search_documents", {
      entitySet: "Document_РеализацияТоваровУслуг",
      limit: 5,
      offset: 0,
      postedOnly: false,
      password: "секрет",
    });
    expect(r.isError).toBeFalsy();
    expect(lines).toHaveLength(1);
    const [line] = lines as [Line];
    expect(line).toMatchObject({
      tool: "read.document.search_documents",
      database: "default",
      outcome: "ok",
      rows: 1,
    });
    expect(typeof line.durationMs).toBe("number");
    expect(typeof line.traceId).toBe("string");
    expect(line.argsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(line.argKeys).toContain("entitySet");
    expect((line.args as Line).password).toBe(REDACTED);
    expect(JSON.stringify(line)).not.toContain("секрет");
  });

  it("ошибка — одна строка с кодом и классом ошибки", async () => {
    const lines = capture();
    const f = fake1C({ store: store() });
    const r = await f.call("read.document.get_document", {
      entitySet: "Document_РеализацияТоваровУслуг",
      ref: id(999),
    });
    expect(r.isError).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: "error", errorCode: "object_not_found", errorKind: "onec" });
  });

  it("запись: режим preview/confirm виден в строке", async () => {
    const lines = capture();
    const f = fake1C({ store: store() });
    await f.call("write.entity.mark_for_deletion", {
      entitySet: "Document_РеализацияТоваровУслуг",
      ref: id(700),
    });
    expect(lines.at(-1)).toMatchObject({ tool: "write.entity.mark_for_deletion", mode: "preview" });
  });

  it("вложенный guard того же инструмента не пишет вторую строку; без обёртки guard пишет сам", async () => {
    const lines = capture();
    const r = await guard("read.x", () => guard("read.x", async () => ok({ count: 2, rows: [1, 2] })));
    expect(r.isError).toBeFalsy();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: "read.x", outcome: "ok", rows: 2 });

    await guard("read.y", async () => {
      throw new InputError("плохой аргумент");
    });
    expect(lines.at(-1)).toMatchObject({
      tool: "read.y",
      errorCode: "invalid_input",
      errorMessage: "плохой аргумент",
    });

    await guard("read.z", async () => fail("свой отказ"));
    expect(lines.at(-1)).toMatchObject({ tool: "read.z", outcome: "error", errorCode: "tool_error" });
  });

  it("ODATA_TOOL_LOG_ARGS=keys — без значений; ODATA_TOOL_LOG=off — без журнала", async () => {
    const lines = capture();
    process.env.ODATA_TOOL_LOG_ARGS = "keys";
    const f = fake1C({ store: store() });
    await f.call("read.document.search_documents", { entitySet: "Document_РеализацияТоваровУслуг" });
    expect(lines[0]!.args).toBeUndefined();
    expect(lines[0]!.argKeys).toEqual(["database", "entitySet"]);
    process.env.ODATA_TOOL_LOG = "off";
    await f.call("read.document.search_documents", { entitySet: "Document_РеализацияТоваровУслуг" });
    expect(lines).toHaveLength(1);
  });

  it("подтверждённая запись: пишет отдельную строку 'connector write' и JSONL-файл на успех, расхождение и ошибку", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onec-write-log-"));
    const logFile = join(dir, "writes.jsonl");
    process.env.ODATA_WRITE_LOG_FILE = logFile;
    const writes: Array<{ level: "info" | "warn"; line: Line }> = [];
    vi.spyOn(logger, "info").mockImplementation(((obj: unknown, msg?: unknown) => {
      if (msg === "connector write") writes.push({ level: "info", line: obj as Line });
    }) as never);
    vi.spyOn(logger, "warn").mockImplementation(((obj: unknown, msg?: unknown) => {
      if (msg === "connector write") writes.push({ level: "warn", line: obj as Line });
    }) as never);

    try {
      // 1. Успешная запись
      await withToolCall(
        "write.document.create_document",
        {
          entitySet: "Document_СчетНаОплатуПокупателю",
          confirm: true,
          operationId: id(101),
          password: "secret-password",
        },
        async () =>
          ok({
            created: true,
            entitySet: "Document_СчетНаОплатуПокупателю",
            ref: id(505),
            number: "00000000505",
            date: "2026-12-18T10:00:00",
            total: 200100,
            posted: false,
            operationId: id(101),
          }),
      );

      // 2. Запись с расхождением (creation_conflict)
      await withToolCall(
        "write.document.create_document",
        { entitySet: "Document_СчетФактураПолученный", confirm: true, operationId: id(102) },
        async () =>
          ok({
            outcome: "creation_conflict",
            targetRef: id(506),
            differingFields: ["Товары[1].Цена"],
            operationId: id(102),
          }),
      );

      // 3. Ошибка записи
      await withToolCall(
        "write.document.post_document",
        { entitySet: "Document_ПоступлениеТоваровУслуг", ref: id(507), post: true, confirm: true },
        async () => fail("Недостаточно товара на складе"),
      );

      // 4. Предпросмотр (confirm: false) НЕ пишет в журнал реальных записей 'connector write'
      await withToolCall(
        "write.document.create_document",
        { entitySet: "Document_СчетНаОплатуПокупателю", confirm: false },
        async () => ok({ dryRun: true, ready: true, operationId: id(103) }),
      );

      expect(writes).toHaveLength(3);
      expect(writes[0]).toMatchObject({
        level: "info",
        line: {
          transport: "mcp",
          tool: "write.document.create_document",
          mode: "confirm",
          writeOutcome: "ok",
          entitySet: "Document_СчетНаОплатуПокупателю",
          ref: id(505),
          number: "00000000505",
          total: 200100,
          posted: false,
          created: true,
          operationId: id(101),
        },
      });
      expect(writes[1]).toMatchObject({
        level: "warn",
        line: {
          transport: "mcp",
          tool: "write.document.create_document",
          writeOutcome: "discrepancy",
          entitySet: "Document_СчетФактураПолученный",
          ref: id(506),
          differingFields: ["Товары[1].Цена"],
        },
      });
      expect(writes[2]).toMatchObject({
        level: "warn",
        line: {
          transport: "mcp",
          tool: "write.document.post_document",
          writeOutcome: "error",
          outcome: "error",
          entitySet: "Document_ПоступлениеТоваровУслуг",
          ref: id(507),
          errorCode: "tool_error",
        },
      });

      const rawJsonl = readFileSync(logFile, "utf8");
      expect(rawJsonl).not.toContain("secret-password");
      const persisted = rawJsonl
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row) as Line);
      expect(persisted).toHaveLength(3);
      expect(persisted.map((p) => p.writeOutcome)).toEqual(["ok", "discrepancy", "error"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

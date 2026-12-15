import { afterEach, describe, expect, it, vi } from "vitest";
import { InputError, ProblemError } from "../src/errors.js";
import { ODataClient } from "../src/odata/client.js";
import { fromHttpStatus, ODataError } from "../src/odata/errors.js";
import { NotPublishedError } from "../src/odata/publication.js";
import { guard } from "../src/tools/_shared.js";
import { problemOf } from "../src/tools/problem.js";
import { parseConfig, type Behavior } from "../src/config/env.js";
import { parseConnectionHeader } from "../src/http/pool.js";

/** Этап 1 плана REST: единый структурный формат ошибки в structuredContent.error. */

const err = (r: { structuredContent?: Record<string, unknown> }) =>
  r.structuredContent?.error as Record<string, unknown>;
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0]!.text!;

afterEach(() => vi.unstubAllGlobals());

describe("единый формат ошибки", () => {
  it("ProblemError: code, what, hint, useTool, param, allowedValues; текст — что и как исправить", async () => {
    const r = await guard("read.t", async () => {
      throw new ProblemError({
        code: "unknown_filter",
        what: "Фильтр «vatRate» не поддерживается.",
        hint: "Уберите его.",
        param: "vatRate",
        allowedValues: ["from", "to"],
        useTool: "read.schema.describe_entity",
      });
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("Фильтр «vatRate» не поддерживается. Уберите его.");
    expect(err(r)).toMatchObject({
      code: "unknown_filter",
      what: "Фильтр «vatRate» не поддерживается.",
      hint: "Уберите его.",
      param: "vatRate",
      allowedValues: ["from", "to"],
      useTool: "read.schema.describe_entity",
      status: 422,
      kind: "input",
      retryable: false,
    });
  });

  it("InputError: текст как раньше, code invalid_input", async () => {
    const r = await guard("read.t", async () => {
      throw new InputError("Склад «Х» не найден.");
    });
    expect(text(r)).toBe("Склад «Х» не найден.");
    expect(err(r)).toMatchObject({ code: "invalid_input", kind: "input", what: "Склад «Х» не найден." });
  });

  it("ODataError: текст «[kind] …», код по виду; 412 — version_mismatch", async () => {
    const r = await guard("read.t", async () => {
      throw fromHttpStatus(404, "https://x/odata/Document_X(guid'1')");
    });
    expect(text(r)).toMatch(/^\[not_found\] /);
    expect(err(r)).toMatchObject({ code: "object_not_found", status: 404, kind: "onec" });
    expect(problemOf(fromHttpStatus(412, "https://x/"))).toMatchObject({
      code: "version_mismatch",
      status: 412,
    });
  });

  it("не опубликовано с похожими — resource_unknown с вариантами; без похожих — not_published 424", () => {
    expect(
      problemOf(
        new NotPublishedError([
          {
            label: "Document_СчетНаОплатуПокупателя",
            candidates: ["Document_СчетНаОплатуПокупателя"],
            similar: ["Document_СчетНаОплатуПокупателю"],
          },
        ]),
      ),
    ).toMatchObject({
      code: "resource_unknown",
      status: 404,
      param: "entitySet",
      suggestion: "Document_СчетНаОплатуПокупателю",
    });
    expect(problemOf(new NotPublishedError([{ label: "X", candidates: ["Document_X"] }]))).toMatchObject({
      code: "not_published",
      status: 424,
    });
  });

  it("внутренний сбой — internal_error, текст с именем инструмента", async () => {
    const r = await guard("read.t", async () => {
      throw new Error("boom");
    });
    expect(text(r)).toBe("Внутренняя ошибка инструмента read.t: boom");
    expect(err(r)).toMatchObject({ code: "internal_error", status: 500 });
  });
});

describe("логин и пароль в адресе базы запрещены", () => {
  it("env/файл баз: ошибка конфигурации без значений", () => {
    const e = (() => {
      try {
        parseConfig({
          ODATA_BASE_URL: "https://odata:s3cret@1c.test/odata/",
          ODATA_USERNAME: "u",
          ODATA_PASSWORD: "p",
        });
      } catch (x) {
        return x as Error;
      }
    })();
    expect(e?.message).toMatch(/логин и пароль в адресе базы запрещены/);
    expect(e?.message).not.toContain("s3cret");
  });

  it("HTTP-режим: заголовок X-OneC-Connection с учёткой в baseUrl отклоняется", () => {
    const header = Buffer.from(
      JSON.stringify({ id: "a", baseUrl: "https://u:p@1c.test/odata/", username: "u", password: "p" }),
    ).toString("base64url");
    expect(() => parseConnectionHeader(header)).toThrow(/логин и пароль в адресе базы запрещены/);
  });
});

describe("детерминированные 500 не повторяются", () => {
  const behavior: Behavior = {
    timeoutMs: 1000,
    retries: 3,
    pageSize: 100,
    maxRows: 1000,
    analyticsMaxRows: 1000,
    readOnly: false,
    writeJournalDir: "/nonexistent",
    printDir: "/nonexistent",
    writeOperationMarker: false,
  };
  const client = () =>
    new ODataClient(
      { name: "t", baseUrl: "https://1c.test/odata/", username: "u", password: "p", writable: false },
      behavior,
    );
  const reply = (message: string) =>
    vi.fn(
      async () =>
        new Response(JSON.stringify({ "odata.error": { code: "-1", message: { value: message } } }), {
          status: 500,
        }),
    );

  it("«Неверное значение…» — один запрос, onec_rejected", async () => {
    const fetchMock = reply("Неверное значение параметра Отбор");
    vi.stubGlobal("fetch", fetchMock);
    const e = await client()
      .getCollection("Catalog_X")
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ODataError);
    expect((e as ODataError).retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(problemOf(e)).toMatchObject({ code: "onec_rejected", status: 422, retryable: false });
  });

  it("прочий 500 по-прежнему повторяется", async () => {
    const fetchMock = reply("Внутренняя ошибка");
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as never);
    await client()
      .getCollection("Catalog_X")
      .catch(() => undefined);
    vi.restoreAllMocks();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });
});

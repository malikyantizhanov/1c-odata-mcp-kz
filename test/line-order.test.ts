import { afterEach, expect, it, vi } from "vitest";
import { Connection } from "../src/context.js";
import { parseConfig } from "../src/config/env.js";

afterEach(() => vi.unstubAllGlobals());

/** 25.12.2026: в списках 1С отдаёт строки не по порядку — у 2 375 счетов так переворачивалась аналитика. */
it("строки табличных частей приходят по номеру — и в списке, и в карточке", async () => {
  const cfg = parseConfig({
    ODATA_BASE_URL: "https://example.test/base/odata/standard.odata/",
    ODATA_USERNAME: "u",
    ODATA_PASSWORD: "p",
    ODATA_RETRIES: "0",
  });
  const { client } = new Connection(cfg.connections[0]!, cfg.behavior);
  const doc = {
    Ref_Key: "a",
    Услуги: ["10", "2", "1"].map((LineNumber) => ({ LineNumber, Сумма: Number(LineNumber) })),
    Пусто: [],
    Метки: ["я", "а"],
  };
  const answer = (body: unknown) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200 }));
  answer({ value: [doc, { Ref_Key: "b", Услуги: null }] });
  const page = await client.getCollection("Document_A");
  answer(doc);
  const card = await client.getEntity("Document_A(guid'00000000-0000-4000-8000-000000000001')");
  for (const row of [page.value[0]!, card]) {
    expect((row.Услуги as Array<{ Сумма: number }>).map((l) => l.Сумма)).toEqual([1, 2, 10]);
    expect(row.Метки).toEqual(["я", "а"]);
  }
  expect(page.value[1]).toEqual({ Ref_Key: "b", Услуги: null });
});

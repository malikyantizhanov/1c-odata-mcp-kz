import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../src/context.js";
import { parseConfig } from "../src/config/env.js";
import { fetchByKeys } from "../src/odata/pagination.js";
import { buildQuery } from "../src/odata/query.js";

afterEach(() => vi.unstubAllGlobals());

const ref = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Площадка с пределом адреса: длиннее — отказ веб-сервера, до 1С запрос не доходит. */
function site(max: number, status: number, answer: (url: URL) => unknown) {
  const cfg = parseConfig({
    ODATA_BASE_URL: "https://example.test/base/odata/standard.odata/",
    ODATA_USERNAME: "u",
    ODATA_PASSWORD: "p",
    ODATA_RETRIES: "0",
  });
  const sent: Array<{ length: number; ok: boolean }> = [];
  vi.stubGlobal("fetch", async (raw: string) => {
    const ok = raw.length <= max;
    sent.push({ length: raw.length, ok });
    return ok
      ? new Response(JSON.stringify(answer(new URL(raw))), { status: 200 })
      : new Response("Not found", { status });
  });
  return { client: new Connection(cfg.connections[0]!, cfg.behavior).client, sent };
}

describe("адрес длиннее предела площадки", () => {
  const wide = Array.from({ length: 80 }, (_, i) => `ДлинныйРеквизитШапки${i}`);

  it.each([414, 420])(
    "карточка с широким $select при %i читается целиком, лишнее отброшено",
    async (status) => {
      const { client, sent } = site(4_000, status, () => ({
        Ref_Key: ref(1),
        ДлинныйРеквизитШапки0: "да",
        Скрытое: "нет",
      }));
      const path = `Document_А(guid'${ref(1)}')${buildQuery({ select: ["Ref_Key", ...wide] })}`;
      expect(await client.getEntity(path)).toEqual({ Ref_Key: ref(1), ДлинныйРеквизитШапки0: "да" });
      expect(sent.map((s) => s.ok)).toEqual([false, true]);
      // Предел уже известен: второй раз отклонённую длину не отправляем.
      await client.getEntity(path.replace(ref(1), ref(2)));
      expect(sent.map((s) => s.ok)).toEqual([false, true, true]);
    },
  );

  it("список ссылок делится до подходящей длины, каждая строка приходит один раз", async () => {
    const { client, sent } = site(4_000, 420, (url) => ({
      value: [...(url.searchParams.get("$filter") ?? "").matchAll(/guid'([^']+)'/g)].map((m) => ({
        Ref_Key: m[1],
        Description: "имя",
      })),
    }));
    const keys = Array.from({ length: 100 }, (_, i) => ref(i));
    const { rows, truncated } = await fetchByKeys(client, "Catalog_А", keys, {
      select: ["Ref_Key", "Description"],
    });
    expect(truncated).toBe(false);
    expect(rows.map((r) => r.Ref_Key).sort()).toEqual(keys);
    expect(sent.filter((s) => s.ok).every((s) => s.length <= 4_000)).toBe(true);
  });

  it("отбор не по ссылкам не делится: отказ назван, а не выдан за сбой 1С", async () => {
    const { client } = site(4_000, 420, () => ({ value: [] }));
    const filter = Array.from({ length: 60 }, (_, i) => `Description eq 'Название номер ${i}'`).join(" or ");
    await expect(client.getCollection("Catalog_А" + buildQuery({ filter }))).rejects.toThrow(
      /слишком длинный.*сократите/,
    );
  });

  it("короткий адрес с ответом 420 — прежняя ошибка, без повторов", async () => {
    const { client, sent } = site(10, 420, () => ({}));
    await expect(
      client.getEntity(`Catalog_А(guid'${ref(1)}')${buildQuery({ select: ["Ref_Key"] })}`),
    ).rejects.toThrow(/Неожиданный ответ OData \(420\)/);
    expect(sent).toHaveLength(1);
  });
});

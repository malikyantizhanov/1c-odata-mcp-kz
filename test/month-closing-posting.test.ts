/* eslint-disable @typescript-eslint/no-explicit-any -- разбор JSON-ответов REST в проверках */
import { expect, it, vi } from "vitest";
import { MemoryOperationStore } from "../src/core/operation-store.js";
import { ODataError } from "../src/odata/errors.js";
import { dispatch, type RestResponse } from "../src/rest/router.js";
import { baseStore, fake1C, id, ORG } from "./support/fake-1c.js";

/**
 * «Закрытие месяца» 1С сохраняет дважды: само проведение и запись итогов («Состояние», «Ошибки»). Версия растёт на 2,
 * но документ никто не правил — это не конфликт. Любой другой изменившийся реквизит конфликтом остаётся.
 */
const CLOSING = "Document_ЗакрытиеМесяца";
const REF = id(640);
const body = (res: RestResponse) => res.body as Record<string, any>;

function setup(posted: boolean) {
  const store = baseStore();
  store[CLOSING] = [
    {
      Ref_Key: REF,
      Number: "00000000002",
      Date: "2026-11-30T12:00:00",
      Posted: posted,
      DeletionMark: false,
      DataVersion: "AAAAAAAAAAA=",
      Организация_Key: ORG,
      АмортизацияОСБУ: true,
      Состояние: posted ? "Выполнено" : "НеВыполнено",
      Ошибки: [],
    },
  ];
  const f = fake1C({
    store,
    writable: true,
    entities: {
      [CLOSING]: {
        properties: [
          ...Object.keys(store[CLOSING]![0]!).map((name) => ({ name })),
          { name: "Ошибки", type: `Collection(StandardODATA.${CLOSING}_Ошибки_RowType)` },
        ],
      },
    },
  });
  const operations = new MemoryOperationStore();
  const call = (path: string) =>
    dispatch(
      { conn: f.conn, channel: "http", confirm: { configured: true, authorized: true }, operations },
      { method: "POST", path },
    );
  const row = store[CLOSING]![0]!;
  /** Второе сохранение, которое 1С делает внутри того же проведения. */
  function second(change: Record<string, unknown>, lost = false) {
    const request = vi.mocked(f.conn.client.request);
    const send = request.getMockImplementation()!;
    request.mockImplementation(async (...args) => {
      const out = await send(...args);
      if (args[1] !== "POST" || !/\/(Post|Unpost)/.test(String(args[0]))) return out;
      const bytes = Buffer.from(String(row.DataVersion), "base64");
      bytes.writeBigUInt64BE(bytes.readBigUInt64BE() + 1n);
      Object.assign(row, change, { DataVersion: bytes.toString("base64") });
      if (lost) throw new ODataError({ kind: "timeout", message: "read timed out" });
      return out;
    });
  }
  return { call, row, second };
}

const errors = [{ LineNumber: "1", Описание: "Ошибка переоценки валютных счетов.", Комментарий: false }];
const run = async (s: ReturnType<typeof setup>, action: "post" | "unpost") => {
  const preview = body(await s.call(`/v1/documents/month-closing/${REF}/actions/${action}`));
  return body(await s.call(`/v1/operations/${preview.operationId}/confirm`));
};

it.each([
  ["post", { Состояние: "ВыполненоСошибками", Ошибки: errors }, false],
  ["post", { Состояние: "Выполнено" }, false],
  ["post", { Состояние: "Выполнено" }, true],
  ["unpost", { Состояние: "НеВыполнено", Ошибки: [] }, false],
] as const)("%s: итог расчёта %o — не чужая правка (ответ потерян: %s)", async (action, change, lost) => {
  const s = setup(action === "unpost");
  s.second(change, lost);
  expect(await run(s, action)).toMatchObject({ outcome: "applied", posted: action === "post" });
  expect(s.row).toMatchObject({ Posted: action === "post", ...change });
});

it("другой реквизит, изменившийся вместе с итогом, остаётся конфликтом", async () => {
  const s = setup(false);
  s.second({ Состояние: "Выполнено", АмортизацияОСБУ: false });
  const done = body(
    await s.call(
      `/v1/operations/${body(await s.call(`/v1/documents/month-closing/${REF}/actions/post`)).operationId}/confirm`,
    ),
  );
  expect(done.status).toBe("applied_with_conflict");
  expect(JSON.stringify(done)).toContain("АмортизацияОСБУ");
});

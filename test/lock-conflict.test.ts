import { afterEach, describe, expect, it, vi } from "vitest";
import { ODataClient } from "../src/odata/client.js";
import { isLockConflict, ODataError } from "../src/odata/errors.js";
import { trackWritten, writtenObjects } from "../src/odata/written.js";

/** Платежи выписки проводятся по четыре: 1С может откатить один из них из-за блокировки соседнего. */
const REF = "00000000-0000-4000-8000-0000000000c1";
const POST = `Document_ПлатежноеПоручениеИсходящее(guid'${REF}')/Post`;
const LOCK =
  "Конфликт блокировок при выполнении транзакции: Превышено максимальное время ожидания предоставления блокировки";
const refusal = (value: string, status = 500) =>
  new Response(JSON.stringify({ "odata.error": { code: "-1", message: { lang: "ru", value } } }), { status });

function client(replies: Array<() => Response>) {
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    sent.push(`${init?.method} ${decodeURIComponent(String(url)).split("/").pop()}`);
    return (replies.length > 1 ? replies.shift()! : replies[0]!)();
  });
  const conn = { name: "x", baseUrl: "https://example.test/", username: "u", password: "p", writable: true };
  const behavior = { timeoutMs: 5000, retries: 2, readOnly: false };
  return {
    sent,
    odata: new ODataClient(
      conn as never,
      behavior as never,
      async () => {},
      async () => undefined as never,
    ),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function settled<T>(work: Promise<T>): Promise<T | ODataError> {
  const outcome = work.catch((e: ODataError) => e);
  await vi.advanceTimersByTimeAsync(60_000);
  return outcome;
}

describe("конфликт блокировок 1С", () => {
  it("откатанное проведение отправляется снова и учитывается один раз", async () => {
    vi.useFakeTimers();
    const { odata, sent } = client([() => refusal(LOCK), () => new Response("", { status: 200 })]);
    const seen = await settled(
      trackWritten(async () => {
        await odata.request(POST, "POST");
        return writtenObjects();
      }),
    );
    expect(sent).toHaveLength(2);
    expect(seen).toMatchObject([{ ref: REF, ops: ["post"] }]);
  });

  it("сырой ответ проведения — то же правило; не больше двух повторов", async () => {
    vi.useFakeTimers();
    const { odata, sent } = client([() => refusal(LOCK)]);
    expect(await settled(odata.actionRaw(POST))).toBeInstanceOf(ODataError);
    expect(sent).toHaveLength(3);
  });

  it.each([
    ["обычный отказ 1С", () => refusal("Не заполнен счёт учёта")],
    [
      "документ открыт у пользователя",
      () => refusal("Не удалось заблокировать запись. Документ редактируется"),
    ],
    ["ответа не было", () => new Response("", { status: 504 })],
  ])("%s: запись второй раз не отправляется", async (_name, reply) => {
    vi.useFakeTimers();
    const { odata, sent } = client([reply]);
    expect(await settled(odata.request(POST, "POST"))).toBeInstanceOf(ODataError);
    expect(sent).toHaveLength(1);
  });

  it("узнаёт тексты платформы", () => {
    const error = (message: string) => new ODataError({ kind: "server", status: 500, message });
    expect(isLockConflict(error("Операция не может быть выполнена из-за взаимоблокировки"))).toBe(true);
    expect(isLockConflict(error("Неизвестная ошибка"))).toBe(false);
  });
});

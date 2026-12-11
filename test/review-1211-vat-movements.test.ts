import { expect, it } from "vitest";
import { getDocumentMovements } from "../src/odata/movements.js";
import type { Connection } from "../src/context.js";

it("сверка видит исчезновение 16 000 на второй серверной странице либо помечает выборку незавершённой", async () => {
  const register = "AccumulationRegister_НДСКВозмещению_RecordType";
  const ref = "00000000-0000-4000-8000-000000000474";
  const first = { LineNumber: 1, СуммаНДС: 3200 };
  let before = true;
  const conn = {
    getMetadata: async () => ({
      entities: new Map([
        [
          register,
          {
            entitySet: register,
            properties: [{ name: "Recorder" }],
          },
        ],
      ]),
    }),
    client: {
      getCollection: async (path: string) => {
        if (decodeURIComponent(path).includes("skiptoken=") || /\$skip=1/.test(decodeURIComponent(path))) {
          return { value: before ? [{ LineNumber: 2, СуммаНДС: 16000 }] : [] };
        }
        return before ? { value: [first], "odata.nextLink": register + "?$skiptoken=1" } : { value: [first] };
      },
    },
  } as unknown as Connection;
  const read = () => getDocumentMovements(conn, "Document_СчетФактураПолученный", ref, { limit: 200 });
  const old = await read();
  before = false;
  const current = await read();
  expect(
    old.withRecords[0]!.truncated ||
      old.errors.length > 0 ||
      JSON.stringify(old.withRecords) !== JSON.stringify(current.withRecords),
  ).toBe(true);
});

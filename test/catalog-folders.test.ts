import { describe, expect, it } from "vitest";
import type { Connection } from "../src/context.js";
import { IncompleteDuplicateCheck } from "../src/odata/pagination.js";
import { checkCatalogNames } from "../src/odata/catalog-names.js";

/**
 * Папки номенклатуры с null в НаименованиеПолное/Услуга (для папок это норма)
 * не должны блокировать проверку дублей, когда вызывающий явно исключил папки.
 * Все данные синтетические, сети нет: клиент 1С подменён заглушкой.
 */

const NAME = "Консультация по налогам";
const K1 = "11111111-1111-4111-8111-111111111111";
const K2 = "22222222-2222-4222-8222-222222222222";
const F1 = "33333333-3333-4333-8333-333333333333";
const F2 = "44444444-4444-4333-8444-444444444444";

type Row = Record<string, unknown>;

const SERVICE_BY_DESCRIPTION: Row = {
  Ref_Key: K1,
  Code: "00000000001",
  Description: NAME,
  НаименованиеПолное: NAME,
  Услуга: true,
  IsFolder: false,
};

const SERVICE_BY_FULLNAME: Row = {
  Ref_Key: K2,
  Code: "00000000002",
  Description: "Краткое название",
  НаименованиеПолное: NAME,
  Услуга: true,
  IsFolder: false,
};

const folder = (Ref_Key: string, Description: string): Row => ({
  Ref_Key,
  Code: "00000000003",
  Description,
  НаименованиеПолное: null,
  Услуга: null,
  IsFolder: true,
});

/** Заглушка клиента: на проекцию Ref_Key отдаёт первую выборку, иначе — расширенную. */
function stubConn(firstKeys: string[], secondRows: Row[]) {
  const getCollection = async (path: string) => {
    const query = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
    const select = (new URLSearchParams(query).get("$select") ?? "").split(",").filter(Boolean);
    if (select.length === 1 && select[0] === "Ref_Key")
      return { value: firstKeys.map((Ref_Key) => ({ Ref_Key })) };
    return { value: secondRows };
  };
  return {
    behavior: { pageSize: 100 },
    client: { getCollection },
  } as unknown as Connection;
}

const quickInvoiceOpts = {
  fullName: true,
  select: [
    "Ref_Key",
    "Code",
    "Description",
    "НаименованиеПолное",
    "Услуга",
    "БазоваяЕдиницаИзмерения_Key",
    "IsFolder",
  ],
  accept: (r: Row) => r["IsFolder"] !== true,
};

describe("catalog-names: подтверждённые папки при явном исключении", () => {
  it("две папки с null-полями не блокируют поиск, обе формы имени находятся", async () => {
    const conn = stubConn(
      [K1, K2, F1, F2],
      [SERVICE_BY_DESCRIPTION, SERVICE_BY_FULLNAME, folder(F1, NAME), folder(F2, NAME + " архив")],
    );
    const { matches, similar } = await checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
      ...quickInvoiceOpts,
      ignoreFolders: true,
    });
    expect(matches.map((r) => String(r["Ref_Key"])).sort()).toEqual([K1, K2].sort());
    // Папка по тому же имени — не товар и не услуга: её нет ни в точных, ни в похожих.
    expect(similar).toEqual([]);
    expect([...matches, ...similar].some((r) => r["IsFolder"] === true)).toBe(false);
  });

  it("без opt-in те же папки по-прежнему блокируют проверку", async () => {
    const conn = stubConn(
      [K1, F1, F2],
      [SERVICE_BY_DESCRIPTION, folder(F1, NAME), folder(F2, NAME + " архив")],
    );
    await expect(
      checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
        ...quickInvoiceOpts,
      }),
    ).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });

  it("обычная строка с null в обязательном поле не принимается даже с opt-in", async () => {
    const broken: Row = {
      Ref_Key: K1,
      Code: "00000000001",
      Description: NAME,
      НаименованиеПолное: null,
      Услуга: true,
      IsFolder: false,
    };
    const conn = stubConn([K1], [broken]);
    await expect(
      checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
        ...quickInvoiceOpts,
        ignoreFolders: true,
      }),
    ).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });

  it("папка без Ref_Key не пропускается молча", async () => {
    const noKey: Row = {
      Description: NAME,
      НаименованиеПолное: null,
      Услуга: null,
      IsFolder: true,
    };
    const conn = stubConn([K1], [SERVICE_BY_DESCRIPTION, noKey]);
    await expect(
      checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
        ...quickInvoiceOpts,
        ignoreFolders: true,
      }),
    ).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });

  it("потерянный Ref_Key между выборками — ошибка, а не молчаливый пропуск", async () => {
    const conn = stubConn([K1, K2], [SERVICE_BY_DESCRIPTION]);
    await expect(
      checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
        ...quickInvoiceOpts,
        ignoreFolders: true,
      }),
    ).rejects.toThrow(/изменились/);
  });

  it("строка расширенной выборки без Ref_Key — неполная проверка", async () => {
    const noKey: Row = {
      Description: NAME,
      НаименованиеПолное: NAME,
      Услуга: true,
      IsFolder: false,
    };
    const conn = stubConn([K1], [SERVICE_BY_DESCRIPTION, noKey]);
    await expect(
      checkCatalogNames(conn, "Catalog_Номенклатура", [NAME], {
        ...quickInvoiceOpts,
        ignoreFolders: true,
      }),
    ).rejects.toBeInstanceOf(IncompleteDuplicateCheck);
  });
});

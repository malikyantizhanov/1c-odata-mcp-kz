import { describe, expect, it } from "vitest";
import { accountChartTarget } from "../src/tools/preview-view.js";
import { readableResult } from "../src/tools/readable-result.js";
import { baseStore, fake1C, id } from "./support/fake-1c.js";

/**
 * Подписи счетов НУ в читаемом ответе (синтетика, без реальных данных).
 * Регрессия предпросмотра quick_sale: при урезанном $metadata без навигаций строк
 * ссылка СчетДоходовНУ_Key уходила в ChartOfAccounts_Типовой, подпись не находилась
 * и пропадала из references. Резерв теперь делит БУ/НУ, метаданные первичны.
 */

const ACC_BU = id(900);
const ACC_NU = id(901);

function chartStore() {
  const store = baseStore();
  store["ChartOfAccounts_Типовой"] = [{ Ref_Key: ACC_BU, Code: "6010", Description: "Доходы БУ" }];
  store["ChartOfAccounts_Налоговый"] = [{ Ref_Key: ACC_NU, Code: "6010Н", Description: "Доходы НУ" }];
  return store;
}

describe("accountChartTarget — резерв плана счетов при отсутствии навигации", () => {
  it("НУ-счета — в «Налоговый», остальные счета — в «Типовой»", () => {
    expect(accountChartTarget("СчетДоходовНУ")).toBe("ChartOfAccounts_Налоговый");
    expect(accountChartTarget("СчетРасходовНУ")).toBe("ChartOfAccounts_Налоговый");
    expect(accountChartTarget("СчетЗатратНУ")).toBe("ChartOfAccounts_Налоговый");
    expect(accountChartTarget("СчетУчетаНУ")).toBe("ChartOfAccounts_Налоговый");
    expect(accountChartTarget("СчетСписанияСебестоимостиНУ")).toBe("ChartOfAccounts_Налоговый");
    expect(accountChartTarget("СчетДоходовБУ")).toBe("ChartOfAccounts_Типовой");
    expect(accountChartTarget("СчетУчета")).toBe("ChartOfAccounts_Типовой");
    expect(accountChartTarget("СчетКасса")).toBe("ChartOfAccounts_Типовой");
    expect(accountChartTarget("СчетСписанияСебестоимостиБУ")).toBe("ChartOfAccounts_Типовой");
  });

  it("не счета и не гадаемая аналитика — без резерва", () => {
    // Субконто может указывать на любой справочник — тип даёт только *_Type или метаданные.
    expect(accountChartTarget("СубконтоДоходовНУ2")).toBeUndefined();
    expect(accountChartTarget("СубконтоДоходовБУ2")).toBeUndefined();
    expect(accountChartTarget("Номенклатура")).toBeUndefined();
    expect(accountChartTarget("СчетОрганизации")).toBeUndefined();
    expect(accountChartTarget("Контрагент")).toBeUndefined();
  });
});

describe("readableResult — подписи БУ и НУ из своих планов счетов", () => {
  it("СчетДоходовНУ разрешается в «Налоговом», без лишних запросов на строку", async () => {
    const f = fake1C({ store: chartStore() });
    const { view } = await readableResult(f.conn, "Т", {
      payload: { Услуги: [{ СчетДоходовБУ_Key: ACC_BU, СчетДоходовНУ_Key: ACC_NU }] },
    });
    const row = (view as { payload: { services: Array<Record<string, { guid: string; name?: string }>> } })
      .payload.services[0]!;
    expect(row["СчетДоходовБУ"]).toMatchObject({ guid: ACC_BU, name: "6010 Доходы БУ" });
    // До исправления подпись НУ искалась в «Типовом», не находилась и пропадала из ответа.
    expect(row["СчетДоходовНУ"]).toMatchObject({ guid: ACC_NU, name: "6010Н Доходы НУ" });
  });
});

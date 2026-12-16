import { describe, expect, it } from "vitest";
import {
  ARU_PATH,
  guardBase,
  guardCreateBody,
  guardObject,
  isDocument16,
  SCENARIOS,
} from "../src/scripts/live-rest.js";

/**
 * Защиты стенда живых проверок REST (PLAN2 PR 1, DECISIONS2 #11): только база Aru Market, только объекты ZZ-TEST,
 * документ № 16 — никогда. Сам стенд пишет в 1С и в CI не запускается; здесь — его правила.
 */
describe("стенд live-rest: защиты", () => {
  it("пишет только в базу Aru Market (по пути публикации)", () => {
    expect(guardBase(`https://1cfresh.kz${ARU_PATH}/odata/standard.odata/`)).toBeUndefined();
    expect(guardBase("https://1cfresh.kz/a/ea20/999999/odata/standard.odata/")).toMatch(
      /только в тестовую базу/,
    );
    expect(guardBase(`https://evil.example/?x=${ARU_PATH}`)).toMatch(/только в тестовую базу/);
    expect(guardBase("не адрес")).toMatch(/не разбирается/);
  });

  it("создаёт только объекты с ZZ-TEST в комментарии или наименовании", () => {
    expect(guardCreateBody({ comment: "ZZ-TEST live-rest" })).toBeUndefined();
    expect(guardCreateBody({ name: "ZZ-TEST контрагент" })).toBeUndefined();
    expect(guardCreateBody({ comment: "боевой документ" })).toMatch(/ZZ-TEST/);
    expect(guardCreateBody({})).toMatch(/ZZ-TEST/);
  });

  it("правит только ZZ-TEST и никогда — документ № 16", () => {
    expect(guardObject({ number: "0000-000017", comment: "ZZ-TEST x" })).toBeUndefined();
    expect(guardObject({ name: "ZZ-TEST контрагент" })).toBeUndefined();
    expect(guardObject({ attributes: { Комментарий: "ZZ-TEST" } })).toBeUndefined();
    expect(guardObject({ number: "0000-000017", comment: "чужой" })).toMatch(/нет «ZZ-TEST»/);
    expect(guardObject({ number: "0000-000016", comment: "ZZ-TEST" })).toMatch(/№ 16/);
    expect(guardObject({ number: "16", comment: "ZZ-TEST" })).toMatch(/№ 16/);
    expect(guardObject(undefined)).toMatch(/не прочитан/);
    expect(isDocument16(" 00016 ")).toBe(true);
    expect(isDocument16("161")).toBe(false);
  });

  it("сценарии размечены по PR плана; импорт модуля ничего не запускает", () => {
    expect(SCENARIOS.map((s) => s.pr)).toContain("PR 1");
  });
});

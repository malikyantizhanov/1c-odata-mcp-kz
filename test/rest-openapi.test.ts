/* eslint-disable @typescript-eslint/no-explicit-any -- обход произвольного JSON документа OpenAPI */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import { buildOpenApi } from "../src/rest/openapi.js";
import { RESOURCES, resourcePath, type ResourceDef } from "../src/core/registry/index.js";

/**
 * OpenAPI 3.1 (план §10, DECISIONS #8): документ строится из реестра, docs/openapi.json совпадает с ним (иначе —
 * `npm run openapi`), структура валидна (ссылки, параметры пути, уникальные operationId, схемы — JSON Schema
 * 2020-12), каждый ресурс первой волны и каждый фильтр реестра описаны.
 */

type Json = Record<string, any>;
const doc = buildOpenApi() as Json;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

function resolvePointer(root: Json, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  return pointer
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce<unknown>(
      (node, key) => (node && typeof node === "object" ? (node as Json)[key] : undefined),
      root,
    );
}

function collectRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectRefs(n, out));
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") out.push(v);
      else collectRefs(v, out);
    }
  return out;
}

const deref = (p: Json): Json => (p.$ref ? (resolvePointer(doc, p.$ref) as Json) : p);

describe("OpenAPI 3.1 из реестра", () => {
  it("docs/openapi.json совпадает с реестром (иначе — npm run openapi)", () => {
    const file = JSON.parse(readFileSync("docs/openapi.json", "utf8"));
    expect(file).toEqual(JSON.parse(JSON.stringify(doc)));
  });

  it("структура OpenAPI 3.1: версия, info, paths, components; все $ref разрешаются", () => {
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info).toMatchObject({ title: expect.any(String), version: expect.any(String) });
    expect(Object.keys(doc.paths).length).toBeGreaterThan(100);
    const refs = [...new Set(collectRefs(doc))];
    expect(refs.filter((r) => resolvePointer(doc, r) === undefined)).toEqual([]);
    for (const path of Object.keys(doc.paths)) expect(path.startsWith("/v1"), path).toBe(true);
  });

  it("операции: уникальные operationId, ответы, параметры пути объявлены, параметры не повторяются", () => {
    const ids = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths as Record<string, Json>)) {
      const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
      for (const method of Object.keys(item)) {
        expect(METHODS, `${path} ${method}`).toContain(method);
        const op = item[method] as Json;
        expect(typeof op.operationId).toBe("string");
        expect(ids.has(op.operationId), op.operationId).toBe(false);
        ids.add(op.operationId);
        expect(Object.keys(op.responses ?? {}).length, `${method} ${path}`).toBeGreaterThan(0);
        const params = ((op.parameters ?? []) as Json[]).map(deref);
        for (const p of params) {
          expect(["query", "header", "path", "cookie"], `${path} ${p.name}`).toContain(p.in);
          expect(p.schema, `${path} ${p.name}`).toBeDefined();
          if (p.in === "path") expect(p.required, `${path} ${p.name}`).toBe(true);
        }
        const keys = params.map((p) => `${p.in}:${p.name}`);
        expect(new Set(keys).size, `${method} ${path}: ${keys.join(",")}`).toBe(keys.length);
        const pathParams = params.filter((p) => p.in === "path").map((p) => p.name);
        expect(pathParams.sort(), `${method} ${path}`).toEqual([...templated].sort());
      }
    }
  });

  it("схемы компонентов и параметров — корректная JSON Schema 2020-12", () => {
    const ajv = new Ajv2020({ strict: false });
    // Ссылки #/components/schemas/… разрешаются внутри того же корня — как в документе OpenAPI.
    const compile = (name: string) =>
      ajv.compile({ $ref: `#/components/schemas/${name}`, components: { schemas: doc.components.schemas } });
    for (const name of Object.keys(doc.components.schemas as Json))
      expect(() => compile(name), name).not.toThrow();
    for (const [name, p] of Object.entries(doc.components.parameters as Json))
      expect(() => ajv.compile((p as Json).schema), name).not.toThrow();
    // Конверт списка из контракта принимает настоящий ответ и отклоняет ответ без data.
    const list = compile("ListEnvelope");
    const sample = {
      totals: {
        count: 1,
        byCurrency: [{ currency: { id: "x", name: "KZT" }, amount: 10, count: 1 }],
        complete: true,
      },
      page: { limit: 50, hasMore: false, complete: true },
      appliedFilters: {},
      warnings: [{ code: "autocorrected", from: "counterpartyRef", to: "counterparty" }],
      data: [
        { id: "x", counterparty: { id: "y", name: "ТОО", type: "catalogs/counterparties" }, contract: null },
      ],
    };
    expect(list(sample), JSON.stringify(list.errors)).toBe(true);
    expect(list({ ...sample, data: undefined })).toBe(false);
  });

  it("каждый ресурс первой волны есть в контракте с фильтрами реестра; вторая волна — нет", () => {
    const missing: string[] = [];
    const paramNames = (op: Json) => ((op.parameters ?? []) as Json[]).map(deref).map((p) => p.name);
    const covered = (r: ResourceDef) => {
      if (r.kind === "workflow" || r.kind === "operation") return true; // запись — этап 4
      const op = doc.paths[resourcePath(r)]?.get ?? doc.paths[`${resourcePath(r)}/{id}`]?.get;
      if (!op) return false;
      if (r.kind === "accounting-entries") return true;
      const names = paramNames(op);
      return r.methods.includes("list") || r.kind === "report" || r.kind === "system"
        ? r.filters.every((f) => names.includes(f.name))
        : true;
    };
    for (const r of RESOURCES) if (r.wave === 1 && !covered(r)) missing.push(r.name);
    expect(missing).toEqual([]);
    for (const r of RESOURCES.filter((x) => x.wave === 2))
      expect(doc.paths[resourcePath(r)], r.name).toBeUndefined();
  });

  it("отчёты — только GET (405 описан), confirm — с токеном бэкенда", () => {
    expect(Object.keys(doc.paths["/v1/reports/debtors"])).toEqual(["get"]);
    expect(doc.paths["/v1/reports/debtors"].get.responses["405"]).toBeDefined();
    const confirm = doc.paths["/v1/operations/{operationId}/confirm"].post;
    expect(confirm.parameters.map((p: Json) => p.name)).toContain("X-Confirm-Token");
    expect(Object.keys(confirm.responses)).toContain("403");
  });
});

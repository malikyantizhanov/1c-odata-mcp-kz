/**
 * Пишет docs/openapi.json — контракт REST /v1 (OpenAPI 3.1), сгенерированный из реестра ресурсов (план §10).
 * Запуск: npm run openapi. Тест test/rest-openapi.test.ts падает, если файл разошёлся с реестром.
 */
import { writeFileSync } from "node:fs";
import { buildOpenApi } from "../rest/openapi.js";

const doc = buildOpenApi();
writeFileSync("docs/openapi.json", `${JSON.stringify(doc, null, 2)}\n`);
process.stdout.write(`docs/openapi.json: ${Object.keys(doc.paths as object).length} путей\n`);

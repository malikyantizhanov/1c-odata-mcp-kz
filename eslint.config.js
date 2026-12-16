import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    // read.document.prepare_document только читает: ядру подготовки запрещены пути записи (третий слой гарантии,
    // вместе с read-only-scope и тестом «ничего не записано»).
    files: ["src/core/prepare/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/tools/write.js"],
              importNames: ["createOrPreview", "patchOrPreview", "patchLinesOrPreview"],
              message: "prepare только читает: запись — инструментами write.*.",
            },
            {
              group: ["**/tools/quick-invoice.js"],
              importNames: ["quickInvoice"],
              message: "prepare только читает: счёт создаёт write.sales.quick_invoice.",
            },
            {
              group: ["**/odata/write-operation-context.js"],
              importNames: ["withWriteOperation"],
              message: "prepare не открывает операцию записи.",
            },
            {
              group: ["**/core/engine.js", "../engine.js"],
              importNames: ["executePlan", "prepareCreate"],
              message: "prepare не готовит и не выполняет операции REST.",
            },
          ],
        },
      ],
    },
  },
);

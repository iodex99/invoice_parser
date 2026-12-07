import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // The tests/db files share one database and each empties the tables it uses: run files one at a time then.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
});

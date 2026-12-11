import { defineConfig } from "vite";

export default defineConfig({
  build: {
    sourcemap: true,
    rolldownOptions: {
      external: [/^@hfrancisla\//, "ws"],
    },
  },
});

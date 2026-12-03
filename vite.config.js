import { defineConfig } from "vite";

export default defineConfig({
  // Relative base: the build works from any path, e.g. a GitHub Pages project page
  // (https://<user>.github.io/<repo>/). Data are fetched relative to import.meta.env.BASE_URL.
  base: "./",
  // The tile worker imports world.js (Three.js, GLTFLoader), so it must be an ES module worker.
  worker: { format: "es" },
});

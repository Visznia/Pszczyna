import { defineConfig } from "vite";

export default defineConfig({
  // The tile worker imports world.js (Three.js, GLTFLoader), so it must be an ES module worker.
  worker: { format: "es" },
});

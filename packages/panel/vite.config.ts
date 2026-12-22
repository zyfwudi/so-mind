import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Frontend-only panel. Talks to the agent's HTTP entry via the /api proxy —
// currently `so-mind-playground` (packages/agent/src/playground), which binds
// 127.0.0.1:8787 and serves /api/*.
// SO_MIND_API / SO_MIND_PANEL_PORT let a second instance run beside the default
// one (the API only accepts browser origins it was started with via `--origin`).
export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.SO_MIND_PANEL_PORT ?? process.env.SO_MEMORY_PANEL_PORT) || 5173,
    proxy: {
      // Task and scheduling line: its own service (packages/scheduler), not the memory agent.
      '/sched': {
        target: process.env.SO_SCHED_API || 'http://127.0.0.1:8790',
        changeOrigin: true,
      },
      '/api': {
        target: (process.env.SO_MIND_API ?? process.env.SO_MEMORY_API) || 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
});

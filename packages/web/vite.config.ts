import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * `pnpm dev` here + `pnpm host` at the root: the dev server proxies API calls to the local hub.
 * HUB_URL points it at another hub instead (e.g. a test deployment, to review UI changes against
 * real rooms); HUB_READONLY=1 then refuses every non-GET request so the preview cannot change it.
 */
const target = process.env.HUB_URL ?? 'http://127.0.0.1:7420';
const readOnly = process.env.HUB_READONLY === '1';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        target,
        changeOrigin: target !== 'http://127.0.0.1:7420',
        bypass: readOnly
          ? (req, res) => {
              if (req.method === 'GET' || req.method === 'HEAD') return undefined;
              res!.statusCode = 403;
              res!.setHeader('content-type', 'application/json');
              res!.end(
                JSON.stringify({
                  error: 'FORBIDDEN',
                  message: '本地预览为只读模式，不会修改远端 Hub',
                }),
              );
              return false;
            }
          : undefined,
      },
    },
  },
});

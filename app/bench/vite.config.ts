// The production build of the benchmark page (what Vercel serves is a production build too): `vite build -c bench/vite.config.ts`,
// then `vite preview -c bench/vite.config.ts` (port 5181, cross-origin isolated).
import { mergeConfig } from 'vite'
import base from '../vite.config'

export default mergeConfig(base, {
  root: new URL('..', import.meta.url).pathname,
  build: { outDir: 'dist-bench', emptyOutDir: true, rollupOptions: { input: 'bench/index.html' } },
  preview: { port: 5181 },
})

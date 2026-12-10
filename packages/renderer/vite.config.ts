import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// 组件规范页（design/index.html）只在开发服务器里打开。不带斜杠的 /design 会被单页回退成主应用，
// 这里统一跳到 /design/，只留一个入口。
function designPageRedirect(): Plugin {
  return {
    name: 'design-page-redirect',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const [path, query] = (req.url ?? '').split('?');
        if (path !== '/design') return next();
        res.statusCode = 302;
        res.setHeader('Location', query ? `/design/?${query}` : '/design/');
        res.end();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), designPageRedirect()],
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/,
              priority: 25,
            },
            {
              name: 'vendor-xterm',
              test: /[\\/]node_modules[\\/]@xterm[\\/]/,
              priority: 20,
            },
            {
              name: 'vendor-icons',
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              priority: 15,
            },
            {
              name: 'feature-i18n',
              test: /[\\/]packages[\\/]renderer[\\/]src[\\/]i18n[\\/]/,
              priority: 12,
            },
            {
              name: 'feature-board',
              test: /[\\/]packages[\\/]renderer[\\/]src[\\/]components[\\/]board[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});

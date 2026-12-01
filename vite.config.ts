import { appendFileSync, mkdirSync } from 'node:fs';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: { host: true },
  build: { target: 'es2022' },
  worker: { format: 'es' },
  plugins: [
    {
      // 開発用: ?bench=1 の結果を受け取って .bench/results.jsonl に書く（スマホで測った値を Mac で読む。#39）
      name: 'bench-sink',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use('/__bench', (req, res) => {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            mkdirSync('.bench', { recursive: true });
            appendFileSync('.bench/results.jsonl', body.trim() + '\n');
            res.end('ok');
          });
        });
      },
    },
  ],
});

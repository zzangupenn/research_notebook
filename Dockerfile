FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY index.html vite.config.mjs ./
COPY public ./public
COPY app/client ./app/client
COPY app/appearance.mjs ./app/appearance.mjs
COPY app/note-order.mjs ./app/note-order.mjs
COPY app/dashboard.mjs ./app/dashboard.mjs
COPY app/codex-usage.mjs ./app/codex-usage.mjs
COPY app/entry-categories.mjs ./app/entry-categories.mjs
COPY app/todos.mjs app/conferences.mjs app/reviews.mjs app/experiment-journal.mjs ./app/
COPY app/project-colors.mjs app/sync-status.mjs app/resources.mjs app/attachments.mjs app/file-archive-status.mjs ./app/
RUN pnpm build && pnpm prune --prod

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils chromium fonts-liberation && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4177
ENV NOTEBOOK_PDF_BROWSER=/usr/bin/chromium NOTEBOOK_PDF_NO_SANDBOX=1
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node app/server ./app/server
COPY --chown=node:node app/appearance.mjs ./app/appearance.mjs
COPY --chown=node:node app/note-order.mjs ./app/note-order.mjs
COPY --chown=node:node app/dashboard.mjs ./app/dashboard.mjs
COPY --chown=node:node app/codex-usage.mjs ./app/codex-usage.mjs
COPY --chown=node:node app/entry-categories.mjs ./app/entry-categories.mjs
COPY --chown=node:node app/todos.mjs app/conferences.mjs app/reviews.mjs app/experiment-journal.mjs ./app/
COPY --chown=node:node app/project-colors.mjs app/sync-status.mjs app/resources.mjs app/attachments.mjs app/file-archive-status.mjs ./app/
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node package.json ./
USER node
EXPOSE 4177
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:4177/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "app/server/index.mjs"]

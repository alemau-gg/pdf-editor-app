FROM node:22-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
RUN npm install -g pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod && npm uninstall -g pnpm
COPY --from=build /app/dist ./dist
COPY main.ts server.ts tsconfig.json ./
COPY src ./src
COPY fonts ./fonts
EXPOSE 8080
USER node
CMD ["node_modules/.bin/tsx", "main.ts"]

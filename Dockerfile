FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV PORT=3000 DB_PATH=/tmp/tomato.db
EXPOSE 3000
CMD ["node", "src/server.js"]

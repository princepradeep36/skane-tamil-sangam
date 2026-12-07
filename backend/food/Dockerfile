FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
# npm ci installs exactly what package-lock.json lists (faster, repeatable); the cache is dropped to keep the image small.
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
EXPOSE 3000
CMD ["node","server.js"]

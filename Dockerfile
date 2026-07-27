# Imagen para la demo del sistema de señalización (Node + Express + Socket.io).
# App Node simple; se dockeriza para correr de forma reproducible (Render con Docker,
# igual que el POS). El servidor escucha en process.env.PORT (Render lo define).
FROM node:20-alpine

WORKDIR /app

# Solo dependencias de producción, con la capa cacheada por package*.json.
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Código de la app (uploads/node_modules quedan fuera vía .dockerignore).
COPY --chown=node:node . .

# uploads/ no viaja en la imagen y /app pertenece a root (lo crea WORKDIR), asi que el
# usuario 'node' no podria crearla en tiempo de ejecucion: EACCES y el proceso muere al
# arrancar. Se crean aqui, con el dueño correcto, antes de bajar de privilegios.
RUN mkdir -p uploads/screen1 uploads/screen2 uploads/screen3 \
    && chown -R node:node /app

USER node
EXPOSE 3000
CMD ["node", "server.js"]

FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/ssl/selfsigned.crt /etc/nginx/ssl/selfsigned.crt
COPY deploy/ssl/selfsigned.key /etc/nginx/ssl/selfsigned.key
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80

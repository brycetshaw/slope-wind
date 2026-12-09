FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json tsconfig.node.json ./
COPY skill ./skill
COPY src ./src
COPY public ./public
# type errors or failing tests fail the image build
RUN npm run typecheck && npm test
RUN npm run build
# Cloudflare gives static files a 4 h browser cache whatever nginx says, so the course's script and
# fonts get content-hashed URLs: a changed file is a new URL, and the (uncached) page points to it.
RUN cd dist/how && for f in course.js fonts/fonts.css; do \
      h=$(md5sum "$f" | cut -c1-10); sed -i "s#/how/$f\"#/how/$f?v=$h\"#" index.html; done && \
    grep -q 'course.js?v=' index.html && grep -q 'fonts.css?v=' index.html

FROM nginx:1.29-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY headers.conf /etc/nginx/snippets/headers.conf
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 80

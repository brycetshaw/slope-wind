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

FROM nginx:1.29-alpine AS site
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY headers.conf /etc/nginx/snippets/headers.conf
COPY --from=build /src/dist /usr/share/nginx/html

# Starts this nginx and fails the build unless it compresses for a request that came through a proxy, one with a Via
# header (nginx's default is to compress nothing for those). A side stage: its test data is not in the image.
FROM site AS check
RUN <<'EOF'
set -eu
# stand-ins for ingest output: a file and its .gz twin, as ingest's store.write_bin leaves them
mkdir -p /data/wind
for f in /data/stations.json /data/wind/tile.bin; do
  seq 1 500 > "$f"
  gzip -c "$f" > "$f.gz"
done
nginx

fail() { echo "FAIL $1: $2"; cat /tmp/head; exit 1; }
get() { curl -sS -o /tmp/body -D /tmp/head -w '%{http_code}' -H 'Via: 1.1 proxy' "$@"; }
check() {  # $1: URL path, $2: the file it serves
  url="http://127.0.0.1$1"
  [ "$(get -H 'Accept-Encoding: gzip' "$url")" = 200 ] || fail "$1" "not 200"
  grep -qi '^content-encoding: gzip' /tmp/head || fail "$1" "not compressed for a proxied request"
  grep -qi '^vary: accept-encoding' /tmp/head || fail "$1" "no Vary: Accept-Encoding"
  gunzip -c /tmp/body | cmp - "$2" || fail "$1" "wrong content"
  sent=$(wc -c < /tmp/body)
  etag=$(tr -d '\r' < /tmp/head | awk 'tolower($1) == "etag:" {print $2}')
  [ -n "$etag" ] || fail "$1" "no ETag"
  [ "$(get -H 'Accept-Encoding: gzip' -H "If-None-Match: $etag" "$url")" = 304 ] || fail "$1" "no 304 for its ETag"
  [ "$(get "$url")" = 200 ] || fail "$1" "not 200 without gzip support"
  ! grep -qi '^content-encoding:' /tmp/head || fail "$1" "compressed for a client that did not ask"
  cmp /tmp/body "$2" || fail "$1" "wrong content without gzip support"
  echo "ok $1: $sent of $(wc -c < "$2") bytes as gzip, 304 on revalidation, plain without gzip support"
}
html=/usr/share/nginx/html
js=$(cd "$html" && ls assets/*.js | head -n 1)
check /data/stations.json /data/stations.json
check /data/wind/tile.bin /data/wind/tile.bin
check "/$js" "$html/$js"
check / "$html/index.html"

# A 500-character pin description is up to 6 KB of JSON when escaped. No pins service runs here, so only the
# refusal for size is looked at.
post() { head -c "$1" /dev/zero | curl -s -o /dev/null -w '%{http_code}' --max-time 5 --data-binary @- http://127.0.0.1/api/pins || true; }
big=$(post 9000); desc=$(post 6000)
[ "$big" = 413 ] && [ "$desc" != 413 ] || { echo "FAIL /api/pins body limit: 9000 bytes $big, 6000 bytes $desc"; exit 1; }
echo "ok /api/pins: 6000 bytes not refused for size, 9000 bytes refused"
EOF

FROM site
# The same file, taken from the check stage: a stage nothing depends on is not built.
COPY --from=check /etc/nginx/conf.d/default.conf /etc/nginx/conf.d/default.conf
EXPOSE 80

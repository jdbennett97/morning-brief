#!/bin/sh
# Netlify's ignore command (netlify.toml): exit 0 skips the build, 1 builds. A production deploy
# costs credits, so it builds only when something the site or its functions ship changed since the
# last deploy: the page, the functions, this config, the dependencies, or an engine file the
# functions import (test/netlify.test.mjs checks that list against their imports). With no
# earlier deploy to compare with (a first build, or a commit the clone lacks), it builds.
[ -n "$CACHED_COMMIT_REF" ] && [ "$CACHED_COMMIT_REF" != "$COMMIT_REF" ] &&
  git cat-file -e "$CACHED_COMMIT_REF^{commit}" 2>/dev/null &&
  git diff --quiet "$CACHED_COMMIT_REF" "$COMMIT_REF" -- \
    site/ netlify/ netlify.toml package.json package-lock.json \
    engine/config.mjs \
    engine/lib/canon.mjs \
    engine/lib/extract.mjs \
    engine/lib/profile.mjs \
    engine/lib/state.mjs \
    engine/lib/store.mjs \
    engine/lib/supabase.mjs \
    engine/lib/text.mjs \
    engine/lib/time.mjs \
    engine/sources/hf_orgs.mjs

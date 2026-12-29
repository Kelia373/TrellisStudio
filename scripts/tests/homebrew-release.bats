#!/usr/bin/env bats

load "helpers.bash"

setup() {
  make_tmp
  source "$TERMUL_TEST_REPO_ROOT/scripts/release/homebrew.sh"
}

teardown() {
  cleanup_tmp
}

@test "normalizes full SemVer tags with dotted prerelease and build identifiers" {
  run normalize_release_version "v1.2.3-beta.1"
  [ "$status" -eq 0 ]
  [ "$output" = "1.2.3-beta.1" ]

  run normalize_release_version "1.2.3-beta.1+macos.7"
  [ "$status" -eq 0 ]
  [ "$output" = "1.2.3-beta.1+macos.7" ]

  run normalize_release_version "1.2.3+signed-macos.7"
  [ "$status" -eq 0 ]
  [ "$output" = "1.2.3+signed-macos.7" ]
}

@test "rejects incomplete unsafe and leading-zero versions" {
  for invalid in \
    "1.2" \
    "1.2.3/../../tap" \
    "01.2.3" \
    "1.02.3" \
    "1.2.03" \
    "1.2.3-01" \
    "1.2.3-beta.01"; do
    run normalize_release_version "$invalid"
    [ "$status" -ne 0 ]
  done
}

@test "resolves exact DMG checksums" {
  local checksums="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  local arm_sha="$(printf 'a%.0s' {1..64})"
  local intel_sha="$(printf 'b%.0s' {1..64})"
  cat >"$checksums" <<EOF
$arm_sha  Termul.Manager_0.4.8_aarch64.dmg
$intel_sha *Termul.Manager_0.4.8_x64.dmg
EOF

  run resolve_dmg_checksums "$checksums" "0.4.8"
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "$arm_sha" ]
  [ "${lines[1]}" = "$intel_sha" ]
}

@test "checksum resolution propagates missing malformed and duplicate errors" {
  local checksums="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  local arm_sha="$(printf 'a%.0s' {1..64})"
  local intel_sha="$(printf 'b%.0s' {1..64})"

  printf '%s  %s\n' "$arm_sha" "Termul.Manager_0.4.8_aarch64.dmg" >"$checksums"
  run resolve_dmg_checksums "$checksums" "0.4.8"
  [ "$status" -ne 0 ]
  [[ "$output" == *"x64.dmg"* ]]

  cat >"$checksums" <<EOF
not-a-hash  Termul.Manager_0.4.8_aarch64.dmg
$intel_sha  Termul.Manager_0.4.8_x64.dmg
EOF
  run resolve_dmg_checksums "$checksums" "0.4.8"
  [ "$status" -ne 0 ]
  [[ "$output" == *"aarch64.dmg"* ]]

  cat >"$checksums" <<EOF
$arm_sha  Termul.Manager_0.4.8_aarch64.dmg
$arm_sha  Termul.Manager_0.4.8_aarch64.dmg
$intel_sha  Termul.Manager_0.4.8_x64.dmg
EOF
  run resolve_dmg_checksums "$checksums" "0.4.8"
  [ "$status" -ne 0 ]
  [[ "$output" == *"aarch64.dmg"* ]]
}

@test "resolves Troupe DMG checksums from 0.5.0 on" {
  local checksums="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  local arm_sha="$(printf 'a%.0s' {1..64})"
  local intel_sha="$(printf 'b%.0s' {1..64})"
  cat >"$checksums" <<EOF
$arm_sha  Troupe_0.5.0_aarch64.dmg
$intel_sha  Troupe_0.5.0_x64.dmg
$intel_sha  Termul.Manager_0.5.0_x64.dmg
EOF

  run resolve_dmg_checksums "$checksums" "0.5.0"
  [ "$status" -eq 0 ]
  [ "$output" = "$arm_sha"$'\n'"$intel_sha" ]
}

@test "names the cask app and DMG Troupe from 0.5.0 and Termul Manager before" {
  local troupe="$TERMUL_TEST_TMP_DIR/termul-0.5.0.rb"
  local legacy="$TERMUL_TEST_TMP_DIR/termul-0.4.60.rb"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"

  write_homebrew_cask "$troupe" "0.5.0" "$arm_sha" "$intel_sha"
  grep -Fxq '  url "https://github.com/gnoviawan/troupe/releases/download/v#{version}/Troupe_#{version}_#{arch}.dmg"' "$troupe"
  grep -Fxq '  name "Troupe"' "$troupe"
  grep -Fxq '  app "Troupe.app"' "$troupe"

  write_homebrew_cask "$legacy" "0.4.60" "$arm_sha" "$intel_sha"
  grep -Fxq '  url "https://github.com/gnoviawan/troupe/releases/download/v#{version}/Termul.Manager_#{version}_#{arch}.dmg"' "$legacy"
  grep -Fxq '  name "Termul Manager"' "$legacy"
  grep -Fxq '  app "Termul Manager.app"' "$legacy"
}

@test "generates the exact v0.4.8 xattr exception and omits it for future releases" {
  local legacy="$TERMUL_TEST_TMP_DIR/termul-0.4.8.rb"
  local future="$TERMUL_TEST_TMP_DIR/termul-0.4.9.rb"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"

  write_homebrew_cask "$legacy" "0.4.8" "$arm_sha" "$intel_sha"
  [ "$(grep -Fc 'com.apple.quarantine' "$legacy")" -eq 1 ]
  grep -Fq 'args: ["-dr", "com.apple.quarantine", "#{appdir}/Termul Manager.app"]' "$legacy"

  write_homebrew_cask "$future" "0.4.9" "$arm_sha" "$intel_sha"
  ! grep -Fq 'com.apple.quarantine' "$future"
}

@test "metadata and checksum jobs do not require a Homebrew token" {
  local workflow="$TERMUL_TEST_REPO_ROOT/.github/workflows/publish-homebrew.yml"
  local metadata_section
  local checksums_section
  metadata_section="$(sed -n '/release_metadata:/,/checksums:/p' "$workflow")"
  checksums_section="$(sed -n '/checksums:/,/homebrew:/p' "$workflow")"

  [ -n "$metadata_section" ]
  [ -n "$checksums_section" ]
  ! grep -q 'HOMEBREW_TAP_TOKEN' <<<"$metadata_section"
  ! grep -q 'HOMEBREW_TAP_TOKEN' <<<"$checksums_section"
}

@test "release workflows preserve permissions token flow portability and tap serialization" {
  local release_workflow="$TERMUL_TEST_REPO_ROOT/.github/workflows/release.yml"
  local homebrew_workflow="$TERMUL_TEST_REPO_ROOT/.github/workflows/publish-homebrew.yml"

  grep -Fq 'group: publish-homebrew-tap' "$homebrew_workflow"
  grep -Fq 'GH_TOKEN: ${{ secrets.HOMEBREW_TAP_TOKEN }}' "$homebrew_workflow"
  grep -Fq 'contents: write' "${release_workflow}"
  grep -Fq 'source scripts/release/homebrew.sh' "$release_workflow"
  # The Windows x64 release builds only windows-x64, keeps the updater
  # signing secrets and publishes a non-prerelease so /releases/latest resolves;
  # macOS/standalone-server/Homebrew/container/docs jobs and every APPLE_* or
  # HOMEBREW_TAP_TOKEN reference are gone.
  grep -Fq 'platform: windows-x64' "$release_workflow"
  grep -Fq -- '--platforms windows-x64' "$release_workflow"
  [ "$(grep -Fc '`Trellis ${tagName}`' "$release_workflow")" -eq 2 ]
  grep -Fq 'name: Validate, upload, and publish release' "$release_workflow"
  grep -Fq 'prerelease: false' "$release_workflow"
  grep -Fq 'TAURI_SIGNING_PUBLIC_KEY' "$release_workflow"
  grep -Fq 'TAURI_SIGNING_PRIVATE_KEY' "$release_workflow"
  grep -Fq 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD' "$release_workflow"
  # The Windows portable archive rides in its own artifact so the updater
  # manifest never treats the zip as a Tauri asset.
  grep -Fq 'name: release-portable-windows-x64' "$release_workflow"
  grep -Fq 'Trellis_${VERSION}_x64-portable.zip' "$release_workflow"
  # Portable archives carry the marker that identifies them as portable and
  # both entry validators require it.
  grep -Fq "Join-Path \$stageDir '.trellis-portable'" "$release_workflow"
  grep -Fq "Trellis/.trellis-portable" "$release_workflow"
  grep -Fq "Trellis/.trellis-portable\\nTrellis/rg.exe\\nTrellis/trellis-studio.exe" "$release_workflow"
  ! grep -Fq 'APPLE_' "$release_workflow"
  ! grep -Fq 'HOMEBREW_TAP_TOKEN' "$release_workflow"
  ! grep -Eq 'linux-x64|macos-aarch64|macos-x64|standalone-server|publish_homebrew|container_image|refresh_docs' "$release_workflow"
}

@test "generate_sha256sums writes bare-name entries and skips signatures and manifests" {
  local dir="$TERMUL_TEST_TMP_DIR/assets"
  local names="$TERMUL_TEST_TMP_DIR/names.txt"
  local out="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  mkdir -p "$dir"
  printf 'app-image-bytes' >"$dir/Termul.Manager_0.4.11_amd64.AppImage"
  printf 'sig-bytes' >"$dir/Termul.Manager_0.4.11_amd64.AppImage.sig"
  printf '{}' >"$dir/latest.json"
  printf 'server-bytes' >"$dir/termul-server"
  cat >"$names" <<NAMES
Termul.Manager_0.4.11_amd64.AppImage
Termul.Manager_0.4.11_amd64.AppImage.sig
latest.json
termul-server
NAMES

  run generate_sha256sums "$dir" "$names" "$out"
  [ "$status" -eq 0 ]

  # Entries carry the bare asset name (two-space separator), not a path.
  local expected_appimage_sha expected_server_sha
  expected_appimage_sha="$(printf 'app-image-bytes' | shasum -a 256 | awk '{print $1}')"
  expected_server_sha="$(printf 'server-bytes' | shasum -a 256 | awk '{print $1}')"
  grep -Fq "$expected_appimage_sha  Termul.Manager_0.4.11_amd64.AppImage" "$out"
  grep -Fq "$expected_server_sha  termul-server" "$out"

  # Signatures and updater manifests are not checksummed.
  [ "$(grep -c '' "$out")" -eq 2 ]
  ! grep -Fq '.sig' "$out"
  ! grep -Fq 'latest.json' "$out"
}

@test "generate_sha256sums refuses filenames that do not match published asset names" {
  # Regression for #546: v0.4.10 shipped SHA256SUMS entries named
  # "Termul Manager_..." (product display name with a space) while the
  # published assets are "Termul.Manager_..." — the installer's exact-match
  # lookup then fails with "checksum not found".
  local dir="$TERMUL_TEST_TMP_DIR/assets"
  local names="$TERMUL_TEST_TMP_DIR/names.txt"
  local out="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  mkdir -p "$dir"
  printf 'app-image-bytes' >"$dir/Termul Manager_0.4.10_amd64.AppImage"
  printf 'Termul.Manager_0.4.10_amd64.AppImage' >"$names"

  run generate_sha256sums "$dir" "$names" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"not a published release asset name"* ]]
  [[ "$output" == *"Termul Manager_0.4.10_amd64.AppImage"* ]]

  # Nothing may be written when validation fails.
  [ ! -s "$out" ]
  # The atomic-write temp file must be cleaned up too.
  [ -z "$(find "$TERMUL_TEST_TMP_DIR" -maxdepth 1 -name 'SHA256SUMS.txt.tmp.*' -print -quit)" ]
}

@test "generate_sha256sums leaves no partial output when a valid asset sorts before a mismatched one" {
  # CodeRabbit review: a valid asset processed before the failure must not
  # leave partial checksum output behind, and a previously published
  # checksum file must survive the failed regeneration.
  local dir="$TERMUL_TEST_TMP_DIR/assets"
  local names="$TERMUL_TEST_TMP_DIR/names.txt"
  local out="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  mkdir -p "$dir"
  # "AAA..." sorts before "Termul Manager...", so the valid asset is
  # checksummed first and the mismatch then aborts the run.
  printf 'deb-bytes' >"$dir/AAA_valid.deb"
  printf 'app-image-bytes' >"$dir/Termul Manager_0.4.10_amd64.AppImage"
  printf 'AAA_valid.deb' >"$names"

  printf 'old-checksum-content\n' >"$out"

  run generate_sha256sums "$dir" "$names" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"not a published release asset name"* ]]

  # The prior checksum file is untouched — no partial write, no clobber.
  [ "$(cat "$out")" = "old-checksum-content" ]
  [ -z "$(find "$TERMUL_TEST_TMP_DIR" -maxdepth 1 -name 'SHA256SUMS.txt.tmp.*' -print -quit)" ]
}

@test "generate_sha256sums requires assets and a nonempty expected-names list" {
  local dir="$TERMUL_TEST_TMP_DIR/empty-assets"
  local names="$TERMUL_TEST_TMP_DIR/names.txt"
  local out="$TERMUL_TEST_TMP_DIR/SHA256SUMS.txt"
  mkdir -p "$dir"
  : >"$names"

  run generate_sha256sums "$dir" "$names" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"missing or empty"* ]]

  printf 'Termul.Manager_0.4.11_amd64.AppImage' >"$names"
  run generate_sha256sums "$dir" "$names" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"No binary release assets"* ]]
}

@test "generated cask does not declare a depends_on macos requirement" {
  local cask="$TERMUL_TEST_TMP_DIR/termul-0.4.9.rb"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"

  write_homebrew_cask "$cask" "0.4.9" "$arm_sha" "$intel_sha"

  run grep -E '^[[:space:]]*depends_on[[:space:]]' "$cask"
  [ "$status" -eq 1 ]
  [ -z "$output" ]
}

@test "update_homebrew_tap moves a termul tap to the troupe cask with a rename from 0.5.0" {
  local tap="$TERMUL_TEST_TMP_DIR/tap"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"
  mkdir -p "$tap/Casks"
  printf 'cask "termul" do\nend\n' >"$tap/Casks/termul.rb"

  update_homebrew_tap "$tap" "0.5.0" "$arm_sha" "$intel_sha"

  [ "$(ls "$tap/Casks")" = "troupe.rb" ]
  [ "$(cat "$tap/cask_renames.json")" = '{
  "termul": "troupe"
}' ]
  [ "$(cat "$tap/Casks/troupe.rb")" = 'cask "troupe" do
  arch arm: "aarch64", intel: "x64"

  version "0.5.0"
  sha256 arm:   "6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69",
         intel: "72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"

  url "https://github.com/gnoviawan/troupe/releases/download/v#{version}/Troupe_#{version}_#{arch}.dmg"
  name "Troupe"
  desc "Terminal-native workspace and CLI agent manager"
  homepage "https://github.com/gnoviawan/troupe"

  auto_updates true

  app "Troupe.app"

  zap trash: [
    "~/Library/Application Support/com.termul-manager.app",
    "~/Library/Caches/com.termul-manager.app",
    "~/Library/HTTPStorages/com.termul-manager.app",
    "~/Library/Logs/com.termul-manager.app",
    "~/Library/Preferences/com.termul-manager.app.plist",
    "~/Library/Saved Application State/com.termul-manager.app.savedState",
    "~/Library/WebKit/com.termul-manager.app",
  ]
end' ]

  update_homebrew_tap "$tap" "0.5.1" "$arm_sha" "$intel_sha"

  [ "$(ls "$tap/Casks")" = "troupe.rb" ]
  grep -Fxq '  version "0.5.1"' "$tap/Casks/troupe.rb"
}

@test "update_homebrew_tap keeps publishing the termul cask for 0.4.x" {
  local tap="$TERMUL_TEST_TMP_DIR/tap"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"

  update_homebrew_tap "$tap" "0.4.61" "$arm_sha" "$intel_sha"

  [ "$(ls "$tap/Casks")" = "termul.rb" ]
  [ ! -e "$tap/cask_renames.json" ]
  [ "$(sed -n '1p;4p;8,10p;15p' "$tap/Casks/termul.rb")" = 'cask "termul" do
  version "0.4.61"
  url "https://github.com/gnoviawan/troupe/releases/download/v#{version}/Termul.Manager_#{version}_#{arch}.dmg"
  name "Termul Manager"
  desc "Terminal-native workspace and CLI agent manager"
  app "Termul Manager.app"' ]
}

@test "update_homebrew_tap refuses a 0.4.x cask once the tap ships troupe" {
  local tap="$TERMUL_TEST_TMP_DIR/tap"
  local arm_sha="6be298c2c2c8562b340b069357e8b5d6c3838791ac77c089114004db6a663e69"
  local intel_sha="72b1d5ab617dcc72c021ec4524ec90a8607870d2011fa83686c4ccda185854c8"
  update_homebrew_tap "$tap" "0.5.0" "$arm_sha" "$intel_sha"

  run update_homebrew_tap "$tap" "0.4.61" "$arm_sha" "$intel_sha"

  [ "$status" -eq 1 ]
  [ "$output" = "The tap already ships the troupe cask; publishing termul 0.4.61 would undo the rename." ]
  [ "$(ls "$tap/Casks")" = "troupe.rb" ]
}

@test "release workflow publishes the Cloudflare R2 mirror with safe ordering and no hardcoded credentials" {
  local release_workflow="$TERMUL_TEST_REPO_ROOT/.github/workflows/release.yml"
  local upload_script="$TERMUL_TEST_REPO_ROOT/scripts/release/upload-r2-release.mjs"
  local wrapper="$TERMUL_TEST_REPO_ROOT/scripts/release/publish-r2.ps1"

  # Manifest URLs are rewritten to the dl.marginworks.org release path for R2
  # without replacing the GitHub Releases manifests.
  grep -Fq 'https://dl.marginworks.org/trellis/releases/${VERSION}/' "$release_workflow"
  grep -Fq -- '--r2-output latest-stable.r2.json' "$release_workflow"
  grep -Fq 'cp latest-stable.r2.json latest.r2.json' "$release_workflow"
  grep -Fq 'https://dl.marginworks.org/trellis/' "$release_workflow"

  # Credentials come exclusively from GitHub Secrets / environment variables.
  grep -Fq 'R2_ACCOUNT_ID: ${{ secrets.R2_ACCOUNT_ID }}' "$release_workflow"
  grep -Fq 'R2_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}' "$release_workflow"
  grep -Fq 'R2_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}' "$release_workflow"
  grep -Fq 'R2_BUCKET: marginworks-dl' "$release_workflow"
  grep -Fq 'R2_PREFIX: trellis' "$release_workflow"
  grep -Fq 'scripts/release/upload-r2-release.mjs' "$release_workflow"
  # A missing R2 secret must fail the release (never skip) and the public
  # manifest must be read back to report the version just uploaded.
  ! grep -Fq 'skipping dl.marginworks.org mirror upload' "$release_workflow"
  grep -Fq 'https://dl.marginworks.org/trellis/latest.json' "$release_workflow"
  grep -Fq 'public latest.json reports' "$release_workflow"
  ! grep -Eq 'R2_(ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY)[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9/+=]{20,}' "$release_workflow"
  ! grep -Eq 'R2_(ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY)[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9/+=]{20,}' "$upload_script"
  ! grep -Eq 'AKIA[0-9A-Z]{16}' "$release_workflow"
  ! grep -Eq 'AKIA[0-9A-Z]{16}' "$upload_script"
  ! grep -Eq 'R2_(ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY)=[^$[:space:]]' "$upload_script"
  ! grep -Eq 'R2_(ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY)=[^$[:space:]]' "$wrapper"

  # The R2 upload step runs after manifests are merged and before publishing.
  local manifest_line upload_line publish_line
  manifest_line="$(grep -n -- '--base-url "https://dl.marginworks.org/trellis/releases/${VERSION}/"' "$release_workflow" | cut -d: -f1 | head -n1)"
  upload_line="$(grep -n 'name: Upload validated release to Cloudflare R2 mirror' "$release_workflow" | cut -d: -f1 | head -n1)"
  publish_line="$(grep -n 'name: Publish draft release' "$release_workflow" | cut -d: -f1 | head -n1)"
  [ -n "$manifest_line" ] && [ -n "$upload_line" ] && [ -n "$publish_line" ]
  [ "$manifest_line" -lt "$upload_line" ]
  [ "$upload_line" -lt "$publish_line" ]

  # Cache-Control rules and the asset-before-manifest upload order are encoded
  # in the uploader, and the PowerShell wrapper exposes -DryRun / --dry-run.
  grep -Fq "RELEASE_CACHE_CONTROL = 'public, max-age=31536000, immutable'" "$upload_script"
  grep -Fq "MANIFEST_CACHE_CONTROL = 'no-cache, max-age=0, must-revalidate'" "$upload_script"
  grep -Fq 'MANIFEST_CONTENT_TYPE = '"'"'application/json; charset=utf-8'"'"'' "$upload_script"
  grep -Fq 'R2_ACCOUNT_ID' "$upload_script"
  grep -Fq 'R2_ACCESS_KEY_ID' "$upload_script"
  grep -Fq 'R2_SECRET_ACCESS_KEY' "$upload_script"
  grep -Fq -- '-DryRun' "$wrapper"
  grep -Fq -- '--dry-run' "$wrapper"
  ! grep -Fq 'R2_SECRET_ACCESS_KEY=' "$wrapper"

  # Dry-run rehearsal: no credentials needed, assets get immutable caching,
  # and the last two uploads are the no-cache manifests.
  local r2="$TERMUL_TEST_TMP_DIR/r2"
  mkdir -p "$r2/assets"
  printf 'exe' >"$r2/assets/Trellis_1.2.3_x64-setup.exe"
  printf 'sig' >"$r2/assets/Trellis_1.2.3_x64-setup.exe.sig"
  printf 'zip' >"$r2/assets/Trellis_1.2.3_x64-portable.zip"
  cat >"$r2/latest-stable.r2.json" <<'JSON'
{"version":"1.2.3","notes":"n","pub_date":"2026-01-01T00:00:00.000Z","platforms":{"windows-x86_64":{"url":"https://dl.marginworks.org/trellis/releases/1.2.3/Trellis_1.2.3_x64-setup.exe","signature":"sig"}}}
JSON
  cp "$r2/latest-stable.r2.json" "$r2/latest.r2.json"

  run env R2_ACCOUNT_ID= R2_ACCESS_KEY_ID= R2_SECRET_ACCESS_KEY= \
    node "$upload_script" --dry-run \
    --assets-dir "$r2/assets" --version 1.2.3 \
    --latest-stable "$r2/latest-stable.r2.json" --latest "$r2/latest.r2.json"
  [ "$status" -eq 0 ]

  local put_lines=()
  while IFS= read -r line; do
    [[ "$line" =~ ^\[upload-r2\]\ [0-9]+\.\ PUT\  ]] && put_lines+=("$line")
  done < <(printf '%s\n' "$output")
  [ "${#put_lines[@]}" -eq 5 ]
  for i in 0 1 2; do
    [[ "${put_lines[$i]}" == *"key=trellis/releases/1.2.3/"* ]]
    [[ "${put_lines[$i]}" == *"cache-control=public, max-age=31536000, immutable"* ]]
  done
  [[ "${put_lines[3]}" == *"key=trellis/latest-stable.json"* ]]
  [[ "${put_lines[3]}" == *"cache-control=no-cache, max-age=0, must-revalidate"* ]]
  [[ "${put_lines[3]}" == *"content-type=application/json; charset=utf-8"* ]]
  [[ "${put_lines[4]}" == *"key=trellis/latest.json"* ]]
  [[ "${put_lines[4]}" == *"cache-control=no-cache, max-age=0, must-revalidate"* ]]
  [[ "${put_lines[4]}" == *"content-type=application/json; charset=utf-8"* ]]
}

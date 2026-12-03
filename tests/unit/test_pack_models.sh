#!/usr/bin/env bash
# Exercise the real Makefile with fake binaries in a temporary repository.
# The fixture manifest pins tiny models; no compiler, SDK, device or network is used.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
REPO="$TMP/repo"
FIXTURES="$TMP/fixtures"
MOCK_BIN="$TMP/bin"
CORE=(detection/hailo_yolov8n_384_640.hef detection/hailo_yolov8n_384_640.json segmentation/linknet_mbv1_ss_dpm_256.hef detection/tiny_yolov4_license_plates.hef)
mkdir -p "$REPO/scripts" "$REPO/systemd" "$REPO/build/output/hal/stub" "$REPO/configs/imaging" "$MOCK_BIN" "$FIXTURES/detection" "$FIXTURES/segmentation" "$TMP/sdk"
cp "$ROOT/Makefile" "$REPO/Makefile"
cp "$ROOT/scripts/download_models.sh" "$ROOT/scripts/core-models.md5" "$REPO/scripts/"
for name in aipc-install-current-root.sh aipc-compat-check.sh aipc-configure-platform-api-gateway.py aipc-time-save.sh; do
    printf '#!/bin/sh\nexit 0\n' > "$REPO/scripts/$name"
done
printf '[Unit]\nDescription=Packaging test fixture\n' > "$REPO/systemd/aipc-platform.target"
for name in camera-daemon ai-runtime device-control event-bus platform-api app-manager aipc-cli device-discovery onvif-device aipc-os-updater shm-reader nv12-to-jpeg; do
    printf '#!/bin/sh\nexit 0\n' > "$REPO/build/output/$name"
    chmod +x "$REPO/build/output/$name"
done
printf 'fixture shared library\n' > "$REPO/build/output/hal/stub/libaipc_hal.so"
for rel in "${CORE[@]}"; do
    if [[ "$rel" == *.hef ]]; then printf '\x01HEF\x00pack fixture:%s\n' "$rel" > "$FIXTURES/$rel";
    else cp "$ROOT/models/$rel" "$FIXTURES/$rel"; fi
done
(cd "$FIXTURES" && md5sum "${CORE[@]}") > "$TMP/fixture.md5"
cp "$TMP/fixture.md5" "$REPO/scripts/core-models.md5"
REAL_CP="$(command -v cp)"
REAL_PYTHON="$(command -v python3)"
export REAL_CP REAL_PYTHON
cat > "$MOCK_BIN/cp" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
"$REAL_CP" "$@"
if [[ -n "${CORRUPT_STAGE:-}" ]]; then
    args=("$@")
    dest="${args[${#args[@]}-1]}"
    for src in "$@"; do
        if [[ "$src" == "models/$CORRUPT_STAGE" && "$dest" == */opt/aipc/models/*/ ]]; then
            printf 'corrupted during stage copy\n' > "$dest/$(basename "$src")"
            echo "$CORRUPT_STAGE" >> "$COPY_LOG"
        fi
    done
fi
MOCK
cat > "$MOCK_BIN/network" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$0 $*" >> "$NETWORK_LOG"
exit 97
MOCK
cat > "$MOCK_BIN/python3" <<'MOCK'
#!/usr/bin/env bash
if [[ "${1:-}" == - && "${2:-}" == http* ]]; then
    echo python-scan >> "$NETWORK_LOG"
    exit 97
fi
exec "$REAL_PYTHON" "$@"
MOCK
chmod +x "$MOCK_BIN/cp" "$MOCK_BIN/network" "$MOCK_BIN/python3"
ln -s network "$MOCK_BIN/curl"
ln -s network "$MOCK_BIN/wget"
export PATH="$MOCK_BIN:$PATH" COPY_LOG="$TMP/copy.log" NETWORK_LOG="$TMP/network.log"
PASS=0
fail() { echo "FAIL: $*" >&2; [[ -z "${RUN_OUT:-}" ]] || printf '%s\n' "$RUN_OUT" >&2; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $*"; }
new_case() {
    rm -rf "$REPO/models" "$REPO/build/release"
    mkdir -p "$REPO/models"
    "$REAL_CP" -a "$FIXTURES/." "$REPO/models/"
    "$REAL_CP" "$TMP/fixture.md5" "$REPO/scripts/core-models.md5"
    : > "$COPY_LOG"
    : > "$NETWORK_LOG"
    unset CORRUPT_STAGE
    RUN_OUT=""
    PKG="$REPO/build/release/neoruntime-stub-model-test"
    TAR="$PKG.tar.gz"
}
run_pack() {
    local want="$1" target="${2:-_pack-stage}" rc=0; shift 2
    RUN_OUT="$(make --no-print-directory -C "$REPO" "$target" HAL_PLATFORM=stub VERSION=model-test SDK_PATH="$TMP/sdk" "$@" 2>&1)" || rc=$?
    if [[ "$want" == success ]]; then [[ "$rc" == 0 ]] || fail "packaging failed with exit $rc";
    else [[ "$rc" != 0 ]] || fail 'packaging accepted invalid models'; fi
    [[ ! -s "$NETWORK_LOG" ]] || fail 'packaging invoked transport or a model scan'
}
assert_no_tar() { [[ ! -e "$TAR" && ! -e "$TAR.sha256" ]] || fail 'failed packaging emitted a tarball or checksum'; }
check_package() {
    [[ -s "$TAR" && -s "$TAR.sha256" ]] || fail 'release tarball/checksum missing'
    (cd "$(dirname "$TAR")" && sha256sum -c "$(basename "$TAR").sha256") >/dev/null || fail 'tarball SHA256 does not verify'
    local extracted="$TMP/extracted-$PASS" rel
    mkdir -p "$extracted"
    tar xzf "$TAR" -C "$extracted"
    local payload="$extracted/$(basename "$PKG")/opt/aipc"
    for rel in "${CORE[@]}"; do cmp -s "$FIXTURES/$rel" "$payload/models/$rel" || fail "package contains incorrect $rel"; done
    cmp -s "$TMP/fixture.md5" "$payload/bin/core-models.md5" || fail 'package manifest changed'
    RUN_OUT="$(bash "$payload/bin/download_models.sh" --verify-core --dest "$payload/models" 2>&1)" || fail 'packaged verifier/manifest cannot verify the extracted models'
    [[ ! -s "$NETWORK_LOG" ]] || fail 'packaged verifier invoked transport or scan'
}

new_case
run_pack success _pack-stage
check_package
ok '_pack-stage verifies models, includes the verifier and emits a valid tar SHA256'

for rel in "${CORE[@]}"; do
    new_case
    rm "$REPO/models/$rel"
    mkdir -p "$PKG"; echo 'previous stage' > "$PKG/keep"
    run_pack failure _pack-stage
    assert_no_tar
    [[ -f "$PKG/keep" ]] || fail 'source verification ran after removing the previous stage'
    [[ ! -e "$REPO/models/$rel" ]] || fail 'packaging repaired or downloaded a missing model'
    ok "missing source model blocks packaging before staging: $rel"

done

for rel in "${CORE[@]}"; do
    new_case
    if [[ "$rel" == *.json ]]; then printf '{invalid json\n' > "$REPO/models/$rel";
    else printf '\x01HEF\x00wrong factory build\n' > "$REPO/models/$rel"; fi
    run_pack failure _pack-stage
    assert_no_tar
    ok "corrupt or wrong-build source blocks packaging: $rel"

done

for rel in "${CORE[@]}"; do
    new_case
    export CORRUPT_STAGE="$rel"
    run_pack failure _pack-stage
    assert_no_tar
    grep -qx "$rel" "$COPY_LOG" || fail "copy-corruption fault did not run: $rel"
    cmp -s "$FIXTURES/$rel" "$REPO/models/$rel" || fail 'packaging test altered its source model'
    ok "post-copy verification blocks a corrupted staged model: $rel"

done

new_case
run_pack success _pack-internal
check_package
ok '_pack-internal emits a valid tar SHA256 and a usable packaged verifier'

new_case
rm "$REPO/scripts/core-models.md5"
run_pack failure _pack-stage
assert_no_tar
ok 'a missing verification manifest blocks packaging'

new_case
rm -rf "$REPO/models"
run_pack success _pack-stage MODELS_REQUIRED=0
[[ -s "$TAR" && -s "$TAR.sha256" ]] || fail 'explicit slim development package was rejected'
ok 'MODELS_REQUIRED=0 remains an explicit development-only opt-out'

echo "1..$PASS"

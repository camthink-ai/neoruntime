#!/usr/bin/env bash
# Offline behavioral regression tests. Only the temporary repository's manifest
# pins small fixtures; the production manifest and model files are never edited.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
REPO="$TMP/repo"
FIXTURES="$TMP/fixtures"
MOCK_BIN="$TMP/bin"
mkdir -p "$REPO/scripts" "$REPO/models" "$FIXTURES/detection" "$FIXTURES/segmentation" "$MOCK_BIN"
cp "$ROOT/scripts/download_models.sh" "$REPO/scripts/"
cp "$ROOT/scripts/core-models.md5" "$REPO/scripts/"
DL="$REPO/scripts/download_models.sh"
CORE=(detection/hailo_yolov8n_384_640.hef detection/hailo_yolov8n_384_640.json segmentation/linknet_mbv1_ss_dpm_256.hef detection/tiny_yolov4_license_plates.hef)
LINKNET="${CORE[2]}"
for rel in "${CORE[@]}"; do
    if [[ "$rel" == *.hef ]]; then
        printf '\x01HEF\x00fixture:%s\n' "$rel" > "$FIXTURES/$rel"
    else
        # This is the committed canonical label map also produced by the script.
        cp "$ROOT/models/$rel" "$FIXTURES/$rel"
    fi
done
printf '\x01HEF\x00different-but-well-formed-model\n' > "$TMP/wrong.hef"
printf '<html>download error</html>\n' > "$TMP/html.hef"
printf '{broken json\n' > "$TMP/broken.json"
printf '{"labels":["wrong classes"]}\n' > "$TMP/wrong.json"
(cd "$FIXTURES" && md5sum "${CORE[@]}") > "$TMP/fixture.md5"
cp "$TMP/fixture.md5" "$REPO/scripts/core-models.md5"

# The mock observes the public destination during transfers, so tests catch
# publishing a partial/unverified file even when it is deleted after failure.
cat > "$MOCK_BIN/transport" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
name="$(basename "$0")"
printf '%s' "$name" >> "$MOCK_LOG"
printf ' <%s>' "$@" >> "$MOCK_LOG"
printf '\n' >> "$MOCK_LOG"
if [[ "${1:-}" == --version ]]; then
    [[ "${MOCK_TRANSPORT:-curl}" != wget ]]
    exit
fi
out="" url="" scan=false
while (($#)); do
    case "$1" in
        --output|-o|-O) out="$2"; shift 2 ;;
        -X) [[ "$2" == POST ]] && scan=true; shift 2 ;;
        http://*|https://*) url="$1"; shift ;;
        *) shift ;;
    esac
done
if $scan; then
    echo SCAN >> "$MOCK_LOG"
    exit 0
fi
[[ -n "$out" ]] || exit 91
case "$url" in
    *hailo_yolov8n*) rel=detection/hailo_yolov8n_384_640.hef ;;
    *tiny_yolov4_license_plates*) rel=detection/tiny_yolov4_license_plates.hef ;;
    *linknet*) rel=segmentation/linknet_mbv1_ss_dpm_256.hef ;;
    *) echo "unexpected URL: $url" >&2; exit 92 ;;
esac
if [[ "$out" == "$MOCK_DEST/$rel" || -e "$MOCK_DEST/$rel" ]]; then
    echo "unverified file published: $rel" >> "$MOCK_ATOMIC"
fi
mode="${MOCK_MODE:-valid}"
if [[ -n "${MOCK_TARGET:-}" && "$MOCK_TARGET" != "$rel" ]]; then mode=valid; fi
case "$mode" in
    valid) cp "$MOCK_FIXTURES/$rel" "$out" ;;
    wrong) cp "$MOCK_WRONG" "$out" ;;
    html) printf '<html>server error</html>\n' > "$out" ;;
    fail) exit 22 ;;
    partial) printf '\x01HEF\x00truncated' > "$out"; exit 18 ;;
    *) exit 93 ;;
esac
MOCK
chmod +x "$MOCK_BIN/transport"
ln -s transport "$MOCK_BIN/curl"
ln -s transport "$MOCK_BIN/wget"
REAL_CP="$(command -v cp)"
cat > "$MOCK_BIN/cp" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${RUN_ACTIVE:-0}" == 1 ]]; then
    args=("$@")
    out="${args[${#args[@]}-1]}"
    case "$out" in
        "$MOCK_DEST"/detection/*.hef|"$MOCK_DEST"/detection/*.json|"$MOCK_DEST"/segmentation/*.hef)
            echo "local source published before verification: $out" >> "$MOCK_ATOMIC" ;;
    esac
fi
exec "$REAL_CP" "$@"
MOCK
chmod +x "$MOCK_BIN/cp"
export REAL_CP
REAL_PYTHON="$(command -v python3)"
cat > "$MOCK_BIN/python3" <<'MOCK'
#!/usr/bin/env bash
# Preserve JSON parsing while preventing the wget scan fallback using a socket.
if [[ "${1:-}" == - && "${2:-}" == http* ]]; then
    echo SCAN >> "$MOCK_LOG"
    exit 0
fi
exec "$REAL_PYTHON" "$@"
MOCK
chmod +x "$MOCK_BIN/python3"
export REAL_PYTHON
export PATH="$MOCK_BIN:$PATH" MOCK_FIXTURES="$FIXTURES" MOCK_WRONG="$TMP/wrong.hef"
export MOCK_LOG="$TMP/transport.log" MOCK_ATOMIC="$TMP/atomic.log"
PASS=0
fail() { echo "FAIL: $*" >&2; [[ -z "${RUN_OUT:-}" ]] || printf '%s\n' "$RUN_OUT" >&2; exit 1; }
ok() { PASS=$((PASS + 1)); echo "ok $PASS - $*"; }
new_case() {
    D="$TMP/case-$PASS"
    rm -rf "$D" "$REPO/models"
    mkdir -p "$D" "$REPO/models"
    cp "$TMP/fixture.md5" "$REPO/scripts/core-models.md5"
    : > "$MOCK_LOG"
    : > "$MOCK_ATOMIC"
    unset LINKNET_SRC LINKNET_MD5 MOCK_TARGET
    export MOCK_DEST="$D" MOCK_MODE=fail MOCK_TRANSPORT=curl
    RUN_OUT=""
}
seed() {
    local dest="$1" rel
    for rel in "${CORE[@]}"; do mkdir -p "$dest/$(dirname "$rel")"; cp "$FIXTURES/$rel" "$dest/$rel"; done
}
run() {
    local want_rc="$1" want_fail="$2" rc=0; shift 2
    RUN_OUT="$(RUN_ACTIVE=1 bash "$DL" "$@" --dest "$D" 2>&1)" || rc=$?
    [[ "$rc" == "$want_rc" ]] || fail "expected exit $want_rc, got $rc"
    grep -Eq "Summary:.*FAIL=$want_fail([[:space:]]|$)" <<< "$RUN_OUT" || fail "expected FAIL=$want_fail in summary"
    [[ ! -s "$MOCK_ATOMIC" ]] || fail "transfer exposed an unverified production path"
}
verified() {
    local rel
    for rel in "${CORE[@]}"; do cmp -s "$FIXTURES/$rel" "$D/$rel" || fail "incorrect bytes at $rel"; done
}
no_network() { [[ ! -s "$MOCK_LOG" ]] || fail "transport invoked unexpectedly"; }
no_scan() { ! grep -q SCAN "$MOCK_LOG" || fail "scan invoked unexpectedly"; }
not_published() { [[ ! -e "$D/$1" ]] || fail "invalid file remains at $1"; }
snapshot() { (cd "$D" && find . -printf '%P %y %m %s %T@\n' | sort; find "$D" -type f -exec sha256sum {} + | sort); }

new_case
seed "$REPO/models"
run 0 0 --core
verified
no_scan
! grep -q -- '--output\|-O' "$MOCK_LOG" || fail "bundled core files unexpectedly downloaded"
no_network
ok 'fresh destination is populated from the verified repository bundle'

new_case
export MOCK_MODE=valid LINKNET_SRC=https://fixtures.invalid/linknet.hef
old_umask="$(umask)"
umask 077
run 0 0 --core
umask "$old_umask"
verified
for rel in "${CORE[@]}"; do
    [[ "$(stat -c %a "$D/$rel")" == 644 ]] || fail "downloaded/generated model is not runtime-readable: $rel"
done
no_scan
ok 'fresh destination downloads verified readable HEFs and generates the canonical JSON'

new_case
seed "$D"
run 0 0 --core
verified
grep -q 'SKIP (verified core)' <<< "$RUN_OUT" || fail 'missing verified SKIP'
no_scan
no_network
ok 'correct existing core files are verified and skipped'

# Keep all six linknet trust-chain regressions from the original test, now
# pinned through the fixture manifest rather than an environment digest bypass.
new_case
seed "$D"; rm "$D/$LINKNET"
run 1 1 --core
not_published "$LINKNET"
ok 'missing linknet without a trusted source fails and increments FAIL'

new_case
seed "$D"; cp "$TMP/wrong.hef" "$D/$LINKNET"
run 1 1 --core
not_published "$LINKNET"
[[ -f "$D/$LINKNET.unverified-bak" ]] || fail 'existing wrong model was not quarantined'
ok 'old valid-magic wrong-build linknet is quarantined and rejected'

new_case
seed "$D"; cp "$TMP/wrong.hef" "$D/$LINKNET"
export LINKNET_SRC="$FIXTURES/$LINKNET"
run 0 0 --core
verified
[[ -f "$D/$LINKNET.unverified-bak" ]] || fail 'recovery lost quarantine'
ok 'operator factory source recovers an existing wrong-build linknet'

new_case
seed "$D"; rm "$D/$LINKNET"
export LINKNET_SRC="$TMP/typo/path.hef"
run 1 1 --core
not_published "$LINKNET"
ok 'missing operator source fails without publishing a file'

new_case
seed "$D"; rm "$D/$LINKNET"
export LINKNET_SRC="$TMP/wrong.hef"
run 1 1 --core
not_published "$LINKNET"
ok 'valid-magic wrong-build operator source fails without publishing a file'

new_case
seed "$D"
export LINKNET_SRC="$TMP/typo/path.hef"
run 0 0 --core
verified
grep -q 'SKIP (verified core)' <<< "$RUN_OUT" || fail 'genuine linknet was not skipped'
ok 'genuine linknet remains usable even with an unused invalid source'

for rel in "${CORE[@]}"; do
    new_case
    seed "$D"; rm "$D/$rel"
    mkdir -p "$REPO/models/$(dirname "$rel")"
    cp "$FIXTURES/$rel" "$REPO/models/$rel"
    run 0 0 --core
    verified
    ok "verified local copy: $rel"

    new_case
    seed "$D"
    if [[ "$rel" == *.json ]]; then cp "$TMP/broken.json" "$D/$rel"; else cp "$TMP/html.hef" "$D/$rel"; fi
    seed "$REPO/models"
    run 0 0 --core
    verified
    [[ -f "$D/$rel.unverified-bak" ]] || fail "bad existing file was not quarantined: $rel"
    ok "corrupt existing file is replaced, not SKIP-endorsed: $rel"

done

for rel in "${CORE[@]}"; do
    new_case
    seed "$D"
    if [[ "$rel" == *.json ]]; then cp "$TMP/wrong.json" "$D/$rel"; else cp "$TMP/wrong.hef" "$D/$rel"; fi
    before="$(snapshot)"
    run 1 1 --verify-core
    [[ "$before" == "$(snapshot)" ]] || fail "verify mutated damaged destination: $rel"
    no_network
    ok "read-only verification rejects wrong bytes: $rel"

done

new_case
seed "$D"
before="$(snapshot)"
run 0 0 --verify-core
[[ "$before" == "$(snapshot)" ]] || fail 'verify mutated good destination'
no_network
ok 'successful verification is read-only and never probes transport or scans'

new_case
rmdir "$D"
run 1 4 --verify-core
[[ ! -e "$D" ]] || fail 'verification created a missing destination'
no_network
ok 'verification of a missing destination reports all four failures without creating it'

for rel in "${CORE[@]}"; do
    new_case
    seed "$D"
    if [[ "$rel" == *.json ]]; then cp "$TMP/broken.json" "$D/$rel"; else cp "$TMP/html.hef" "$D/$rel"; fi
    # Matching bytes alone are insufficient: exercise format validation with
    # a fixture manifest deliberately pinning malformed bytes.
    (cd "$D" && md5sum "${CORE[@]}") > "$REPO/scripts/core-models.md5"
    run 1 1 --verify-core
    no_network
    ok "format is checked independently of the manifest digest: $rel"

done

for rel in "${CORE[@]}"; do
    [[ "$rel" == *.hef ]] || continue
    for mode in valid wrong html fail partial; do
        new_case
        seed "$D"; rm "$D/$rel"
        export MOCK_TARGET="$rel" MOCK_MODE="$mode"
        if [[ "$rel" == "$LINKNET" ]]; then export LINKNET_SRC=https://fixtures.invalid/linknet.hef; fi
        if [[ "$mode" == valid ]]; then run 0 0 --core; verified; else run 1 1 --core; not_published "$rel"; fi
        no_scan
        ok "atomic $mode download: $rel"
    done

done

new_case
seed "$D"; rm "$D/$LINKNET"
export MOCK_TRANSPORT=wget MOCK_MODE=valid LINKNET_SRC=https://fixtures.invalid/linknet.hef
run 0 0 --core
verified
no_scan
grep -q '^wget ' "$MOCK_LOG" || fail 'wget fallback was not exercised'
ok 'wget fallback verifies an operator URL before publishing'

new_case
seed "$D"; rm "$D/$LINKNET"
export MOCK_TRANSPORT=wget MOCK_MODE=partial LINKNET_SRC=https://fixtures.invalid/linknet.hef
run 1 1 --core
not_published "$LINKNET"
no_scan
ok 'wget partial-transfer failure increments FAIL and leaves no production file'

new_case
seed "$D"; rm "$D/$LINKNET"
export LINKNET_MD5="$(md5sum "$TMP/wrong.hef" | cut -d' ' -f1)" LINKNET_SRC="$TMP/wrong.hef"
run 1 1 --core
not_published "$LINKNET"
ok 'environment digest cannot authorize a wrong core model'

for rel in "${CORE[@]}"; do
    new_case
    seed "$D"; rm "$D/$rel"
    mkdir -p "$REPO/models/$(dirname "$rel")"
    if [[ "$rel" == *.json ]]; then cp "$TMP/broken.json" "$REPO/models/$rel";
    else cp "$TMP/wrong.hef" "$REPO/models/$rel"; fi
    if [[ "$rel" == *.json ]]; then
        run 0 0 --core
        verified
    else
        run 1 1 --core
        not_published "$rel"
    fi
    ok "invalid repository source is rejected before copy or regenerated: $rel"
done

new_case
seed "$D"; rm "$D/${CORE[1]}"
# A different pinned JSON must not authorize publishing the generated label map.
cp "$TMP/wrong.json" "$FIXTURES/${CORE[1]}"
(cd "$FIXTURES" && md5sum "${CORE[@]}") > "$REPO/scripts/core-models.md5"
cp "$ROOT/models/${CORE[1]}" "$FIXTURES/${CORE[1]}"
run 1 1 --core
not_published "${CORE[1]}"
ok 'generated JSON must match the pinned digest before publication'

new_case
seed "$REPO/models"
old_umask="$(umask)"
umask 077
run 0 0 --core
umask "$old_umask"
for rel in "${CORE[@]}"; do
    [[ "$(stat -c %a "$D/$rel")" == 644 ]] || fail "published model is not readable by the runtime: $rel"
done
ok 'new verified model files remain runtime-readable with a restrictive umask'

new_case
seed "$D"
ln -s "$DL" "$TMP/downloader-link"
RUN_OUT="$(bash "$TMP/downloader-link" --verify-core --dest "$D" 2>&1)" || fail 'symlink entry could not resolve the colocated manifest'
no_network
ok 'a symlink entry resolves the manifest beside the actual script'

for malformed in incomplete duplicate unknown digest absent; do
    new_case
    seed "$D"
    case "$malformed" in
        incomplete) sed -i '1d' "$REPO/scripts/core-models.md5" ;;
        duplicate) head -1 "$TMP/fixture.md5" >> "$REPO/scripts/core-models.md5" ;;
        unknown) sed -i '1s@detection/hailo_yolov8n_384_640.hef@../untrusted.hef@' "$REPO/scripts/core-models.md5" ;;
        digest) sed -i '1s/^[^ ]*/invalid-digest/' "$REPO/scripts/core-models.md5" ;;
        absent) rm "$REPO/scripts/core-models.md5" ;;
    esac
    before="$(snapshot)"
    rc=0
    RUN_OUT="$(bash "$DL" --verify-core --dest "$D" 2>&1)" || rc=$?
    [[ "$rc" == 2 ]] || fail 'invalid manifest did not fail with a configuration error'
    grep -q 'invalid core manifest' <<< "$RUN_OUT" || fail 'invalid manifest was not diagnosed'
    [[ "$before" == "$(snapshot)" ]] || fail 'invalid manifest caused model-store changes'
    no_network
    ok "invalid manifest fails closed without changing models: $malformed"
done

echo "1..$PASS"

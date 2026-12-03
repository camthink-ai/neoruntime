#!/bin/bash
# download_models.sh — Download built-in HEF models from the Hailo model zoo
#
# Usage:
#   bash download_models.sh               # Full preload set (skip genai by default)
#   bash download_models.sh --with-genai  # Also fetch Qwen3-VL-2B (~3GB)
#   bash download_models.sh --core        # Only the 4 AI-privacy-mask (DPM) critical
#                                         # files — the minimum set a production
#                                         # device must carry (ISP denoise HEFs ship
#                                         # with the firmware medialib, not here)
#   bash download_models.sh --dest DIR    # Target dir (default: /data/aipc-data/models
#                                         # on devices, <repo>/models elsewhere)
#   bash download_models.sh --verify-core # Read-only core validation; no repair or scan
#   bash download_models.sh --no-scan     # Disable optional-model API registration
#
# Works with either curl or wget — production images ship busybox wget only,
# so every download goes through fetch(), which adapts to whichever is present.
#
# All four core files, including existing copies, must match core-models.md5
# beside this script and pass HEF magic / JSON syntax validation. Core writes
# use a same-directory temporary file and atomic rename after verification.
# Wrong existing core files are quarantined, never accepted on existence.
# Optional models retain their legacy existence check and download magic check;
# their build identity and full HEF validity are not verified by this script.
# --verify-core never writes, downloads, probes transports, or calls the API.
# --core never scans the API and needs no curl/wget when local files suffice.

set -uo pipefail

# Device executables may be exposed through /usr/bin symlinks. Resolve the
# script itself so its trusted manifest stays beside the installed real file.
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")" || exit 2
SELF_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
SCRIPT_ROOT="$(dirname "$SELF_DIR")"

# Parse arguments
WITH_GENAI=false
CORE_ONLY=false
VERIFY_CORE=false
NO_SCAN=false
DEST_ARG=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --with-genai) WITH_GENAI=true ;;
        --skip-genai) WITH_GENAI=false ;; # legacy no-op (genai is opt-in now)
        --core) CORE_ONLY=true ;;
        --verify-core) VERIFY_CORE=true ;;
        --no-scan) NO_SCAN=true ;;
        --dest)
            if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
                echo "ERROR: --dest requires a directory" >&2
                exit 2
            fi
            DEST_ARG="$2"; shift
            ;;
        *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

# Default destination: the device model store that camera-daemon DPM hardcodes
# (/data/aipc-data/models — same storage as /data/aipc/models, verified by
# inode on a running device). Fall back to the repo tree for off-device runs.
if [[ -n "$DEST_ARG" ]]; then
    MODEL_BASE="$DEST_ARG"
elif [[ -n "${INSTALL_PREFIX:-}" ]]; then
    MODEL_BASE="$INSTALL_PREFIX/models"
elif [[ -d /data/aipc-data/models || -d /data/aipc-data ]]; then
    MODEL_BASE="/data/aipc-data/models"
else
    MODEL_BASE="$SCRIPT_ROOT/models"
fi

S3_BASE="https://hailo-model-zoo.s3.eu-west-2.amazonaws.com"
GENAI_BASE="https://dev-public.hailo.ai/v5.3.0/blob"
LOCAL_LINKNET="/home/root/apps/dynamic_privacy_mask/resources/linknet_mbv1_ss_dpm_256.hef"

# Only detect network tools when a transfer or optional scan is needed.
CURL=""
TRANSPORT_CHECKED=false
ensure_transport() {
    if ! $TRANSPORT_CHECKED; then
        TRANSPORT_CHECKED=true
        if command -v curl >/dev/null 2>&1 && curl --version >/dev/null 2>&1; then
            CURL="$(command -v curl)"
        fi
    fi
    [[ -n "$CURL" ]] || command -v wget >/dev/null 2>&1 || {
        echo "  neither curl nor wget is available for download" >&2
        return 1
    }
}

OK=0
FAIL=0
SKIP=0

inc() { eval "$1=\$((\$$1 + 1))"; }

# verify_hef <file>: non-empty and HEF magic.
verify_hef() {
    local f="$1"
    [[ -s "$f" ]] || return 1
    LC_ALL=C head -c 4 "$f" | grep -q $'^\x01HEF'
}

CORE_PATHS=(
    detection/hailo_yolov8n_384_640.hef
    detection/hailo_yolov8n_384_640.json
    segmentation/linknet_mbv1_ss_dpm_256.hef
    detection/tiny_yolov4_license_plates.hef
)
CORE_MD5=()

# The script-local manifest is the only digest authority. No environment
# override is accepted; tests use a copied script with a fixture manifest.
load_core_manifest() {
    local manifest="$SELF_DIR/core-models.md5" line digest rel idx found
    local pattern='^([0-9a-fA-F]{32})  ([^[:space:]]+)$'
    [[ -s "$manifest" ]] || {
        echo "ERROR: invalid core manifest: missing or empty $manifest" >&2
        return 1
    }
    command -v md5sum >/dev/null 2>&1 || {
        echo "ERROR: md5sum is required for core verification" >&2
        return 1
    }
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ ! "$line" =~ $pattern ]]; then
            echo "ERROR: invalid core manifest: expected MD5 and relative path" >&2
            return 1
        fi
        digest="${BASH_REMATCH[1],,}"; rel="${BASH_REMATCH[2]}"
        found=false
        for idx in "${!CORE_PATHS[@]}"; do
            [[ "$rel" == "${CORE_PATHS[$idx]}" ]] || continue
            if [[ -n "${CORE_MD5[$idx]:-}" ]]; then
                echo "ERROR: invalid core manifest: duplicate $rel" >&2
                return 1
            fi
            CORE_MD5[$idx]="$digest"
            found=true
            break
        done
        if ! $found; then
            echo "ERROR: invalid core manifest: unexpected path $rel" >&2
            return 1
        fi
    done < "$manifest"
    for idx in "${!CORE_PATHS[@]}"; do
        [[ -n "${CORE_MD5[$idx]:-}" ]] || {
            echo "ERROR: invalid core manifest: missing ${CORE_PATHS[$idx]}" >&2
            return 1
        }
    done
}

verify_core_file() {
    local rel="$1" file="$2" idx actual
    [[ -f "$file" && -s "$file" ]] || {
        echo "  missing or empty core file: $rel" >&2
        return 1
    }
    case "$rel" in
        *.hef)
            verify_hef "$file" || {
                echo "  invalid HEF: $rel" >&2; return 1
            }
            ;;
        *.json)
            if command -v python3 >/dev/null 2>&1; then
                python3 -c 'import json,sys; value=json.load(open(sys.argv[1], encoding="utf-8")); sys.exit(0 if isinstance(value, dict) else 1)' "$file" 2>/dev/null || {
                    echo "  invalid JSON: $rel" >&2; return 1
                }
            elif command -v jq >/dev/null 2>&1; then
                jq -e 'type == "object"' "$file" >/dev/null 2>&1 || {
                    echo "  invalid JSON: $rel" >&2; return 1
                }
            else
                echo "  JSON validation requires python3 or jq: $rel" >&2
                return 1
            fi
            ;;
    esac
    actual="$(md5sum "$file" 2>/dev/null)" || return 1
    actual="${actual%% *}"
    for idx in "${!CORE_PATHS[@]}"; do
        [[ "$rel" == "${CORE_PATHS[$idx]}" ]] || continue
        [[ "$actual" == "${CORE_MD5[$idx]}" ]] && return 0
        echo "  MD5 mismatch: $rel" >&2
        return 1
    done
    return 1
}

verify_all_core() {
    local rel
    for rel in "${CORE_PATHS[@]}"; do
        if verify_core_file "$rel" "$MODEL_BASE/$rel"; then
            echo "  OK core: $rel"
            inc OK
        else
            echo "  FAIL core: $rel" >&2
            inc FAIL
        fi
    done
    echo "Summary: OK=$OK  FAIL=$FAIL  SKIP=$SKIP"
    (( FAIL == 0 ))
}

load_core_manifest || exit 2
if $VERIFY_CORE; then
    verify_all_core
    exit $?
fi

TEMP_FILES=()
cleanup() {
    local file
    for file in "${TEMP_FILES[@]}"; do rm -f "$file"; done
}
trap cleanup EXIT

# Publish a core source only after both format and pinned digest validation.
# Downloads and local copies never write directly to the authoritative path.
install_core_source() {
    local rel="$1" source="$2" kind="${3:-local}" dest="$MODEL_BASE/$1" tmp
    tmp="$(mktemp "$dest.tmp.XXXXXX")" || return 1
    TEMP_FILES+=("$tmp")
    if [[ "$kind" == url ]]; then
        fetch "$tmp" "$source" || { rm -f "$tmp"; return 1; }
    elif [[ "$kind" == json ]]; then
        if ! cat > "$tmp" <<'EOF'
{
    "iou_threshold": 0.9,
    "detection_threshold": 0.38,
    "output_activation": "none",
    "label_offset": 1,
    "max_boxes": 10000,
    "labels": ["unlabeled", "person", "vehicle", "face", "license_plate"]
}
EOF
        then
            rm -f "$tmp"
            return 1
        fi
    else
        cp "$source" "$tmp" || { rm -f "$tmp"; return 1; }
    fi
    if ! verify_core_file "$rel" "$tmp"; then
        echo "  rejected core source: $source" >&2
        rm -f "$tmp"
        return 1
    fi
    chmod 0644 "$tmp" && mv -f "$tmp" "$dest" || { rm -f "$tmp"; return 1; }
    echo "  OK (verified core from $source)"
    inc OK
}

core_model() {
    local rel="$1" dest="$MODEL_BASE/$1" bundled="$SCRIPT_ROOT/models/$1" source
    shift
    if [[ -e "$dest" || -L "$dest" ]]; then
        if verify_core_file "$rel" "$dest"; then
            echo "  SKIP (verified core): $rel"
            inc SKIP
            return 0
        fi
        echo "  quarantining unverified core file: $dest.unverified-bak"
        if [[ -d "$dest.unverified-bak" ]] || ! mv -f "$dest" "$dest.unverified-bak"; then
            echo "  FAIL (could not quarantine $rel)" >&2
            inc FAIL
            return 1
        fi
    fi
    if ! mkdir -p "$(dirname "$dest")"; then
        echo "  FAIL (could not create core model directory): $rel" >&2
        inc FAIL
        return 1
    fi
    if [[ -f "$bundled" ]] && install_core_source "$rel" "$bundled"; then
        return 0
    fi
    if [[ "$rel" == segmentation/linknet_mbv1_ss_dpm_256.hef ]]; then
        if [[ -f "$LOCAL_LINKNET" ]] && install_core_source "$rel" "$LOCAL_LINKNET"; then
            return 0
        fi
        if [[ -n "${LINKNET_SRC:-}" ]]; then
            case "$LINKNET_SRC" in
                http://*|https://*)
                    install_core_source "$rel" "$LINKNET_SRC" url && return 0
                    ;;
                *)
                    if [[ -f "$LINKNET_SRC" ]]; then
                        install_core_source "$rel" "$LINKNET_SRC" && return 0
                    else
                        echo "  local source not found: $LINKNET_SRC" >&2
                    fi
                    ;;
            esac
        fi
    elif [[ "$rel" == *.json ]]; then
        install_core_source "$rel" 'built-in label map' json && return 0
    else
        for source in "$@"; do
            install_core_source "$rel" "$source" url && return 0
        done
    fi
    echo "  FAIL (no trusted source delivered core file): $rel" >&2
    inc FAIL
    return 1
}

# fetch <dest> <url>: transport-agnostic single download with stall abort.
fetch() {
    local dest="$1" url="$2"
    ensure_transport || return 1
    if [[ -n "$CURL" ]]; then
        "$CURL" --fail --location --silent --show-error \
            --speed-time 60 --speed-limit 1024 \
            --output "$dest" "$url"
    else
        # -T is the (busybox-compatible) network read timeout: aborts a
        # stalled transfer instead of hanging forever; total time unlimited.
        wget -T 60 -q -O "$dest" "$url"
    fi
}

download() {
    local dest="$1"
    local url="$2"

    if [[ -f "$dest" ]]; then
        echo "  SKIP (exists)"
        inc SKIP
        return 0
    fi

    echo "  Downloading ..."
    if fetch "$dest" "$url" && verify_hef "$dest"; then
        local size
        size=$(stat -c%s "$dest" 2>/dev/null || echo "?")
        echo "  OK ($(numfmt --to=iec "$size" 2>/dev/null || echo "${size} bytes"))"
        inc OK
    else
        rm -f "$dest" 2>/dev/null
        echo "  FAIL"
        inc FAIL
    fi
}

download_multi() {
    local dest="$1"
    shift

    if [[ -f "$dest" ]]; then
        echo "  SKIP (exists)"
        inc SKIP
        return 0
    fi

    for url in "$@"; do
        echo "  Trying $(basename "$url") ..."
        if fetch "$dest" "$url" && verify_hef "$dest"; then
            local size
            size=$(stat -c%s "$dest" 2>/dev/null || echo "?")
            echo "  OK ($(numfmt --to=iec "$size" 2>/dev/null || echo "${size} bytes"))"
            inc OK
            return 0
        fi
        rm -f "$dest" 2>/dev/null
        echo "  no"
    done

    echo "  FAIL (all URLs failed)"
    inc FAIL
}

# item <title> — gate an entry in --core mode: DPM-critical entries call
# `item x --core`; everything else passes no flag and is skipped with --core.
item() {
    local title="$1"
    local is_core="${2:-}"
    if $CORE_ONLY && [[ "$is_core" != "--core" ]]; then
        echo "$title"
        echo "  SKIP (--core)"
        inc SKIP
        return 1
    fi
    echo "$title"
    return 0
}

echo "============================================"
echo " NeoRuntime Built-in Model Download"
echo "============================================"
echo " Mode: $(${CORE_ONLY} && echo 'core (DPM-critical only)' || echo 'full preload set')"
echo " Destination: $MODEL_BASE"
echo " Transport: detected only when a download is needed"
echo ""

# Create directories
for dir in detection classification segmentation keypoint clip depth ocr genai; do
    mkdir -p "$MODEL_BASE/$dir"
done

# --- Tier 1: Confirmed public URLs ---

if item "[1/13] vit_large (classification)"; then
    download "$MODEL_BASE/classification/vit_large.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/vit_large.hef"
fi

if item "[2/13] face_landmarks_lite (keypoint)"; then
    download "$MODEL_BASE/keypoint/face_landmarks_lite.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/face_landmarks_lite.hef"
fi

if item "[3/13] clip_vit_b_32_image_encoder_nv12 (clip)"; then
    download "$MODEL_BASE/clip/clip_vit_b_32_image_encoder_nv12.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/clip_vit_b_32_image_encoder_nv12.hef"
fi

if item "[4/13] clip_vit_b_16_image_encoder (clip)"; then
    download_multi "$MODEL_BASE/clip/clip_vit_b_16_image_encoder.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/clip_vit_b_16_image_encoder.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/clip_vit_b_16_image_encoder.hef"
fi

if item "[5/13] scdepthv3 (depth)"; then
    download "$MODEL_BASE/depth/scdepthv3.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/scdepthv3.hef"
fi

if item "[6/13] paddle_ocr_v5_mobile_detection (ocr)"; then
    download "$MODEL_BASE/ocr/paddle_ocr_v5_mobile_detection.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/paddle_ocr_v5_mobile_detection.hef"
fi

# --- Tier 2: Multiple URL candidates ---

# CORE: DPM-critical. Custom 4-class model (person/vehicle/face/license_plate),
# NOT the coco-80 zoo build — a coco HEF at this path loads fine but its labels
# never match keep_labels, silently disarming the mask (2026-08 field incident).
if item "[7/13] hailo_yolov8n_384_640 (detection, 4-class person/vehicle/face)" --core; then
    core_model detection/hailo_yolov8n_384_640.hef \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/hailo_yolov8n_384_640_nv12.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/hailo_yolov8n_384_640.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/hailo_yolov8n.hef"
fi

# CORE: postproc JSON for the 4-class yolov8n detector. Required by
# camera-daemon DPM (DetectorSpec.post_json → HAL config_file → merged_vendor_json
# → p->labels) so the postprocess populates d.label ("person"/"vehicle"/"face");
# without it d.label is empty and keep_labels string-match never fires. Content
# is the authoritative 4-class label map (verbatim from the known-working shared
# configs/yolov8.json that model-showcase filters label=="face" against).
if item "[7b/13] hailo_yolov8n_384_640 postproc JSON (DPM label map)" --core; then
    core_model detection/hailo_yolov8n_384_640.json
fi

if item "[8/13] yolov5m_vehicles (detection)"; then
    download_multi "$MODEL_BASE/detection/yolov5m_vehicles.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/yolov5m_vehicles.hef" \
        "$S3_BASE/HailoNets/LPR/vehicle_detector/yolov5m_vehicles/hailo15h/2026-01-06/yolov5m_vehicles.hef"
fi

# CORE: plate detector for the license_plate mask channel (grid output, no
# JSON needed — DPM decodes the raw tensors itself).
if item "[9/13] tiny_yolov4_license_plates (detection)" --core; then
    core_model detection/tiny_yolov4_license_plates.hef \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/tiny_yolov4_license_plates.hef" \
        "$S3_BASE/HailoNets/LPR/lp_detector/tiny_yolov4_license_plates/hailo15h/2025-09-17/tiny_yolov4_license_plates.hef"
fi

if item "[10/13] lprnet (ocr)"; then
    download_multi "$MODEL_BASE/ocr/lprnet.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/lprnet.hef" \
        "$S3_BASE/HailoNets/LPR/ocr/lprnet/hailo15h/2025-09-17/lprnet.hef"
fi

if item "[11/13] paddle_ocr_v5_mobile_recognition_nv12 (ocr)"; then
    download_multi "$MODEL_BASE/ocr/paddle_ocr_v5_mobile_recognition_nv12.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.2.0/hailo15h/paddle_ocr_v5_mobile_recognition_nv12.hef" \
        "$S3_BASE/ModelZoo/Compiled/v5.3.0/hailo15h/paddle_ocr_v5_mobile_recognition_nv12.hef"
fi

# --- Tier 3: Special handling ---

# CORE: person silhouette segmentation. The public zoo build is a different
# compile that silently breaks DPM. Use the verified bundle, legacy DPM app,
# or LINKNET_SRC (file/URL); every source must match core-models.md5.
if item "[12/13] linknet_mbv1_ss_dpm_256 (segmentation)" --core; then
    core_model segmentation/linknet_mbv1_ss_dpm_256.hef
fi

if item "[13/13] Qwen3-VL-2B-Instruct (genai, ~3GB)"; then
    if $WITH_GENAI; then
        download "$MODEL_BASE/genai/Qwen3-VL-2B-Instruct.hef" \
            "$GENAI_BASE/Qwen3-VL-2B-Instruct.hef"
    else
        echo "  SKIP (opt-in: pass --with-genai)"
        inc SKIP
    fi
fi

# --- Summary ---

echo ""
echo "============================================"
echo " Summary: OK=$OK  FAIL=$FAIL  SKIP=$SKIP"
echo "============================================"

if [[ $FAIL -gt 0 ]]; then
    echo ""
    echo "Some models failed verification or installation; DPM requires all four trusted core files."
    exit 1
fi

echo ""
echo "Model files:"
find "$MODEL_BASE" -name "*.hef" -exec ls -lh {} \; 2>/dev/null | sort
find "$MODEL_BASE" -name "*.json" -exec ls -lh {} \; 2>/dev/null | sort

if $CORE_ONLY || $NO_SCAN; then
    exit 0
fi

# --- Auto-register new models via scan API ---
# POST via curl when available; busybox wget cannot POST, so fall back to the
# on-device python3. Both are best-effort: a miss just means the operator
# should restart platform-api (or re-run) to register the new files.
echo ""
SCAN_URL="http://localhost:8080/api/v1/ai/models/scan"
SCAN_RESULT=""
ensure_transport >/dev/null 2>&1 || true
if [[ -n "$CURL" ]]; then
    SCAN_RESULT=$("$CURL" -s -X POST "$SCAN_URL" -H "Authorization: Bearer "${AIPC_TOKEN_KEY:-}"" 2>/dev/null || true)
elif command -v python3 >/dev/null 2>&1; then
    SCAN_RESULT=$(python3 - "$SCAN_URL" "${AIPC_TOKEN_KEY:-}" <<'PYEOF' 2>/dev/null || true
import sys, urllib.request
url, token = sys.argv[1], sys.argv[2]
req = urllib.request.Request(url, method="POST",
                             headers={"Authorization": "Bearer " + token} if token else {})
with urllib.request.urlopen(req, timeout=10) as r:
    print(r.read().decode())
PYEOF
    )
fi
if [[ -n "$SCAN_RESULT" ]]; then
    echo "Model scan: $SCAN_RESULT"
else
    echo "Note: Could not reach platform-api scan endpoint."
    echo "Run to register: systemctl restart platform-api"
fi

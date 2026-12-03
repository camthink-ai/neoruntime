# NeoRuntime v1.2.0 application and MCU delivery

This checklist covers the Hailo-15 application tarball and its bundled MCU OTA
image. OS images are delivered separately. Release a candidate from a reviewed,
clean commit and retain the exact package, checksum, build log, and bench results.

## Release configuration

| Component | Required configuration |
| --- | --- |
| Build container | `zerobot/ne503-dev-env-full:4.0.23` |
| SDK | Poky 4.0.23, with **medialib 1.13.0**, mounted from the host |
| Supported OS range | `min_os_version = max_os_version = 1.13.0` |
| Machine / product | `hailo15-ne503` / `ne503` |
| Data schema | supported `[1]`, target `1` |
| Lens | `af0832` for this release candidate |
| MCU | `0.1.9`; rebuild with `RELEASE=1` |

The container's baked-in SDK contains medialib 1.12; the external 1.13.0 SDK
mount is required. Do not lower the OS floor or widen the compatibility range
without testing that combination. An `fg2009` package requires a separate build
and acceptance on that lens; an AF0832 result does not qualify it.

From the clean candidate checkout, use the same build configuration as CI:

```bash
VERSION=v1.2.0-rc.N # replace N with the agreed candidate number
SDK_DIR=/path/to/extracted-poky-4.0.23-medialib-1.13.0
make docker-pack-release \
  DOCKER_RELEASE_IMAGE=zerobot/ne503-dev-env-full:4.0.23 \
  DOCKER_RELEASE_SDK_HOST_DIR="$SDK_DIR" \
  VERSION="$VERSION" BUILD_MCU_FW=1 MCU_MAKE_ARGS=RELEASE=1 MODELS_REQUIRED=1 \
  AIPC_MIN_OS_VERSION=1.13.0 AIPC_MAX_OS_VERSION=1.13.0 \
  AIPC_SUPPORTED_DATA_SCHEMAS=1 AIPC_TARGET_DATA_SCHEMA=1 \
  LENS_PRODUCT=af0832
```

Retain the resolved container digest and SDK identity with the build log. These
parameters reproduce the configuration; timestamps in the package mean that a
rebuild is not guaranteed to have the same bytes. The package basename preserves
`VERSION` exactly, including its optional leading `v`.

## Core model identities

`scripts/core-models.md5` is the reviewed identity list, installed beside
`download_models.sh` in the package's `opt/aipc/bin/`. Its trusted baseline is the
four factory model artifacts committed under `models/` at `593dad0a`, including
the existing factory LinkNet pin. Do not approve a new digest merely because a
download or an existing device file produced it.

| Path relative to `models/` | Factory MD5 |
| --- | --- |
| `detection/hailo_yolov8n_384_640.hef` | `1e211318da0ef70885f5c94548f31416` |
| `detection/hailo_yolov8n_384_640.json` | `cbe215d93a3340486cd47aeaccd25f5c` |
| `segmentation/linknet_mbv1_ss_dpm_256.hef` | `a8384d45f5fe057673f0e76a2402133a` |
| `detection/tiny_yolov4_license_plates.hef` | `0e3979fd59e602c438cb9700f642630b` |

The release gate checks every core file's digest and format after staging. Use
the same offline, read-only gate to inspect the extracted deliverable; a magic
check alone cannot distinguish a different valid HEF build.
The verifier requires Bash, `md5sum`, and Python 3 or `jq` for JSON validation;
it does not require a network client. The supported device image already uses
Python 3 for the nginx route generator.

## Inspect the deliverable

Run from the candidate checkout after the build, keeping `VERSION` set to the
exact build input:

```bash
PACKAGE_DIR="$PWD/build/release"
(cd "$PACKAGE_DIR" && sha256sum --check "neoruntime-hailo15-$VERSION.tar.gz.sha256")
VERIFY_DIR="$(mktemp -d)"
tar -xzf "$PACKAGE_DIR/neoruntime-hailo15-$VERSION.tar.gz" -C "$VERIFY_DIR"
RELEASE_ROOT="$VERIFY_DIR/neoruntime-hailo15-$VERSION"
cat "$RELEASE_ROOT/VERSION"
cat "$RELEASE_ROOT/opt/aipc/app-manifest.json"
cat "$RELEASE_ROOT/opt/aipc/etc/product.yaml"
cmp scripts/core-models.md5 "$RELEASE_ROOT/opt/aipc/bin/core-models.md5"
bash "$RELEASE_ROOT/opt/aipc/bin/download_models.sh" \
  --verify-core --dest "$RELEASE_ROOT/opt/aipc/models"
test -s "$RELEASE_ROOT/opt/aipc/firmware/mcu/ne503_ota_package_v0.1.9.bin"
```

Confirm the recorded commit, candidate version, OS range, schema, and lens match
the approved configuration. The release workflow verifies and uploads exactly
the selected `.tar.gz` and its `.tar.gz.sha256` sidecar, and fails if either is
missing or checksum validation fails. Keep both files together for delivery.
The MCU `.hex` is a separate factory-programming artifact, not the field OTA
image bundled in this application package.

## Candidate acceptance

Record the package SHA-256, application/OS/MCU versions, lens, result, and relevant
logs for each case, using neutral bench aliases in shared records.

- [ ] Install on a clean OS 1.13.0 unit and an existing supported installation;
      verify first boot, repeated reboot, application services, and the recovery
      web/API channel.
- [ ] Check retention of accounts, network settings, stream configuration,
      application/model data, and calibration across application upgrade.
- [ ] Exercise AF0832 zoom, focus, iris, autofocus, day/night transitions, and
      light-path changes while streaming. Check OSD behavior, frame-rate/codec
      changes, saved stream settings, H.264 keyframes, and RS485 receive events.
- [ ] Run the packaged `--verify-core` against the installed model directory,
      then exercise person, face, and license-plate privacy masks. Include
      missing, corrupted, and different valid HEF inputs in the integrity checks;
      neither existing files nor local-copy paths may bypass verification.
- [ ] Start with an older MCU, confirm OTA reaches 0.1.9, and read the actual MCU
      version after reboot. Check equal/newer-version skips, MCU offline,
      rejected firmware, timeout, and an interrupted MCU OTA with recovery.
      Application startup alone does not prove MCU OTA succeeded: the wrapper
      logs failures and continues boot.
- [ ] Exercise failed/interrupted application deployment and restore the previous
      application from its backup. Confirm configuration/data remain intact and
      the recovery channel remains usable. MCU OTA only upgrades older versions;
      application rollback does **not** automatically downgrade the MCU. Validate
      the previous application's compatibility with MCU 0.1.9.

## Validation record and accepted limits

- All 57 offline model trust-chain scenarios and 16 packaging integration
  scenarios pass. They cover damaged existing files, wrong valid HEF builds,
  local/download/generated sources, interrupted writes, symlink entry points,
  source and staged-model rejection, and both tarball/checksum paths. The four
  committed production models also pass the pinned-manifest verifier. These
  checks are included in CI.
- The earlier `v1.2.0-rc.6` build at `593dad0a` completed with MCU 0.1.9, AF0832,
  OS range 1.13.0–1.13.0, and medialib 1.13.0. It predates these integrity and
  delivery changes and does not qualify the new package.
- The current host web suite reports **39/40 files and 395/398 tests passing**.
  Three existing failures in `web/src/test/storage.test.ts` remain open:
  invalid JSON returns a string instead of `null`; `hasItem` accepts invalid JSON;
  and storing `undefined` does not call the underlying `setItem`. This test file
  is unchanged from `593dad0a`. Do not describe the suite as fully passing.
- Host C++ checks for `rs485-event-hub`, `encoded-publisher-keyframe-gate`, and
  `keyframe-async-dispatch` pass (CTest 3/3, Release build with assertions enabled).
  These checks do not replace candidate device acceptance.
- A fresh candidate package build and the bench checklist above remain required.
  Attach the final automated-check results and record any explicit waivers before
  promotion; unchecked items are not passes.
- Production credential defaults remain unchanged by the release owner's explicit
  scope decision and are an accepted limitation of this delivery. Credential
  remediation is outside this change and is not a release blocker for this scope.

## Promote the candidate

After reviewing the candidate evidence, select the approved commit on the latest
`upstream/release/v1.2.0` and agree the final tag `v1.2.0`. Creating/pushing that
tag triggers the release workflow and publishes its resulting application package,
checksum, and host tools. Do this only as an explicit release action after
acceptance. A manual workflow dispatch on a branch can build a candidate without
publishing a GitHub release.

Build the final tag with `VERSION=v1.2.0`; do not rename an RC archive, because
its embedded version would remain the RC version. Verify the final package and
its checksum again, record its commit and SHA-256, and run a final install/reboot
smoke check before announcing availability.

Use an English release description, for example:

```markdown
NeoRuntime v1.2.0 delivers the Hailo-15 application runtime with MCU 0.1.9.

Compatibility: OS 1.13.0, medialib 1.13.0, hailo15-ne503, schema 1, AF0832 lens.
Upgrade the OS to the supported version before installing this application package.

Changes:
- Verify all four factory privacy-mask model files across existing, downloaded,
  copied, and packaged paths; reject mismatched builds and malformed files.
- Deliver the application tarball with a verified SHA-256 sidecar.
- Include the release branch's stream, light-path, OSD, and RS485 fixes.

Installation: download the tarball and its .sha256 file together; run
sha256sum --check <tarball>.sha256 before installing through the device update UI.
MCU OTA runs at boot and upgrades older MCU versions to 0.1.9.

Validation: <approved candidate commit, package SHA-256, checks and bench results>.
Known limitations: <remaining test failures and approved waivers>; production
credential defaults remain unchanged as an accepted release limitation.
Rollback: restore the previous application backup; MCU firmware is not
automatically downgraded with the application.
```

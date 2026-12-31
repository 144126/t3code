#!/bin/bash
# Builds our Android app, with Peel for speech, for fdroid.red9.me. ~/i/fdroid/publish t3code runs this.
set -euo pipefail
cd "$(dirname "$0")/.."
export T3CODE_RED9_VERSION_CODE=1 # raise it for every release
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 NODE_ENV=production NODE_OPTIONS=--max-old-space-size=4096
export ANDROID_HOME=${ANDROID_HOME:-$HOME/sdk/android}

pnpm exec expo prebuild --clean --platform android --no-install
# Every phone since about 2017 is arm64. Packed libraries make the download smaller.
# The shrinking step runs out of memory at the 2 GB set in ~/.gradle/gradle.properties.
(cd android && ./gradlew :app:assembleRelease "-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g" -PreactNativeArchitectures=arm64-v8a \
	-Pexpo.useLegacyPackaging=true -x lintVitalAnalyzeRelease -x lintVitalRelease </dev/null)

# The key lives outside git. Lose it and phones refuse every later update.
get() { grep "^$1=" ~/.config/t3code-red9/signing.properties | cut -d= -f2-; }
APK_PASS=$(get password); export APK_PASS
"$(ls -d "$ANDROID_HOME"/build-tools/* | tail -1)/apksigner" sign \
	--ks "$(get file)" --ks-key-alias "$(get alias)" --ks-pass env:APK_PASS \
	android/app/build/outputs/apk/release/app-release.apk

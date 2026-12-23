#!/bin/sh
# Rebuilds scripts/phone-audio.jar from PhoneAudio.java.
# Needs a JDK (11+) and Google's r8.jar:
#   https://dl.google.com/dl/android/maven2/com/android/tools/r8/8.5.35/r8-8.5.35.jar
# The stubs are only signatures to compile against; the phone has the real classes.
# Run: JAVA_HOME=/path/to/jdk R8=/path/to/r8.jar sh scripts/phone-audio/build.sh
set -e
cd "$(dirname "$0")"
OUT=build
rm -rf "$OUT"
mkdir -p "$OUT/stubs" "$OUT/main"
"$JAVA_HOME/bin/javac" --release 8 -nowarn -d "$OUT/stubs" $(find stubs -name '*.java')
"$JAVA_HOME/bin/javac" --release 8 -nowarn -cp "$OUT/stubs" -d "$OUT/main" PhoneAudio.java
"$JAVA_HOME/bin/java" -cp "$R8" com.android.tools.r8.D8 --release --min-api 30 \
  --lib "$JAVA_HOME" --classpath "$OUT/stubs" --output ../phone-audio.jar "$OUT"/main/*.class
rm -rf "$OUT"

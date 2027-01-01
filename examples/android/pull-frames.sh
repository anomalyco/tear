#!/bin/sh
# Run after a single Android test has finished. Set ANDROID_SERIAL for multiple devices.
set -eu
if [ "$#" -ne 2 ]; then
    echo "usage: sh pull-frames.sh DEVICE_DIR RECORDING" >&2
    exit 2
fi
case "$1" in
    /*) ;;
    *) echo "use the absolute device directory printed by the host" >&2; exit 2 ;;
esac
cd -- "$2"
if [ ! -f manifest.json ] || [ ! -f index.html ] || [ -e host ] || [ -L host ]; then
    echo "expected a finished recording with no host directory" >&2
    exit 1
fi

# Keep a partial transfer out of the viewer if adb stops halfway through.
stage=$(mktemp -d .tear-pull.XXXXXXXX)
adb pull "$1" "$stage/host"
if [ ! -f "$stage/host/artifacts.json" ]; then
    echo "no artifacts.json in $1, check the capture directory" >&2
    exit 1
fi
mv "$stage/host" host
rmdir "$stage"

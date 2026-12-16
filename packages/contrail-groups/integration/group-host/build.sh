#!/bin/sh
# Builds the group host image this suite runs: bluesky-social/group-host at v0.14.0 with
# private-network.patch (Snowglobe's own patch for 0.8.0, adapted to 0.14.0's sources), so the
# host trusts the network's own certificate authority and may reach its private addresses.
# Nothing else changes. Takes about 25 minutes the first time.
#
#   ./build.sh [path to a group-host checkout]     default: a fresh clone into a temp folder
set -eu
COMMIT=71a4abbfae8de45af217a2c23f1abb6a46a0fbc5 # v0.14.0
TAG=atmo-groups-grouphost:0.14.0-private
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ $# -gt 0 ]; then
	# A copy: the checkout itself is never changed.
	git -C "$1" archive "$COMMIT" | tar -x -C "$work"
else
	git -C "$work" init -q
	git -C "$work" remote add origin https://github.com/bluesky-social/group-host.git
	git -C "$work" fetch -q --depth 1 origin "$COMMIT"
	git -C "$work" checkout -q FETCH_HEAD
fi
(cd "$work" && patch -p1 -s < "$here/private-network.patch")
docker build --build-arg GROUP_HOST_COMMIT="$COMMIT" -t "$TAG" "$work"
echo "Built $TAG"

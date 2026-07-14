# Fork build entry points (see FORK.md).
.PHONY: desktop

# Build the desktop dmg (arm64) into release/.
desktop:
	./build.sh

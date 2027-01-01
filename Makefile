PREFIX     ?= $(HOME)/.local
BINDIR      = $(PREFIX)/bin
APPDIR      = $(PREFIX)/share/applications
ICONDIR     = $(PREFIX)/share/icons/hicolor/scalable/apps
EXTDIR      = $(PREFIX)/share/gemini-lite/extension
FLAGS_CONF  = $(HOME)/.config/helium-browser-flags.conf

TARGET      = target/release/gemini-lite
SOURCES     = Cargo.toml $(wildcard src/*.rs)
EXT_FILES   = manifest.json rules.json perf.js clean.css clean-rules.js clean.js background.js links.js

.PHONY: all test e2e bench check logs install uninstall clean

all: $(TARGET)

$(TARGET): $(SOURCES)
	cargo build --release

test:
	cargo test
	@if command -v node >/dev/null 2>&1; then \
		node tests/extension.test.js && \
		node --test tests/anti1211-and-hub.test.mjs; \
	fi

e2e:
	@command -v node >/dev/null 2>&1 && node tests/e2e-chromium-logs.mjs || true

bench:
	@command -v node >/dev/null 2>&1 && node scripts/bench-teamwork.mjs || true

logs:
	@test -f "$(HOME)/.local/share/gemini-lite/diagnostics.log" && tail -n 50 "$(HOME)/.local/share/gemini-lite/diagnostics.log" || echo "Aucun log de diagnostic."

check:
	cargo clippy --all-targets -- -D warnings
	@if command -v node >/dev/null 2>&1; then \
		for f in extension/*.js tests/*.js preview/*.mjs scripts/*.mjs; do node --check "$$f" || exit 1; done; \
		node -e 'for (const f of ["extension/manifest.json","extension/rules.json"]) JSON.parse(require("fs").readFileSync(f,"utf8")); console.log("Extension & scripts JS/JSON check OK");'; \
	fi

install: $(TARGET)
	install -Dm755 $(TARGET) $(BINDIR)/gemini-lite
	rm -rf "$(EXTDIR)"
	@for f in $(EXT_FILES); do \
		install -Dm644 "extension/$$f" "$(EXTDIR)/$$f"; \
	done
	install -Dm644 assets/gemini-lite.svg $(ICONDIR)/gemini-lite.svg
	install -d $(APPDIR)
	sed "s|@BINDIR@|$(BINDIR)|g" assets/gemini-lite.desktop > $(APPDIR)/gemini-lite.desktop
	chmod 644 $(APPDIR)/gemini-lite.desktop
	"$(BINDIR)/gemini-lite" --install-native-host
	@mkdir -p "$(HOME)/.config"
	@if ! grep -Eq -- "^--load-extension=([^,]*,)*$(EXTDIR)(,|$$)" "$(FLAGS_CONF)" 2>/dev/null; then \
		printf '%s\n%s\n' "# GeminiLite Clean UI extension (auto-loaded by helium-wrapper)" "--load-extension=$(EXTDIR)" >> "$(FLAGS_CONF)"; \
	fi
	@if ! grep -q -- "^--ozone-platform-hint=" "$(FLAGS_CONF)" 2>/dev/null && \
	    ! grep -q -- "^--ozone-platform=" "$(FLAGS_CONF)" 2>/dev/null; then \
		printf '%s\n%s\n' "# GeminiLite native Wayland (crisp fractional scaling + 180 Hz frame pacing)" "--ozone-platform-hint=auto" >> "$(FLAGS_CONF)"; \
	fi
	@if ! grep -qxF -- "--enable-gpu-rasterization" "$(FLAGS_CONF)" 2>/dev/null; then \
		printf '%s\n' "--enable-gpu-rasterization" >> "$(FLAGS_CONF)"; \
	fi
	@if ! grep -qxF -- "--enable-zero-copy" "$(FLAGS_CONF)" 2>/dev/null; then \
		printf '%s\n' "--enable-zero-copy" >> "$(FLAGS_CONF)"; \
	fi
	@command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t $(PREFIX)/share/icons/hicolor || true
	@command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database $(APPDIR) || true

uninstall:
	rm -f $(BINDIR)/gemini-lite $(ICONDIR)/gemini-lite.svg $(APPDIR)/gemini-lite.desktop
	rm -rf $(PREFIX)/share/gemini-lite
	rm -f "$(HOME)/.config/net.imput.helium/NativeMessagingHosts/com.geminilite.opener.json"
	@if [ -f "$(FLAGS_CONF)" ]; then \
		sed -i \
			-e '\|^# GeminiLite Clean UI|d' \
			-e '\|^--load-extension=$(EXTDIR)$$|d' \
			-e '\|^# GeminiLite native Wayland|d' \
			-e '\|^--ozone-platform-hint=auto$$|d' \
			`# Legacy GPU acceleration flags from older GeminiLite versions` \
			-e '\|^# GeminiLite GPU acceleration|d' \
			-e '\|^--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE$$|d' \
			-e '\|^--enable-gpu-rasterization$$|d' \
			-e '\|^--enable-zero-copy$$|d' \
			"$(FLAGS_CONF)"; \
	fi

clean:
	cargo clean

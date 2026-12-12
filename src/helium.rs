use std::env;
use std::fs;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::dbus::{self, PortalTheme};
use crate::prefs;

const HELIUM_DIR: &str = "/opt/helium-browser-bin";
const HELIUM_BIN: &str = "/opt/helium-browser-bin/helium";
const HELIUM_WRAPPER: &str = "/opt/helium-browser-bin/helium-wrapper";
const SYS_FLAGS_CONF: &str = "/etc/helium-browser-flags.conf";
const GEMINI_URL: &str = "https://gemini.google.com/app";
const DISK_CACHE_SIZE_BYTES: &str = "268435456";
const GPU_MEM_LIMIT_MB: &str = "128";
const RASTER_THREADS: &str = "2";
const ISOLATED_JS_FLAGS: &str = "--max-semi-space-size=2 --memory-reducer-for-small-heaps --flush-bytecode --flush-baseline-code";

// Vulkan is incompatible with --ozone-platform=wayland in Helium 158; applied on X11 only.
const GPU_FEATURES: &[&str] = &["Vulkan", "DefaultANGLEVulkan", "VulkanFromANGLE"];

// Verified against Helium 0.22.7.1 (Chromium 158): zero dead feature names, zero Gemini UX compromise.
// Disables browser-chrome bloat & SpareRendererForSitePerProcess (~80 MB idle renderer saved in --app mode).
const ISOLATED_DISABLE_FEATURES: &[&str] = &[
    "SpareRendererForSitePerProcess",
    "Prerender2",
    "MediaRouter",
    "OptimizationHints",
    "OptimizationTargetPrediction",
    "Translate",
    "AutofillServerCommunication",
    "ReadingList",
    "LiveCaption",
    "HeavyAdIntervention",
    "PreloadMediaEngagementData",
    "LensOverlay",
    "GlobalMediaControls",
    "TabHoverCardImages",
    "ShoppingList",
    "HistoryEmbeddings",
    "Compose",
    "WallpaperSearch",
    "Glic",
    "HistoryClusters",
    "SegmentationPlatform",
    "BackForwardCache",
    "MemoryCacheStrongReference",
    "PartitionAllocLargeThreadCacheSize",
    "PartitionAllocLargeEmptySlotSpanRing",
    "V8ScavengerHigherCapacity",
    "LessAggressiveParkableString",
    "AttributionReporting",
    "BrowsingTopics",
    "Fledge",
    "InterestGroupStorage",
];

const ISOLATED_ENABLE_FEATURES: &[&str] = &[
    "UseZstdForParkableStrings",
    "CompressParkableStrings",
    "ANGLETrimMemory",
    "ReclaimOldPrepaintTiles",
    "ReclaimPrepaintTilesWhenIdle",
    "EvictionUnlocksResources",
    "ThrottleRepeatedNoDamageFrames",
    "MemoryCacheIntelligentPruning",
    "MemoryPurgeInBackground",
    "MemoryPurgeOnFreeze",
    "PartitionAllocMemoryReclaimer",
    "PartitionAllocUseDenserDistribution",
    "PartitionAllocSortSmallerSlotSpanFreeLists",
    "V8MemoryReducer",
    "V8MemoryReducerDelay:V8MemoryReducerDelayInSeconds/2",
    "Canvas2DHibernation",
    "Canvas2DHibernationReleaseTransferMemory",
    "Canvas2DReclaimUnusedResources",
    "AlignWakeUps",
    "IntensiveWakeUpThrottling",
];

// Verified CLI switches in Helium 0.22.7.1 (Chromium 158).
const ISOLATED_COLD_START_FLAGS: &[&str] = &[
    "--process-per-site",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-component-extensions-with-background-pages",
    "--disable-background-networking",
    "--disable-sync",
    "--no-pings",
    "--disable-breakpad",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LaunchMode {
    pub isolated: bool,
    pub app_mode: bool,
}

pub fn launch(
    mode: LaunchMode,
    ext_dir: &Path,
    profile_dir: &Path,
    portal_theme: Option<PortalTheme>,
) {
    let host_bin = crate::native_host::resolve_host_binary();
    if mode.isolated {
        let _ = fs::create_dir_all(profile_dir);
        prefs::prepare_isolated_profile(profile_dir);
        let _ = crate::native_host::ensure_manifest(profile_dir, &host_bin);
    } else {
        let shared_dir = crate::native_host::shared_helium_profile_dir();
        if fs::metadata(&shared_dir).is_ok() {
            let _ = crate::native_host::ensure_manifest(&shared_dir, &host_bin);
        }
    }
    let wayland_active = is_wayland_session();
    let has_vulkan_icd = has_hardware_vulkan_icd();
    let effective_portal_theme = if mode.isolated && wayland_active {
        portal_theme.unwrap_or_else(dbus::query_portal_theme_oneshot)
    } else {
        PortalTheme::Unavailable
    };

    let mut last_err = None;

    if Path::new(HELIUM_BIN).is_file() {
        let config_flags = load_system_and_user_flags();
        let args = build_direct_args(
            mode,
            config_flags,
            ext_dir,
            profile_dir,
            wayland_active,
            effective_portal_theme,
            has_vulkan_icd,
        );
        let ld_path = build_ld_library_path(env::var("LD_LIBRARY_PATH").ok().as_deref());

        // Direct POSIX execve: replaces gemini-lite without an extra fork().
        last_err = Some(
            Command::new(HELIUM_BIN)
                .args(&args)
                .env("CHROME_VERSION_EXTRA", "Arch Linux")
                .env("CHROME_WRAPPER", HELIUM_WRAPPER)
                .env("LD_LIBRARY_PATH", ld_path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .exec(),
        );
    }

    // Fallback (only reached if direct exec failed or binary is missing).
    let fallback_args = if mode.isolated {
        build_direct_args(
            mode,
            Vec::new(),
            ext_dir,
            profile_dir,
            wayland_active,
            effective_portal_theme,
            has_vulkan_icd,
        )
    } else if mode.app_mode {
        vec![format!("--app={GEMINI_URL}")]
    } else {
        vec!["--class=gemini-lite".to_string(), GEMINI_URL.to_string()]
    };
    for bin in ["helium-browser", HELIUM_WRAPPER] {
        last_err = Some(
            Command::new(bin)
                .args(&fallback_args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .exec(),
        );
    }

    if let Some(err) = last_err {
        eprintln!("Erreur: impossible de lancer Helium ({err})");
    } else {
        eprintln!("Erreur: impossible de lancer Helium (binaire introuvable)");
    }
    std::process::exit(1);
}

fn is_wayland_session() -> bool {
    env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
}

fn has_hardware_vulkan_icd() -> bool {
    let is_hw_json = |p: &Path| {
        p.extension().is_some_and(|e| e == "json")
            && p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| {
                    let lower = n.to_ascii_lowercase();
                    !lower.contains("lvp") && !lower.contains("swiftshader")
                })
    };
    for var in ["VK_DRIVER_FILES", "VK_ICD_FILENAMES"] {
        if let Ok(val) = env::var(var)
            && !val.is_empty()
        {
            return val.split(':').map(Path::new).any(|p| p.is_file() && is_hw_json(p));
        }
    }
    for dir in ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"] {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && is_hw_json(&p) {
                    return true;
                }
            }
        }
    }
    false
}

fn build_ld_library_path(existing: Option<&str>) -> String {
    build_ld_library_path_with_dirs(
        existing,
        Path::new(&format!("{HELIUM_DIR}/lib")).is_dir(),
        Path::new(&format!("{HELIUM_DIR}/lib.target")).is_dir(),
    )
}

fn build_ld_library_path_with_dirs(
    existing: Option<&str>,
    has_lib: bool,
    has_lib_target: bool,
) -> String {
    let mut parts = vec![HELIUM_DIR.to_string()];
    if has_lib {
        parts.push(format!("{HELIUM_DIR}/lib"));
    }
    if has_lib_target {
        parts.push(format!("{HELIUM_DIR}/lib.target"));
    }
    if let Some(prev) = existing.filter(|s| !s.is_empty()) {
        parts.push(prev.to_string());
    }
    parts.join(":")
}

fn load_system_and_user_flags() -> Vec<String> {
    let mut flags = Vec::with_capacity(16);
    for path in [
        PathBuf::from(SYS_FLAGS_CONF),
        crate::config_dir().join("helium-browser-flags.conf"),
    ] {
        if let Ok(content) = fs::read_to_string(path) {
            parse_flags_content(&content, &mut flags);
        }
    }
    if let Ok(env_flags) = env::var("HELIUM_USER_FLAGS")
        && !env_flags.is_empty()
    {
        tokenize_line(&env_flags, &mut flags);
    }
    flags
}

fn parse_flags_content(content: &str, out: &mut Vec<String>) {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // Mirror helium-wrapper safety: ignore lines containing command substitution.
        if trimmed.contains("$(") || trimmed.contains('`') {
            continue;
        }
        tokenize_line(trimmed, out);
    }
}

fn tokenize_line(line: &str, out: &mut Vec<String>) {
    let mut cur = String::new();
    let mut in_token = false;
    let mut quote = 0u8;
    let mut chars = line.chars().peekable();

    while let Some(c) = chars.next() {
        match (quote, c) {
            (b'\'', '\'') | (b'"', '"') => quote = 0,
            (b'\'', _) => cur.push(c),
            (b'"', '\\') if matches!(chars.peek(), Some('"' | '\\')) => cur.push(chars.next().unwrap()),
            (b'"', _) => cur.push(c),
            (0, '\'' | '"') => {
                quote = c as u8;
                in_token = true;
            }
            (0, '\\') => {
                in_token = true;
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            }
            (0, c) if c.is_whitespace() => {
                if in_token {
                    out.push(std::mem::take(&mut cur));
                    in_token = false;
                }
            }
            (0, _) => {
                in_token = true;
                cur.push(c);
            }
            _ => unreachable!(),
        }
    }
    if in_token {
        out.push(cur);
    }
}

#[derive(Default)]
struct FlagMerger {
    enable_features: Vec<String>,
    disable_features: Vec<String>,
    other: Vec<String>,
}

fn feature_base(feat: &str) -> &str {
    feat.split(':').next().unwrap_or(feat)
}

impl FlagMerger {
    fn push_feature_csv(target: &mut Vec<String>, csv: &str) {
        for feat in csv.split(',').map(str::trim).filter(|f| !f.is_empty()) {
            let base = feature_base(feat);
            if !target.iter().any(|existing| feature_base(existing) == base) {
                target.push(feat.to_string());
            }
        }
    }

    fn has_feature(list: &[String], feat: &str) -> bool {
        let base = feature_base(feat);
        list.iter().any(|f| feature_base(f) == base)
    }

    fn remove_features(list: &mut Vec<String>, to_remove: &[&str]) {
        list.retain(|f| {
            let base = feature_base(f);
            !to_remove.iter().any(|r| feature_base(r) == base)
        });
    }

    fn has_prefix(&self, prefix: &str) -> bool {
        self.other.iter().any(|f| f.starts_with(prefix))
    }

    fn set_or_replace_prefix(&mut self, prefix: &str, full_flag: String) {
        if let Some(slot) = self.other.iter_mut().find(|f| f.starts_with(prefix)) {
            *slot = full_flag;
        } else {
            self.other.push(full_flag);
        }
    }

    fn push_unique(&mut self, flag: &str) {
        if !self.other.iter().any(|f| f == flag) {
            self.other.push(flag.to_string());
        }
    }

    fn push_config_flag(&mut self, flag: String) {
        if let Some(csv) = flag.strip_prefix("--enable-features=") {
            Self::push_feature_csv(&mut self.enable_features, csv);
        } else if let Some(csv) = flag.strip_prefix("--disable-features=") {
            Self::push_feature_csv(&mut self.disable_features, csv);
        } else if flag.starts_with("--app=") {
            // Launcher always sets its own --app=https://gemini.google.com/app at the end.
        } else if let Some(prefix) = single_value_prefix(&flag) {
            self.set_or_replace_prefix(prefix, flag);
        } else if !self.other.iter().any(|f| f == &flag) {
            self.other.push(flag);
        }
    }

    fn finish(mut self, app_url: &str, app_mode: bool) -> Vec<String> {
        if !self.enable_features.is_empty() {
            self.other.push(format!(
                "--enable-features={}",
                self.enable_features.join(",")
            ));
        }
        if !self.disable_features.is_empty() {
            self.other.push(format!(
                "--disable-features={}",
                self.disable_features.join(",")
            ));
        }
        if app_mode {
            self.other.push(format!("--app={app_url}"));
        } else {
            if !self.has_prefix("--class=") {
                self.push_unique("--class=gemini-lite");
            }
            self.other.push(app_url.to_string());
        }
        self.other
    }
}

fn single_value_prefix(flag: &str) -> Option<&'static str> {
    const PREFIXES: &[&str] = &[
        "--user-data-dir=",
        "--load-extension=",
        "--disable-extensions-except=",
        "--disk-cache-dir=",
        "--disk-cache-size=",
        "--ozone-platform-hint=",
        "--ozone-platform=",
        "--ui-toolkit=",
        "--gtk-version=",
        "--origin-to-force-quic-on=",
        "--use-gl=",
        "--use-angle=",
        "--force-gpu-mem-available-mb=",
        "--gpu-rasterization-msaa-sample-count=",
        "--num-raster-threads=",
        "--js-flags=",
        "--class=",
    ];
    PREFIXES.iter().copied().find(|p| flag.starts_with(p))
}

fn build_direct_args(
    mode: LaunchMode,
    config_flags: Vec<String>,
    ext_dir: &Path,
    profile_dir: &Path,
    wayland_active: bool,
    portal_theme: PortalTheme,
    has_vulkan_icd: bool,
) -> Vec<String> {
    let mut merger = FlagMerger::default();
    for flag in config_flags {
        merger.push_config_flag(flag);
    }

    // Direct Wayland selection when WAYLAND_DISPLAY is active (avoids X11/Wayland probe),
    // while strictly respecting any explicit --ozone-platform= or non-auto hint in config.
    if merger.has_prefix("--ozone-platform=") {
        merger.other.retain(|f| f != "--ozone-platform-hint=auto");
    } else {
        let explicit_hint = merger
            .other
            .iter()
            .find(|f| f.starts_with("--ozone-platform-hint="))
            .is_some_and(|f| f != "--ozone-platform-hint=auto");

        if !explicit_hint {
            if wayland_active {
                merger.other.retain(|f| f != "--ozone-platform-hint=auto");
                merger.push_unique("--ozone-platform=wayland");
            } else {
                merger.push_unique("--ozone-platform-hint=auto");
            }
        }
    }

    let use_wayland = merger.other.iter().any(|f| {
        f == "--ozone-platform=wayland" || (wayland_active && f == "--ozone-platform-hint=wayland")
    });

    if use_wayland {
        // Wayland in Helium 158 uses EGL/GL; Vulkan triggers a surface-factory error and extra RADV probe.
        FlagMerger::remove_features(&mut merger.enable_features, GPU_FEATURES);
        if has_vulkan_icd && !merger.has_prefix("--use-gl=") && !merger.has_prefix("--use-angle=") {
            merger.push_unique("--use-gl=angle");
            merger.push_unique("--use-angle=vulkan");
        }
    } else {
        for feat in GPU_FEATURES {
            if !FlagMerger::has_feature(&merger.disable_features, feat) {
                FlagMerger::push_feature_csv(&mut merger.enable_features, feat);
            }
        }
    }
    merger.push_unique("--enable-gpu-rasterization");
    merger.push_unique("--enable-zero-copy");

    if mode.isolated {
        merger.other.retain(|f| f != "--disable-extensions");
        merger.set_or_replace_prefix(
            "--user-data-dir=",
            format!("--user-data-dir={}", profile_dir.display()),
        );
        merger.set_or_replace_prefix(
            "--load-extension=",
            format!("--load-extension={}", ext_dir.display()),
        );
        merger.set_or_replace_prefix(
            "--disable-extensions-except=",
            format!("--disable-extensions-except={}", ext_dir.display()),
        );
        // Keep persistent NVMe Cache + V8 Code Cache inside the isolated profile
        // (respecting any explicit --disk-cache-dir= or --disk-cache-size= in config).
        if !merger.has_prefix("--disk-cache-size=") {
            merger.push_unique(&format!("--disk-cache-size={DISK_CACHE_SIZE_BYTES}"));
        }
        if !merger.has_prefix("--force-gpu-mem-available-mb=") {
            merger.push_unique(&format!("--force-gpu-mem-available-mb={GPU_MEM_LIMIT_MB}"));
        }
        if !merger.has_prefix("--gpu-rasterization-msaa-sample-count=") {
            merger.push_unique("--gpu-rasterization-msaa-sample-count=0");
        }
        if !merger.has_prefix("--num-raster-threads=") {
            merger.push_unique(&format!("--num-raster-threads={RASTER_THREADS}"));
        }
        if !merger.has_prefix("--js-flags=") {
            merger.push_unique(&format!("--js-flags={ISOLATED_JS_FLAGS}"));
        }
        for flag in ISOLATED_COLD_START_FLAGS {
            merger.push_unique(flag);
        }
        for feat in ISOLATED_ENABLE_FEATURES {
            if !FlagMerger::has_feature(&merger.disable_features, feat)
                && !FlagMerger::has_feature(&merger.enable_features, feat)
            {
                FlagMerger::push_feature_csv(&mut merger.enable_features, feat);
            }
        }
        for feat in ISOLATED_DISABLE_FEATURES {
            if !FlagMerger::has_feature(&merger.enable_features, feat) {
                FlagMerger::push_feature_csv(&mut merger.disable_features, feat);
            }
        }
        if use_wayland
            && portal_theme != PortalTheme::Unavailable
            && !merger.has_prefix("--ui-toolkit=")
            && !merger.has_prefix("--gtk-version=")
        {
            merger.push_unique("--ui-toolkit=fallback");
            merger.push_unique("--enable-wayland-ime");
            if portal_theme == PortalTheme::Dark {
                merger.push_unique("--force-dark-mode");
            }
        }
    }

    merger.finish(GEMINI_URL, mode.app_mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_flags_content_comments_quotes_and_safety() {
        let conf = r#"
# Comment line
   # Indented comment
--load-extension=/home/eren/.local/share/gemini-lite/extension
--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE
--custom-arg="hello world" --single='foo bar'
--unsafe=$(whoami)
--unsafe2=`id`
"#;
        let mut flags = Vec::new();
        parse_flags_content(conf, &mut flags);
        assert_eq!(
            flags,
            vec![
                "--load-extension=/home/eren/.local/share/gemini-lite/extension",
                "--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE",
                "--custom-arg=hello world",
                "--single=foo bar",
            ]
        );
    }

    const ISO_APP: LaunchMode = LaunchMode {
        isolated: true,
        app_mode: true,
    };
    const SHARED_APP: LaunchMode = LaunchMode {
        isolated: false,
        app_mode: true,
    };

    #[test]
    fn test_build_direct_args_isolated_wayland_and_persistent_cache() {
        let conf_flags = vec![
            "--load-extension=/some/other/ext".to_string(),
            "--disable-extensions".to_string(),
            "--ozone-platform-hint=auto".to_string(),
            "--enable-features=Vulkan:param/1,CustomFeat".to_string(),
            "--disable-features=ExistingDisabled,Translate".to_string(),
            "--enable-gpu-rasterization".to_string(),
            "--enable-zero-copy".to_string(),
        ];
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");

        let args = build_direct_args(ISO_APP, conf_flags, ext, prof, true, PortalTheme::Dark, true);

        assert_eq!(
            args.iter()
                .filter(|a| a.starts_with("--load-extension="))
                .count(),
            1
        );
        assert!(args.contains(
            &"--load-extension=/home/eren/.local/share/gemini-lite/extension".to_string()
        ));
        assert!(
            args.contains(
                &"--disable-extensions-except=/home/eren/.local/share/gemini-lite/extension"
                    .to_string()
            )
        );
        assert!(
            args.contains(
                &"--user-data-dir=/home/eren/.local/share/gemini-lite/profile".to_string()
            )
        );
        assert!(!args.iter().any(|a| a.starts_with("--disk-cache-dir=")));
        assert!(args.contains(&"--disk-cache-size=268435456".to_string()));
        assert!(args.contains(&"--process-per-site".to_string()));
        assert!(
            !args
                .iter()
                .any(|a| a.starts_with("--origin-to-force-quic-on="))
        );
        assert!(args.contains(&"--ui-toolkit=fallback".to_string()));
        assert!(args.contains(&"--enable-wayland-ime".to_string()));
        assert!(args.contains(&"--force-dark-mode".to_string()));
        assert_eq!(
            args.iter()
                .filter(|a| a.starts_with("--ozone-platform"))
                .count(),
            1
        );
        assert!(args.contains(&"--ozone-platform=wayland".to_string()));
        assert!(args.contains(&"--use-gl=angle".to_string()));
        assert!(args.contains(&"--use-angle=vulkan".to_string()));
        assert!(args.contains(&"--force-gpu-mem-available-mb=128".to_string()));
        assert!(args.contains(&"--gpu-rasterization-msaa-sample-count=0".to_string()));
        assert!(args.contains(&"--num-raster-threads=2".to_string()));
        assert!(args.contains(&format!("--js-flags={ISOLATED_JS_FLAGS}")));
        assert_eq!(
            args.iter()
                .filter(|a| a.starts_with("--enable-features="))
                .count(),
            1
        );
        let enabled = args
            .iter()
            .find(|a| a.starts_with("--enable-features="))
            .unwrap();
        assert!(enabled.contains("CustomFeat"));
        assert!(!enabled.contains("Vulkan"));
        for feat in ISOLATED_ENABLE_FEATURES {
            assert!(enabled.contains(feat), "missing enabled feature {feat}");
        }
        assert_eq!(
            args.iter()
                .filter(|a| a.starts_with("--disable-features="))
                .count(),
            1
        );
        let disabled = args
            .iter()
            .find(|a| a.starts_with("--disable-features="))
            .unwrap();
        assert!(disabled.contains("ExistingDisabled"));
        assert!(disabled.contains("SpareRendererForSitePerProcess"));
        assert!(!disabled.contains("NetworkServiceOutOfProcess"));
        assert!(!disabled.contains("AudioServiceOutOfProcess"));
        for feat in ISOLATED_DISABLE_FEATURES {
            assert!(disabled.contains(feat), "missing disabled feature {feat}");
        }
        assert!(!args.iter().any(|a| a == "--disable-extensions"));
        assert!(!args.iter().any(|a| a.contains("--password-store=")));
        assert_eq!(
            args.last().map(String::as_str),
            Some("--app=https://gemini.google.com/app")
        );
    }

    #[test]
    fn test_window_mode_omits_app_flag_and_sets_class() {
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");
        let mode = LaunchMode {
            isolated: true,
            app_mode: false,
        };
        let args = build_direct_args(mode, vec![], ext, prof, true, PortalTheme::Dark, true);
        assert!(!args.iter().any(|a| a.starts_with("--app=")));
        assert!(args.contains(&"--class=gemini-lite".to_string()));
        assert_eq!(
            args.last().map(String::as_str),
            Some("https://gemini.google.com/app")
        );
    }

    #[test]
    fn test_portal_theme_and_toolkit_overrides() {
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");

        let light = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Light, false);
        assert!(light.contains(&"--ui-toolkit=fallback".to_string()));
        assert!(light.contains(&"--enable-wayland-ime".to_string()));
        assert!(!light.iter().any(|a| a == "--force-dark-mode"));
        assert!(!light.iter().any(|a| a == "--use-angle=vulkan"));

        let unavailable =
            build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Unavailable, false);
        assert!(!unavailable.iter().any(|a| a == "--ui-toolkit=fallback"));
        assert!(!unavailable.iter().any(|a| a == "--enable-wayland-ime"));
        assert!(!unavailable.iter().any(|a| a == "--force-dark-mode"));

        let user_gtk = build_direct_args(
            ISO_APP,
            vec!["--ui-toolkit=gtk".to_string()],
            ext,
            prof,
            true,
            PortalTheme::Dark,
            false,
        );
        assert!(user_gtk.contains(&"--ui-toolkit=gtk".to_string()));
        assert!(!user_gtk.iter().any(|a| a == "--ui-toolkit=fallback"));
        assert!(!user_gtk.iter().any(|a| a == "--force-dark-mode"));

        let user_gtk4 = build_direct_args(
            ISO_APP,
            vec!["--gtk-version=4".to_string()],
            ext,
            prof,
            true,
            PortalTheme::Dark,
            false,
        );
        assert!(user_gtk4.contains(&"--gtk-version=4".to_string()));
        assert!(!user_gtk4.iter().any(|a| a == "--ui-toolkit=fallback"));
    }

    #[test]
    fn test_respects_user_disk_cache_and_explicit_ozone_and_no_wayland() {
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");

        let conf = vec![
            "--disk-cache-dir=/custom/cache".to_string(),
            "--disk-cache-size=536870912".to_string(),
            "--ozone-platform-hint=auto".to_string(),
            "--ozone-platform=x11".to_string(),
        ];
        let args = build_direct_args(ISO_APP, conf, ext, prof, true, PortalTheme::Dark, true);
        assert!(args.contains(&"--disk-cache-dir=/custom/cache".to_string()));
        assert!(args.contains(&"--disk-cache-size=536870912".to_string()));
        assert_eq!(
            args.iter()
                .filter(|a| a.starts_with("--disk-cache-size="))
                .count(),
            1
        );
        assert!(args.contains(&"--ozone-platform=x11".to_string()));
        assert!(!args.iter().any(|a| a == "--ozone-platform=wayland"));
        assert!(!args.iter().any(|a| a == "--ozone-platform-hint=auto"));
        assert!(!args.iter().any(|a| a == "--ui-toolkit=fallback"));
        let enabled = args
            .iter()
            .find(|a| a.starts_with("--enable-features="))
            .unwrap();
        assert!(enabled.contains("Vulkan"));
        assert!(enabled.contains("DefaultANGLEVulkan"));
        assert!(enabled.contains("VulkanFromANGLE"));

        let args_no_wl =
            build_direct_args(ISO_APP, vec![], ext, prof, false, PortalTheme::Dark, true);
        assert!(args_no_wl.contains(&"--ozone-platform-hint=auto".to_string()));
        assert!(!args_no_wl.iter().any(|a| a == "--ui-toolkit=fallback"));
        assert!(
            !args_no_wl
                .iter()
                .any(|a| a.starts_with("--disk-cache-dir="))
        );
        assert!(args_no_wl.contains(&"--disk-cache-size=268435456".to_string()));
    }

    #[test]
    fn test_build_direct_args_shared_preserves_profile() {
        let conf_flags = vec![
            "--load-extension=/home/eren/.local/share/gemini-lite/extension".to_string(),
            "--ozone-platform-hint=x11".to_string(),
            "--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".to_string(),
        ];
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");

        let args = build_direct_args(
            SHARED_APP,
            conf_flags,
            ext,
            prof,
            true,
            PortalTheme::Dark,
            false,
        );

        assert!(!args.iter().any(|a| a.starts_with("--user-data-dir=")));
        assert!(
            !args
                .iter()
                .any(|a| a.starts_with("--disable-extensions-except="))
        );
        assert!(!args.iter().any(|a| a.starts_with("--disk-cache-dir=")));
        assert!(!args.iter().any(|a| a.starts_with("--disk-cache-size=")));
        assert!(!args.iter().any(|a| a.starts_with("--disable-features=")));
        assert!(!args.iter().any(|a| a == "--ui-toolkit=fallback"));
        assert!(!args.iter().any(|a| a == "--process-per-site"));
        assert!(
            !args
                .iter()
                .any(|a| a.starts_with("--origin-to-force-quic-on="))
        );
        assert!(args.contains(&"--ozone-platform-hint=x11".to_string()));
        assert!(!args.iter().any(|a| a == "--ozone-platform=wayland"));
        assert!(args.contains(&"--enable-gpu-rasterization".to_string()));
        assert!(args.contains(&"--enable-zero-copy".to_string()));
        assert_eq!(
            args.last().map(String::as_str),
            Some("--app=https://gemini.google.com/app")
        );

        let shared_wl = build_direct_args(
            SHARED_APP,
            vec!["--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".to_string()],
            ext,
            prof,
            true,
            PortalTheme::Dark,
            false,
        );
        assert!(!shared_wl.iter().any(|a| a.starts_with("--enable-features=")));
        assert!(!shared_wl.iter().any(|a| a == "--ui-toolkit=fallback"));
    }

    #[test]
    fn test_user_overrides_for_gpu_v8_and_features_respected() {
        let ext = Path::new("/home/eren/.local/share/gemini-lite/extension");
        let prof = Path::new("/home/eren/.local/share/gemini-lite/profile");
        let conf = vec![
            "--use-angle=gl-egl".to_string(),
            "--force-gpu-mem-available-mb=256".to_string(),
            "--js-flags=--max-semi-space-size=8".to_string(),
            "--disable-features=V8MemoryReducerDelay".to_string(),
        ];
        let args = build_direct_args(ISO_APP, conf, ext, prof, true, PortalTheme::Dark, true);
        assert!(args.contains(&"--use-angle=gl-egl".to_string()));
        assert!(!args.iter().any(|a| a == "--use-angle=vulkan"));
        assert!(args.contains(&"--force-gpu-mem-available-mb=256".to_string()));
        assert!(args.contains(&"--js-flags=--max-semi-space-size=8".to_string()));
        let enabled = args
            .iter()
            .find(|a| a.starts_with("--enable-features="))
            .unwrap();
        assert!(!enabled.contains("V8MemoryReducerDelay"));
    }

    #[test]
    fn test_build_ld_library_path() {
        assert_eq!(
            build_ld_library_path_with_dirs(None, false, false),
            "/opt/helium-browser-bin"
        );
        assert_eq!(
            build_ld_library_path_with_dirs(Some("/usr/local/lib"), false, false),
            "/opt/helium-browser-bin:/usr/local/lib"
        );
        assert_eq!(
            build_ld_library_path_with_dirs(Some("/usr/local/lib"), true, true),
            "/opt/helium-browser-bin:/opt/helium-browser-bin/lib:/opt/helium-browser-bin/lib.target:/usr/local/lib"
        );
    }
}

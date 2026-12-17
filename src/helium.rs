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
const RASTER_THREADS: &str = "4";

// Vulkan is incompatible with --ozone-platform=wayland in Helium 158; applied on X11 only.
const GPU_FEATURES: &[&str] = &["Vulkan", "DefaultANGLEVulkan", "VulkanFromANGLE"];

// Features that MUST stay disabled in the isolated Gemini profile even if present in user/system flags,
// preventing Helium anti-fingerprinting noise, tab freezing, and broken DBSC deferral from causing (1211).
const ANTI_1211_FORCED_DISABLED: &[&str] = &[
    "HeliumNoise", "HeliumNoiseCanvas", "HeliumNoiseAudio", "HeliumNoiseCpuCores",
    "ForceThirdPartyCookieBlocking", "InfiniteTabsFreezing", "CalculateNativeWinOcclusion",
    "EnableBoundSessionCredentials", "DeviceBoundSessions", "BlockV8OptimizerOnUnfamiliarSites",
    "SpoofWebGLInfo", "RemoveClientHints", "ReducedSystemInfo",
    "NoReferrers", "NoCrossOriginReferrers", "MinimalReferrers", "GlobalPrivacyControlForce",
];

// Verified against Helium 0.22.7.1 (Chromium 158):
// - Disables HeliumNoise*, third-party cookie blocking, and InfiniteTabsFreezing (anti-1211).
// - Disables browser-chrome bloat & SpareRendererForSitePerProcess (~80 MB idle renderer saved)
//   while preserving Blink's MemoryCacheStrongReference and V8 JIT/scavenger for BotGuard/WAA.
const ISOLATED_DISABLE_FEATURES: &[&str] = &[
    "HeliumNoise", "HeliumNoiseCanvas", "HeliumNoiseAudio", "HeliumNoiseCpuCores",
    "ForceThirdPartyCookieBlocking", "InfiniteTabsFreezing", "CalculateNativeWinOcclusion",
    "EnableBoundSessionCredentials", "DeviceBoundSessions", "BlockV8OptimizerOnUnfamiliarSites",
    "SpareRendererForSitePerProcess", "Prerender2", "BackForwardCache",
    "MediaRouter", "OptimizationHints", "OptimizationTargetPrediction", "OptimizationGuideOnDeviceModel",
    "Translate", "OnDeviceTranslation", "AutofillServerCommunication", "ReadingList", "LiveCaption",
    "HeavyAdIntervention", "PreloadMediaEngagementData", "LensOverlay", "GlobalMediaControls",
    "TabHoverCardImages", "TabSearchFuzzySearch", "SafetyHub", "ShoppingList", "HistoryEmbeddings",
    "Compose", "WallpaperSearch", "Glic", "HistoryClusters", "SegmentationPlatform",
    "AttributionReporting", "BrowsingTopics", "Fledge", "InterestGroupStorage",
];

// Safe passive idle reclaimers only — never throttle hot PartitionAlloc thread caches/rings
// or compress active Blink strings with Zstd (adds main-thread latency during AI streaming),
// never enable Canvas2DHibernation*, IntensiveWakeUpThrottling, AlignWakeUps, MemoryPurgeOnFreeze,
// or 2s V8MemoryReducerDelay (they cause error 1211), nor ANGLETrimMemory / ThrottleRepeatedNoDamageFrames
// (they trigger Wayland GPU SIGTRAP crashes and frame stalls on static waiting states).
const ISOLATED_ENABLE_FEATURES: &[&str] = &[
    "ReclaimOldPrepaintTiles", "ReclaimPrepaintTilesWhenIdle", "EvictionUnlocksResources",
    "MemoryCacheIntelligentPruning",
    "PartitionAllocMemoryReclaimer",
];

// Keep the single dedicated Gemini tab unthrottled when minimized/occluded via Meta+G (--toggle)
// so __Secure-1PSIDTS cookie rotation and BotGuard WAA tokens never expire in the background.
const ISOLATED_COLD_START_FLAGS: &[&str] = &[
    "--no-first-run", "--no-default-browser-check",
    "--disable-default-apps", "--disable-component-update",
    "--disable-sync", "--no-pings", "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-domain-reliability",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GpuBackend {
    Auto,
    GlEgl,
    Vulkan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LaunchMode {
    pub isolated: bool,
    pub app_mode: bool,
    pub gpu_backend: GpuBackend,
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
    let has_vulkan_icd = mode.gpu_backend == GpuBackend::Vulkan && has_hardware_vulkan_icd();
    let effective_portal_theme = if mode.isolated && wayland_active {
        portal_theme.unwrap_or_else(dbus::query_portal_theme_oneshot)
    } else {
        PortalTheme::Unavailable
    };

    let mut last_err = None;
    if Path::new(HELIUM_BIN).is_file() {
        let config_flags = load_system_and_user_flags();
        let args = build_direct_args(
            mode, config_flags, ext_dir, profile_dir, wayland_active, effective_portal_theme, has_vulkan_icd,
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
            mode, Vec::new(), ext_dir, profile_dir, wayland_active, effective_portal_theme, has_vulkan_icd,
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

#[inline]
fn contains_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> bool {
    needle_lower.is_empty()
        || haystack
            .windows(needle_lower.len())
            .any(|w| w.eq_ignore_ascii_case(needle_lower))
}

fn is_hw_vulkan_json(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("json"))
        && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
            let b = n.as_bytes();
            !contains_ascii_case_insensitive(b, b"lvp")
                && !contains_ascii_case_insensitive(b, b"swiftshader")
        })
}

fn has_hardware_vulkan_icd() -> bool {
    for var in ["VK_DRIVER_FILES", "VK_ICD_FILENAMES"] {
        if let Ok(val) = env::var(var)
            && !val.is_empty()
        {
            return val.split(':').map(Path::new).any(|p| p.is_file() && is_hw_vulkan_json(p));
        }
    }
    for dir in ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"] {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && is_hw_vulkan_json(&p) {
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
    let mut parts = Vec::with_capacity(4);
    parts.push(HELIUM_DIR.to_string());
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
            (b'"', '\\') if matches!(chars.peek(), Some('"' | '\\')) => {
                cur.push(chars.next().unwrap());
            }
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
            self.other.push(format!("--enable-features={}", self.enable_features.join(",")));
        }
        if !self.disable_features.is_empty() {
            self.other.push(format!("--disable-features={}", self.disable_features.join(",")));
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
        "--user-data-dir=", "--load-extension=", "--disable-extensions-except=",
        "--disk-cache-dir=", "--disk-cache-size=", "--ozone-platform-hint=", "--ozone-platform=",
        "--ui-toolkit=", "--gtk-version=", "--origin-to-force-quic-on=", "--use-gl=",
        "--use-angle=", "--force-gpu-mem-available-mb=", "--gpu-rasterization-msaa-sample-count=",
        "--num-raster-threads=", "--js-flags=", "--class=",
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
        match mode.gpu_backend {
            GpuBackend::Vulkan if has_vulkan_icd => {
                merger.set_or_replace_prefix("--use-gl=", "--use-gl=angle".to_string());
                merger.set_or_replace_prefix("--use-angle=", "--use-angle=vulkan".to_string());
            }
            GpuBackend::GlEgl => {
                merger.set_or_replace_prefix("--use-gl=", "--use-gl=angle".to_string());
                merger.set_or_replace_prefix("--use-angle=", "--use-angle=gl-egl".to_string());
            }
            GpuBackend::Auto | GpuBackend::Vulkan => {
                // Default to lightweight ANGLE gl-egl on Wayland (avoids Vulkan ICD/pipeline RAM & cold-start overhead).
                if !merger.has_prefix("--use-gl=") && !merger.has_prefix("--use-angle=") {
                    merger.push_unique("--use-gl=angle");
                    merger.push_unique("--use-angle=gl-egl");
                }
            }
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
        merger.other.retain(|f| {
            !matches!(
                f.as_str(),
                "--disable-extensions" | "--process-per-site" | "--disable-background-networking"
            )
        });
        FlagMerger::remove_features(&mut merger.enable_features, ANTI_1211_FORCED_DISABLED);
        merger.set_or_replace_prefix("--user-data-dir=", format!("--user-data-dir={}", profile_dir.display()));
        merger.set_or_replace_prefix("--load-extension=", format!("--load-extension={}", ext_dir.display()));
        merger.set_or_replace_prefix(
            "--disable-extensions-except=",
            format!("--disable-extensions-except={}", ext_dir.display()),
        );
        // Keep persistent NVMe Cache + V8 Code Cache inside the isolated profile.
        if !merger.has_prefix("--disk-cache-size=") {
            merger.push_unique(&format!("--disk-cache-size={DISK_CACHE_SIZE_BYTES}"));
        }
        if !merger.has_prefix("--gpu-rasterization-msaa-sample-count=") {
            merger.push_unique("--gpu-rasterization-msaa-sample-count=0");
        }
        if !merger.has_prefix("--num-raster-threads=") {
            merger.push_unique(&format!("--num-raster-threads={RASTER_THREADS}"));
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

    const EXT_PATH: &str = "/home/eren/.local/share/gemini-lite/extension";
    const PROF_PATH: &str = "/home/eren/.local/share/gemini-lite/profile";
    const ISO_APP: LaunchMode = LaunchMode { isolated: true, app_mode: true, gpu_backend: GpuBackend::Auto };
    const SHARED_APP: LaunchMode = LaunchMode { isolated: false, app_mode: true, gpu_backend: GpuBackend::Auto };

    fn has(args: &[String], flag: &str) -> bool { args.iter().any(|a| a == flag) }
    fn count_prefix(args: &[String], prefix: &str) -> usize { args.iter().filter(|a| a.starts_with(prefix)).count() }
    fn find_prefix<'a>(args: &'a [String], prefix: &str) -> &'a str { args.iter().find(|a| a.starts_with(prefix)).unwrap() }

    #[test]
    fn test_parse_flags_content_comments_quotes_and_safety() {
        let conf = "# Comment\n   # Indented\n--load-extension=/home/eren/.local/share/gemini-lite/extension\n--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE\n--custom-arg=\"hello world\" --single='foo bar'\n--unsafe=$(whoami)\n--unsafe2=`id`\n";
        let mut flags = Vec::new();
        parse_flags_content(conf, &mut flags);
        assert_eq!(flags, vec![
            "--load-extension=/home/eren/.local/share/gemini-lite/extension",
            "--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE",
            "--custom-arg=hello world",
            "--single=foo bar",
        ]);
    }

    #[test]
    fn test_vulkan_icd_classifier_zero_alloc() {
        assert!(is_hw_vulkan_json(Path::new("/usr/share/vulkan/icd.d/radeon_icd.x86_64.json")));
        assert!(is_hw_vulkan_json(Path::new("/usr/share/vulkan/icd.d/nvidia_icd.JSON")));
        assert!(!is_hw_vulkan_json(Path::new("/usr/share/vulkan/icd.d/lvp_icd.x86_64.json")));
        assert!(!is_hw_vulkan_json(Path::new("/usr/share/vulkan/icd.d/vk_swiftshader_icd.json")));
        assert!(!is_hw_vulkan_json(Path::new("/usr/share/vulkan/icd.d/readme.txt")));
    }

    #[test]
    fn test_build_direct_args_isolated_wayland_anti1211_and_persistent_cache() {
        let conf_flags = vec![
            "--load-extension=/some/other/ext".to_string(),
            "--disable-extensions".to_string(),
            "--process-per-site".to_string(),
            "--disable-background-networking".to_string(),
            "--ozone-platform-hint=auto".to_string(),
            "--enable-features=Vulkan:param/1,CustomFeat,HeliumNoise,InfiniteTabsFreezing".to_string(),
            "--disable-features=ExistingDisabled,Translate".to_string(),
            "--enable-gpu-rasterization".to_string(),
            "--enable-zero-copy".to_string(),
        ];
        let args = build_direct_args(
            ISO_APP, conf_flags, Path::new(EXT_PATH), Path::new(PROF_PATH), true, PortalTheme::Dark, true,
        );

        assert_eq!(count_prefix(&args, "--load-extension="), 1);
        assert!(has(&args, &format!("--load-extension={EXT_PATH}")) && has(&args, &format!("--disable-extensions-except={EXT_PATH}")));
        assert!(has(&args, &format!("--user-data-dir={PROF_PATH}")) && count_prefix(&args, "--disk-cache-dir=") == 0);
        assert!(has(&args, "--disk-cache-size=268435456") && !has(&args, "--process-per-site") && !has(&args, "--disable-background-networking"));
        assert!(has(&args, "--disable-background-timer-throttling") && has(&args, "--disable-renderer-backgrounding") && has(&args, "--disable-backgrounding-occluded-windows"));
        assert!(count_prefix(&args, "--origin-to-force-quic-on=") == 0 && count_prefix(&args, "--js-flags=") == 0);
        assert!(has(&args, "--ui-toolkit=fallback") && has(&args, "--enable-wayland-ime") && has(&args, "--force-dark-mode"));
        assert!(count_prefix(&args, "--ozone-platform") == 1 && has(&args, "--ozone-platform=wayland"));
        assert!(has(&args, "--use-gl=angle") && has(&args, "--use-angle=gl-egl"));
        assert!(has(&args, "--disable-client-side-phishing-detection") && has(&args, "--disable-domain-reliability"));
        assert!(count_prefix(&args, "--force-gpu-mem-available-mb=") == 0 && has(&args, "--gpu-rasterization-msaa-sample-count=0") && has(&args, "--num-raster-threads=4"));

        assert_eq!(count_prefix(&args, "--enable-features="), 1);
        let enabled = find_prefix(&args, "--enable-features=");
        assert!(enabled.contains("CustomFeat") && !enabled.contains("Vulkan"));
        assert!(!enabled.contains("HeliumNoise") && !enabled.contains("InfiniteTabsFreezing"));
        assert!(!enabled.contains("Canvas2DHibernation") && !enabled.contains("IntensiveWakeUpThrottling"));
        assert!(!enabled.contains("ANGLETrimMemory") && !enabled.contains("ThrottleRepeatedNoDamageFrames"));
        assert!(!enabled.contains("UseZstdForParkableStrings") && !enabled.contains("PartitionAllocSortSmallerSlotSpanFreeLists"));
        for feat in ISOLATED_ENABLE_FEATURES {
            assert!(enabled.contains(feat), "missing enabled feature {feat}");
        }

        assert_eq!(count_prefix(&args, "--disable-features="), 1);
        let disabled = find_prefix(&args, "--disable-features=");
        for must_have in [
            "ExistingDisabled", "HeliumNoise", "HeliumNoiseCanvas", "HeliumNoiseAudio",
            "HeliumNoiseCpuCores", "ForceThirdPartyCookieBlocking", "InfiniteTabsFreezing",
            "CalculateNativeWinOcclusion", "SpareRendererForSitePerProcess",
            "OptimizationGuideOnDeviceModel", "OnDeviceTranslation", "SafetyHub",
        ] {
            assert!(disabled.contains(must_have), "missing {must_have}");
        }
        assert!(!disabled.contains("PartitionAllocLargeThreadCacheSize") && !disabled.contains("PartitionAllocLargeEmptySlotSpanRing"));
        assert!(!disabled.contains("MemoryCacheStrongReference") && !disabled.contains("NetworkServiceOutOfProcess") && !disabled.contains("AudioServiceOutOfProcess"));
        for feat in ISOLATED_DISABLE_FEATURES {
            assert!(disabled.contains(feat), "missing disabled feature {feat}");
        }

        assert!(!has(&args, "--disable-extensions") && !args.iter().any(|a| a.contains("--password-store=")));
        assert_eq!(args.last().map(String::as_str), Some("--app=https://gemini.google.com/app"));
    }

    #[test]
    fn test_window_mode_and_explicit_gpu_backends() {
        let mode = LaunchMode { isolated: true, app_mode: false, gpu_backend: GpuBackend::Vulkan };
        let args = build_direct_args(
            mode, vec!["--use-angle=gl-egl".to_string()], Path::new(EXT_PATH), Path::new(PROF_PATH), true, PortalTheme::Dark, true,
        );
        assert!(count_prefix(&args, "--app=") == 0 && has(&args, "--class=gemini-lite"));
        assert!(has(&args, "--use-gl=angle") && has(&args, "--use-angle=vulkan"));
        assert_eq!(args.last().map(String::as_str), Some("https://gemini.google.com/app"));

        let gl_mode = LaunchMode { isolated: true, app_mode: true, gpu_backend: GpuBackend::GlEgl };
        let gl_args = build_direct_args(
            gl_mode, vec!["--use-angle=vulkan".to_string()], Path::new(EXT_PATH), Path::new(PROF_PATH), true, PortalTheme::Dark, true,
        );
        assert!(has(&gl_args, "--use-angle=gl-egl") && !has(&gl_args, "--use-angle=vulkan"));
    }

    #[test]
    fn test_portal_theme_and_toolkit_overrides() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));

        let light = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Light, false);
        assert!(has(&light, "--ui-toolkit=fallback") && has(&light, "--enable-wayland-ime") && !has(&light, "--force-dark-mode") && has(&light, "--use-angle=gl-egl"));

        let unavail = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Unavailable, false);
        assert!(!has(&unavail, "--ui-toolkit=fallback") && !has(&unavail, "--enable-wayland-ime") && !has(&unavail, "--force-dark-mode"));

        let user_gtk = build_direct_args(ISO_APP, vec!["--ui-toolkit=gtk".to_string()], ext, prof, true, PortalTheme::Dark, false);
        assert!(has(&user_gtk, "--ui-toolkit=gtk") && !has(&user_gtk, "--ui-toolkit=fallback") && !has(&user_gtk, "--force-dark-mode"));

        let user_gtk4 = build_direct_args(ISO_APP, vec!["--gtk-version=4".to_string()], ext, prof, true, PortalTheme::Dark, false);
        assert!(has(&user_gtk4, "--gtk-version=4") && !has(&user_gtk4, "--ui-toolkit=fallback"));
    }

    #[test]
    fn test_respects_user_disk_cache_and_explicit_ozone_and_no_wayland() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));
        let conf = vec![
            "--disk-cache-dir=/custom/cache".to_string(),
            "--disk-cache-size=536870912".to_string(),
            "--ozone-platform-hint=auto".to_string(),
            "--ozone-platform=x11".to_string(),
        ];
        let args = build_direct_args(ISO_APP, conf, ext, prof, true, PortalTheme::Dark, true);
        assert!(has(&args, "--disk-cache-dir=/custom/cache") && has(&args, "--disk-cache-size=536870912") && count_prefix(&args, "--disk-cache-size=") == 1);
        assert!(has(&args, "--ozone-platform=x11") && !has(&args, "--ozone-platform=wayland"));
        assert!(!has(&args, "--ozone-platform-hint=auto") && !has(&args, "--ui-toolkit=fallback"));
        let enabled = find_prefix(&args, "--enable-features=");
        for vk in GPU_FEATURES {
            assert!(enabled.contains(vk));
        }

        let args_no_wl = build_direct_args(ISO_APP, vec![], ext, prof, false, PortalTheme::Dark, true);
        assert!(has(&args_no_wl, "--ozone-platform-hint=auto") && !has(&args_no_wl, "--ui-toolkit=fallback"));
        assert!(count_prefix(&args_no_wl, "--disk-cache-dir=") == 0 && has(&args_no_wl, "--disk-cache-size=268435456"));
    }

    #[test]
    fn test_build_direct_args_shared_preserves_profile() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));
        let conf_flags = vec![
            format!("--load-extension={EXT_PATH}"),
            "--ozone-platform-hint=x11".to_string(),
            "--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".to_string(),
        ];
        let args = build_direct_args(SHARED_APP, conf_flags, ext, prof, true, PortalTheme::Dark, false);

        for forbidden in [
            "--user-data-dir=", "--disable-extensions-except=", "--disk-cache-dir=",
            "--disk-cache-size=", "--disable-features=", "--origin-to-force-quic-on=",
        ] {
            assert_eq!(count_prefix(&args, forbidden), 0, "unexpected {forbidden}");
        }
        assert!(!has(&args, "--ui-toolkit=fallback") && !has(&args, "--process-per-site"));
        assert!(has(&args, "--ozone-platform-hint=x11") && !has(&args, "--ozone-platform=wayland"));
        assert!(has(&args, "--enable-gpu-rasterization") && has(&args, "--enable-zero-copy"));
        assert_eq!(args.last().map(String::as_str), Some("--app=https://gemini.google.com/app"));

        let shared_wl = build_direct_args(
            SHARED_APP, vec!["--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".to_string()], ext, prof, true, PortalTheme::Dark, false,
        );
        assert!(count_prefix(&shared_wl, "--enable-features=") == 0 && !has(&shared_wl, "--ui-toolkit=fallback"));
    }

    #[test]
    fn test_user_overrides_for_gpu_v8_and_features_respected() {
        let conf = vec![
            "--use-angle=vulkan".to_string(),
            "--force-gpu-mem-available-mb=256".to_string(),
            "--js-flags=--max-semi-space-size=16".to_string(),
            "--disable-features=MemoryCacheIntelligentPruning".to_string(),
        ];
        let args = build_direct_args(
            ISO_APP, conf, Path::new(EXT_PATH), Path::new(PROF_PATH), true, PortalTheme::Dark, true,
        );
        assert!(has(&args, "--use-angle=vulkan") && !has(&args, "--use-angle=gl-egl"));
        assert!(has(&args, "--force-gpu-mem-available-mb=256") && has(&args, "--js-flags=--max-semi-space-size=16"));
        assert!(!find_prefix(&args, "--enable-features=").contains("MemoryCacheIntelligentPruning"));
    }

    #[test]
    fn test_build_ld_library_path() {
        assert_eq!(build_ld_library_path_with_dirs(None, false, false), "/opt/helium-browser-bin");
        assert_eq!(build_ld_library_path_with_dirs(Some("/usr/local/lib"), false, false), "/opt/helium-browser-bin:/usr/local/lib");
        assert_eq!(
            build_ld_library_path_with_dirs(Some("/usr/local/lib"), true, true),
            "/opt/helium-browser-bin:/opt/helium-browser-bin/lib:/opt/helium-browser-bin/lib.target:/usr/local/lib"
        );
    }
}

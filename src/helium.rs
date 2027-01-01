use std::env;
use std::ffi::OsStr;
use std::fs;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::dbus::{self, PortalTheme};
use crate::prefs;

const HELIUM_DIR: &str = "/opt/helium-browser-bin";
const HELIUM_LIB_DIR: &str = "/opt/helium-browser-bin/lib";
const HELIUM_LIB_TARGET_DIR: &str = "/opt/helium-browser-bin/lib.target";
const HELIUM_BIN: &str = "/opt/helium-browser-bin/helium";
const HELIUM_WRAPPER: &str = "/opt/helium-browser-bin/helium-wrapper";
const SYS_FLAGS_CONF: &str = "/etc/helium-browser-flags.conf";
const GEMINI_URL: &str = "https://gemini.google.com/app";
const DISK_CACHE_SIZE_BYTES: &str = "67108864";
const RASTER_THREADS: &str = "4";
const RENDERER_PROCESS_LIMIT: &str = "2";
const GPU_PROGRAM_CACHE_SIZE_KB: &str = "2048";
const MALLOC_ARENA_MAX_DEFAULT: &str = "2";

// Vulkan is incompatible with --ozone-platform=wayland in Helium 158; applied on X11 only.
const GPU_FEATURES: &[&str] = &["Vulkan", "DefaultANGLEVulkan", "VulkanFromANGLE"];

// Disabled in isolated Gemini profile to prevent Helium noise/freezing/DBSC (1211).
const ANTI_1211_FORCED_DISABLED: &[&str] = &[
    "HeliumNoise", "HeliumNoiseCanvas", "HeliumNoiseAudio", "HeliumNoiseCpuCores",
    "ForceThirdPartyCookieBlocking", "InfiniteTabsFreezing", "CalculateNativeWinOcclusion",
    "EnableBoundSessionCredentials", "DeviceBoundSessions", "BlockV8OptimizerOnUnfamiliarSites",
    "SpoofWebGLInfo", "RemoveClientHints", "ReducedSystemInfo",
    "NoReferrers", "NoCrossOriginReferrers", "MinimalReferrers", "GlobalPrivacyControlForce",
];
// Verified on Helium 0.23.1.1 (Chromium 159); chained with ANTI_1211_FORCED_DISABLED.
// NEVER disable `Ukm`: triggers SIGSEGV in Helium 0.23.1.1.
const ISOLATED_DISABLE_FEATURES: &[&str] = &[
    "SpareRendererForSitePerProcess", "Prerender2", "BackForwardCache",
    "AudioServiceOutOfProcess", "OriginKeyedProcessesByDefault", "V8ScavengerHigherCapacity",
    "MediaRouter", "CastMediaRouteProvider", "DialMediaRouteProvider",
    "OptimizationHints", "OptimizationTargetPrediction",
    "SafeBrowsingEnhancedProtection", "SafeBrowsingHashPrefixRealTimeLookups",
    "ClientSideDetection", "PasswordLeakDetection", "SubresourceFilter",
    "Translate", "OnDeviceTranslation", "AutofillServerCommunication", "ReadingList", "LiveCaption",
    "HeavyAdIntervention", "PreloadMediaEngagementData", "LensOverlay", "GlobalMediaControls",
    "TabHoverCardImages", "TabGroupsSaveV2", "CompressionDictionaryTransport",
    "SafetyHub", "ShoppingList", "HistoryEmbeddings",
    "Compose", "WallpaperSearch", "Glic", "HistoryClusters", "SegmentationPlatform",
    "AttributionReporting", "BrowsingTopics",
    "PageContentAnnotations", "PdfOcr", "ScreenAI", "ReadAnything",
    "Prewarm", "DsePreload2", "SpeculationRules", "WebNN", "MetricsReporting", "EnableDrDc",
];

// Passive idle reclaimers only (avoid PartitionAlloc/Zstd latency, Canvas2DHibernation*,
// IntensiveWakeUpThrottling, AlignWakeUps, MemoryPurgeOnFreeze, V8MemoryReducerDelay, ANGLETrimMemory).
const ISOLATED_ENABLE_FEATURES: &[&str] = &[
    "ReclaimOldPrepaintTiles", "ReclaimPrepaintTilesWhenIdle", "EvictionUnlocksResources",
    "MemoryCacheIntelligentPruning",
    "PartitionAllocMemoryReclaimer",
    "V8FlushBaselineCode", "V8FlushCodeBasedOnTime", "V8CompactCodeSpaceWithStack",
];

// Keep the single dedicated Gemini tab unthrottled when minimized/occluded via Meta+G (--toggle)
// so __Secure-1PSIDTS cookie rotation and BotGuard WAA tokens never expire in the background.
const ISOLATED_COLD_START_FLAGS: &[&str] = &[
    "--no-first-run", "--no-default-browser-check",
    "--disable-default-apps", "--disable-component-update",
    "--disable-component-extensions-with-background-pages",
    "--disable-print-preview",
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
        if !profile_dir.is_dir() {
            let _ = fs::create_dir_all(profile_dir);
        }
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
    let default_arenas = default_malloc_arena_max(env::var_os("MALLOC_ARENA_MAX").as_deref());
    let mut portal_theme_cache = portal_theme;
    let mut last_err = None;
    if Path::new(HELIUM_BIN).is_file() {
        let config_flags = load_system_and_user_flags();
        let effective_portal_theme = resolve_portal_theme(
            mode.isolated, &config_flags, wayland_active, portal_theme_cache, dbus::query_portal_theme_oneshot,
        );
        if mode.isolated && should_query_portal_theme(&config_flags, wayland_active, portal_theme_cache) {
            portal_theme_cache = Some(effective_portal_theme);
        }
        let args = build_direct_args(
            mode, config_flags, ext_dir, profile_dir, wayland_active, effective_portal_theme, has_vulkan_icd,
        );
        let ld_path = build_ld_library_path(env::var("LD_LIBRARY_PATH").ok().as_deref());
        let mut cmd = Command::new(HELIUM_BIN);
        cmd.args(&args)
            .env("CHROME_VERSION_EXTRA", "Arch Linux")
            .env("CHROME_WRAPPER", HELIUM_WRAPPER)
            .env("LD_LIBRARY_PATH", ld_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(arenas) = default_arenas {
            cmd.env("MALLOC_ARENA_MAX", arenas);
        }
        last_err = Some(cmd.exec());
    }
    let fallback_args = if mode.isolated {
        let effective_portal_theme = resolve_portal_theme(
            true, &[], wayland_active, portal_theme_cache, dbus::query_portal_theme_oneshot,
        );
        build_direct_args(mode, Vec::new(), ext_dir, profile_dir, wayland_active, effective_portal_theme, has_vulkan_icd)
    } else if mode.app_mode {
        vec![format!("--app={GEMINI_URL}")]
    } else {
        vec!["--class=gemini-lite".to_string(), GEMINI_URL.to_string()]
    };
    for bin in ["helium-browser", HELIUM_WRAPPER] {
        let mut cmd = Command::new(bin);
        cmd.args(&fallback_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(arenas) = default_arenas {
            cmd.env("MALLOC_ARENA_MAX", arenas);
        }
        last_err = Some(cmd.exec());
    }

    if let Some(err) = last_err {
        eprintln!("Erreur: impossible de lancer Helium ({err})");
    } else {
        eprintln!("Erreur: impossible de lancer Helium (binaire introuvable)");
    }
    std::process::exit(1);
}

fn default_malloc_arena_max(existing: Option<&OsStr>) -> Option<&'static str> {
    existing.is_none().then_some(MALLOC_ARENA_MAX_DEFAULT)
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

fn has_hardware_vulkan_icd_from(
    vk_driver_files: Option<&str>,
    vk_icd_filenames: Option<&str>,
    dirs: &[&Path],
) -> bool {
    for val in [vk_driver_files, vk_icd_filenames].into_iter().flatten() {
        let mut entries = val.split(':').filter(|s| !s.is_empty()).peekable();
        if entries.peek().is_some() {
            return entries.map(Path::new).any(|p| p.is_file() && is_hw_vulkan_json(p));
        }
    }
    for dir in dirs {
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

fn has_hardware_vulkan_icd() -> bool {
    let vk_driver_files = env::var("VK_DRIVER_FILES").ok();
    let vk_icd_filenames = env::var("VK_ICD_FILENAMES").ok();
    let dirs = [Path::new("/usr/share/vulkan/icd.d"), Path::new("/etc/vulkan/icd.d")];
    has_hardware_vulkan_icd_from(vk_driver_files.as_deref(), vk_icd_filenames.as_deref(), &dirs)
}

fn build_ld_library_path(existing: Option<&str>) -> String {
    build_ld_library_path_with_dirs(
        existing,
        Path::new(HELIUM_LIB_DIR).is_dir(),
        Path::new(HELIUM_LIB_TARGET_DIR).is_dir(),
    )
}

fn build_ld_library_path_with_dirs(
    existing: Option<&str>,
    has_lib: bool,
    has_lib_target: bool,
) -> String {
    let mut parts = Vec::with_capacity(4);
    parts.push(HELIUM_DIR);
    if has_lib {
        parts.push(HELIUM_LIB_DIR);
    }
    if has_lib_target {
        parts.push(HELIUM_LIB_TARGET_DIR);
    }
    if let Some(prev) = existing.filter(|s| !s.is_empty()) {
        parts.push(prev);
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
        "--gpu-program-cache-size-kb=", "--renderer-process-limit=",
        "--num-raster-threads=", "--js-flags=", "--class=",
    ];
    PREFIXES.iter().copied().find(|p| flag.starts_with(p))
}

fn flags_use_wayland(flags: &[String], wayland_active: bool) -> bool {
    if let Some(last) = flags.iter().rev().find(|f| f.starts_with("--ozone-platform=")) {
        return last == "--ozone-platform=wayland";
    }
    if let Some(last) = flags.iter().rev().find(|f| f.starts_with("--ozone-platform-hint="))
        && last != "--ozone-platform-hint=auto"
    {
        return wayland_active && last == "--ozone-platform-hint=wayland";
    }
    wayland_active
}

fn flags_have_dark_override(flags: &[String]) -> bool {
    flags.iter().any(|f| {
        f == "--force-dark-mode"
            || f == "--force-dark-mode=1"
            || (f.starts_with("--blink-settings=") && f.contains("forceDarkModeEnabled"))
    })
}

fn should_query_portal_theme(config_flags: &[String], wayland_active: bool, preset: Option<PortalTheme>) -> bool {
    preset.is_none() && flags_use_wayland(config_flags, wayland_active) && !flags_have_dark_override(config_flags)
}
fn resolve_portal_theme(
    isolated: bool, config_flags: &[String], wayland_active: bool, preset: Option<PortalTheme>,
    query: impl FnOnce() -> PortalTheme,
) -> PortalTheme {
    if isolated && should_query_portal_theme(config_flags, wayland_active, preset) { query() }
    else { preset.unwrap_or(PortalTheme::Unavailable) }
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
        // Prevent Wayland ANGLE partial-swap stale-pixel jitter on localized repaints.
        // NOTE: --disable-partial-raster is intentionally NOT forced by default anymore:
        // forcing full raster on every repaint regresses performance on high-refresh
        // displays (e.g. 1440p@180Hz). Entry jitter is handled via CSS transitions
        // in clean.css. Users can still opt in via config_flags (--disable-partial-raster
        // or --enable-partial-raster), handled by FlagMerger.
        merger.push_unique("--ui-disable-partial-swap");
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
        if !merger.has_prefix("--renderer-process-limit=") {
            merger.push_unique(&format!("--renderer-process-limit={RENDERER_PROCESS_LIMIT}"));
        }
        if !merger.has_prefix("--gpu-program-cache-size-kb=") {
            merger.push_unique(&format!("--gpu-program-cache-size-kb={GPU_PROGRAM_CACHE_SIZE_KB}"));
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
        for feat in ANTI_1211_FORCED_DISABLED.iter().chain(ISOLATED_DISABLE_FEATURES) {
            if !FlagMerger::has_feature(&merger.enable_features, feat) {
                FlagMerger::push_feature_csv(&mut merger.disable_features, feat);
            }
        }
        if use_wayland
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
        assert!(has(&args, "--disk-cache-size=67108864") && !has(&args, "--process-per-site") && !has(&args, "--disable-background-networking"));
        assert!(has(&args, "--renderer-process-limit=2") && has(&args, "--gpu-program-cache-size-kb=2048"));
        assert!(has(&args, "--disable-component-extensions-with-background-pages") && has(&args, "--disable-print-preview"));
        assert!(has(&args, "--disable-background-timer-throttling") && has(&args, "--disable-renderer-backgrounding") && has(&args, "--disable-backgrounding-occluded-windows"));
        assert!(count_prefix(&args, "--origin-to-force-quic-on=") == 0 && count_prefix(&args, "--js-flags=") == 0);
        assert!(!has(&args, "--in-process-gpu") && !has(&args, "--disable-site-isolation-trials"));
        assert!(has(&args, "--ui-toolkit=fallback") && has(&args, "--enable-wayland-ime") && has(&args, "--force-dark-mode"));
        assert!(count_prefix(&args, "--ozone-platform") == 1 && has(&args, "--ozone-platform=wayland") && has(&args, "--use-gl=angle") && has(&args, "--use-angle=gl-egl") && has(&args, "--ui-disable-partial-swap") && !has(&args, "--disable-partial-raster"));
        assert!(has(&args, "--disable-client-side-phishing-detection") && has(&args, "--disable-domain-reliability"));
        assert!(count_prefix(&args, "--force-gpu-mem-available-mb=") == 0 && has(&args, "--gpu-rasterization-msaa-sample-count=0") && has(&args, "--num-raster-threads=4"));

        assert_eq!(count_prefix(&args, "--enable-features="), 1);
        let enabled = find_prefix(&args, "--enable-features=");
        assert!(enabled.contains("CustomFeat") && !enabled.contains("Vulkan"));
        assert!(!enabled.contains("HeliumNoise") && !enabled.contains("InfiniteTabsFreezing"));
        assert!(!enabled.contains("Canvas2DHibernation") && !enabled.contains("IntensiveWakeUpThrottling"));
        assert!(!enabled.contains("ANGLETrimMemory") && !enabled.contains("ThrottleRepeatedNoDamageFrames"));
        assert!(!enabled.contains("UseZstdForParkableStrings") && !enabled.contains("PartitionAllocSortSmallerSlotSpanFreeLists"));
        assert!(!enabled.contains("NetworkServiceInProcess"));
        for feat in ISOLATED_ENABLE_FEATURES {
            assert!(enabled.contains(feat), "missing enabled feature {feat}");
        }

        assert_eq!(count_prefix(&args, "--disable-features="), 1);
        let disabled = find_prefix(&args, "--disable-features=");
        for must_have in [
            "ExistingDisabled", "AudioServiceOutOfProcess", "OriginKeyedProcessesByDefault",
            "V8ScavengerHigherCapacity", "SafeBrowsingEnhancedProtection", "EnableDrDc",
            "SpoofWebGLInfo", "RemoveClientHints", "GlobalPrivacyControlForce",
            "SpareRendererForSitePerProcess", "OnDeviceTranslation", "SafetyHub",
        ] {
            assert!(disabled.contains(must_have), "missing {must_have}");
        }
        assert!(!disabled.contains("Ukm"), "Ukm must never be disabled (SIGSEGV in Helium 0.23.1.1)");
        assert!(!disabled.contains("PartitionAllocLargeThreadCacheSize") && !disabled.contains("PartitionAllocLargeEmptySlotSpanRing"));
        assert!(!disabled.contains("MemoryCacheStrongReference") && !disabled.contains("NetworkServiceOutOfProcess"));
        for stale in ["OptimizationGuideOnDeviceModel", "Fledge", "InterestGroupStorage", "TabSearchFuzzySearch"] {
            assert!(!disabled.contains(stale), "stale feature {stale} should be removed");
        }
        for feat in ANTI_1211_FORCED_DISABLED.iter().chain(ISOLATED_DISABLE_FEATURES) {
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
        assert!(has(&unavail, "--ui-toolkit=fallback") && has(&unavail, "--enable-wayland-ime") && !has(&unavail, "--force-dark-mode"));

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
        assert!(has(&args_no_wl, "--ozone-platform-hint=auto") && !has(&args_no_wl, "--ui-toolkit=fallback") && !has(&args_no_wl, "--ui-disable-partial-swap") && !has(&args_no_wl, "--disable-partial-raster"));
        assert!(count_prefix(&args_no_wl, "--disk-cache-dir=") == 0 && has(&args_no_wl, "--disk-cache-size=67108864"));
    }

    #[test]
    fn test_disable_partial_raster_not_forced_by_default_on_wayland() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));
        // By default on Wayland, --disable-partial-raster must NOT be forced.
        let args = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Dark, true);
        assert!(!has(&args, "--disable-partial-raster"));
        assert!(has(&args, "--ui-disable-partial-swap"));
        // Explicit opt-in via config_flags is preserved.
        let args_explicit = build_direct_args(ISO_APP, vec!["--disable-partial-raster".to_string()], ext, prof, true, PortalTheme::Dark, true);
        assert!(has(&args_explicit, "--disable-partial-raster"));
        // Explicit --enable-partial-raster is also preserved.
        let args_enable = build_direct_args(ISO_APP, vec!["--enable-partial-raster".to_string()], ext, prof, true, PortalTheme::Dark, true);
        assert!(has(&args_enable, "--enable-partial-raster"));
    }

    #[test]
    fn test_build_direct_args_shared_preserves_profile() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));
        let conf_flags = vec![
            format!("--load-extension={EXT_PATH}"), "--ozone-platform-hint=x11".into(),
            "--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".into(),
        ];
        let args = build_direct_args(SHARED_APP, conf_flags, ext, prof, true, PortalTheme::Dark, false);

        for forbidden in [
            "--user-data-dir=", "--disable-extensions-except=", "--disk-cache-dir=",
            "--disk-cache-size=", "--renderer-process-limit=", "--gpu-program-cache-size-kb=",
            "--disable-features=", "--origin-to-force-quic-on=",
        ] {
            assert_eq!(count_prefix(&args, forbidden), 0, "unexpected {forbidden}");
        }
        assert!(!has(&args, "--ui-toolkit=fallback") && !has(&args, "--process-per-site"));
        assert!(has(&args, "--ozone-platform-hint=x11") && !has(&args, "--ozone-platform=wayland"));
        assert!(has(&args, "--enable-gpu-rasterization") && has(&args, "--enable-zero-copy"));
        assert_eq!(args.last().map(String::as_str), Some("--app=https://gemini.google.com/app"));

        let shared_wl = build_direct_args(SHARED_APP, vec!["--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE".into()], ext, prof, true, PortalTheme::Dark, false);
        assert!(count_prefix(&shared_wl, "--enable-features=") == 0 && !has(&shared_wl, "--ui-toolkit=fallback"));
    }

    #[test]
    fn test_user_overrides_for_gpu_v8_and_features_respected() {
        let conf = vec![
            "--use-angle=vulkan".into(), "--force-gpu-mem-available-mb=256".into(),
            "--renderer-process-limit=4".into(), "--gpu-program-cache-size-kb=4096".into(),
            "--js-flags=--max-semi-space-size=16".into(),
            "--disable-features=MemoryCacheIntelligentPruning".into(),
        ];
        let args = build_direct_args(ISO_APP, conf, Path::new(EXT_PATH), Path::new(PROF_PATH), true, PortalTheme::Dark, true);
        assert!(has(&args, "--use-angle=vulkan") && !has(&args, "--use-angle=gl-egl"));
        assert!(has(&args, "--force-gpu-mem-available-mb=256") && has(&args, "--js-flags=--max-semi-space-size=16"));
        assert!(has(&args, "--renderer-process-limit=4") && count_prefix(&args, "--renderer-process-limit=") == 1);
        assert!(has(&args, "--gpu-program-cache-size-kb=4096") && count_prefix(&args, "--gpu-program-cache-size-kb=") == 1);
        assert!(!find_prefix(&args, "--enable-features=").contains("MemoryCacheIntelligentPruning"));
    }

    #[test]
    fn test_default_malloc_arena_max() {
        assert_eq!(default_malloc_arena_max(None), Some("2"));
        assert_eq!(default_malloc_arena_max(Some(OsStr::new("4"))), None);
        assert_eq!(default_malloc_arena_max(Some(OsStr::new(""))), None);
    }

    #[test]
    fn test_build_ld_library_path() {
        assert_eq!(build_ld_library_path_with_dirs(None, false, false), "/opt/helium-browser-bin");
        assert_eq!(build_ld_library_path_with_dirs(Some("/usr/local/lib"), false, false), "/opt/helium-browser-bin:/usr/local/lib");
        assert_eq!(build_ld_library_path_with_dirs(Some("/usr/local/lib"), true, true), "/opt/helium-browser-bin:/opt/helium-browser-bin/lib:/opt/helium-browser-bin/lib.target:/usr/local/lib");
    }

    #[test]
    fn test_wayland_toolkit_and_ime_when_portal_unavailable() {
        let (ext, prof) = (Path::new(EXT_PATH), Path::new(PROF_PATH));
        let args = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Unavailable, false);
        assert!(has(&args, "--ui-toolkit=fallback"));
        assert!(has(&args, "--enable-wayland-ime"));
        assert!(!has(&args, "--force-dark-mode"));

        let args_dark = build_direct_args(ISO_APP, vec![], ext, prof, true, PortalTheme::Dark, false);
        assert!(has(&args_dark, "--ui-toolkit=fallback"));
        assert!(has(&args_dark, "--enable-wayland-ime"));
        assert!(has(&args_dark, "--force-dark-mode"));
    }

    #[test]
    fn test_should_query_portal_theme() {
        assert!(should_query_portal_theme(&[], true, None));
        assert!(!should_query_portal_theme(&[], false, None));
        assert!(!should_query_portal_theme(&[], true, Some(PortalTheme::Light)));
        assert!(!should_query_portal_theme(&["--ozone-platform=x11".into()], true, None));
        assert!(!should_query_portal_theme(&["--force-dark-mode".into()], true, None));
        assert!(!should_query_portal_theme(&["--blink-settings=forceDarkModeEnabled=true".into()], true, None));
        let mut calls = 0;
        assert_eq!(resolve_portal_theme(true, &[], true, None, || { calls += 1; PortalTheme::Dark }), PortalTheme::Dark);
        assert_eq!(calls, 1);
        assert_eq!(resolve_portal_theme(true, &[], true, Some(PortalTheme::Light), || { calls += 1; PortalTheme::Dark }), PortalTheme::Light);
        assert_eq!(resolve_portal_theme(false, &[], true, None, || { calls += 1; PortalTheme::Dark }), PortalTheme::Unavailable);
        assert_eq!(calls, 1);
    }
    #[test]
    fn test_has_hardware_vulkan_icd_empty_driver_files_falls_through() {
        let dir = std::env::temp_dir().join(format!("gl_vk_ut_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let hw_icd = dir.join("radv.json");
        fs::write(&hw_icd, r#"{"ICD":{"library_path":"/usr/lib/libvulkan_radeon.so"}}"#).unwrap();
        let hw_str = hw_icd.to_str().unwrap();
        assert!(has_hardware_vulkan_icd_from(Some(""), Some(hw_str), &[]));
        assert!(has_hardware_vulkan_icd_from(Some("::"), None, &[dir.as_path()]));
        assert!(!has_hardware_vulkan_icd_from(Some("/nonexistent.json"), Some(hw_str), &[dir.as_path()]));
        let _ = fs::remove_dir_all(&dir);
    }
}

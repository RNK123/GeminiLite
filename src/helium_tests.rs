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
        assert!(has(&args, "--renderer-process-limit=2") && has(&args, "--gpu-program-cache-size-kb=8192"));
        assert!(has(&args, "--disable-component-extensions-with-background-pages") && has(&args, "--disable-print-preview"));
        assert!(has(&args, "--disable-background-timer-throttling") && has(&args, "--disable-renderer-backgrounding") && has(&args, "--disable-backgrounding-occluded-windows"));
        assert!(count_prefix(&args, "--origin-to-force-quic-on=") == 0 && count_prefix(&args, "--js-flags=") == 0);
        assert!(!has(&args, "--in-process-gpu") && !has(&args, "--disable-site-isolation-trials"));
        assert!(has(&args, "--ui-toolkit=fallback") && has(&args, "--enable-wayland-ime") && has(&args, "--force-dark-mode"));
        assert!(count_prefix(&args, "--ozone-platform") == 1 && has(&args, "--ozone-platform=wayland") && has(&args, "--use-gl=angle") && has(&args, "--use-angle=gl-egl") && has(&args, "--ui-disable-partial-swap") && !has(&args, "--disable-partial-raster"));
        assert!(has(&args, "--disable-client-side-phishing-detection") && has(&args, "--disable-domain-reliability"));
        assert!(count_prefix(&args, "--force-gpu-mem-available-mb=") == 0 && has(&args, "--gpu-rasterization-msaa-sample-count=0") && has(&args, &format!("--num-raster-threads={}", default_raster_threads())));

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
        let mut cache = None;
        assert_eq!(resolve_portal_theme(true, &[], true, &mut cache, || { calls += 1; PortalTheme::Dark }), PortalTheme::Dark);
        assert_eq!((calls, cache), (1, Some(PortalTheme::Dark)));
        assert_eq!(resolve_portal_theme(true, &[], true, &mut cache, || { calls += 1; PortalTheme::Light }), PortalTheme::Dark);
        assert_eq!(calls, 1);
        let mut light_cache = Some(PortalTheme::Light);
        assert_eq!(resolve_portal_theme(true, &[], true, &mut light_cache, || { calls += 1; PortalTheme::Dark }), PortalTheme::Light);
        let mut unavail_cache = None;
        assert_eq!(resolve_portal_theme(false, &[], true, &mut unavail_cache, || { calls += 1; PortalTheme::Dark }), PortalTheme::Unavailable);
        assert_eq!((calls, unavail_cache), (1, None));
    }

    #[test]
    fn test_raster_threads_clamping() {
        assert_eq!(raster_threads_for(1), 2);
        assert_eq!(raster_threads_for(2), 2);
        assert_eq!(raster_threads_for(3), 3);
        assert_eq!(raster_threads_for(4), 4);
        assert_eq!(raster_threads_for(6), 4);
        assert_eq!(raster_threads_for(16), 4);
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

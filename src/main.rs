mod dbus;
mod diag;
mod helium;
mod json;
mod kwin;
mod native_host;
mod prefs;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use helium::{GpuBackend, LaunchMode};
use kwin::Action;

const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, PartialEq, Eq)]
enum CliAction {
    Help,
    Version,
    ExtensionPath,
    Logs,
    NativeHost,
    InstallNativeHost,
    Close,
    Toggle(LaunchMode),
    Launch(LaunchMode),
    FocusOrLaunch(LaunchMode),
}

fn print_usage() {
    println!(
        "GeminiLite {} - Client dédié ultra-rapide pour Google Gemini (Rust + Helium)\n\n\
         Usage: gemini-lite [OPTIONS]\n\n\
         Options:\n\
         \x20 (aucune)                     Afficher/focus la fenêtre existante ou lancer Gemini (profil isolé ultra-léger)\n\
         \x20 --toggle                     Afficher ou masquer la fenêtre\n\
         \x20 --new-chat                   Ouvrir une nouvelle fenêtre / conversation Gemini\n\
         \x20 --shared-profile             Utiliser le profil Helium partagé principal (composable avec --toggle/--new-chat)\n\
         \x20 --isolated, --clean-profile  Profil isolé ultra-léger (mode par défaut, conservé par rétrocompatibilité)\n\
         \x20 --gpu-backend=gl|vulkan      Backend ANGLE sur Wayland (défaut: gl-egl, plus léger en RAM et à froid)\n\
         \x20 --window, --no-app           Ouvrir en fenêtre normale dédiée sans --app= (secours anti-1211)\n\
         \x20 --close, --quit              Fermer la fenêtre Gemini existante\n\
         \x20 --extension-path             Afficher le chemin de l'extension Clean UI\n\
         \x20 --logs                       Afficher les derniers logs de diagnostic locaux\n\
         \x20 -v, --version                Afficher la version\n\
         \x20 -h, --help                   Afficher cette aide",
        VERSION
    );
}

pub fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn config_dir() -> PathBuf {
    env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".config"))
}

pub fn write_atomic(target: &Path, content: &[u8]) -> io::Result<()> {
    let mut tmp_os = OsString::from(target.as_os_str());
    tmp_os.push(format!(".gl.{}.tmp", std::process::id()));
    let tmp = PathBuf::from(tmp_os);
    fs::write(&tmp, content)?;
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn data_dir() -> PathBuf {
    env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".local/share"))
        .join("gemini-lite")
}

fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<CliAction, String> {
    let mut toggle = false;
    let mut new_chat = false;
    let mut close = false;
    let mut isolated = true;
    let mut app_mode = true;
    let mut gpu_backend = GpuBackend::Auto;
    let mut explicit_launch = false;

    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => return Ok(CliAction::Help),
            "-v" | "--version" => return Ok(CliAction::Version),
            "--extension-path" => return Ok(CliAction::ExtensionPath),
            "--logs" => return Ok(CliAction::Logs),
            "--native-host" => return Ok(CliAction::NativeHost),
            "--install-native-host" => return Ok(CliAction::InstallNativeHost),
            arg if arg == native_host::ALLOWED_ORIGIN => return Ok(CliAction::NativeHost),
            "--close" | "--quit" => close = true,
            "--new-chat" => new_chat = true,
            "--toggle" => toggle = true,
            "--isolated" | "--clean-profile" => {
                isolated = true;
                explicit_launch = true;
            }
            "--shared-profile" => {
                isolated = false;
                explicit_launch = true;
            }
            "--gpu-backend=gl" | "--gpu-backend=gl-egl" => {
                gpu_backend = GpuBackend::GlEgl;
                explicit_launch = true;
            }
            "--gpu-backend=vulkan" => {
                gpu_backend = GpuBackend::Vulkan;
                explicit_launch = true;
            }
            "--window" | "--no-app" => {
                app_mode = false;
                explicit_launch = true;
            }
            _ => return Err(arg),
        }
    }

    let mode = LaunchMode {
        isolated,
        app_mode,
        gpu_backend,
    };
    if close {
        Ok(CliAction::Close)
    } else if toggle {
        Ok(CliAction::Toggle(mode))
    } else if new_chat || explicit_launch {
        Ok(CliAction::Launch(mode))
    } else {
        Ok(CliAction::FocusOrLaunch(mode))
    }
}

fn main() {
    match parse_args(env::args().skip(1)) {
        Ok(CliAction::Help) => print_usage(),
        Ok(CliAction::Version) => println!("GeminiLite {}", VERSION),
        Ok(CliAction::ExtensionPath) => println!("{}", data_dir().join("extension").display()),
        Ok(CliAction::Logs) => {
            let data = data_dir();
            let lines = diag::read_recent(&data, 50);
            if lines.is_empty() {
                println!(
                    "Aucun log de diagnostic ({}).",
                    diag::log_path(&data).display()
                );
            } else {
                for line in lines {
                    println!("{}", line);
                }
            }
        }
        Ok(CliAction::NativeHost) => {
            let data = data_dir();
            diag::install_panic_hook(data.clone());
            std::process::exit(native_host::run_native_host(&data));
        }
        Ok(CliAction::InstallNativeHost) => {
            let data = data_dir();
            diag::install_panic_hook(data.clone());
            let profile = data.join("profile");
            prefs::prepare_isolated_profile(&profile);
            native_host::install_manifests(&profile);
        }
        Ok(CliAction::Close) => {
            let _ = kwin::run_action(Action::Close, false);
        }
        Ok(CliAction::Launch(mode)) => {
            let data = data_dir();
            diag::install_panic_hook(data.clone());
            let ext = data.join("extension");
            let profile = data.join("profile");
            helium::launch(mode, &ext, &profile, None);
        }
        Ok(act @ (CliAction::Toggle(_) | CliAction::FocusOrLaunch(_))) => {
            let (kwin_act, mode) = match act {
                CliAction::Toggle(mode) => (Action::Toggle, mode),
                CliAction::FocusOrLaunch(mode) => (Action::Focus, mode),
                _ => unreachable!(),
            };
            let outcome = kwin::run_action(kwin_act, mode.isolated);
            if !outcome.handled {
                let data = data_dir();
                diag::install_panic_hook(data.clone());
                let ext = data.join("extension");
                let profile = data.join("profile");
                helium::launch(mode, &ext, &profile, outcome.portal_theme);
            }
        }
        Err(other) => {
            eprintln!("Option inconnue: {}", other);
            print_usage();
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<CliAction, String> {
        parse_args(args.iter().map(|s| (*s).to_string()))
    }

    #[test]
    fn test_parse_cli_flags() {
        let iso_app = LaunchMode {
            isolated: true,
            app_mode: true,
            gpu_backend: GpuBackend::Auto,
        };
        let shared_app = LaunchMode {
            isolated: false,
            app_mode: true,
            gpu_backend: GpuBackend::Auto,
        };
        let iso_win = LaunchMode {
            isolated: true,
            app_mode: false,
            gpu_backend: GpuBackend::Auto,
        };
        let shared_win = LaunchMode {
            isolated: false,
            app_mode: false,
            gpu_backend: GpuBackend::Auto,
        };
        let iso_gl = LaunchMode {
            isolated: true,
            app_mode: true,
            gpu_backend: GpuBackend::GlEgl,
        };
        let iso_vk = LaunchMode {
            isolated: true,
            app_mode: true,
            gpu_backend: GpuBackend::Vulkan,
        };

        assert_eq!(parse(&[]), Ok(CliAction::FocusOrLaunch(iso_app)));
        assert_eq!(parse(&["-h"]), Ok(CliAction::Help));
        assert_eq!(parse(&["--help"]), Ok(CliAction::Help));
        assert_eq!(parse(&["-v"]), Ok(CliAction::Version));
        assert_eq!(parse(&["--version"]), Ok(CliAction::Version));
        assert_eq!(parse(&["--extension-path"]), Ok(CliAction::ExtensionPath));
        assert_eq!(parse(&["--logs"]), Ok(CliAction::Logs));
        assert_eq!(parse(&["--native-host"]), Ok(CliAction::NativeHost));
        assert_eq!(
            parse(&["--install-native-host"]),
            Ok(CliAction::InstallNativeHost)
        );
        assert_eq!(
            parse(&[native_host::ALLOWED_ORIGIN]),
            Ok(CliAction::NativeHost)
        );
        assert_eq!(parse(&["--close"]), Ok(CliAction::Close));
        assert_eq!(parse(&["--quit"]), Ok(CliAction::Close));
        assert_eq!(parse(&["--new-chat"]), Ok(CliAction::Launch(iso_app)));
        assert_eq!(
            parse(&["--new-chat", "--shared-profile"]),
            Ok(CliAction::Launch(shared_app))
        );
        assert_eq!(parse(&["--isolated"]), Ok(CliAction::Launch(iso_app)));
        assert_eq!(parse(&["--clean-profile"]), Ok(CliAction::Launch(iso_app)));
        assert_eq!(
            parse(&["--shared-profile"]),
            Ok(CliAction::Launch(shared_app))
        );
        assert_eq!(parse(&["--gpu-backend=gl"]), Ok(CliAction::Launch(iso_gl)));
        assert_eq!(
            parse(&["--gpu-backend=gl-egl"]),
            Ok(CliAction::Launch(iso_gl))
        );
        assert_eq!(
            parse(&["--gpu-backend=vulkan"]),
            Ok(CliAction::Launch(iso_vk))
        );
        assert_eq!(
            parse(&["--toggle", "--gpu-backend=vulkan"]),
            Ok(CliAction::Toggle(iso_vk))
        );
        assert_eq!(parse(&["--window"]), Ok(CliAction::Launch(iso_win)));
        assert_eq!(parse(&["--no-app"]), Ok(CliAction::Launch(iso_win)));
        assert_eq!(
            parse(&["--window", "--shared-profile"]),
            Ok(CliAction::Launch(shared_win))
        );
        assert_eq!(parse(&["--toggle"]), Ok(CliAction::Toggle(iso_app)));
        assert_eq!(
            parse(&["--toggle", "--isolated"]),
            Ok(CliAction::Toggle(iso_app))
        );
        assert_eq!(
            parse(&["--toggle", "--shared-profile"]),
            Ok(CliAction::Toggle(shared_app))
        );
        assert_eq!(
            parse(&["--shared-profile", "--toggle"]),
            Ok(CliAction::Toggle(shared_app))
        );
        assert_eq!(
            parse(&["--toggle", "--window"]),
            Ok(CliAction::Toggle(iso_win))
        );
        assert_eq!(parse(&["--unknown"]), Err("--unknown".to_string()));
    }
}

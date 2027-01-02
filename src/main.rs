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

fn env_path_or(var: &str, fallback: impl FnOnce() -> PathBuf) -> PathBuf {
    env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(fallback)
}

pub fn home_dir() -> PathBuf {
    env_path_or("HOME", || PathBuf::from("."))
}

pub fn config_dir() -> PathBuf {
    env_path_or("XDG_CONFIG_HOME", || home_dir().join(".config"))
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
    env_path_or("XDG_DATA_HOME", || home_dir().join(".local/share")).join("gemini-lite")
}

fn launch_helium(mode: LaunchMode, portal_theme: Option<dbus::PortalTheme>) {
    let data = data_dir();
    diag::install_panic_hook(data.clone());
    helium::launch(mode, &data.join("extension"), &data.join("profile"), portal_theme);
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
        Ok(CliAction::Launch(mode)) => launch_helium(mode, None),
        Ok(act @ (CliAction::Toggle(_) | CliAction::FocusOrLaunch(_))) => {
            let (kwin_act, mode) = match act {
                CliAction::Toggle(mode) => (Action::Toggle, mode),
                CliAction::FocusOrLaunch(mode) => (Action::Focus, mode),
                _ => unreachable!(),
            };
            let outcome = kwin::run_action(kwin_act, mode.isolated);
            if !outcome.handled {
                launch_helium(mode, outcome.portal_theme);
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
        const fn mode(isolated: bool, app_mode: bool, gpu_backend: GpuBackend) -> LaunchMode {
            LaunchMode { isolated, app_mode, gpu_backend }
        }
        let iso_app = mode(true, true, GpuBackend::Auto);
        let shared_app = mode(false, true, GpuBackend::Auto);
        let iso_win = mode(true, false, GpuBackend::Auto);
        let shared_win = mode(false, false, GpuBackend::Auto);
        let iso_gl = mode(true, true, GpuBackend::GlEgl);
        let iso_vk = mode(true, true, GpuBackend::Vulkan);

        let cases: &[(&[&str], Result<CliAction, &str>)] = &[
            (&[], Ok(CliAction::FocusOrLaunch(iso_app))),
            (&["-h"], Ok(CliAction::Help)),
            (&["--help"], Ok(CliAction::Help)),
            (&["-v"], Ok(CliAction::Version)),
            (&["--version"], Ok(CliAction::Version)),
            (&["--extension-path"], Ok(CliAction::ExtensionPath)),
            (&["--logs"], Ok(CliAction::Logs)),
            (&["--native-host"], Ok(CliAction::NativeHost)),
            (&["--install-native-host"], Ok(CliAction::InstallNativeHost)),
            (&[native_host::ALLOWED_ORIGIN], Ok(CliAction::NativeHost)),
            (&["--close"], Ok(CliAction::Close)),
            (&["--quit"], Ok(CliAction::Close)),
            (&["--new-chat"], Ok(CliAction::Launch(iso_app))),
            (&["--new-chat", "--shared-profile"], Ok(CliAction::Launch(shared_app))),
            (&["--isolated"], Ok(CliAction::Launch(iso_app))),
            (&["--clean-profile"], Ok(CliAction::Launch(iso_app))),
            (&["--shared-profile"], Ok(CliAction::Launch(shared_app))),
            (&["--gpu-backend=gl"], Ok(CliAction::Launch(iso_gl))),
            (&["--gpu-backend=gl-egl"], Ok(CliAction::Launch(iso_gl))),
            (&["--gpu-backend=vulkan"], Ok(CliAction::Launch(iso_vk))),
            (&["--toggle", "--gpu-backend=vulkan"], Ok(CliAction::Toggle(iso_vk))),
            (&["--window"], Ok(CliAction::Launch(iso_win))),
            (&["--no-app"], Ok(CliAction::Launch(iso_win))),
            (&["--window", "--shared-profile"], Ok(CliAction::Launch(shared_win))),
            (&["--toggle"], Ok(CliAction::Toggle(iso_app))),
            (&["--toggle", "--isolated"], Ok(CliAction::Toggle(iso_app))),
            (&["--toggle", "--shared-profile"], Ok(CliAction::Toggle(shared_app))),
            (&["--shared-profile", "--toggle"], Ok(CliAction::Toggle(shared_app))),
            (&["--toggle", "--window"], Ok(CliAction::Toggle(iso_win))),
            (&["--unknown"], Err("--unknown")),
        ];
        for (args, expected) in cases {
            assert_eq!(
                parse(args).as_ref().map_err(String::as_str),
                expected.as_ref().map_err(|e| *e),
                "unexpected parse result for {args:?}"
            );
        }
    }
}
